// Times every main feature of a running dev build: page loads, search, startup, the player.
//
// Start a sandboxed test copy (own throwaway profile, muted, read-only, signed out) with a DevTools port:
//   YTF_TEST_INSTANCE=1 yarn start -- --user-data-dir=<throwaway profile dir> --remote-debugging-port=9333
// On a fresh profile, answer YouTube's cookie consent page first. Then:
//   node scripts/profile.mjs [label]
// It prints one line per scenario and writes profile-<label>.json (with each request's timeline).
//
// Per scenario: time until the page is ready (no skeletons left), the YouTube Music API requests
// it made (count, time span, endpoints) and the hidden YTM view's script time. Numbers vary by
// ±50 ms with YouTube's response times; compare a few runs. Don't run it in a tight loop: it reloads
// the UI, and Google's image servers start answering 429 if they see too many image requests.
// Needs Node 22+ (global WebSocket). Signed-out only: signed-in test mode blocks playback.
import { writeFileSync } from "node:fs";

const label = process.argv[2] ?? "run";
const port = process.env.YTF_CDP_PORT ?? "9333";
const sleep = ms => new Promise(r => setTimeout(r, ms));

class CDP {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.id = 0;
    this.pending = new Map();
    this.handlers = new Map();
    this.ws.addEventListener("message", e => {
      const m = JSON.parse(e.data);
      if (m.id && this.pending.has(m.id)) {
        const { res, rej } = this.pending.get(m.id);
        this.pending.delete(m.id);
        m.error ? rej(new Error(m.error.message)) : res(m.result);
      } else if (m.method) (this.handlers.get(m.method) ?? []).forEach(h => h(m.params));
    });
  }
  open() {
    return new Promise(r => this.ws.addEventListener("open", r));
  }
  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((res, rej) => this.pending.set(id, { res, rej }));
  }
  on(method, h) {
    this.handlers.set(method, [...(this.handlers.get(method) ?? []), h]);
  }
  async eval(expr) {
    const r = await this.send("Runtime.evaluate", { expression: `(async () => { ${expr} })()`, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? JSON.stringify(r.exceptionDetails));
    return r.result.value;
  }
  async metrics() {
    const { metrics } = await this.send("Performance.getMetrics");
    return Object.fromEntries(metrics.map(m => [m.name, m.value]));
  }
}

const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const mainTarget = targets.find(t => t.url.startsWith("http://localhost"));
const ytmTarget = targets.find(t => t.url.startsWith("https://music.youtube.com"));
if (!mainTarget || !ytmTarget) {
  console.error("Need the dev build's main window and the YouTube Music view. Still on the cookie consent page? Answer it first.");
  process.exit(1);
}
const main = new CDP(mainTarget.webSocketDebuggerUrl);
const ytm = new CDP(ytmTarget.webSocketDebuggerUrl);
await Promise.all([main.open(), ytm.open()]);
await Promise.all([ytm.send("Performance.enable"), ytm.send("Network.enable"), main.send("Page.enable")]);

// --- YouTube Music API calls (they run inside the hidden YTM view)
let reqs = new Map();
ytm.on("Network.requestWillBeSent", p => {
  const m = p.request.url.match(/\/youtubei\/v1\/([\w/]+)/);
  if (m) reqs.set(p.requestId, { ep: m[1], start: p.timestamp, end: null });
});
const done = p => {
  const r = reqs.get(p.requestId);
  if (r) r.end = p.timestamp;
};
ytm.on("Network.loadingFinished", done);
ytm.on("Network.loadingFailed", done);
const inflight = () => [...reqs.values()].filter(r => r.end === null).length;

async function networkIdle(t0, timeout) {
  let quietSince = performance.now();
  while (performance.now() - t0 < timeout) {
    if (inflight()) quietSince = performance.now();
    else if (performance.now() - quietSince > 600) break;
    await sleep(25);
  }
}

