// Vibe: listen together over WebRTC. The host's player is the source of truth; the guest follows
// and sends control commands to the host (see plan/vibe.md).

import { computed, reactive, watch } from "vue";
import { addToQueue, command, play, setVibeGuestSink, trueShuffle } from "../ytm/client";
import {
  adPlaying,
  applyRemoteSeek,
  clearUpNext,
  duration,
  isPlaying,
  moveQueueItem,
  next,
  playlistId,
  playQueueIndex,
  previous,
  progress,
  queueIndex,
  queueItemCount,
  queueItems,
  remoteQueue,
  removeQueueItem,
  shuffle,
  togglePlay,
  track
} from "./player";
import { trueShuffleCurrent } from "./trueShuffle";
import { session } from "./session";
import { toast } from "./toast";
import {
  VIBE_SIGNAL_URL,
  type ByeMessage,
  type GuestCommand,
  type GuestMessage,
  type HelloMessage,
  type HostMessage,
  type PeersMessage,
  type QueueMessage,
  type StateMessage,
  type VibeRole,
  type WelcomeMessage,
  buildInviteLink,
  canAcceptGuest,
  clockSample,
  decideGuestActions,
  expectedHostProgress,
  fingerprintToken,
  fromPlayTarget,
  isThumbUrl,
  isValidVibeCode,
  MAX_PARTICIPANTS,
  QUEUE_WINDOW,
  parseGuestMessage,
  parseHostMessage,
  parseVibeCode,
  sdpFingerprintToken,
  shouldBroadcastState,
  splitVibeCode,
  toBase64Url,
  truncateName
} from "./vibeProtocol";

export type VibePhase = "idle" | "waiting" | "connecting" | "connected";

export interface VibeGuest {
  id: string;
  name: string;
}

export interface VibeUiState {
  role: VibeRole | null;
  phase: VibePhase;
  code: string;
  error: string;
  notice: string;
  /** Code from a deep link, waiting for the user to confirm the join in the dialog. */
  invite: string;
  /** Host only: the signaling room was closed, so no new guests can join the current link. */
  linkLocked: boolean;
  /** Display names of all participants, including the host (host: computed, guest: from `peers`). */
  participants: string[];
  /** Host only: connected guests, for the participant list and its remove buttons. */
  guests: VibeGuest[];
}

export const vibe = reactive<VibeUiState>({
  role: null,
  phase: "idle",
  code: "",
  error: "",
  notice: "",
  invite: "",
  linkLocked: false,
  participants: [],
  guests: []
});

export const vibeActive = computed(() => vibe.role !== null);
export const vibeInviteLink = computed(() => (vibe.code ? buildInviteLink(vibe.code) : ""));
/** Display names of the other participants (everyone except this client), for the player bar title. */
export const vibeOtherNames = computed<string[]>(() => {
  if (vibe.role === "host") return vibe.guests.map(guest => guest.name);
  if (vibe.role === "guest") {
    const own = truncateName(myName("guest"), "Gast");
    let skipped = false;
    return vibe.participants.filter(name => {
      if (!skipped && name === own) {
        skipped = true;
        return false;
      }
      return true;
    });
  }
  return [];
});

type SignalMessage =
  | { type: "join" }
  | { type: "offer"; sdp: RTCSessionDescriptionInit; gen: number }
  | { type: "answer"; sdp: RTCSessionDescriptionInit; gen: number }
  | { type: "ice"; candidate: RTCIceCandidateInit; gen: number };

interface PendingIce {
  gen: number;
  candidate: RTCIceCandidateInit;
}

interface Peer {
  id: string;
  pc: RTCPeerConnection | null;
  dc: RTCDataChannel | null;
  name: string;
  connected: boolean;
  pendingIce: PendingIce[];
  gen: number;
  connectTimer: ReturnType<typeof setTimeout> | null;
  commandWindowStart: number;
  commandsInWindow: number;
}

const HOST_TICK_MS = 500;
const CONNECT_TIMEOUT_MS = 25000;
const SONG_LOAD_TIMEOUT_MS = 10000;
const REMOTE_SETTLE_MS = 1200;
const PING_MS = 30000;
const MAX_GUEST_COMMANDS_PER_SECOND = 10;
const STUN_SERVER: RTCIceServer = { urls: "stun:stun.l.google.com:19302" };
const PEER_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

let started = false;
let ws: WebSocket | null = null;
let vibeSecret = "";

// Host: one DTLS certificate for all guests; its fingerprint is part of the invite link.
// Guest: the fingerprint from the link, which the host's offer must carry.
let hostCertificate: RTCCertificate | null = null;
let hostFingerprint = "";
let hostStartAttempt = 0;
let expectedFingerprint = "";

// Host only: one WebRTC peer per connected guest, keyed by the relay's id for that guest.
const peers = new Map<string, Peer>();
// Guest only: the single peer connection to the host.
let guestPeer: Peer | null = null;
let knownHostId = "";

// TURN credentials (time-limited) come from the signaling relay; none are built into the app
let turnServer: RTCIceServer | null = null;

let hostTimer: ReturnType<typeof setInterval> | null = null;
let lastHostState: StateMessage | null = null;
let lastQueueJson = "";

let pendingRemote: StateMessage | null = null;
let pendingRemoteTimer: ReturnType<typeof setTimeout> | null = null;

