// Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildInviteLink,
  canAcceptGuest,
  clockSample,
  decideGuestActions,
  expectedHostProgress,
  fingerprintToken,
  fromPlayTarget,
  isThumbUrl,
  parseGuestMessage,
  parseHostMessage,
  parseVibeCode,
  sdpFingerprintToken,
  shouldBroadcastState,
  splitVibeCode,
  toPlayTarget,
  truncateName
} from "./vibeProtocol.ts";

const state = { t: "state" as const, videoId: "abc123", playlistId: "PL1", playing: true, progress: 30, at: 1000 };

test("validates guest commands and rejects everything else", () => {
  assert.deepEqual(parseGuestMessage(JSON.stringify({ t: "hello", secret: "s", name: "Ada" }), 180), {
    t: "hello",
    secret: "s",
    name: "Ada"
  });
  assert.deepEqual(parseGuestMessage(JSON.stringify({ t: "cmd", cmd: "playPause" }), 180), { t: "cmd", cmd: "playPause" });
  assert.deepEqual(parseGuestMessage(JSON.stringify({ t: "cmd", cmd: "next" }), 180), { t: "cmd", cmd: "next" });
  assert.deepEqual(parseGuestMessage(JSON.stringify({ t: "cmd", cmd: "previous" }), 180), { t: "cmd", cmd: "previous" });
  assert.deepEqual(parseGuestMessage(JSON.stringify({ t: "cmd", cmd: "seek", to: 42.5 }), 180), { t: "cmd", cmd: "seek", to: 42.5 });
  assert.deepEqual(parseGuestMessage(JSON.stringify({ t: "cmd", cmd: "seek", to: 0 }), 180), { t: "cmd", cmd: "seek", to: 0 });
  assert.deepEqual(parseGuestMessage(JSON.stringify({ t: "cmd", cmd: "seek", to: 180 }), 180), { t: "cmd", cmd: "seek", to: 180 });

  assert.equal(parseGuestMessage(JSON.stringify({ t: "cmd", cmd: "bogus" }), 180), null);
  assert.equal(parseGuestMessage(JSON.stringify({ t: "cmd", cmd: "seek", to: -1 }), 180), null);
  assert.equal(parseGuestMessage(JSON.stringify({ t: "cmd", cmd: "seek", to: 181 }), 180), null);
  assert.equal(parseGuestMessage(JSON.stringify({ t: "cmd", cmd: "seek", to: 1 }), 0), null);
  assert.equal(parseGuestMessage(JSON.stringify({ t: "cmd", cmd: "seek", to: "10" }), 180), null);
  assert.equal(parseGuestMessage(JSON.stringify({ t: "cmd", cmd: "seek" }), 180), null);
  assert.equal(parseGuestMessage(JSON.stringify({ t: "state", videoId: "abc" }), 180), null);
  assert.equal(parseGuestMessage(JSON.stringify({ t: "hello", secret: 5, name: "Ada" }), 180), null);
  assert.equal(parseGuestMessage("not json", 180), null);
  assert.equal(parseGuestMessage(JSON.stringify([1, 2]), 180), null);
  assert.equal(parseGuestMessage(null, 180), null);
  assert.deepEqual(parseGuestMessage(JSON.stringify({ t: "ping", t0: 123 }), 180), { t: "ping", t0: 123 });
  assert.equal(parseGuestMessage(JSON.stringify({ t: "ping", t0: "x" }), 180), null);
});

