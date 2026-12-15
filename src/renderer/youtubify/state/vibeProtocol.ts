// Pure helpers for Vibe: link/code handling, message validation and the host/guest sync rules.
// No browser APIs here so the rules can be unit tested with node --test.

export const VIBE_SIGNAL_URL = "wss://signaling.youtubify.dev";
export const VIBE_INVITE_BASE = "https://youtubify.dev/vibe#";
export const DRIFT_THRESHOLD_SECONDS = 2;
export const HEARTBEAT_MS = 5000;
export const MAX_NAME_LENGTH = 40;
/** Host plus guests. */
export const MAX_PARTICIPANTS = 10;
/** The host shares the current song plus this many upcoming ones (the queue panel shows 80). */
export const QUEUE_WINDOW = 100;
export const MAX_SHUFFLE_IDS = 5000;
const MAX_TEXT = 300;

export type VibeRole = "host" | "guest";

export interface HelloMessage {
  t: "hello";
  secret: string;
  name: string;
}

/** A watchEndpoint / watchPlaylistEndpoint reduced to the fields Youtubify uses (`list` = playlist endpoint). */
export interface PlayTarget {
  videoId?: string;
  playlistId?: string;
  index?: number;
  params?: string;
  setVideoId?: string;
  start?: number;
  list?: true;
}

export type GuestCommand =
  | { t: "cmd"; cmd: "playPause" | "next" | "previous" | "clear" | "shuffle" }
  | { t: "cmd"; cmd: "seek"; to: number }
  | { t: "cmd"; cmd: "playIndex" | "remove"; index: number; videoId: string }
  | { t: "cmd"; cmd: "move"; index: number; to: number; videoId: string }
  | { t: "cmd"; cmd: "add"; videoId?: string; playlistId?: string; next: boolean }
  | { t: "cmd"; cmd: "play"; target: PlayTarget }
  | { t: "cmd"; cmd: "trueShuffle"; videoIds: string[] };

// Clock sync: the guest measures the offset to the host's clock (Date.now) so clock skew between
// the two computers does not shift playback.
export interface PingMessage {
  t: "ping";
  t0: number;
}

export type GuestMessage = HelloMessage | GuestCommand | PingMessage;

export interface WelcomeMessage {
  t: "welcome";
  name: string;
}

export interface StateMessage {
  t: "state";
  videoId: string;
  playlistId: string;
  playing: boolean;
  progress: number;
  at: number;
}

export interface ByeMessage {
  t: "bye";
  reason?: "kicked" | "full";
}

export interface PeersMessage {
  t: "peers";
  /** Every participant including the host, in display order. */
  names: string[];
}

export interface PongMessage {
  t: "pong";
  t0: number;
  at: number;
}

export interface QueueItem {
  videoId: string;
  title: string;
  author: string;
  duration: string;
  thumb: string;
}

/** The host's queue from `offset` (its current song) on; `index`/`count` as in the engine state. */
export interface QueueMessage {
  t: "queue";
  offset: number;
  index: number;
  count: number;
  items: QueueItem[];
}

export type HostMessage = WelcomeMessage | StateMessage | ByeMessage | PongMessage | QueueMessage | PeersMessage;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function parseJson(raw: unknown): unknown {
  if (typeof raw !== "string") return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

const isFiniteNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isIndex = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 100000;
const VIDEO_ID_RE = /^[\w-]{1,64}$/;
const PLAYLIST_ID_RE = /^[\w-]{1,200}$/;
const PARAMS_RE = /^[\w%=-]{1,512}$/;
const isVideoId = (value: unknown): value is string => typeof value === "string" && VIDEO_ID_RE.test(value);
const isPlaylistId = (value: unknown): value is string => typeof value === "string" && PLAYLIST_ID_RE.test(value);
const isText = (value: unknown): value is string => typeof value === "string" && value.length <= MAX_TEXT;

/** Thumbnails are loaded by the guest, so only YouTube's own image hosts are accepted. */
export function isThumbUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 1000) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && /(^|\.)(ytimg\.com|ggpht\.com|googleusercontent\.com)$/.test(url.hostname);
  } catch {
    return false;
  }
}

