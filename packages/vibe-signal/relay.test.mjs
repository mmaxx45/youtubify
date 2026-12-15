import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { WebSocket } from "ws";
import { createHmac } from "node:crypto";
import { createSignalServer, turnCredentials } from "./server.js";

async function startServer(options = {}) {
  const server = createSignalServer({ port: 0, host: "127.0.0.1", maxClientsPerIp: 100, ...options });
  await once(server.wss, "listening");
  const address = server.wss.address();
  const url = `ws://127.0.0.1:${address.port}`;
  return { server, url };
}

function connect(url, room, role) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${url}/${room}?role=${role}`);
    const queue = [];
    const waiters = [];
    ws.on("message", data => {
      const text = data.toString();
      const waiter = waiters.shift();
      if (waiter) waiter(text);
      else queue.push(text);
    });
    ws.on("open", () =>
      resolve({
        ws,
        next(ms = 1500) {
          if (queue.length) return Promise.resolve(queue.shift());
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              const i = waiters.indexOf(onMessage);
              if (i >= 0) waiters.splice(i, 1);
              rej(new Error("message timeout"));
            }, ms);
            const onMessage = text => {
              clearTimeout(timer);
              res(text);
            };
            waiters.push(onMessage);
          });
        },
        async nextJson(ms) {
          return JSON.parse(await this.next(ms));
        }
      })
    );
    ws.on("error", reject);
  });
}

function nextClose(ws) {
  return new Promise(resolve => ws.once("close", (code, reason) => resolve({ code, reason: reason.toString() })));
}

async function drainHello(client, role) {
  const hello = await client.nextJson();
  assert.equal(hello.relay, "hello");
  assert.equal(hello.role, role);
  assert.equal(typeof hello.id, "string");
  return hello;
}

test("assigns roles and ids, announces host and peer-joined", async () => {
  const { server, url } = await startServer();
  try {
    const host = await connect(url, "room-one", "host");
    const hostHello = await drainHello(host, "host");

    const guest = await connect(url, "room-one", "guest");
    const guestHello = await drainHello(guest, "guest");
    const hostMsg = await guest.nextJson();
    assert.deepEqual(hostMsg, { relay: "host", id: hostHello.id });
    const joined = await host.nextJson();
    assert.deepEqual(joined, { relay: "peer-joined", id: guestHello.id });

    host.ws.close();
    guest.ws.close();
  } finally {
    await server.close();
  }
});

test("rejects missing or unknown roles", async () => {
  const { server, url } = await startServer();
  try {
    for (const suffix of ["", "?role=admin", "?role="]) {
      const ws = new WebSocket(`${url}/room-role${suffix}`);
      const closed = await nextClose(ws);
      assert.equal(closed.code, 1008);
    }
  } finally {
    await server.close();
  }
});

test("wraps messages with from/data and only lets guests reach the host", async () => {
  const { server, url } = await startServer();
  try {
    const host = await connect(url, "room-route", "host");
    const hostHello = await drainHello(host, "host");
    const g1 = await connect(url, "room-route", "guest");
    const g1Hello = await drainHello(g1, "guest");
    await g1.nextJson(); // relay host
    await host.nextJson(); // peer-joined g1
    const g2 = await connect(url, "room-route", "guest");
    const g2Hello = await drainHello(g2, "guest");
    await g2.nextJson(); // relay host
    await host.nextJson(); // peer-joined g2

    // A guest cannot reach another guest, even with a forged "to"
    g1.ws.send(JSON.stringify({ to: g2Hello.id, data: { type: "offer", gen: 1 } }));
    assert.deepEqual(await host.nextJson(), { from: g1Hello.id, data: { type: "offer", gen: 1 } });
    await assert.rejects(g2.next(150), /timeout/);

    // Guests are always rerouted to the host
    g1.ws.send(JSON.stringify({ to: "does-not-exist", data: { type: "join" } }));
    assert.deepEqual(await host.nextJson(), { from: g1Hello.id, data: { type: "join" } });

    // The host can address any guest
    host.ws.send(JSON.stringify({ to: g2Hello.id, data: { type: "offer", gen: 2 } }));
    assert.deepEqual(await g2.nextJson(), { from: hostHello.id, data: { type: "offer", gen: 2 } });
    await assert.rejects(g1.next(150), /timeout/);

    // Unknown targets are dropped
    host.ws.send(JSON.stringify({ to: "nobody", data: { type: "offer", gen: 3 } }));
    await assert.rejects(g1.next(150), /timeout/);
    await assert.rejects(g2.next(150), /timeout/);

    host.ws.close();
    g1.ws.close();
    g2.ws.close();
  } finally {
    await server.close();
  }
});

test("a client cannot forge a relay message", async () => {
  const { server, url } = await startServer();
  try {
    const host = await connect(url, "room-spoof", "host");
    await drainHello(host, "host");
    const guest = await connect(url, "room-spoof", "guest");
    const guestHello = await drainHello(guest, "guest");
    await guest.nextJson();
    await host.nextJson();

    // Forged top-level relay field and nested relay data stay inside the wrapper
    guest.ws.send(JSON.stringify({ to: "host", relay: "host-left", data: { relay: "turn", urls: ["turn:evil"], username: "x", credential: "y" } }));
    const got = await host.nextJson();
    assert.equal(got.relay, undefined);
    assert.equal(got.from, guestHello.id);
    assert.deepEqual(got.data, { relay: "turn", urls: ["turn:evil"], username: "x", credential: "y" });

    host.ws.close();
    guest.ws.close();
  } finally {
    await server.close();
  }
});

test("rejects a second host and the tenth guest", async () => {
  const { server, url } = await startServer({ maxClientsPerIp: 100 });
  try {
    const host = await connect(url, "room-limits", "host");
    await drainHello(host, "host");

    const secondHost = new WebSocket(`${url}/room-limits?role=host`);
    const hostClose = await nextClose(secondHost);
    assert.equal(hostClose.code, 1008);
    assert.equal(hostClose.reason, "host taken");

    const guests = [];
    for (let i = 0; i < 9; i++) {
      const guest = await connect(url, "room-limits", "guest");
      const hello = await drainHello(guest, "guest");
      await guest.nextJson(); // relay host
      await host.nextJson(); // peer-joined guest
      guests.push({ ...guest, hello });
    }

    const tenth = new WebSocket(`${url}/room-limits?role=guest`);
    const tenthClose = await nextClose(tenth);
    assert.equal(tenthClose.code, 1008);
    assert.equal(tenthClose.reason, "room full");

    host.ws.close();
    for (const guest of guests) guest.ws.close();
  } finally {
    await server.close();
  }
});

test("announces peer-joined, peer-left and host-left, and deletes the room when the host leaves", async () => {
  const { server, url } = await startServer();
  try {
    const host = await connect(url, "room-events", "host");
    const hostHello = await drainHello(host, "host");

    const guest = await connect(url, "room-events", "guest");
    const guestHello = await drainHello(guest, "guest");
    assert.deepEqual(await guest.nextJson(), { relay: "host", id: hostHello.id });
    assert.deepEqual(await host.nextJson(), { relay: "peer-joined", id: guestHello.id });

    guest.ws.close();
    assert.deepEqual(await host.nextJson(), { relay: "peer-left", id: guestHello.id });

    const guest2 = await connect(url, "room-events", "guest");
    const guest2Hello = await drainHello(guest2, "guest");
    assert.deepEqual(await guest2.nextJson(), { relay: "host", id: hostHello.id });
    assert.deepEqual(await host.nextJson(), { relay: "peer-joined", id: guest2Hello.id });

    host.ws.close();
    assert.deepEqual(await guest2.nextJson(), { relay: "host-left" });
    const closed = await nextClose(guest2.ws);
    assert.equal(closed.code, 1000);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(server.rooms.has("room-events"), false);
  } finally {
    await server.close();
  }
});

test("sends time-limited TURN credentials after hello when configured", async () => {
  const urls = ["turn:example.test:3478?transport=udp"];
  const { server, url } = await startServer({ turnSecret: "s3cret", turnUrls: urls });
  try {
    const host = await connect(url, "room-turn", "host");
    const hostHello = await drainHello(host, "host");
    const turn = await host.nextJson();
    assert.equal(turn.relay, "turn");
    assert.deepEqual(turn.urls, urls);
    const [expiry, name] = turn.username.split(":");
    assert.equal(name, "vibe");
    assert.ok(Number(expiry) > Date.now() / 1000);
    assert.equal(turn.credential, createHmac("sha1", "s3cret").update(turn.username).digest("base64"));

    const guest = await connect(url, "room-turn", "guest");
    await drainHello(guest, "guest");
    assert.equal((await guest.nextJson()).relay, "turn");
    assert.deepEqual(await guest.nextJson(), { relay: "host", id: hostHello.id });
    await host.nextJson(); // peer-joined guest
    host.ws.close();
    guest.ws.close();
  } finally {
    await server.close();
  }
});

test("turnCredentials: username carries the expiry and relay marker", () => {
  const creds = turnCredentials("k", ["turn:x"], 60, 1_000_000);
  assert.equal(creds.username, "1060:vibe");
  assert.equal(creds.relay, "turn");
});

test("limits connections per IP, rooms and messages per client", async () => {
  const { server, url } = await startServer({ maxClientsPerIp: 2, maxRooms: 2, maxMessagesPerClient: 2, maxMessagesPerHost: 5 });
  try {
    const host = await connect(url, "r1", "host");
    await drainHello(host, "host");
    const guest = await connect(url, "r1", "guest");
    const guestHello = await drainHello(guest, "guest");
    await guest.nextJson(); // relay host
    await host.nextJson(); // peer-joined

    const third = new WebSocket(`${url}/r1?role=guest`);
    assert.equal((await nextClose(third)).code, 1013); // third connection from this IP

    // Host is exempt from the guest message limit (uses its own higher budget)
    for (let i = 0; i < 5; i++) host.ws.send(JSON.stringify({ to: guestHello.id, data: { n: i } }));
    for (let i = 0; i < 5; i++) await guest.nextJson();

    const closed = nextClose(guest.ws);
    for (let i = 0; i < 4; i++) {
      if (guest.ws.readyState === WebSocket.OPEN) guest.ws.send(JSON.stringify({ to: "host", data: "x" }));
    }
    assert.equal((await closed).code, 1008);
    assert.equal(host.ws.readyState, WebSocket.OPEN);
    host.ws.close();
  } finally {
    await server.close();
  }
});

test("refuses new rooms when the room limit is reached", async () => {
  const { server, url } = await startServer({ maxRooms: 1 });
  try {
    const host = await connect(url, "only", "host");
    await drainHello(host, "host");
    const second = new WebSocket(`${url}/another?role=host`);
    assert.equal((await nextClose(second)).code, 1013);
    host.ws.close();
  } finally {
    await server.close();
  }
});

test("rejects messages larger than 16 KB", async () => {
  const { server, url } = await startServer();
  try {
    const host = await connect(url, "room-big", "host");
    await drainHello(host, "host");
    const guest = await connect(url, "room-big", "guest");
    await drainHello(guest, "guest");
    await guest.nextJson();
    await host.nextJson();

    const closed = nextClose(guest.ws);
    guest.ws.send("x".repeat(16 * 1024 + 1));
    assert.equal((await closed).code, 1009);
    host.ws.close();
  } finally {
    await server.close();
  }
});

test("host rooms expire after their TTL", async () => {
  const { server, url } = await startServer({ hostRoomTtlMs: 150 });
  try {
    const host = await connect(url, "room-expire", "host");
    await drainHello(host, "host");
    const guest = await connect(url, "room-expire", "guest");
    await drainHello(guest, "guest");
    await guest.nextJson();
    await host.nextJson();
    const [hostClose, guestClose] = await Promise.all([nextClose(host.ws), nextClose(guest.ws)]);
    assert.equal(hostClose.code, 1000);
    assert.equal(guestClose.code, 1000);
  } finally {
    await server.close();
  }
});

test("guests waiting without a host expire after the waiting TTL", async () => {
  const { server, url } = await startServer({ waitingTtlMs: 150 });
  try {
    const guest = await connect(url, "room-wait", "guest");
    await drainHello(guest, "guest");
    const closed = await nextClose(guest.ws);
    assert.equal(closed.code, 1000);
    assert.equal(closed.reason, "waiting expired");
  } finally {
    await server.close();
  }
});