// Guest only: host clock minus local clock, from the ping with the shortest round trip
let clockOffset = 0;
let bestRtt = Infinity;
let pingTimer: ReturnType<typeof setInterval> | null = null;

let lastRemoteSeekAt = 0;
let lastRemoteSeekTo = 0;
let lastRemoteToggleAt = 0;

function randomToken(bytes: number): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(bytes)));
}

function myName(role: VibeRole): string {
  const name = session.value?.name?.trim();
  return name || (role === "host" ? "Host" : "Gast");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function newPeer(id: string): Peer {
  return {
    id,
    pc: null,
    dc: null,
    name: "",
    connected: false,
    pendingIce: [],
    gen: 0,
    connectTimer: null,
    commandWindowStart: 0,
    commandsInWindow: 0
  };
}

function clearPeerConnectTimer(peer: Peer) {
  if (peer.connectTimer) clearTimeout(peer.connectTimer);
  peer.connectTimer = null;
}

function clearPendingRemoteTimer() {
  if (pendingRemoteTimer) clearTimeout(pendingRemoteTimer);
  pendingRemoteTimer = null;
}

function startPeerConnectTimer(peer: Peer) {
  clearPeerConnectTimer(peer);
  peer.connectTimer = setTimeout(() => {
    peer.connectTimer = null;
    if (vibe.role === "host") {
      if (peers.get(peer.id) === peer && !peer.connected) dropHostPeer(peer);
    } else if (vibe.role === "guest" && guestPeer === peer && vibe.phase !== "connected") {
      endVibeWithMessage("Die Verbindung konnte nicht aufgebaut werden. Möglicherweise blockiert dein Netzwerk direkte Verbindungen (NAT).");
    }
  }, CONNECT_TIMEOUT_MS);
}

function closeSignaling() {
  const socket = ws;
  ws = null;
  if (!socket) return;
  socket.onopen = null;
  socket.onmessage = null;
  socket.onerror = null;
  socket.onclose = null;
  try {
    socket.close();
  } catch {
    // already closed
  }
}

function sendRelay(to: string | undefined, data: object) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify({ to, data }));
  } catch {
    // ignored: the close handler reports the failure
  }
}

function sendPeerSignal(peer: Peer, message: SignalMessage) {
  if (vibe.role === "host") {
    sendRelay(peer.id, message);
  } else if (vibe.role === "guest" && knownHostId) {
    // The relay always routes guests to the host, but keep the target explicit
    sendRelay(knownHostId, message);
  }
}

function peerSend(peer: Peer, message: object): boolean {
  if (!peer.dc || peer.dc.readyState !== "open") return false;
  try {
    peer.dc.send(JSON.stringify(message));
    return true;
  } catch {
    return false;
  }
}

function sendToPeer(message: object) {
  if (guestPeer) peerSend(guestPeer, message);
}

function closePeerConnection(peer: Peer, sendBye: boolean, byeReason?: ByeMessage["reason"]) {
  clearPeerConnectTimer(peer);
  peer.pendingIce = [];
  let byeSent = false;
  const channel = peer.dc;
  peer.dc = null;
  if (channel) {
    channel.onopen = null;
    channel.onmessage = null;
    channel.onclose = null;
    channel.onerror = null;
    if (sendBye && channel.readyState === "open") {
      const bye: ByeMessage = byeReason ? { t: "bye", reason: byeReason } : { t: "bye" };
      try {
        channel.send(JSON.stringify(bye));
        byeSent = true;
      } catch {
        // the connection is going away anyway
      }
    }
    try {
      channel.close();
    } catch {
      // already closed
    }
  }

  const connection = peer.pc;
  peer.pc = null;
  if (connection) {
    connection.onicecandidate = null;
    connection.onconnectionstatechange = null;
    connection.ondatachannel = null;
    const close = () => {
      try {
        connection.close();
      } catch {
        // already closed
      }
    };
    // Closing the connection at once drops the bye that is still in the send buffer
    if (byeSent) setTimeout(close, 300);
    else close();
  }
  peer.connected = false;
  peer.gen = 0;
}

function cleanupConnection(sendBye: boolean) {
  if (hostTimer) clearInterval(hostTimer);
  hostTimer = null;
  if (pingTimer) clearInterval(pingTimer);
  pingTimer = null;
  clearPendingRemoteTimer();
  lastHostState = null;
  lastQueueJson = "";
  remoteQueue.value = null;
  pendingRemote = null;
  turnServer = null;
  clockOffset = 0;
  bestRtt = Infinity;
  lastRemoteSeekAt = 0;
  lastRemoteSeekTo = 0;
  lastRemoteToggleAt = 0;
  vibeSecret = "";
  knownHostId = "";
  hostCertificate = null;
  hostFingerprint = "";
  expectedFingerprint = "";
  setVibeGuestSink(null);
  window.ytf?.setVibeRole?.(null);

  if (vibe.role === "host") {
    for (const peer of peers.values()) closePeerConnection(peer, sendBye);
    peers.clear();
  } else if (guestPeer) {
    closePeerConnection(guestPeer, sendBye);
    guestPeer = null;
  }
  closeSignaling();
}

function resetVibeState() {
  vibe.role = null;
  vibe.phase = "idle";
  vibe.code = "";
  vibe.notice = "";
  vibe.linkLocked = false;
  vibe.participants = [];
  vibe.guests = [];
}