test("validates host messages", () => {
  assert.deepEqual(parseHostMessage(JSON.stringify(state)), state);
  assert.deepEqual(parseHostMessage(JSON.stringify({ t: "welcome", name: "Host" })), { t: "welcome", name: "Host" });
  assert.deepEqual(parseHostMessage(JSON.stringify({ t: "bye" })), { t: "bye" });
  assert.deepEqual(parseHostMessage(JSON.stringify({ t: "bye", reason: "kicked" })), { t: "bye", reason: "kicked" });
  assert.deepEqual(parseHostMessage(JSON.stringify({ t: "bye", reason: "full" })), { t: "bye", reason: "full" });
  assert.equal(parseHostMessage(JSON.stringify({ t: "bye", reason: "other" })), null);
  assert.deepEqual(parseHostMessage(JSON.stringify({ t: "peers", names: ["Host", "Gast"] })), { t: "peers", names: ["Host", "Gast"] });

  assert.equal(parseHostMessage(JSON.stringify({ t: "state", videoId: "abc", playlistId: "", playing: true, progress: NaN, at: 1 })), null);
  assert.equal(parseHostMessage(JSON.stringify({ t: "state", videoId: "", playlistId: "", playing: true, progress: 0, at: 1 })), null);
  assert.equal(parseHostMessage(JSON.stringify({ t: "state", videoId: "abc", playlistId: "", playing: "yes", progress: 0, at: 1 })), null);
  assert.equal(parseHostMessage(JSON.stringify({ t: "state", videoId: "abc", playlistId: "", playing: true, progress: 0, at: 0 })), null);
  assert.equal(parseHostMessage(JSON.stringify({ t: "welcome", name: 5 })), null);
  assert.equal(parseHostMessage(JSON.stringify({ t: "cmd", cmd: "next" })), null);
  assert.equal(parseHostMessage("oops"), null);
  assert.equal(parseHostMessage(JSON.stringify({ t: "peers", names: [] })), null);
  assert.equal(parseHostMessage(JSON.stringify({ t: "peers", names: Array(11).fill("a") })), null);
  assert.equal(parseHostMessage(JSON.stringify({ t: "peers", names: ["ok", 5] })), null);
  assert.equal(parseHostMessage(JSON.stringify({ t: "peers", names: ["x".repeat(41)] })), null);
  assert.deepEqual(parseHostMessage(JSON.stringify({ t: "peers", names: Array(10).fill("a") })), { t: "peers", names: Array(10).fill("a") });
  assert.deepEqual(parseHostMessage(JSON.stringify({ t: "pong", t0: 1, at: 2 })), { t: "pong", t0: 1, at: 2 });
  assert.equal(parseHostMessage(JSON.stringify({ t: "pong", t0: 1 })), null);
});

test("invite links: https, deep link and bare code, plus invalid input", () => {
  const fingerprint = "A".repeat(43);
  const code = `room_123.ABCDEFGHIJKLMNOPQRSTUV.${fingerprint}`;
  assert.deepEqual(splitVibeCode(code), { roomId: "room_123", secret: "ABCDEFGHIJKLMNOPQRSTUV", fingerprint });
  // Links without the host fingerprint (or with a cut one) are refused
  assert.equal(parseVibeCode("room_123.ABCDEFGHIJKLMNOPQRSTUV"), null);
  assert.equal(parseVibeCode(`room_123.ABCDEFGHIJKLMNOPQRSTUV.${"A".repeat(42)}`), null);
  assert.equal(buildInviteLink(code), `https://youtubify.dev/vibe#${code}`);
  assert.equal(parseVibeCode(`https://youtubify.dev/vibe#${code}`), code);
  assert.equal(parseVibeCode(`https://youtubify.dev/vibe/#${code}`), code);
  assert.equal(parseVibeCode(`youtubify://vibe/${code}`), code);
  assert.equal(parseVibeCode(`  ${code}  `), code);
  assert.equal(parseVibeCode(`https://evil.example/vibe#${code}`), null);
  assert.equal(parseVibeCode(`http://youtubify.dev/vibe#${code}`), null);
  assert.equal(parseVibeCode("https://youtubify.dev/vibe#nope"), null);
  assert.equal(parseVibeCode("https://youtubify.dev/other#room.secret"), null);
  assert.equal(parseVibeCode("youtubify://play/abc"), null);
  assert.equal(parseVibeCode(""), null);
});

test("the host admits guests until 10 participants (host included)", () => {
  assert.equal(canAcceptGuest(0), true);
  assert.equal(canAcceptGuest(8), true);
  assert.equal(canAcceptGuest(9), false);
  assert.equal(canAcceptGuest(12), false);
});

test("host fingerprint: link token from WebRTC's hex form and from an SDP", () => {
  const hex = Array(32).fill("AB").join(":");
  const token = Buffer.alloc(32, 0xab).toString("base64url");
  assert.equal(fingerprintToken(hex), token);
  assert.equal(fingerprintToken(hex.toLowerCase()), token);
  assert.equal(fingerprintToken(Array(31).fill("AB").join(":")), null);
  assert.equal(fingerprintToken(hex.replace("AB", "XY")), null);

  const other = Array(32).fill("CD").join(":");
  const sdp = (...fps: string[]) => ["v=0", ...fps.map(fp => `a=fingerprint:${fp}`), "a=setup:actpass", ""].join("\r\n");
  assert.equal(sdpFingerprintToken(sdp(`sha-256 ${hex}`)), token);
  assert.equal(sdpFingerprintToken(sdp(`sha-256 ${hex}`, `sha-256 ${hex}`)), token);
  assert.equal(sdpFingerprintToken(sdp(`sha-256 ${hex}`, `sha-256 ${other}`)), null);
  assert.equal(sdpFingerprintToken(sdp(`sha-1 ${hex}`)), null);
  assert.equal(sdpFingerprintToken(sdp()), null);
});