/** Validates a play target; every field is optional but must be well-formed when present. */
export function parsePlayTarget(value: unknown): PlayTarget | null {
  if (!isRecord(value)) return null;
  const target: PlayTarget = {};
  const { videoId, playlistId, index, params, setVideoId, start, list } = value;
  if (videoId != null) {
    if (!isVideoId(videoId)) return null;
    target.videoId = videoId;
  }
  if (playlistId != null) {
    if (!isPlaylistId(playlistId)) return null;
    target.playlistId = playlistId;
  }
  if (index != null) {
    if (!isIndex(index)) return null;
    target.index = index;
  }
  if (params != null) {
    if (typeof params !== "string" || !PARAMS_RE.test(params)) return null;
    target.params = params;
  }
  if (setVideoId != null) {
    if (!isVideoId(setVideoId)) return null;
    target.setVideoId = setVideoId;
  }
  if (start != null) {
    if (!isFiniteNumber(start) || start < 0 || start > 86400) return null;
    target.start = start;
  }
  if (list != null) {
    if (list !== true || !target.playlistId || target.videoId) return null;
    target.list = true;
  }
  return target.videoId || target.playlistId ? target : null;
}

/** Reduces a YTM play endpoint to a PlayTarget; null for endpoints the host would not run. */
export function toPlayTarget(endpoint: unknown): PlayTarget | null {
  if (!isRecord(endpoint)) return null;
  const watch = endpoint.watchEndpoint;
  if (isRecord(watch)) {
    return parsePlayTarget({
      videoId: watch.videoId,
      playlistId: watch.playlistId,
      index: watch.index,
      params: watch.params,
      setVideoId: watch.playlistSetVideoId,
      start: watch.startTimeSeconds
    });
  }
  const list = endpoint.watchPlaylistEndpoint;
  if (isRecord(list)) return parsePlayTarget({ playlistId: list.playlistId, params: list.params, list: true });
  return null;
}

export function fromPlayTarget(target: PlayTarget): Record<string, unknown> {
  if (target.list) return { watchPlaylistEndpoint: { playlistId: target.playlistId, ...(target.params ? { params: target.params } : {}) } };
  const watch: Record<string, unknown> = {};
  if (target.videoId) watch.videoId = target.videoId;
  if (target.playlistId) watch.playlistId = target.playlistId;
  if (target.index != null) watch.index = target.index;
  if (target.params) watch.params = target.params;
  if (target.setVideoId) watch.playlistSetVideoId = target.setVideoId;
  if (target.start != null) watch.startTimeSeconds = target.start;
  return { watchEndpoint: watch };
}

/** Messages the guest may send over the DataChannel. */
export function parseGuestMessage(raw: unknown, durationSeconds: number): GuestMessage | null {
  const value = parseJson(raw);
  if (!isRecord(value)) return null;

  if (value.t === "hello") {
    if (typeof value.secret !== "string" || value.secret.length < 1 || value.secret.length > 256) return null;
    if (typeof value.name !== "string") return null;
    return { t: "hello", secret: value.secret, name: value.name };
  }

  if (value.t === "cmd") {
    const cmd = value.cmd;
    if (cmd === "playPause" || cmd === "next" || cmd === "previous" || cmd === "clear" || cmd === "shuffle") {
      return { t: "cmd", cmd };
    }
    if (cmd === "playIndex" || cmd === "remove") {
      if (!isIndex(value.index) || !isVideoId(value.videoId)) return null;
      return { t: "cmd", cmd, index: value.index, videoId: value.videoId };
    }
    if (cmd === "move") {
      if (!isIndex(value.index) || !isIndex(value.to) || !isVideoId(value.videoId)) return null;
      return { t: "cmd", cmd, index: value.index, to: value.to, videoId: value.videoId };
    }
    if (cmd === "add") {
      const { videoId, playlistId, next } = value;
      if (videoId != null && !isVideoId(videoId)) return null;
      if (playlistId != null && !isPlaylistId(playlistId)) return null;
      if (videoId == null && playlistId == null) return null;
      if (typeof next !== "boolean") return null;
      const add: GuestCommand = { t: "cmd", cmd, next };
      if (isVideoId(videoId)) add.videoId = videoId;
      if (isPlaylistId(playlistId)) add.playlistId = playlistId;
      return add;
    }
    if (cmd === "play") {
      const target = parsePlayTarget(value.target);
      return target ? { t: "cmd", cmd, target } : null;
    }
    if (cmd === "trueShuffle") {
      const ids = value.videoIds;
      if (!Array.isArray(ids) || ids.length < 1 || ids.length > MAX_SHUFFLE_IDS || !ids.every(isVideoId)) return null;
      return { t: "cmd", cmd, videoIds: ids as string[] };
    }
    if (value.cmd === "seek") {
      if (!isFiniteNumber(value.to)) return null;
      if (!isFiniteNumber(durationSeconds) || durationSeconds <= 0) return null;
      if (value.to < 0 || value.to > durationSeconds) return null;
      return { t: "cmd", cmd: "seek", to: value.to };
    }
  }

  if (value.t === "ping") {
    if (!isFiniteNumber(value.t0)) return null;
    return { t: "ping", t0: value.t0 };
  }

  return null;
}