function endVibeWithMessage(message: string, isError = true) {
  if (vibe.role === null && vibe.phase === "idle") return;
  cleanupConnection(false);
  resetVibeState();
  vibe.error = isError ? message : "";
  if (message) toast(message);
}

export function clearVibeError() {
  vibe.error = "";
}

export function leaveVibe() {
  if (vibe.role === null && vibe.phase === "idle") return;
  const wasHost = vibe.role === "host";
  cleanupConnection(true);
  resetVibeState();
  vibe.error = "";
  toast(wasHost ? "Vibe beendet" : "Vibe verlassen");
}

export async function startHostVibe() {
  if (vibe.role !== null) return;
  const attempt = ++hostStartAttempt;
  vibe.error = "";
  vibe.notice = "";
  vibe.role = "host";
  vibe.phase = "waiting";
  vibe.code = "";
  vibe.linkLocked = false;
  vibe.participants = [truncateName(myName("host"), "Host")];
  vibe.guests = [];
  window.ytf?.setVibeRole?.("host");

  let certificate: RTCCertificate | null = null;
  try {
    certificate = await RTCPeerConnection.generateCertificate({ name: "ECDSA", namedCurve: "P-256" } as EcKeyGenParams);
  } catch {
    // handled below
  }
  // Left (or left and started again) while the certificate was being made
  if (attempt !== hostStartAttempt || vibe.role !== "host") return;
  const fingerprint = certificate?.getFingerprints().find(item => item.algorithm?.toLowerCase() === "sha-256");
  const token = fingerprint?.value ? fingerprintToken(fingerprint.value) : null;
  if (!certificate || !token) {
    endVibeWithMessage("Der Vibe konnte nicht gestartet werden.");
    return;
  }
  hostCertificate = certificate;
  hostFingerprint = token;
  newVibeLink();
}

export function joinVibe(input: string): boolean {
  const code = parseVibeCode(input);
  if (!code) {
    vibe.error = "Ungültiger Einladungslink.";
    return false;
  }
  if (vibe.role !== null) {
    toast("Du bist bereits in einem Vibe.");
    return false;
  }

  vibe.error = "";
  vibe.notice = "";
  vibe.role = "guest";
  vibe.phase = "connecting";
  vibe.code = code;
  vibe.linkLocked = false;
  vibe.participants = [];
  vibe.guests = [];
  const { roomId, secret, fingerprint } = splitVibeCode(code);
  vibeSecret = secret;
  expectedFingerprint = fingerprint;
  window.ytf?.setVibeRole?.("guest");
  setVibeGuestSink(sendGuestCommand);
  openSignaling(roomId, "guest");
  return true;
}

// A deep link never joins on its own: any website can open youtubify://, and joining shares the
// account name and IP address with the host. The dialog asks first.
export function handleVibeInvite(code: string) {
  if (!isValidVibeCode(code)) {
    if (vibe.role === null) {
      vibe.error = "Ungültiger Einladungslink.";
      toast("Ungültiger Einladungslink.");
    }
    return;
  }
  if (vibe.role !== null) {
    toast("Du bist bereits in einem Vibe.");
    return;
  }
  vibe.invite = code;
}

export function lockVibeLink() {
  if (vibe.role !== "host" || vibe.linkLocked) return;
  closeSignaling();
  vibe.linkLocked = true;
  vibe.notice = "Der Einladungslink ist gesperrt. Bestehende Verbindungen bleiben aktiv.";
}

export function newVibeLink() {
  if (vibe.role !== "host" || !hostFingerprint) return;
  closeSignaling();
  const roomId = randomToken(12);
  vibeSecret = randomToken(16);
  vibe.code = `${roomId}.${vibeSecret}.${hostFingerprint}`;
  vibe.linkLocked = false;
  vibe.notice = "";
  openSignaling(roomId, "host");
}

export function kickGuest(id: string) {
  if (vibe.role !== "host") return;
  const peer = peers.get(id);
  if (!peer) return;
  const name = truncateName(peer.name, "Gast");
  peers.delete(id);
  closePeerConnection(peer, true, "kicked");
  updateHostParticipants();
  broadcastPeers();
  // The guest still has the invite link, so a new link is needed before anyone else joins
  newVibeLink();
  vibe.notice = "Link wurde erneuert – teile den neuen Einladungslink.";
  toast(`${name} wurde aus dem Vibe entfernt.`);
}

function openSignaling(roomId: string, role: VibeRole) {
  closeSignaling();
  let socket: WebSocket;
  try {
    socket = new WebSocket(`${VIBE_SIGNAL_URL}/${encodeURIComponent(roomId)}?role=${role}`);
  } catch {
    endVibeWithMessage("Der Vibe-Server ist nicht erreichbar.");
    return;
  }
  ws = socket;

  socket.onopen = () => {
    // The relay announces itself with `hello`; guests send `join` once they know the host's id
  };
  socket.onmessage = event => {
    if (ws !== socket || typeof event.data !== "string") return;
    onRelayRaw(event.data);
  };
  socket.onerror = () => {
    // onclose follows and reports the failure
  };
  socket.onclose = event => {
    if (ws !== socket) return;
    ws = null;
    handleRelayClose(event);
  };
}

