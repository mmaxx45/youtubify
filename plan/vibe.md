# Vibe – gemeinsam hören über P2P (WebRTC)

## Ziel

Zwei Personen hören in Youtubify gleichzeitig dieselbe Musik. Jede spielt die Musik in der eigenen App mit dem eigenen YouTube-Music-Konto ab. Wer einen Vibe startet, bekommt einen **Einladungslink**. Wer den Link öffnet, ist dabei. Ab dann können **beide in Echtzeit steuern**: Play/Pause, Weiter, Zurück und Springen (Seekbar).

Nicht im ersten Schritt: Lautstärke, Liken, Chat. Mehr als 2 Personen kommen in Phase 2 (siehe „Phase 2: Mehrere Teilnehmer“).

**Gemeinsame Warteschlange:** Der Host schickt seine Queue (aktueller Song + die nächsten 100) bei jeder Änderung mit `{t:"queue"}`. Der Gast sieht im Panel „Als Nächstes“ diese Queue statt seiner eigenen (`remoteQueue` in `player.ts`, gleiche Indizes wie beim Host). Alles, was der Gast an der Musik ändert, geht als Befehl an den Host: Song/Playlist abspielen, „Play next“, „Add to queue“, Eintrag abspielen, entfernen, verschieben, Queue leeren, Shuffle. Die Umleitung sitzt an einer Stelle (`vibeGuestSink` in `ytm/client.ts`), daher funktionieren alle bestehenden Menüs und Buttons. Befehle mit Index tragen die `videoId` des Songs an dieser Stelle; hat sich die Queue des Hosts inzwischen verschoben, verwirft der Host den Befehl. Der Host nimmt höchstens 10 Befehle pro Sekunde an. Thumbnails in der Queue werden nur von YouTubes Bild-Hosts akzeptiert (ytimg.com, ggpht.com, googleusercontent.com).

## Grundidee

- **Der Host gibt den Takt vor.** Der Player des Hosts ist die einzige Quelle für den Zustand: welcher Song läuft, ob er läuft und an welcher Stelle.
- **Der Gast folgt.** Er spielt dieselbe `videoId` und springt an dieselbe Stelle.
- **Befehle laufen immer über den Host.** Drückt der Gast Pause, geht `{cmd:"playPause"}` an den Host. Der Host führt den Befehl aus, und der neue Zustand kommt zum Gast zurück. Drückt der Host selbst, passiert das Gleiche ohne den Umweg.
- So gibt es keine Konflikte und keine Endlosschleifen: Nur der Host sendet Zustand, nur der Gast sendet Befehle.

```
Gast-Button ──cmd──▶ Host-Player ──state──▶ Gast-Player
Host-Button ─────────▶ Host-Player ──state──▶ Gast-Player
```

## Verbindung

### WebRTC-DataChannel im Renderer
`RTCPeerConnection` gibt es nur im Chromium-Renderer, nicht im Main-Prozess. Deshalb lebt die ganze Vibe-Logik im Youtubify-UI-Renderer (`src/renderer/youtubify/state/vibe.ts`). Es gibt einen DataChannel (`ordered`, reliable) mit JSON-Nachrichten.

- STUN: öffentlicher STUN-Server (z. B. `stun:stun.l.google.com:19302`).
- **TURN: coturn auf dem VPS.** Die App enthält kein TURN-Passwort. Das Relay schickt jedem Client beim Betreten des Raums als erste Nachricht Zugangsdaten, die nach 12 Stunden ablaufen (`{type:"turn"}`, coturn mit `use-auth-secret`). Die App nimmt nur die erste Nachricht des Relays als TURN an, damit der Gegenüber keinen eigenen TURN-Server unterschieben kann.

### Signaling: eigener VPS unter `youtubify.dev`
Bevor WebRTC P2P läuft, müssen beide Seiten einmal Offer, Answer und ICE austauschen. Das übernimmt ein **Mini-Relay auf dem eigenen VPS**:

- `packages/vibe-signal/`: Node-Skript mit `ws` als eigener Dependency. Ca. 50 Zeilen, keine weitere Abhängigkeit.
- Ablauf: `wss://signaling.youtubify.dev/<roomId>`. Das Relay leitet jede Nachricht an den anderen Teilnehmer im selben Raum weiter. Pro Raum sind höchstens 2 Verbindungen erlaubt, Nachrichten dürfen höchstens 16 KB groß sein, und ein Raum verfällt nach 10 Minuten. Gegen Missbrauch: höchstens 10 Verbindungen pro IP, 1000 offene Räume und 200 Nachrichten pro Verbindung. Offer, Answer und ICE tragen eine Handshake-Nummer `gen`; ein erneutes `join` startet den Handshake neu, alte Nachrichten werden ignoriert. Es speichert nichts und loggt keine Inhalte.
- TLS über einen Reverse-Proxy auf dem VPS (Caddy mit automatischem Let's-Encrypt-Zertifikat). Ein Node-Prozess über `systemd` reicht.
- DNS: A-/AAAA-Records für `signaling.youtubify.dev` und `youtubify.dev` auf die VPS-IP.
- Der Renderer nutzt das eingebaute `WebSocket` des Browsers, also keine neue Dependency in der App.
- Die Relay-URL steht als Konstante im Code (`VIBE_SIGNAL_URL = "wss://signaling.youtubify.dev"`). Ein Setting dafür gibt es erst, wenn jemand es braucht.
- Sobald der DataChannel steht, wird die WebSocket-Verbindung geschlossen. Die Musiksteuerung läuft danach nicht mehr über den VPS.


## Einladungslink

- Geteilter Link: `https://youtubify.dev/vibe#<roomId>.<secret>`
  - `roomId`: zufällig, adressiert den Raum beim Relay.
  - `secret`: 128 Bit Zufall. Der Gast schickt es als Erstes über den DataChannel, und der Host prüft es. Wer nur die `roomId` kennt, kommt so nicht rein.
  - Der Code steht hinter dem `#`. Browser schicken diesen Teil nie an den Server, also tauchen `roomId` und Secret nicht in den Caddy-Logs auf.
- `https://youtubify.dev/vibe` ist eine kleine statische Seite, die Caddy ausliefert. Sie leitet sofort auf `youtubify://vibe/<roomId>.<secret>` weiter und zeigt zusätzlich einen Button „In Youtubify öffnen“ und den Code zum Kopieren, falls die App nicht installiert ist oder der Browser nachfragt.
- So ist der Link in Discord, WhatsApp usw. klickbar. Das Feld „Link einfügen“ im Vibe-Dialog bleibt trotzdem als Ausweg. Es akzeptiert beide Formen, also den https-Link und `youtubify://`.
- Der Link ist einmalig: Wenn der Gast verbunden ist, nimmt der Host keine weiteren Joins an.
- Ein „Link kopieren“-Button im Vibe-Dialog kopiert den https-Link (`navigator.clipboard`).

### Deep Link in der App
`handleProtocol` in `src/main/index.ts` kennt bisher nur `play` und schickt nur an die `ytmView`. Dafür nötig:
1. Einen Fall `vibe` ergänzen, der `mainWindow.webContents.send("ytf:vibe:invite", code)` aufruft. Der Link tritt **nicht** automatisch bei: Der Dialog öffnet sich mit dem Code, und der Nutzer klickt „Beitreten“. Sonst könnte jede Webseite per `youtubify://` jemanden in einen Vibe ziehen und so Kontoname und IP-Adresse abgreifen.
2. In `preload.ts` und `global.d.ts` den Eintrag `ytf.onVibeInvite(cb)` ergänzen.
3. **Kaltstart unter Windows/Linux:** Wenn die App über den Link erst gestartet wird, steht die URL in `process.argv` und wird heute **nicht** ausgewertet (nur `second-instance` und `open-url`). Beim Start `process.argv` nach `youtubify://` durchsuchen und die URL zustellen, sobald der Renderer bereit ist.

## Nachrichten (DataChannel)

```ts
// Gast → Host
{ t: "hello", secret: string, name: string }
{ t: "cmd", cmd: "playPause" | "next" | "previous" }
{ t: "cmd", cmd: "seek", to: number }   // Sekunden, 0 <= to <= Songlänge
{ t: "cmd", cmd: "clear" | "shuffle" }
{ t: "cmd", cmd: "playIndex" | "remove", index: number, videoId: string }
{ t: "cmd", cmd: "move", index: number, to: number, videoId: string }
{ t: "cmd", cmd: "add", videoId?: string, playlistId?: string, next: boolean }
{ t: "cmd", cmd: "play", target: { videoId?, playlistId?, index?, params?, setVideoId?, start?, list? } }
{ t: "cmd", cmd: "trueShuffle", videoIds: string[] }   // höchstens 5000

// Host → Gast
{ t: "welcome", name: string }
{ t: "state", videoId: string, playlistId: string, playing: boolean, progress: number, at: number }
{ t: "bye" }
{ t: "queue", offset: number, index: number, count: number, items: { videoId, title, author, duration, thumb }[] }

// Uhrzeitabgleich: Gast → Host ping, Host → Gast pong (Host-Uhrzeit)
{ t: "ping", t0: number }
{ t: "pong", t0: number, at: number }
```

Jede eingehende Nachricht wird geprüft: Ist `t` bekannt? Ist `cmd` in der Whitelist? Ist `to` eine endliche Zahl im gültigen Bereich? Alles andere wird verworfen. Der Gast kann damit nichts außer diesen vier Befehlen auslösen.

## Synchronisierung

Der Host sendet `state` bei jedem Songwechsel, bei jeder Play/Pause-Änderung und nach jedem Sprung (Positionssprung größer als 2 s gegenüber der erwarteten Position), dazu alle 5 s einen Heartbeat. Die Daten kommen aus `engine` / `track` / `isPlaying` / `progress` in `src/renderer/youtubify/state/player.ts`.

Der Gast reagiert so:
- **Anderer Song:** über den bestehenden Weg (`watchEndpoint` mit `videoId` und `playlistId`, wie bei `handleProtocol` → `play`) navigieren und an `progress + (jetzt - at)/1000` springen.
- **Gleicher Song:** Weicht die Position um mehr als 2 s ab, springt er mit `seek()`. Weicht play/pause ab, schickt er gezielt `play` bzw. `pause` (kein Toggle).
- **Uhrzeit:** `at` ist die Uhrzeit des Hosts. Der Gast misst den Unterschied zur Host-Uhr per ping/pong (alle 30 s, die Messung mit der kürzesten Laufzeit zählt) und rechnet damit. Ohne das läge der Gast um den Uhrenunterschied der beiden Rechner daneben.
- **Ads beim Host:** Während einer Ad sendet der Host keinen Zustand.
- Solange der Gast einen Remote-Zustand anwendet, sendet er **keine** Befehle. Befehle entstehen nur durch echte Button-Klicks.

**Steuerung:** In `player.ts` prüfen `togglePlay`, `next`, `previous` und `seek` zuerst, ob man gerade Gast in einem Vibe ist. Wenn ja, schicken sie `cmd` an den Host statt `command(...)` lokal auszuführen. Damit funktionieren alle bestehenden Bedienelemente automatisch: PlayerBar, NowPlayingPanel, die Seekbar, Tastenkürzel und Media Keys, soweit sie diese Funktionen nutzen. Wichtig: Wenn der Gast einen Remote-Zustand anwendet, ruft er intern `command("seek")` direkt auf und nicht das umgeleitete `seek()`. Sonst würde er den Sprung wieder an den Host schicken. Die Media-Keys-Pfade im Main-Prozess müssen dafür noch geprüft werden.

**Bekannte Grenzen:**
- Hat eine Person YTM ohne Premium, läuft bei ihr Werbung, und sie liegt danach hinterher. Der Heartbeat holt das nach der Werbung wieder auf. Während `adPlaying` ignoriert der Gast `state`.
- Ist ein Song in einem Land gesperrt oder für ein Konto nicht verfügbar, bleibt der Gast stehen. Die UI zeigt dann einen Hinweis.

## UI

- Vibe-Button in der PlayerBar öffnet einen Dialog (bestehendes `dialog`-State-Muster):
  - Nicht verbunden: „Vibe starten“ und „Link einfügen“.
  - Host wartet: Link mit Kopier-Button, „Warte auf Gast…“.
  - Verbunden: Name des Gegenübers und „Vibe verlassen“.
- Namen: Beide Seiten senden `session.value.name` aus `state/session.ts`, also den Namen des YTM-Kontos. Ohne Login wird „Gast“ bzw. „Host“ angezeigt. Der empfangene Name wird auf 40 Zeichen gekürzt und nur als Text angezeigt.
- Kleiner Indikator in der PlayerBar, solange ein Vibe aktiv ist.
- Toasts (bestehendes `toastMessage`) für Beitritt, Verlassen und Verbindungsabbruch.

## Ende und Fehler

- Wer „Verlassen“ klickt, schickt `bye` und schließt die Verbindung.
- Schließt sich der DataChannel unerwartet oder wechselt `connectionState` auf `failed`, erscheint ein Toast, und der Vibe ist beendet. Ein automatischer Reconnect ist erst mal nicht geplant.
- Beim Beenden der App wird `bye` gesendet.

## Umsetzungsschritte

1. **Signaling-Relay** (`packages/vibe-signal/`, Node + `ws`): weiterleiten pro Raum, Limits wie oben. Dazu ein Test mit zwei Clients. Deployment auf dem VPS mit Caddy (`signaling.youtubify.dev` → Relay, `youtubify.dev/vibe` → statische Weiterleitungsseite) und einer systemd-Unit, beschrieben in einer kurzen README samt `Caddyfile`.
2. **Deep Link**: Fall `vibe` in `handleProtocol`, Kaltstart über `process.argv`, IPC zum mainWindow, Preload und Typen.
3. **`state/vibe.ts`**: Verbindungsaufbau (Host/Gast), Signaling-Client, DataChannel, Nachrichten-Validierung, Host-Broadcast, Gast-Anwendung. Dazu Tests für Validierung und Drift-Logik (`node --test`, wie die bestehenden `*.test.ts`).
4. **`player.ts`**: `togglePlay`, `next`, `previous` und `seek` umleiten, wenn man Gast ist.
5. **UI**: Dialog, PlayerBar-Indikator, Toasts.
6. **Manueller Test**: zwei Rechner in verschiedenen Netzen (z. B. einer per Handy-Hotspot), Free- und Premium-Konto.

## Phase 2: Mehrere Teilnehmer

Ziel: Ein Vibe mit bis zu **10 Personen** (1 Host + 9 Gäste), zum Beispiel mit Kollegen. Alle Gäste dürfen steuern wie bisher.

### Topologie: Stern
- Jeder Gast hat genau **eine** WebRTC-Verbindung, und zwar zum Host. Gäste verbinden sich **nicht** untereinander.
- Der Host bleibt die einzige Quelle für den Zustand. Er hat eine Verbindung pro Gast und schickt `state`, `queue` und `peers` an alle.
- Folge für die Privatsphäre: Der Host sieht die IP-Adressen aller Gäste, ein Gast sieht nur die IP des Hosts. Alle sehen die Kontonamen aller Teilnehmer (über die Teilnehmerliste).

### Relay (`packages/vibe-signal/server.js`)
Das Relay leitet nicht mehr an „den anderen“ weiter, sondern adressiert Nachrichten:
- Verbindung: `wss://signaling.youtubify.dev/<roomId>?role=host` bzw. `?role=guest`. Eine andere Rolle → Close 1008.
- Das Relay vergibt jedem Client eine zufällige ID (8 Byte, base64url).
- **Alles, was vom Relay selbst kommt**, hat die Form `{ relay: "<art>", ... }`. **Alles, was von einem anderen Client kommt**, packt das Relay ein: `{ from: "<id>", data: <Nachricht> }`. Ein Client kann also nie eine Relay-Nachricht fälschen. Damit entfällt die Regel „nur die erste Nachricht darf TURN setzen“: TURN kommt als `{ relay: "turn", urls, username, credential }`, und die App nimmt `turn` nur an, wenn es ein `relay`-Feld ist.
- Relay-Nachrichten: `{relay:"hello", id, role}` (erste Nachricht nach dem Verbinden, danach `turn`), an den Host `{relay:"peer-joined", id}` und `{relay:"peer-left", id}`, an Gäste `{relay:"host", id}` (sobald ein Host im Raum ist, auch direkt nach `hello`, wenn er schon da ist) und `{relay:"host-left"}`.
- Senden: Ein Client schickt `{ to: "<id>", data }`. **Gäste dürfen nur an den Host senden** (das Relay setzt `to` für Gäste auf den Host, egal was drinsteht). Der Host darf an jede Gast-ID senden. Unbekannte Ziele werden verworfen.
- Pro Raum höchstens **1 Host und 9 Gäste**. Ein zweiter Host → Close 1008 `"host taken"`. Der 10. Gast → Close 1008 `"room full"`.
- Lebensdauer: Ein Raum lebt, solange der Host verbunden ist, höchstens 12 Stunden. Gäste, die ohne Host warten, fliegen nach 10 Minuten raus. Verlässt der Host den Raum, bekommen alle Gäste `host-left`, und der Raum wird sofort gelöscht.
- Die bestehenden Limits bleiben: 10 Verbindungen pro IP, 1000 Räume, 16 KB pro Nachricht. Das Limit von 200 Nachrichten gilt weiter pro Gast. **Der Host ist davon ausgenommen**, weil er für jeden Gast einen Handshake macht; für ihn gelten 2000.

### Host (`state/vibe.ts`)
- Statt `pc`/`dc`/`handshakeGen` als einzelne Variablen gibt es `peers: Map<string, Peer>` mit `{ id, pc, dc, name, connected, pendingIce, gen, connectTimer, commandWindowStart, commandsInWindow }`. Alles, was heute an `pc`/`dc` hängt (Handshake, ICE, Generation, Rate-Limit, Connect-Timeout), gilt **pro Peer**.
- Die Verbindung zum Relay bleibt offen, solange der Vibe läuft. Sie wird nicht mehr nach dem ersten DataChannel geschlossen, sonst könnte niemand nachkommen.
- `peer-joined` (oder ein `join` von dieser ID) → neues `RTCPeerConnection` für diese ID und ein Offer an sie. `peer-left`, ein geschlossener DataChannel oder `connectionState === "failed"` → **nur diesen Peer** schließen. Der Vibe läuft für die anderen weiter.
- `hello` mit falschem Secret → nur diesen Peer schließen, nicht den ganzen Vibe beenden.
- Ein neuer Gast bekommt nach `welcome` sofort den aktuellen `state` und die `queue` (nicht erst beim nächsten Heartbeat).
- `state` und `queue` gehen an alle verbundenen Peers. Die Regel „nur bei Änderung senden“ (`lastHostState`, `lastQueueJson`) bleibt global, neue Peers bekommen ihren Stand direkt beim Beitritt.
- `ping` beantwortet der Host pro Peer.
- Befehle kommen von jedem Gast. Das Rate-Limit von 10 Befehlen pro Sekunde gilt **pro Gast**. In Toasts steht der Name des Gasts, der etwas geändert hat.
- Der Vibe endet nur, wenn der Host „Vibe beenden“ klickt oder die App schließt. Dann bekommt jeder Gast `bye`.

### Gast
- Ändert sich kaum: Er hat weiter genau eine Verbindung, zum Host.
- `offer`, `answer` und `ice` gehen an den Host (`to` setzt das Relay). Der Gast nimmt nur Nachrichten an, deren `from` die Host-ID aus `{relay:"host", id}` ist. Kommt vorher etwas an, wird es verworfen.
- Ersetzt das bisherige `host-ready`/`join`: Der Gast schickt `join`, sobald er `{relay:"host"}` bekommen hat.
- `host-left` vor dem Verbinden → „Der Host hat den Vibe beendet.“ Nach dem Verbinden reicht der geschlossene DataChannel.
- Die Verbindung zum Relay schließt der Gast wie bisher, sobald sein DataChannel steht.

### Neue und geänderte Nachrichten (DataChannel)
```ts
// Host → Gast
{ t: "peers", names: string[] }        // alle Teilnehmer inkl. Host, höchstens 10, je höchstens 40 Zeichen
{ t: "bye", reason?: "kicked" | "full" } // "kicked": rausgeworfen, "full": Vibe ist voll
```
`parseHostMessage` prüft beides streng, wie die anderen Nachrichten. Namen werden nur als Text angezeigt.

### Link sperren, Rauswerfen
- **Link sperren:** Der Host schließt die Verbindung zum Relay. Damit ist der Raum weg, und niemand Neues kommt rein. Bestehende Verbindungen laufen weiter, weil sie nicht über das Relay gehen.
- **Neuer Link:** Der Host erzeugt eine neue `roomId` und ein neues Secret, verbindet sich damit neu zum Relay und zeigt den neuen Link. Der alte Link führt ins Leere.
- **Rauswerfen:** Der Host schickt diesem Gast `{t:"bye", reason:"kicked"}` und schließt dessen Verbindung. Weil der Gast den Link noch kennt, erzeugt Rauswerfen **automatisch einen neuen Link** (wie „Neuer Link“), und der Host sieht einen Hinweis, dass er den neuen Link teilen muss.

### UI
- Dialog beim Host: Einladungslink mit Kopier-Button, „Link sperren“ bzw. „Neuer Link“, Teilnehmerliste mit „Entfernen“ pro Gast, „Vibe beenden“.
- Dialog beim Gast: Teilnehmerliste (nur anzeigen), „Vibe verlassen“.
- PlayerBar-Titel: „Vibe mit Anna, Ben +2“.
- Toasts: „X ist beigetreten“, „X hat den Vibe verlassen“, beim Gast „Du wurdest aus dem Vibe entfernt.“
- Datenschutz-Hinweis im Beitritts-Dialog ersetzen durch: „Alle Teilnehmer sehen deinen Kontonamen. Deine IP-Adresse sieht nur der Host.“

### Was gleich bleibt
- Alle Gäste nutzen dasselbe Secret.
- Der Einladungslink trägt zusätzlich den Fingerprint des Host-Zertifikats: `https://youtubify.dev/vibe#<roomId>.<secret>.<fingerprint>` (SHA-256 des DTLS-Zertifikats, base64url, 43 Zeichen). Der Host erzeugt beim Start ein Zertifikat (`RTCPeerConnection.generateCertificate`) und nutzt es für alle Gäste. Der Gast nimmt nur ein Offer an, dessen `a=fingerprint` dazu passt. Sonst könnte sich jeder, der den Link kennt, nach „Link sperren“ als Host in den alten Raum setzen. Ein neuer Link behält den Fingerprint.
- Die Grenze von 10 Personen prüft der Host selbst (`canAcceptGuest`), denn verbundene Gäste verlassen den Relay-Raum. Der 10. Gast bekommt `{t:"bye", reason:"full"}`.
- Beim Senden von `bye` schließt der Host die `RTCPeerConnection` erst nach 300 ms, sonst geht `bye` verloren.
- Deep Links treten nicht automatisch bei (Dialog mit „Beitreten“).
- Uhrzeitabgleich, Queue-Sync, `vibeGuestSink`, Medientasten und `setVibeRole` im Main-Prozess bleiben unverändert.
- Die Prüfung aller eingehenden Nachrichten bleibt so streng wie bisher.

### Bewusst nicht in Phase 2
- Den Host an jemand anderen übergeben. Geht der Host, endet der Vibe für alle.
- Rechte pro Gast (z. B. „nur zuhören“). Alle Gäste dürfen steuern.
- Gäste direkt untereinander verbinden (Mesh).

### Umsetzungsschritte Phase 2
1. **Relay:** Rollen, IDs, `to`/`from`-Adressierung, Relay-Nachrichten, Grenzen und Lebensdauer wie oben. Tests in `relay.test.mjs`:
   - Ein Gast kann keinen anderen Gast erreichen, auch nicht mit gefälschtem `to`.
   - Ein Client kann keine `relay`-Nachricht fälschen.
   - Ein zweiter Host wird abgelehnt, der 10. Gast auch.
   - `peer-joined`, `peer-left` und `host-left` kommen an.
   - Der Raum wird gelöscht, wenn der Host geht.
2. **`vibeProtocol.ts`:** `peers` und `bye.reason` parsen, dazu Tests.
3. **`vibe.ts`:** Peer-Map beim Host, Gast-Anpassungen, Link sperren, Neuer Link, Rauswerfen.
4. **UI:** Dialog, PlayerBar-Titel, Toasts, Datenschutz-Hinweis.
5. **README und Plan:** Relay-Protokoll und Grenzen beschreiben.
6. **Manueller Test:** 3 Rechner (einer davon per Handy-Hotspot). Ein Gast verlässt den Vibe, einer wird rausgeworfen und kommt mit dem alten Link nicht mehr rein, der Host beendet den Vibe.

## Entscheidungen

1. Signaling läuft auf dem eigenen VPS unter `signaling.youtubify.dev` (Node + `ws` hinter Caddy). Einladungslinks sind `https://youtubify.dev/vibe#…` und leiten auf `youtubify://` weiter.
2. Der Anzeigename kommt aus dem YTM-Konto (`session.value.name`).
3. Springen per Seekbar wird synchronisiert (`cmd: "seek"`).
4. Phase 2: Stern-Topologie mit höchstens 10 Personen. Alle Gäste dürfen steuern. Der Host kann den Link sperren, einen neuen Link erzeugen und Gäste rauswerfen (das erzeugt automatisch einen neuen Link). Keine Host-Übergabe.