function summarize(name, tReady, y0, y1) {
  const list = [...reqs.values()].filter(r => r.end);
  const first = Math.min(...list.map(r => r.start));
  const ms = s => Math.round(s * 1000);
  return {
    name,
    readyMs: tReady === null ? "TIMEOUT" : Math.round(tReady),
    requests: list.length,
    netSpanMs: list.length ? ms(Math.max(...list.map(r => r.end)) - first) : 0,
    endpoints: Object.entries(list.reduce((o, x) => ((o[x.ep] = (o[x.ep] ?? 0) + 1), o), {}))
      .map(([k, v]) => `${k}×${v}`)
      .join(" "),
    ytmScriptMs: y0 && y1 ? ms((y1.ScriptDuration ?? 0) - (y0.ScriptDuration ?? 0)) : undefined,
    reqTimeline: list.sort((a, b) => a.start - b.start).map(x => [x.ep, ms(x.start - first), ms(x.end - first)])
  };
}

const results = [];
function report(r) {
  results.push(r);
  console.log(`${r.name.padEnd(34)} ${String(r.readyMs).padStart(7)} ms | ${r.requests} req, span ${r.netSpanMs} ms${r.ytmScriptMs !== undefined ? ` | ytm js ${r.ytmScriptMs} ms` : ""}`);
}

// Helper in the main window: the app's own router, client and player modules (Vite dev server paths)
const HELPER = `
  window.__prof ??= {};
  __prof.router = await import("/youtubify/state/router.ts");
  __prof.client = await import("/youtubify/ytm/client.ts");
  __prof.player = await import("/youtubify/state/player.ts");
  __prof.ready = () => {
    const m = document.querySelector("main.main");
    return !!m && m.children.length > 0 && !m.querySelector(".ytf-skeleton") && m.innerText.trim().length > 20;
  };
  return true;`;

/** Run `action` in the main window, then wait until `until` (JS returning truthy) or the page is ready. */
async function scenario(name, action, { until = "return __prof.ready()", timeout = 20000 } = {}) {
  reqs = new Map();
  const y0 = await ytm.metrics();
  const t0 = performance.now();
  await main.eval(action);
  await sleep(40);
  let tReady = null;
  while (performance.now() - t0 < timeout) {
    if (await main.eval(until)) {
      tReady = performance.now() - t0;
      break;
    }
    await sleep(25);
  }
  await networkIdle(t0, timeout);
  report(summarize(name, tReady, y0, await ytm.metrics()));
}
const nav = route => `__prof.router.navigate(${JSON.stringify(route)});`;

// --- public test content (signed out works)
const IDS = {
  chart: "VLPL4fGSI1pDJn6O1LS0XSdF3RyO0Rq_LDeI", // 100 songs, one page
  big: "VLPL0GvsLQil0MmYC96KEs_7dTNsLm1PS6JX", // ~240 songs, continuation pages
  album: "MPREb_eEpQf8QskKl",
  artist: "UCEPMVbUzImPl4p8k4LkGevA",
  podcast: "MPSPPLrAXtmErZgOdP_8GztsuKi9nrraNbKKp4"
};

// --- startup: reload the UI until Home shows content and until all its shelves are in
{
  reqs = new Map();
  const t0 = performance.now();
  await main.send("Page.reload");
  let first = null;
  let all = null;
  while (performance.now() - t0 < 30000) {
    const state = await main
      .eval(`const m = document.querySelector("main.main"); if (!m?.querySelector(".tile:not(.ytf-skeleton), .shelf")) return 0; return m.querySelector(".ytf-skeleton") ? 1 : 2;`)
      .catch(() => 0);
    if (state >= 1 && first === null) first = performance.now() - t0;
    if (state === 2) {
      all = performance.now() - t0;
      break;
    }
    await sleep(25);
  }
  await networkIdle(t0, 30000);
  const r = summarize("startup: first Home content", first);
  report(r);
  report({ ...r, name: "startup: all Home shelves", readyMs: all === null ? "TIMEOUT" : Math.round(all) });
}
await main.eval(HELPER);
const extra = await main.eval(`
  const pod = await __prof.client.getPodcast(${JSON.stringify(IDS.podcast)});
  const moods = await __prof.client.getMoods();
  return { episode: pod.episodes?.[0]?.id ?? pod.episodes?.[0]?.videoId, mood: moods[0].tiles[0] };`);