function handleRelayClose(event: CloseEvent) {
  if (vibe.role === "guest") {
    if (vibe.phase === "connected") return;
    if (event.code === 1008) {
      endVibeWithMessage("Der Vibe ist voll oder nicht mehr verfügbar.");
    } else if (event.code === 1000 && event.reason === "waiting expired") {
      endVibeWithMessage("Der Einladungslink ist abgelaufen. Der Host ist nicht erreichbar.");
    } else if (event.code === 1000 && event.reason === "host left") {
      endVibeWithMessage("Der Host hat den Vibe beendet.", false);
    } else {
      endVibeWithMessage("Der Vibe-Server ist nicht erreichbar. Prüfe deine Internetverbindung.");
    }
    return;
  }

  if (vibe.role !== "host" || vibe.linkLocked) return;
  if (vibe.phase === "waiting") {
    if (event.code === 1008 && event.reason === "host taken") {
      endVibeWithMessage("Dieser Vibe-Link ist bereits in Benutzung.");
    } else {
      endVibeWithMessage("Der Einladungslink ist abgelaufen. Starte einen neuen Vibe.");
    }
  } else {
    // Existing DataChannels do not need the relay; only new guests do
    vibe.linkLocked = true;
    vibe.notice = "Der Einladungslink ist nicht mehr aktiv. Erstelle einen neuen Link, um weitere Gäste einzuladen.";
  }
}

function parseSessionDescription(value: unknown): RTCSessionDescriptionInit | null {
  if (!isRecord(value)) return null;
  if (value.type !== "offer" && value.type !== "answer") return null;
  if (typeof value.sdp !== "string") return null;
  return { type: value.type, sdp: value.sdp };
}

function parseIceCandidate(value: unknown): RTCIceCandidateInit | null {
  if (!isRecord(value) || typeof value.candidate !== "string") return null;
  const candidate: RTCIceCandidateInit = { candidate: value.candidate };
  const sdpMid = value.sdpMid;
  if (typeof sdpMid === "string") candidate.sdpMid = sdpMid;
  if (typeof value.sdpMLineIndex === "number") candidate.sdpMLineIndex = value.sdpMLineIndex;
  if (typeof value.usernameFragment === "string") candidate.usernameFragment = value.usernameFragment;
  return candidate;
}

function parseTurnServer(value: Record<string, unknown>): RTCIceServer | null {
  const { urls, username, credential } = value;
  if (!Array.isArray(urls) || urls.length < 1 || urls.length > 4) return null;
  if (!urls.every(url => typeof url === "string" && /^turns?:[^\s]{1,200}$/.test(url))) return null;
  if (typeof username !== "string" || username.length > 256 || typeof credential !== "string" || credential.length > 256) return null;
  return { urls: urls as string[], username, credential };
}

function parseGen(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 1000000 ? value : null;
}

function localDescription(connection: RTCPeerConnection): RTCSessionDescriptionInit | null {
  const description = connection.localDescription;
  return description ? description.toJSON() : null;
}

function onRelayRaw(raw: string) {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return;
  }
  if (!isRecord(value)) return;

  // Messages from the relay have a top-level `relay` field. Everything from another client is
  // wrapped as `{ from, data }`, so a peer can never forge a relay message.
  if (typeof value.relay === "string") {
    onRelayMessage(value);
    return;
  }
  if (typeof value.from === "string" && "data" in value) onPeerSignal(value.from, value.data);
}

function onRelayMessage(value: Record<string, unknown>) {
  const type = value.relay;

  if (type === "turn") {
    const parsed = parseTurnServer(value);
    if (parsed) turnServer = parsed;
    return;
  }
  if (type === "hello") return;

  if (vibe.role === "host") {
    if (typeof value.id !== "string" || !PEER_ID_RE.test(value.id)) return;
    if (type === "peer-joined") handleHostPeerJoined(value.id);
    else if (type === "peer-left") handleHostPeerLeft(value.id);
    return;
  }

  if (vibe.role === "guest") {
    if (type === "host" && typeof value.id === "string" && PEER_ID_RE.test(value.id)) {
      handleGuestHost(value.id);
      return;
    }
    if (type === "host-left" && vibe.phase !== "connected") {
      // While connected, a host may close the relay just to lock the invite link; the existing
      // DataChannel keeps working, so only the closed DataChannel ends the Vibe then.
      endVibeWithMessage("Der Host hat den Vibe beendet.", false);
    }
  }
}

function onPeerSignal(from: string, data: unknown) {
  if (!isRecord(data) || typeof data.type !== "string") return;

  if (vibe.role === "guest") {
    if (!knownHostId || from !== knownHostId) return;
    if (!guestPeer) return;
    handleGuestSignal(guestPeer, data);
    return;
  }

  if (vibe.role === "host") {
    if (data.type === "join") {
      handleHostPeerJoined(from);
      return;
    }
    const peer = peers.get(from);
    if (!peer) return;
    handleHostSignal(peer, data);
  }
}

function handleGuestHost(id: string) {
  if (vibe.role !== "guest") return;
  if (knownHostId === id && guestPeer) return;
  knownHostId = id;
  if (guestPeer) closePeerConnection(guestPeer, false);
  guestPeer = newPeer(id);
  startPeerConnectTimer(guestPeer);
  sendRelay(id, { type: "join" });
}

function handleHostPeerJoined(id: string) {
  if (vibe.role !== "host" || !PEER_ID_RE.test(id) || peers.has(id)) return;
  const peer = newPeer(id);
  peers.set(id, peer);
  startHostOffer(peer);
}