test("names are trimmed, fall back and cut at 40 characters", () => {
  assert.equal(truncateName("  Alice  ", "Gast"), "Alice");
  assert.equal(truncateName("", "Host"), "Host");
  assert.equal(truncateName(undefined, "Gast"), "Gast");
  assert.equal(truncateName("x".repeat(60), "Host"), "x".repeat(40));
});

test("expected progress advances only while playing", () => {
  assert.equal(expectedHostProgress({ progress: 10, at: 1000, playing: true }, 4000), 13);
  assert.equal(expectedHostProgress({ progress: 10, at: 1000, playing: true }, 500), 10);
  assert.equal(expectedHostProgress({ progress: 10, at: 1000, playing: false }, 9000), 10);
});

test("same song: seek on drift > 2 s and set play/pause on mismatch", () => {
  const now = 5000; // 4 s after state.at -> expected 34
  const local = { videoId: "abc123", playing: true, progress: 33.5, adPlaying: false };
  assert.deepEqual(decideGuestActions(state, local, now), []);
  assert.deepEqual(decideGuestActions(state, { ...local, progress: 30 }, now), [{ type: "seek", to: 34 }]);
  assert.deepEqual(decideGuestActions(state, { ...local, playing: false }, now), [{ type: "setPlaying", playing: true }]);
  assert.deepEqual(decideGuestActions(state, { ...local, playing: false, progress: 20 }, now), [
    { type: "seek", to: 34 },
    { type: "setPlaying", playing: true }
  ]);
});

test("different song: navigate to the same video and playlist at the expected position", () => {
  const actions = decideGuestActions(state, { videoId: "other", playing: false, progress: 0, adPlaying: false }, 5000);
  assert.deepEqual(actions, [{ type: "navigate", videoId: "abc123", playlistId: "PL1", target: 34, playing: true }]);
  assert.deepEqual(decideGuestActions(state, { videoId: null, playing: false, progress: 0, adPlaying: false }, 5000), [
    { type: "navigate", videoId: "abc123", playlistId: "PL1", target: 34, playing: true }
  ]);
});

test("guest ignores state while its own ad is playing", () => {
  assert.deepEqual(decideGuestActions(state, { videoId: "abc123", playing: false, progress: 0, adPlaying: true }, 5000), []);
});

test("host broadcast: changes, jumps > 2 s and the 5 s heartbeat", () => {
  const next = { videoId: "abc123", playlistId: "PL1", playing: true, progress: 39, at: 9000 };
  assert.equal(shouldBroadcastState(null, next), true);
  // 4 s later and only 1 s drifted: no send
  assert.equal(shouldBroadcastState(state, { ...next, progress: 35, at: 5000 }), false);
  // 4 s later, position jumped 5 s: send
  assert.equal(shouldBroadcastState(state, { ...next, progress: 39, at: 5000 }), true);
  // 5 s later: heartbeat even without drift
  assert.equal(shouldBroadcastState(state, { ...next, progress: 35, at: 6000 }), true);
  // song or play change
  assert.equal(shouldBroadcastState(state, { ...next, videoId: "new", progress: 0, at: 2000 }), true);
  assert.equal(shouldBroadcastState(state, { ...next, playing: false, progress: 30, at: 2000 }), true);
});

test("clock sample: offset from half the round trip, rejects bad timings", () => {
  // guest clock 3 s behind the host, 200 ms round trip
  assert.deepEqual(clockSample(1000, 4100, 1200), { offset: 3000, rtt: 200 });
  assert.equal(clockSample(1000, 4100, 900), null);
  assert.equal(clockSample(1000, 4100, 20000), null);
});

const guest = (message: unknown) => parseGuestMessage(JSON.stringify(message), 180);

