import { WebSocket, WebSocketServer } from "ws";
import { pathToFileURL } from "node:url";
import { createHmac, randomBytes } from "node:crypto";

const DEFAULT_PORT = 8787;
const DEFAULT_HOST = "127.0.0.1";
const HOST_ROOM_TTL_MS = 12 * 60 * 60 * 1000;
const WAITING_TTL_MS = 10 * 60 * 1000;
const MAX_GUESTS_PER_ROOM = 9;
const MAX_MESSAGE_BYTES = 16 * 1024;
const ROOM_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_ROOMS = 1000;
const MAX_CLIENTS_PER_IP = 10;
const MAX_MESSAGES_PER_GUEST = 200;
// The host runs one handshake per guest, so it gets a higher budget
const MAX_MESSAGES_PER_HOST = 2000;
// coturn checks the expiry on every refresh too, so this bounds how long one Vibe can use TURN
const TURN_TTL_SECONDS = 12 * 60 * 60;

/** Time-limited TURN credentials for coturn's `use-auth-secret` (TURN REST API). */
export function turnCredentials(secret, urls, ttlSeconds = TURN_TTL_SECONDS, now = Date.now()) {
  const username = `${Math.floor(now / 1000) + ttlSeconds}:vibe`;
  const credential = createHmac("sha1", secret).update(username).digest("base64");
  return { relay: "turn", urls, username, credential };
}

const isRecord = value => typeof value === "object" && value !== null && !Array.isArray(value);

// Behind Caddy the client address is the last X-Forwarded-For entry (Caddy replaces untrusted ones)
function clientIp(req) {
  const forwarded = req.headers["x-forwarded-for"];
  const last = typeof forwarded === "string" ? forwarded.split(",").pop().trim() : "";
  return last || req.socket.remoteAddress || "unknown";
}