function handleHostPeerLeft(id: string) {
  const peer = peers.get(id);
  if (!peer) return;
  // Guests close their relay connection once the DataChannel is up; for a connected guest the
  // DataChannel itself tells us when they really leave.
  if (peer.connected) return;
  dropHostPeer(peer);
}

function handleHostSignal(peer: Peer, value: Record<string, unknown>) {
  if (value.type === "answer") {
    const sdp = parseSessionDescription(value.sdp);
    const gen = parseGen(value.gen);
    if (!sdp || gen === null || gen !== peer.gen) return;
    const connection = peer.pc;
    if (!connection || connection.signalingState !== "have-local-offer") return;
    connection
      .setRemoteDescription(sdp)
      .then(() => flushPendingIce(peer))
      .catch(() => {
        if (peer.pc === connection && peers.get(peer.id) === peer) dropHostPeer(peer);
      });
    return;
  }

  if (value.type === "ice") {
    const candidate = parseIceCandidate(value.candidate);
    const gen = parseGen(value.gen);
    if (!candidate || gen === null || gen !== peer.gen) return;
    if (peer.pc?.remoteDescription) {
      peer.pc.addIceCandidate(candidate).catch(() => {});
    } else {
      peer.pendingIce.push({ gen, candidate });
    }
  }
}

function handleGuestSignal(peer: Peer, value: Record<string, unknown>) {
  if (value.type === "offer") {
    const sdp = parseSessionDescription(value.sdp);
    const gen = parseGen(value.gen);
    if (!sdp || gen === null || gen < peer.gen || vibe.phase === "connected") return;
    if (gen === peer.gen && peer.pc) return;
    // Anyone who knows the link can sit in its relay room as "host"; only the real host has this certificate
    if (sdpFingerprintToken(sdp.sdp ?? "") !== expectedFingerprint) {
      endVibeWithMessage("Der Host konnte nicht bestätigt werden. Bitte den Host um einen neuen Einladungslink.");
      return;
    }
    if (peer.pc) closePeerConnection(peer, false);
    peer.gen = gen;
    startGuestAnswer(peer, sdp);
    return;
  }

  if (value.type === "ice") {
    const candidate = parseIceCandidate(value.candidate);
    const gen = parseGen(value.gen);
    if (!candidate || gen === null || gen < peer.gen) return;
    if (peer.pc?.remoteDescription && gen === peer.gen) {
      peer.pc.addIceCandidate(candidate).catch(() => {});
    } else {
      peer.pendingIce.push({ gen, candidate });
    }
  }
}

function newPeerConnection(peer: Peer): RTCPeerConnection {
  const connection = new RTCPeerConnection({
    iceServers: turnServer ? [STUN_SERVER, turnServer] : [STUN_SERVER],
    certificates: vibe.role === "host" && hostCertificate ? [hostCertificate] : undefined
  });
  const gen = peer.gen;
  connection.onicecandidate = event => {
    if (peer.pc === connection && event.candidate) {
      sendPeerSignal(peer, { type: "ice", candidate: event.candidate.toJSON(), gen });
    }
  };
  connection.onconnectionstatechange = () => {
    if (peer.pc !== connection) return;
    if (connection.connectionState !== "failed") return;
    if (vibe.role === "host") {
      if (peers.get(peer.id) === peer) dropHostPeer(peer);
    } else if (vibe.role === "guest") {
      endVibeWithMessage("Die Vibe-Verbindung ist fehlgeschlagen. Möglicherweise blockiert dein Netzwerk direkte Verbindungen (NAT).");
    }
  };
  return connection;
}

function flushPendingIce(peer: Peer) {
  const connection = peer.pc;
  if (!connection) return;
  const pending = peer.pendingIce;
  peer.pendingIce = [];
  for (const item of pending) {
    if (item.gen !== peer.gen) continue;
    connection.addIceCandidate(item.candidate).catch(() => {});
  }
}

function startHostOffer(peer: Peer) {
  if (vibe.role !== "host" || peer.pc) return;
  peer.gen += 1;
  const connection = newPeerConnection(peer);
  peer.pc = connection;
  const channel = connection.createDataChannel("vibe", { ordered: true });
  setupPeerDataChannel(peer, channel);
  startPeerConnectTimer(peer);
  connection
    .createOffer()
    .then(offer => connection.setLocalDescription(offer))
    .then(() => {
      const sdp = localDescription(connection);
      if (!sdp) throw new Error("missing local description");
      if (peer.pc === connection) sendPeerSignal(peer, { type: "offer", sdp, gen: peer.gen });
    })
    .catch(() => {
      if (peer.pc === connection && peers.get(peer.id) === peer) dropHostPeer(peer);
    });
}

function startGuestAnswer(peer: Peer, offer: RTCSessionDescriptionInit) {
  if (vibe.role !== "guest") return;
  const connection = newPeerConnection(peer);
  peer.pc = connection;
  connection.ondatachannel = event => setupPeerDataChannel(peer, event.channel);
  connection
    .setRemoteDescription(offer)
    .then(() => flushPendingIce(peer))
    .then(() => connection.createAnswer())
    .then(answer => connection.setLocalDescription(answer))
    .then(() => {
      const sdp = localDescription(connection);
      if (!sdp) throw new Error("missing local description");
      if (peer.pc === connection) sendPeerSignal(peer, { type: "answer", sdp, gen: peer.gen });
    })
    .catch(() => {
      if (peer.pc !== connection) return;
      if (vibe.role === "guest") endVibeWithMessage("Die Verbindung konnte nicht aufgebaut werden.");
      else if (peers.get(peer.id) === peer) dropHostPeer(peer);
    });
}