await sleep(1000);

// --- pages (first visit)
await scenario("playlist 100 songs", nav({ name: "collection", id: IDS.chart }));
await scenario("playlist ~240 songs", nav({ name: "collection", id: IDS.big }));
await scenario("album", nav({ name: "collection", id: IDS.album }));
await scenario("artist", nav({ name: "artist", id: IDS.artist }));
await scenario("search: browse (moods)", nav({ name: "search", query: "" }));
await scenario("category (mood tile)", nav({ name: "category", id: extra.mood.browseId, params: extra.mood.params, title: extra.mood.label }));
await scenario("show all: new releases", nav({ name: "shelf", title: "New releases", browseId: "FEmusic_new_releases_albums", params: "ggMEgALSAg%3D%3D" }));
await scenario("podcast", nav({ name: "podcast", id: IDS.podcast }));
if (extra.episode) await scenario("episode", nav({ name: "episode", id: extra.episode }));
await scenario("settings", nav({ name: "settings" }), { until: `return !!document.querySelector("main.main")?.innerText.trim()` });

// --- search typed into the real input (suggestions debounce 150 ms, results 450 ms)
const type = q => `
  const i = document.querySelector(".search input"); i.focus(); i.dispatchEvent(new FocusEvent("focus"));
  i.value = ${JSON.stringify(q)}; i.dispatchEvent(new Event("input"));`;
await scenario("search: type → suggestions", type("daft punk"), { until: `return document.querySelectorAll(".suggestions li").length > 0` });
await scenario("search: type → results", type("radiohead"), {
  until: `return document.querySelector("main.main")?.innerText.toLowerCase().includes("radiohead") && __prof.ready()`
});
await scenario("search: filter songs", nav({ name: "search", query: "radiohead", filter: "songs" }));

// --- going back to a page the KeepAlive cache still holds
await scenario("back to playlist (cached)", nav({ name: "collection", id: IDS.big }));

// --- player (plays muted in the test copy)
await scenario(
  "play a song from a playlist",
  `const p = await __prof.client.getCollection(${JSON.stringify(IDS.big)});
  window.__t = p.tracks[5].videoId;
  __prof.client.playTrackInList(p.tracks[5], p.playlistId, 5);`,
  { until: `const s = __prof.player.engine.value; return s?.videoDetails?.id === window.__t && s.trackState === 1` }
);
await sleep(2000);
const songChanged = `const s = __prof.player.engine.value; return s.videoDetails.id !== window.__prev && s.trackState === 1`;
await scenario("next song", `window.__prev = __prof.player.engine.value.videoDetails.id; __prof.player.next();`, { until: songChanged });
await sleep(2000);
await scenario("previous song", `window.__prev = __prof.player.engine.value.videoDetails.id; __prof.client.command("previous");`, { until: songChanged });
await sleep(2000);
await scenario("seek to 60s", `__prof.player.seek(60);`, { until: `const s = __prof.player.engine.value; return s.videoProgress >= 59 && s.videoProgress < 70` });
await scenario("volume", `__prof.player.setVolume(37);`, { until: `return __prof.player.engine.value.volume === 37`, timeout: 5000 });
await scenario("pause", `__prof.player.togglePlay();`, { until: `return __prof.player.engine.value.trackState === 0`, timeout: 5000 });
await scenario("resume", `__prof.player.togglePlay();`, { until: `return __prof.player.engine.value.trackState === 1`, timeout: 5000 });
await scenario("lyrics view", nav({ name: "lyrics" }), {
  until: `const m = document.querySelector("main.main"); return !!m && !m.querySelector(".ytf-skeleton") && m.innerText.trim().length > 40`
});

writeFileSync(`profile-${label}.json`, JSON.stringify(results, null, 1));
console.log(`\nDetails: profile-${label}.json`);
process.exit(0);