/** Messages the host may send over the DataChannel. */
export function parseHostMessage(raw: unknown): HostMessage | null {
  const value = parseJson(raw);
  if (!isRecord(value)) return null;

  if (value.t === "welcome") {
    if (typeof value.name !== "string") return null;
    return { t: "welcome", name: value.name };
  }

  if (value.t === "bye") {
    if (value.reason === undefined) return { t: "bye" };
    if (value.reason === "kicked" || value.reason === "full") return { t: "bye", reason: value.reason };
    return null;
  }

  if (value.t === "peers") {
    const names = value.names;
    if (!Array.isArray(names) || names.length < 1 || names.length > MAX_PARTICIPANTS) return null;
    if (!names.every(name => typeof name === "string" && name.length <= MAX_NAME_LENGTH)) return null;
    return { t: "peers", names: names as string[] };
  }

  if (value.t === "queue") {
    const { offset, index, count, items } = value;
    if (!isIndex(offset) || !isIndex(index) || !isIndex(count)) return null;
    if (!Array.isArray(items) || items.length > QUEUE_WINDOW + 1) return null;
    const parsed: QueueItem[] = [];
    for (const item of items) {
      if (!isRecord(item) || !isVideoId(item.videoId)) return null;
      if (!isText(item.title) || !isText(item.author) || !isText(item.duration)) return null;
      if (item.thumb !== "" && !isThumbUrl(item.thumb)) return null;
      parsed.push({ videoId: item.videoId, title: item.title, author: item.author, duration: item.duration, thumb: item.thumb as string });
    }
    return { t: "queue", offset, index, count, items: parsed };
  }

  if (value.t === "pong") {
    if (!isFiniteNumber(value.t0) || !isFiniteNumber(value.at) || value.at <= 0) return null;
    return { t: "pong", t0: value.t0, at: value.at };
  }

  if (value.t === "state") {
    if (typeof value.videoId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(value.videoId)) return null;
    if (typeof value.playlistId !== "string" || value.playlistId.length > 256) return null;
    if (typeof value.playing !== "boolean") return null;
    if (!isFiniteNumber(value.progress) || value.progress < 0) return null;
    if (!isFiniteNumber(value.at) || value.at <= 0) return null;
    return {
      t: "state",
      videoId: value.videoId,
      playlistId: value.playlistId,
      playing: value.playing,
      progress: value.progress,
      at: value.at
    };
  }

  return null;
}

/** Display name: trimmed, fallback when empty, at most 40 characters. */
export function truncateName(name: unknown, fallback: string): string {
  const text = typeof name === "string" ? name.trim() : "";
  return [...(text || fallback)].slice(0, MAX_NAME_LENGTH).join("");
}

/** The host admits a guest only while host + guests stay within MAX_PARTICIPANTS. */
export const canAcceptGuest = (connectedGuests: number): boolean => connectedGuests < MAX_PARTICIPANTS - 1;

// <roomId>.<secret>.<fingerprint>: the fingerprint is the host's DTLS certificate (sha-256, base64url),
// so a guest only accepts the host that created the link, not anyone who took over its room
const VIBE_CODE_RE = /^[A-Za-z0-9_-]{1,64}\.[A-Za-z0-9_-]{1,128}\.[A-Za-z0-9_-]{43}$/;

export function isValidVibeCode(code: string): boolean {
  return VIBE_CODE_RE.test(code);
}

/** Splits a code that passed isValidVibeCode. */
export function splitVibeCode(code: string): { roomId: string; secret: string; fingerprint: string } {
  const [roomId = "", secret = "", fingerprint = ""] = code.split(".");
  return { roomId, secret, fingerprint };
}

export function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const value of bytes) binary += String.fromCharCode(value);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** "AB:CD:…" (a sha-256 fingerprint as WebRTC writes it) as the 43-character link form. */
export function fingerprintToken(hex: string): string | null {
  const pairs = hex.trim().split(":");
  if (pairs.length !== 32 || !pairs.every(pair => /^[0-9A-Fa-f]{2}$/.test(pair))) return null;
  return toBase64Url(Uint8Array.from(pairs, pair => parseInt(pair, 16)));
}