function setupPeerDataChannel(peer: Peer, channel: RTCDataChannel) {
  peer.dc = channel;
  channel.onopen = () => {
    if (peer.dc !== channel) return;
    if (vibe.role === "guest") {
      const hello: HelloMessage = { t: "hello", secret: vibeSecret, name: myName("guest") };
      try {
        channel.send(JSON.stringify(hello));
      } catch {
        endVibeWithMessage("Die Verbindung konnte nicht aufgebaut werden.");
      }
    }
  };
  channel.onmessage = event => {
    if (peer.dc !== channel || typeof event.data !== "string") return;
    if (vibe.role === "host") onHostChannelMessage(peer, event.data);
    else if (vibe.role === "guest") onGuestChannelMessage(event.data);
  };
  channel.onclose = () => {
    if (peer.dc !== channel) return;
    if (vibe.role === "host") {
      if (peers.get(peer.id) === peer) dropHostPeer(peer);
    } else if (vibe.role === "guest") {
      endVibeWithMessage("Die Vibe-Verbindung wurde unterbrochen.");
    }
  };
  channel.onerror = () => {
    // onclose follows
  };
}

function dropHostPeer(peer: Peer, toastMessage?: string) {
  if (peers.get(peer.id) !== peer) return;
  const wasConnected = peer.connected;
  const name = truncateName(peer.name, "Gast");
  peers.delete(peer.id);
  closePeerConnection(peer, false);
  if (toastMessage) toast(toastMessage);
  else if (wasConnected) toast(`${name} hat den Vibe verlassen.`);
  updateHostParticipants();
  broadcastPeers();
}

function updateHostParticipants() {
  if (vibe.role !== "host") return;
  const connected = [...peers.values()].filter(peer => peer.connected);
  vibe.participants = [truncateName(myName("host"), "Host"), ...connected.map(peer => truncateName(peer.name, "Gast"))].slice(0, MAX_PARTICIPANTS);
  vibe.guests = connected.map(peer => ({ id: peer.id, name: truncateName(peer.name, "Gast") }));
  if (vibe.phase !== "idle") vibe.phase = connected.length ? "connected" : "waiting";
}

function broadcastPeers() {
  if (vibe.role !== "host") return;
  const message: PeersMessage = { t: "peers", names: vibe.participants.slice(0, MAX_PARTICIPANTS) };
  for (const peer of peers.values()) {
    if (peer.connected) peerSend(peer, message);
  }
}

function onHostChannelMessage(peer: Peer, raw: string) {
  if (peers.get(peer.id) !== peer) return;
  const message = parseGuestMessage(raw, duration.value);
  if (!message) return;
  if (message.t === "hello") {
    onPeerHello(peer, message);
    return;
  }
  if (!peer.connected) return;

  if (message.t === "ping") {
    peerSend(peer, { t: "pong", t0: message.t0, at: Date.now() });
    return;
  }

  const now = Date.now();
  if (now - peer.commandWindowStart >= 1000) {
    peer.commandWindowStart = now;
    peer.commandsInWindow = 0;
  }
  if (++peer.commandsInWindow > MAX_GUEST_COMMANDS_PER_SECOND) return;
  applyGuestCommand(message, peer);
}

function onPeerHello(peer: Peer, message: HelloMessage) {
  if (vibe.role !== "host" || peer.connected) return;
  if (message.secret !== vibeSecret) {
    dropHostPeer(peer);
    return;
  }
  // The relay limits guests in the room, but connected guests leave the room, so the cap is here
  const connectedGuests = [...peers.values()].filter(other => other.connected).length;
  if (!canAcceptGuest(connectedGuests)) {
    peers.delete(peer.id);
    closePeerConnection(peer, true, "full");
    toast(`${truncateName(message.name, "Gast")} konnte nicht beitreten: Der Vibe ist voll.`);
    return;
  }
  clearPeerConnectTimer(peer);
  peer.connected = true;
  peer.name = truncateName(message.name, "Gast");
  updateHostParticipants();

  const welcome: WelcomeMessage = { t: "welcome", name: myName("host") };
  if (!peerSend(peer, welcome)) {
    dropHostPeer(peer);
    return;
  }
  toast(`${peer.name} ist dem Vibe beigetreten`);
  if (!hostTimer) startHostSync();
  else sendHostSnapshotToPeer(peer);
  broadcastPeers();
}

function onGuestChannelMessage(raw: string) {
  const message = parseHostMessage(raw);
  if (!message) return;
  onHostMessage(message);
}

function onHostMessage(message: HostMessage) {
  if (message.t === "welcome") {
    if (vibe.phase === "connected") return;
    if (guestPeer) clearPeerConnectTimer(guestPeer);
    // Signaling is no longer needed for the guest's only connection
    closeSignaling();
    vibe.phase = "connected";
    vibe.participants = [truncateName(message.name, "Host")];
    vibe.notice = "";
    toast("Vibe beigetreten");
    sendPing();
    pingTimer = setInterval(sendPing, PING_MS);
    return;
  }
  if (message.t === "peers") {
    if (vibe.phase === "connected") vibe.participants = message.names.slice(0, MAX_PARTICIPANTS);
    return;
  }
  if (message.t === "queue") {
    if (vibe.phase === "connected") showHostQueue(message);
    return;
  }
  if (message.t === "pong") {
    const sample = clockSample(message.t0, message.at, Date.now());
    // Keep the most precise sample, but let a nearly as good newer one follow clock adjustments
    if (sample && sample.rtt <= bestRtt + 50) {
      clockOffset = sample.offset;
      bestRtt = Math.min(bestRtt, sample.rtt);
    }
    return;
  }
  if (message.t === "bye") {
    if (message.reason === "full") endVibeWithMessage("Der Vibe ist voll.");
    else endVibeWithMessage(message.reason === "kicked" ? "Du wurdest aus dem Vibe entfernt." : "Der Host hat den Vibe beendet.", false);
    return;
  }
  if (vibe.phase === "connected") handleHostState(message);
}