export function createSignalServer(options = {}) {
  const port = options.port ?? (Number(process.env.PORT) || DEFAULT_PORT);
  const host = options.host ?? (process.env.HOST || DEFAULT_HOST);
  const hostRoomTtlMs = options.hostRoomTtlMs ?? HOST_ROOM_TTL_MS;
  const waitingTtlMs = options.waitingTtlMs ?? WAITING_TTL_MS;
  const maxGuestsPerRoom = options.maxGuestsPerRoom ?? MAX_GUESTS_PER_ROOM;
  const maxMessageBytes = options.maxMessageBytes ?? MAX_MESSAGE_BYTES;
  const maxRooms = options.maxRooms ?? MAX_ROOMS;
  const maxClientsPerIp = options.maxClientsPerIp ?? MAX_CLIENTS_PER_IP;
  const maxMessagesPerGuest = options.maxMessagesPerClient ?? MAX_MESSAGES_PER_GUEST;
  const maxMessagesPerHost = options.maxMessagesPerHost ?? MAX_MESSAGES_PER_HOST;
  const turnSecret = options.turnSecret ?? process.env.TURN_SECRET ?? "";
  const turnUrls =
    options.turnUrls ??
    (process.env.TURN_URLS ?? "")
      .split(",")
      .map(url => url.trim())
      .filter(Boolean);
  const rooms = new Map();
  const clientsPerIp = new Map();

  const wss = new WebSocketServer({
    port,
    host,
    maxPayload: maxMessageBytes,
    perMessageDeflate: false
  });

  const send = (ws, message) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify(message));
    } catch {
      // close handler cleans up
    }
  };

  const sendTurn = ws => {
    if (turnSecret && turnUrls.length) send(ws, turnCredentials(turnSecret, turnUrls));
  };

  const clearRoomTimers = room => {
    if (room.waitingTimer) clearTimeout(room.waitingTimer);
    if (room.hostTimer) clearTimeout(room.hostTimer);
    room.waitingTimer = null;
    room.hostTimer = null;
  };

  const deleteRoom = room => {
    if (room.deleted) return;
    room.deleted = true;
    clearRoomTimers(room);
    if (rooms.get(room.id) === room) rooms.delete(room.id);
  };

  const expireWaitingRoom = room => {
    if (room.deleted) return;
    for (const guest of room.guests.values()) {
      if (guest.ws.readyState === WebSocket.OPEN) guest.ws.close(1000, "waiting expired");
    }
    deleteRoom(room);
  };

  const expireHostRoom = room => {
    if (room.deleted) return;
    for (const guest of room.guests.values()) {
      send(guest.ws, { relay: "host-left" });
      if (guest.ws.readyState === WebSocket.OPEN) guest.ws.close(1000, "room expired");
    }
    deleteRoom(room);
    if (room.hostWs?.readyState === WebSocket.OPEN) room.hostWs.close(1000, "room expired");
  };

  const newId = room => {
    let id;
    do {
      id = randomBytes(8).toString("base64url");
    } while (id === room.hostId || room.guests.has(id));
    return id;
  };

  wss.on("connection", (ws, req) => {
    let roomId;
    let role;
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      roomId = decodeURIComponent(url.pathname.replace(/^\/+/, ""));
      role = url.searchParams.get("role");
    } catch {
      ws.close(1008, "bad room");
      return;
    }
    if (!ROOM_ID_RE.test(roomId)) {
      ws.close(1008, "bad room");
      return;
    }
    if (role !== "host" && role !== "guest") {
      ws.close(1008, "bad role");
      return;
    }

    let room = rooms.get(roomId);
    if (role === "host") {
      if (room?.hostWs) {
        ws.close(1008, "host taken");
        return;
      }
    } else if (room && room.guests.size >= maxGuestsPerRoom) {
      ws.close(1008, "room full");
      return;
    }
    if (!room && rooms.size >= maxRooms) {
      ws.close(1013, "busy");
      return;
    }

    const ip = clientIp(req);
    if ((clientsPerIp.get(ip) ?? 0) >= maxClientsPerIp) {
      ws.close(1013, "too many connections");
      return;
    }

    if (!room) {
      const created = { id: roomId, hostWs: null, hostId: "", guests: new Map(), waitingTimer: null, hostTimer: null, deleted: false };
      if (role === "guest") created.waitingTimer = setTimeout(() => expireWaitingRoom(created), waitingTtlMs);
      room = created;
      rooms.set(roomId, room);
    }

    const id = newId(room);
    clientsPerIp.set(ip, (clientsPerIp.get(ip) ?? 0) + 1);
    const messageLimit = role === "host" ? maxMessagesPerHost : maxMessagesPerGuest;
    let messages = 0;

    if (role === "host") {
      room.hostWs = ws;
      room.hostId = id;
      if (room.waitingTimer) {
        clearTimeout(room.waitingTimer);
        room.waitingTimer = null;
      }
      room.hostTimer = setTimeout(() => expireHostRoom(room), hostRoomTtlMs);
    } else {
      room.guests.set(id, { id, ws });
    }

    ws.on("message", data => {
      if (++messages > messageLimit) {
        ws.close(1008, "too many messages");
        return;
      }
      let message;
      try {
        message = JSON.parse(data.toString("utf8"));
      } catch {
        return;
      }
      if (!isRecord(message) || !Object.prototype.hasOwnProperty.call(message, "data")) return;

      if (role === "guest") {
        // Guests can only ever reach the host; whatever "to" says is ignored
        if (room.deleted || !room.hostWs) return;
        send(room.hostWs, { from: id, data: message.data });
        return;
      }

      if (typeof message.to !== "string") return;
      const guest = room.guests.get(message.to);
      if (!guest) return;
      send(guest.ws, { from: id, data: message.data });
    });

    ws.on("close", () => {
      const left = (clientsPerIp.get(ip) ?? 1) - 1;
      if (left > 0) clientsPerIp.set(ip, left);
      else clientsPerIp.delete(ip);
      if (room.deleted) return;

      if (role === "host") {
        if (room.hostWs !== ws) return;
        room.hostWs = null;
        room.hostId = "";
        for (const guest of room.guests.values()) {
          send(guest.ws, { relay: "host-left" });
          if (guest.ws.readyState === WebSocket.OPEN) guest.ws.close(1000, "host left");
        }
        deleteRoom(room);
        return;
      }

      room.guests.delete(id);
      if (room.hostWs) send(room.hostWs, { relay: "peer-left", id });
      if (!room.hostWs && room.guests.size === 0) deleteRoom(room);
    });

    ws.on("error", () => {
      // connection-level errors are followed by close
    });

    // Initial relay messages: hello first, then TURN, then room state
    send(ws, { relay: "hello", id, role });
    sendTurn(ws);
    if (role === "host") {
      for (const guest of room.guests.values()) send(guest.ws, { relay: "host", id });
      for (const guest of room.guests.values()) send(ws, { relay: "peer-joined", id: guest.id });
    } else if (room.hostWs) {
      send(ws, { relay: "host", id: room.hostId });
      send(room.hostWs, { relay: "peer-joined", id });
    }
  });

  const close = () =>
    new Promise(resolve => {
      for (const room of rooms.values()) {
        clearRoomTimers(room);
        room.deleted = true;
        if (room.hostWs) room.hostWs.terminate();
        for (const guest of room.guests.values()) guest.ws.terminate();
      }
      rooms.clear();
      wss.close(() => resolve());
    });

  return { wss, rooms, close };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const server = createSignalServer();
  server.wss.on("listening", () => {
    const address = server.wss.address();
    const port = typeof address === "object" && address ? address.port : DEFAULT_PORT;
    console.log(`Youtubify Vibe signaling relay listening on ${port}`);
  });
  const shutdown = async () => {
    await server.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