/** The sha-256 fingerprint an SDP announces, or null when it has none, another kind, or several different ones. */
export function sdpFingerprintToken(sdp: string): string | null {
  const lines = sdp.split(/\r?\n/).filter(line => line.startsWith("a=fingerprint:"));
  if (!lines.length) return null;
  let token: string | null = null;
  for (const line of lines) {
    const match = /^a=fingerprint:sha-256 (\S+)\s*$/i.exec(line);
    const next = match ? fingerprintToken(match[1]) : null;
    if (!next || (token !== null && token !== next)) return null;
    token = next;
  }
  return token;
}

export function buildInviteLink(code: string): string {
  return `${VIBE_INVITE_BASE}${code}`;
}

/**
 * Accepts the shared https link, the youtubify:// deep link and the bare `<roomId>.<secret>.<fingerprint>` code.
 */
export function parseVibeCode(input: string): string | null {
  const raw = input.trim();
  if (!raw) return null;

  if (raw.toLowerCase().startsWith("youtubify://")) {
    const rest = raw.slice("youtubify://".length);
    const slash = rest.indexOf("/");
    if (slash < 0 || rest.slice(0, slash).toLowerCase() !== "vibe") return null;
    let code = rest.slice(slash + 1).replace(/\/+$/, "");
    try {
      code = decodeURIComponent(code);
    } catch {
      return null;
    }
    return isValidVibeCode(code) ? code : null;
  }

  if (raw.includes("://")) {
    try {
      const url = new URL(raw);
      if (url.protocol !== "https:") return null;
      if (url.hostname.toLowerCase() !== "youtubify.dev") return null;
      if (url.pathname !== "/vibe" && url.pathname !== "/vibe/") return null;
      let code = url.hash.startsWith("#") ? url.hash.slice(1) : "";
      try {
        code = decodeURIComponent(code);
      } catch {
        return null;
      }
      return isValidVibeCode(code) ? code : null;
    } catch {
      return null;
    }
  }

  return isValidVibeCode(raw) ? raw : null;
}

/** Host position at `now` (host clock), taking play/pause into account. */
export function expectedHostProgress(state: Pick<StateMessage, "progress" | "at" | "playing">, now: number): number {
  if (!state.playing) return Math.max(0, state.progress);
  const elapsed = Number.isFinite(now) && Number.isFinite(state.at) ? Math.max(0, now - state.at) / 1000 : 0;
  return Math.max(0, state.progress + elapsed);
}

export interface GuestLocalState {
  videoId: string | null;
  playing: boolean;
  progress: number;
  adPlaying: boolean;
}

export type GuestAction =
  | { type: "navigate"; videoId: string; playlistId: string; target: number; playing: boolean }
  | { type: "seek"; to: number }
  | { type: "setPlaying"; playing: boolean };

/**
 * One clock sample from a ping sent at local `t0`, answered with host time `hostAt`, received at
 * local `t1`. offset = host clock - local clock, assuming the pong took half the round trip.
 */
export function clockSample(t0: number, hostAt: number, t1: number): { offset: number; rtt: number } | null {
  const rtt = t1 - t0;
  if (!Number.isFinite(rtt) || rtt < 0 || rtt > 10000) return null;
  return { offset: hostAt - (t0 + rtt / 2), rtt };
}

/** What the guest should do to follow a host state message. */
export function decideGuestActions(state: StateMessage, local: GuestLocalState, now: number): GuestAction[] {
  // The guest's own ad must finish first; the next heartbeat catches up afterwards
  if (local.adPlaying) return [];

  const target = expectedHostProgress(state, now);

  if (local.videoId !== state.videoId) {
    return [
      {
        type: "navigate",
        videoId: state.videoId,
        playlistId: state.playlistId,
        target,
        playing: state.playing
      }
    ];
  }

  const actions: GuestAction[] = [];
  if (Math.abs(target - local.progress) > DRIFT_THRESHOLD_SECONDS) {
    actions.push({ type: "seek", to: target });
  }
  if (local.playing !== state.playing) {
    actions.push({ type: "setPlaying", playing: state.playing });
  }
  return actions;
}

/** Host broadcast rule: song/play change, position jump > 2 s, or the 5 s heartbeat. */
export function shouldBroadcastState(previous: StateMessage | null, next: Omit<StateMessage, "t">, heartbeatMs = HEARTBEAT_MS): boolean {
  if (!previous) return true;
  if (previous.videoId !== next.videoId || previous.playlistId !== next.playlistId) return true;
  if (previous.playing !== next.playing) return true;
  if (next.at - previous.at >= heartbeatMs) return true;
  const expected = expectedHostProgress(previous, next.at);
  return Math.abs(next.progress - expected) > DRIFT_THRESHOLD_SECONDS;
}