function sendPing() {
  if (vibe.role === "guest" && vibe.phase === "connected") sendToPeer({ t: "ping", t0: Date.now() });
}

/** Now on the host's clock. */
const hostNow = () => Date.now() + clockOffset;

// Queue edits name an index and the song the guest saw there; if the host's queue moved meanwhile,
// the edit is dropped rather than hitting another song
const queueSongAt = (index: number, videoId: string) => queueItems.value[index]?.videoId === videoId;

function applyGuestCommand(message: GuestMessage, sender: Peer) {
  if (message.t !== "cmd") return;
  const senderName = truncateName(sender.name, "Gast");
  const failed = () => toast(`${senderName}: Die Warteschlange konnte nicht geändert werden.`);
  switch (message.cmd) {
    case "playIndex":
      if (queueSongAt(message.index, message.videoId)) playQueueIndex(message.index);
      break;
    case "remove":
      if (queueSongAt(message.index, message.videoId)) removeQueueItem(message.index).catch(failed);
      break;
    case "move":
      if (queueSongAt(message.index, message.videoId)) moveQueueItem(message.index, message.to).catch(failed);
      break;
    case "clear":
      clearUpNext().catch(failed);
      break;
    case "add": {
      const target = message.videoId ? { videoId: message.videoId } : { playlistId: message.playlistId };
      addToQueue(target, message.next)
        .then(added => {
          if (added) toast(`${senderName} hat ${message.next ? "etwas als Nächstes eingereiht" : "etwas zur Warteschlange hinzugefügt"}`);
        })
        .catch(failed);
      break;
    }
    case "play":
      play(fromPlayTarget(message.target));
      break;
    case "shuffle":
      // Same as the host's own shuffle button: true shuffle, YTM's shuffle as the fallback
      trueShuffleCurrent()
        .then(count => {
          if (!count) shuffle();
        })
        .catch(() => shuffle());
      break;
    case "trueShuffle":
      trueShuffle(message.videoIds).catch(failed);
      break;
    case "playPause":
      togglePlay();
      break;
    case "next":
      next();
      break;
    case "previous":
      previous();
      break;
    case "seek":
      applyRemoteSeek(Math.min(Math.max(0, message.to), duration.value || message.to));
      break;
  }
}

function sendGuestCommand(message: GuestCommand) {
  if (vibe.role !== "guest") return;
  if (vibe.phase !== "connected") {
    toast("Der Vibe verbindet sich noch.");
    return;
  }
  if (message.cmd === "seek") {
    if (!Number.isFinite(message.to) || message.to < 0) return;
    if (!Number.isFinite(duration.value) || duration.value <= 0 || message.to > duration.value) return;
  }
  sendToPeer(message);
}

function hostSnapshot(): Omit<StateMessage, "t"> | null {
  const current = track.value;
  // During the host's own ad, track and progress do not describe the song
  if (!current || adPlaying.value) return null;
  return {
    videoId: current.id,
    playlistId: playlistId.value,
    playing: isPlaying.value,
    progress: progress.value,
    at: Date.now()
  };
}

/** The host's current song and the next QUEUE_WINDOW ones, for the guest's queue panel. */
function hostQueue(): QueueMessage | null {
  const index = queueIndex.value;
  if (index < 0) return null;
  const items = queueItems.value.slice(index, index + QUEUE_WINDOW + 1).map(item => {
    // The smallest thumbnail is enough for the queue list
    const thumb = item.thumbnails?.[0]?.url ?? "";
    return {
      videoId: item.videoId,
      title: (item.title ?? "").slice(0, 300),
      author: (item.author ?? "").slice(0, 300),
      duration: (item.duration ?? "").slice(0, 300),
      thumb: isThumbUrl(thumb) ? thumb : ""
    };
  });
  return { t: "queue", offset: index, index, count: queueItemCount.value, items };
}

function showHostQueue(message: QueueMessage) {
  remoteQueue.value = {
    offset: message.offset,
    index: message.index,
    count: message.count,
    items: message.items.map((item, n) => ({
      videoId: item.videoId,
      title: item.title,
      author: item.author,
      duration: item.duration,
      thumbnails: item.thumb ? [{ url: item.thumb, width: 60, height: 60 }] : [],
      selected: message.offset + n === message.index
    }))
  };
}

function sendHostSnapshotToPeer(peer: Peer) {
  if (!peer.connected) return;
  const snapshot = hostSnapshot();
  if (snapshot) peerSend(peer, { t: "state", ...snapshot });
  const queue = hostQueue();
  if (queue) peerSend(peer, queue);
}

