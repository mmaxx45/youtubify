import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

// The web guest is one static page; its pure helpers sit in their own <script id="helpers"> block
const html = readFileSync(new URL("./public/vibe/index.html", import.meta.url), "utf8");
const source = /<script id="helpers">([\s\S]*?)<\/script>/.exec(html)[1];
const page = vm.createContext({ URL, btoa });
vm.runInContext(source, page);
const { parseSongLink, parseDuration, formatTime, sdpFingerprintToken } = page;
const plain = value => (value ? { ...value } : value);

test("song links: YouTube and YouTube Music songs, shorts and playlists", () => {
  const id = "dQw4w9WgXcQ";
  for (const link of [
    `https://music.youtube.com/watch?v=${id}`,
    `https://music.youtube.com/watch?v=${id}&list=RDAMVM${id}`,
    `https://www.youtube.com/watch?v=${id}&t=42s`,
    `https://m.youtube.com/watch?v=${id}`,
    `http://youtube.com/watch?v=${id}`,
    `https://youtu.be/${id}?si=abc`,
    `https://www.youtube.com/shorts/${id}`,
    `  https://music.youtube.com/watch?v=${id}  `
  ]) {
    assert.deepEqual(plain(parseSongLink(link)), { videoId: id }, link);
  }
  assert.deepEqual(plain(parseSongLink("https://music.youtube.com/playlist?list=OLAK5uy_abc123")), { playlistId: "OLAK5uy_abc123" });
  assert.deepEqual(plain(parseSongLink("https://www.youtube.com/playlist?list=PLabc-123_x")), { playlistId: "PLabc-123_x" });
});

test("song links: everything else is refused", () => {
  for (const link of [
    "",
    "dQw4w9WgXcQ",
    "https://evil.example/watch?v=dQw4w9WgXcQ",
    "https://youtube.com.evil.example/watch?v=dQw4w9WgXcQ",
    "javascript:alert(1)",
    "https://music.youtube.com/watch?v=short",
    "https://music.youtube.com/watch?v=dQw4w9WgXcQ%22%3E",
    // A broken song id must not fall back to the playlist
    "https://music.youtube.com/watch?v=bad&list=PLabc",
    "https://music.youtube.com/browse/MPREb_abc",
    "https://music.youtube.com/playlist",
    "https://music.youtube.com/playlist?list=a%20b",
    "ftp://youtube.com/watch?v=dQw4w9WgXcQ"
  ]) {
    assert.equal(parseSongLink(link), null, link);
  }
});

test("durations and time labels", () => {
  assert.equal(parseDuration("3:45"), 225);
  assert.equal(parseDuration("1:02:03"), 3723);
  assert.equal(parseDuration(""), 0);
  assert.equal(parseDuration("abc"), 0);
  assert.equal(parseDuration(undefined), 0);
  assert.equal(formatTime(0), "0:00");
  assert.equal(formatTime(225.9), "3:45");
  assert.equal(formatTime(3723), "1:02:03");
});

test("host fingerprint: the single sha-256 fingerprint in link form, like the app", () => {
  const hex = Array.from({ length: 32 }, (_, n) => n.toString(16).padStart(2, "0").toUpperCase()).join(":");
  const token = Buffer.from(Array.from({ length: 32 }, (_, n) => n)).toString("base64url");
  assert.equal(sdpFingerprintToken(`v=0\r\na=fingerprint:sha-256 ${hex}\r\n`), token);
  assert.equal(sdpFingerprintToken(`a=fingerprint:sha-256 ${hex}\na=fingerprint:sha-256 ${hex}\n`), token);
  const other = hex.replace(/^00/, "FF");
  assert.equal(sdpFingerprintToken(`a=fingerprint:sha-256 ${hex}\na=fingerprint:sha-256 ${other}\n`), null);
  assert.equal(sdpFingerprintToken(`a=fingerprint:sha-1 ${hex}\n`), null);
  assert.equal(sdpFingerprintToken("v=0\n"), null);
});