test("queue commands from the guest are validated field by field", () => {
  assert.deepEqual(guest({ t: "cmd", cmd: "playIndex", index: 3, videoId: "abc" }), { t: "cmd", cmd: "playIndex", index: 3, videoId: "abc" });
  assert.deepEqual(guest({ t: "cmd", cmd: "remove", index: 3, videoId: "abc" }), { t: "cmd", cmd: "remove", index: 3, videoId: "abc" });
  assert.deepEqual(guest({ t: "cmd", cmd: "move", index: 3, to: 5, videoId: "abc" }), { t: "cmd", cmd: "move", index: 3, to: 5, videoId: "abc" });
  assert.deepEqual(guest({ t: "cmd", cmd: "clear" }), { t: "cmd", cmd: "clear" });
  assert.deepEqual(guest({ t: "cmd", cmd: "shuffle" }), { t: "cmd", cmd: "shuffle" });
  assert.deepEqual(guest({ t: "cmd", cmd: "add", videoId: "abc", next: true }), { t: "cmd", cmd: "add", videoId: "abc", next: true });
  assert.deepEqual(guest({ t: "cmd", cmd: "add", playlistId: "PL1", next: false }), { t: "cmd", cmd: "add", playlistId: "PL1", next: false });
  assert.deepEqual(guest({ t: "cmd", cmd: "trueShuffle", videoIds: ["a", "b"] }), { t: "cmd", cmd: "trueShuffle", videoIds: ["a", "b"] });

  assert.equal(guest({ t: "cmd", cmd: "playIndex", index: -1, videoId: "abc" }), null);
  assert.equal(guest({ t: "cmd", cmd: "playIndex", index: 1.5, videoId: "abc" }), null);
  assert.equal(guest({ t: "cmd", cmd: "remove", index: 1, videoId: "a b" }), null);
  assert.equal(guest({ t: "cmd", cmd: "move", index: 1, videoId: "abc" }), null);
  assert.equal(guest({ t: "cmd", cmd: "add", next: true }), null);
  assert.equal(guest({ t: "cmd", cmd: "add", videoId: "abc" }), null);
  assert.equal(guest({ t: "cmd", cmd: "add", videoId: "<script>", next: true }), null);
  assert.equal(guest({ t: "cmd", cmd: "trueShuffle", videoIds: [] }), null);
  assert.equal(guest({ t: "cmd", cmd: "trueShuffle", videoIds: ["ok", 5] }), null);
  assert.equal(guest({ t: "cmd", cmd: "trueShuffle", videoIds: Array(5001).fill("a") }), null);
});

test("play targets: endpoints round-trip, anything else is refused", () => {
  const watch = { watchEndpoint: { videoId: "abc", playlistId: "RDAMVMabc", params: "wAEB", index: 2, playlistSetVideoId: "F00D", startTimeSeconds: 12 } };
  const target = toPlayTarget(watch);
  assert.deepEqual(target, { videoId: "abc", playlistId: "RDAMVMabc", params: "wAEB", index: 2, setVideoId: "F00D", start: 12 });
  assert.deepEqual(fromPlayTarget(target!), watch);
  const list = { watchPlaylistEndpoint: { playlistId: "PL1", params: "x%3D" } };
  assert.deepEqual(fromPlayTarget(toPlayTarget(list)!), list);
  assert.deepEqual(guest({ t: "cmd", cmd: "play", target: { videoId: "abc" } }), { t: "cmd", cmd: "play", target: { videoId: "abc" } });

  assert.equal(toPlayTarget({ browseEndpoint: { browseId: "x" } }), null);
  assert.equal(toPlayTarget({ watchEndpoint: {} }), null);
  assert.equal(toPlayTarget({ watchEndpoint: { videoId: "abc", params: "a b" } }), null);
  assert.equal(guest({ t: "cmd", cmd: "play", target: { videoId: "abc", list: true } }), null);
  assert.equal(guest({ t: "cmd", cmd: "play", target: { url: "https://evil" } }), null);
});

test("queue from the host: limits, ids and thumbnail hosts", () => {
  const item = { videoId: "abc", title: "Song", author: "Artist", duration: "3:00", thumb: "https://i.ytimg.com/vi/abc/default.jpg" };
  const queue = { t: "queue", offset: 4, index: 4, count: 10, items: [item] };
  assert.deepEqual(parseHostMessage(JSON.stringify(queue)), queue);
  assert.deepEqual(parseHostMessage(JSON.stringify({ ...queue, items: [{ ...item, thumb: "" }] })), { ...queue, items: [{ ...item, thumb: "" }] });

  assert.equal(parseHostMessage(JSON.stringify({ ...queue, items: [{ ...item, thumb: "https://tracker.example/p.gif" }] })), null);
  assert.equal(parseHostMessage(JSON.stringify({ ...queue, items: [{ ...item, thumb: "http://i.ytimg.com/x.jpg" }] })), null);
  assert.equal(parseHostMessage(JSON.stringify({ ...queue, items: [{ ...item, title: "x".repeat(301) }] })), null);
  assert.equal(parseHostMessage(JSON.stringify({ ...queue, items: Array(102).fill(item) })), null);
  assert.equal(parseHostMessage(JSON.stringify({ ...queue, offset: -1 })), null);

  assert.equal(isThumbUrl("https://lh3.googleusercontent.com/a"), true);
  assert.equal(isThumbUrl("https://evilytimg.com/a"), false);
  assert.equal(isThumbUrl("javascript:alert(1)"), false);
});