function startHostSync() {
  if (hostTimer) return;
  lastHostState = null;
  lastQueueJson = "";
  const tick = () => {
    if (vibe.role !== "host") return;
    const targets = [...peers.values()].filter(peer => peer.connected && peer.dc?.readyState === "open");
    if (!targets.length) return;
    const queue = hostQueue();
    const queueJson = queue ? JSON.stringify(queue) : "";
    if (queue && queueJson !== lastQueueJson) {
      for (const peer of targets) peerSend(peer, queue);
      lastQueueJson = queueJson;
    }
    const snapshot = hostSnapshot();
    if (!snapshot) return;
    if (!shouldBroadcastState(lastHostState, snapshot)) return;
    const message: StateMessage = { t: "state", ...snapshot };
    for (const peer of targets) peerSend(peer, message);
    lastHostState = message;
  };
  tick();
  hostTimer = setInterval(tick, HOST_TICK_MS);
}

function guestNoteSongUnavailable(videoId: string) {
  clearPendingRemoteTimer();
  pendingRemoteTimer = setTimeout(() => {
    if (vibe.role === "guest" && vibe.phase === "connected" && pendingRemote?.videoId === videoId && track.value?.id !== videoId) {
      vibe.notice = "Dieser Song ist auf deinem Konto nicht verfügbar.";
      toast("Dieser Song ist auf deinem Konto nicht verfügbar.");
    }
  }, SONG_LOAD_TIMEOUT_MS);
}

function applyPendingRemote() {
  const pending = pendingRemote;
  if (!pending) return;
  pendingRemote = null;
  clearPendingRemoteTimer();

  const now = Date.now();
  const max = duration.value;
  let target = expectedHostProgress(pending, hostNow());
  if (Number.isFinite(max) && max > 0) target = Math.min(target, max);
  target = Math.max(0, target);

  applyRemoteSeek(target);
  lastRemoteSeekAt = now;
  lastRemoteSeekTo = target;

  if (isPlaying.value !== pending.playing) {
    command(pending.playing ? "play" : "pause");
    lastRemoteToggleAt = now;
  }
}

function handleHostState(message: StateMessage) {
  if (vibe.role !== "guest" || vibe.phase !== "connected") return;
  if (adPlaying.value) return;

  const now = Date.now();
  const localId = track.value?.id ?? null;

  if (localId !== message.videoId) {
    if (pendingRemote?.videoId === message.videoId) {
      pendingRemote = message;
      return;
    }
    pendingRemote = message;
    clearPendingRemoteTimer();
    guestNoteSongUnavailable(message.videoId);
    // Not play(): as a guest that would be sent back to the host
    command("navigate", { watchEndpoint: { videoId: message.videoId, playlistId: message.playlistId } });
    return;
  }

  if (pendingRemote) {
    if (pendingRemote.videoId === message.videoId) {
      pendingRemote = message;
      applyPendingRemote();
    } else {
      pendingRemote = null;
      clearPendingRemoteTimer();
    }
    return;
  }

  const actions = decideGuestActions(message, { videoId: localId, playing: isPlaying.value, progress: progress.value, adPlaying: adPlaying.value }, hostNow());
  for (const action of actions) {
    if (action.type === "seek") {
      if (now - lastRemoteSeekAt < REMOTE_SETTLE_MS && Math.abs(action.to - lastRemoteSeekTo) < 2) continue;
      const max = duration.value;
      const target = Math.max(0, Number.isFinite(max) && max > 0 ? Math.min(action.to, max) : action.to);
      applyRemoteSeek(target);
      lastRemoteSeekAt = now;
      lastRemoteSeekTo = target;
    } else if (action.type === "setPlaying") {
      if (now - lastRemoteToggleAt < REMOTE_SETTLE_MS) continue;
      command(action.playing ? "play" : "pause");
      lastRemoteToggleAt = now;
    }
  }
}

function onMainRemoteControl(commandName: string, value?: unknown) {
  if (vibe.role !== "guest" || vibe.phase !== "connected") return;
  switch (commandName) {
    case "playPause":
      sendGuestCommand({ t: "cmd", cmd: "playPause" });
      break;
    // The guest follows the host, so its own play state tells whether a toggle is needed
    case "play":
      if (!isPlaying.value) sendGuestCommand({ t: "cmd", cmd: "playPause" });
      break;
    case "pause":
      if (isPlaying.value) sendGuestCommand({ t: "cmd", cmd: "playPause" });
      break;
    case "next":
      sendGuestCommand({ t: "cmd", cmd: "next" });
      break;
    case "previous":
      sendGuestCommand({ t: "cmd", cmd: "previous" });
      break;
    case "seekTo":
      if (typeof value === "number" && Number.isFinite(value)) sendGuestCommand({ t: "cmd", cmd: "seek", to: value });
      break;
  }
}

/** Call once from the app shell: receives deep links, global media controls and sends bye on quit. */
export function startVibeSync() {
  if (started) return;
  started = true;
  window.ytf.onVibeInvite(handleVibeInvite);
  window.ytf.onVibeRemoteControl(onMainRemoteControl);
  watch(
    () => track.value?.id,
    id => {
      if (vibe.role === "guest" && vibe.phase === "connected" && pendingRemote && pendingRemote.videoId === id) {
        applyPendingRemote();
      }
    }
  );
  window.addEventListener("beforeunload", () => {
    if (vibe.role !== null) {
      cleanupConnection(true);
      resetVibeState();
    }
  });
}
