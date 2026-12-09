# PixelParty

A real-time, massive **signed 64-bit** (`int64` × `int64`) shared pixel canvas built in **Go** with an embedded **SQLite** backend and a strict **TypeScript** frontend bundled via `esbuild`.

## Features

- **64-bit Coordinate Space**: Full signed 64-bit world coordinates (`[math.MinInt64 + 2²⁰, math.MaxInt64 - 2²⁰]`) handled natively in Go (`int64`) and browser JavaScript (`BigInt` + decimal JSON strings — never IEEE-754 `Number`).
- **Hybrid Chunked SQLite Persistence**: World canvas is partitioned into `256×256` chunks stored in SQLite (`WAL` mode with `wal_autocheckpoint=200`). Lightly-touched chunks (`1–200` pixels) store as compact `"PPS1"` sparse blobs (`6 + 5B/px`), denser chunks store as adaptive `1/2/4/8`-bit paletted or `24`-bit RGB PNGs (`BestCompression`), and erased blank chunks are deleted automatically. Backed in RAM by a sparse-aware `2048`-chunk LRU cache with lock-free encoding and idle-debounced write-behind flushing.
- **Bulk Chunk Loads & Exports**: Viewport pans stream only non-empty chunks (`OP_CHUNK_SPARSE` for light chunks, `OP_CHUNK_PNG` for dense chunks). Any area up to **`1920×1080`** (or a personal claim via `/api/export?claim=<user>`) can be previewed and exported as a stitched PNG via `/api/export`.
- **Viewport Cap**: Client drawing viewport is capped at **`800×600`** world pixels (`1×`, `2×`, `4×`, `8×`, `16×` zoom).
- **Drawing Tools**: Pencil, Eraser (sizes `1`, `2`, `4`, `6`), Line, Square/Rectangle, Circle/Ellipse (outline or filled, with `Shift` constraint snapping), Eyedropper (`I` or `Alt+Click`), Pan (`H`, `Space+Drag`, middle/right-drag, arrow keys), and Export marquee select (`X`).
- **Deterministic Hashtag Bookmarks**: URL hashes like `/#cats` or `/#pixelparty` hash via SHA-256 into deterministic 64-bit `(x, y)` coordinates, or jump directly with `/#@x,y`.
- **Regional Chat**: Chat messages scope to `2048×2048` regional cells and route across the surrounding `3×3` neighborhood so nearby artists across region seams stay connected.
- **Zero-Auth Prototyping Identity or Twitch OAuth 2.0**: Defaults to typed artist display names saved in `localStorage` for zero-config local use, or enables **Twitch OAuth 2.0 (PKCE)** via `-twitch-client-id` / `TWITCH_CLIENT_ID` with an optional unclaimable guest **Starter Area** (`-starter-size`, default `1024×1024` centered on `#welcome`), read-only guest viewing anywhere in the 64-bit world, and server-verified claim ownership.
- **Built-In HTTP & WebSocket Rate Limiting**: Per-IP HTTP tiers (export, write, read, static) with `Retry-After` `429` responses, an in-flight PNG export concurrency cap, WebSocket upgrade & per-IP/global connection caps, and per-client + per-IP pixel-volume, chat, viewport, and handshake token buckets.

## Wire Protocol (Why Custom Binary over Msgpack)

Instead of Msgpack, CBOR, or JSON, PixelParty uses a tiny Big-Endian binary framing protocol over WebSockets (`internal/protocol` ↔ `web/src/protocol.ts`):

- **Native 64-bit `int64` / `BigInt`**: `DataView.getBigInt64` / `setBigInt64` reads and writes exact 64-bit coordinates natively in the browser with zero third-party serialization libraries.
- **Compact Polyline Strokes (`OpStroke` / `0x07`)**: Freehand brush strokes send only pointer polyline vertices (`4 bytes/vertex` relative to a 64-bit anchor + brush size + RGB), rasterized deterministically on server and peers (`OpPixelBatch` remains supported for arbitrary multi-color batches).
- **26-Byte Deterministic Shapes (`OpShape` / `0x04`)**: Line, Square/Rect, and Circle/Ellipse primitives transmit `(x0, y0)`, `int16` relative `(dx, dy)`, tool, brush size, and RGB (`26` bytes total), rasterizing identically on server and clients via integer Bresenham/Zingl algorithms.
- **8-Byte Viewport-Relative Cursors (`OpCursor` / `0x06`)**: Live cursor pings send viewport-relative `int16` offsets (`8` bytes total) rather than full 64-bit coordinates.
- **Fast Bulk Chunks**: Lightly-touched chunks stream via `OpChunkSparse` (`5 bytes/pixel`, zero PNG decode), while dense chunks stream via `OpChunkPNG` (`1/2/4/8`-bit paletted or RGB PNG decoded off-thread via `createImageBitmap`).

## SQLite Schema

- `chunks (cx INTEGER, cy INTEGER, version INTEGER, updated_at INTEGER, png BLOB, PRIMARY KEY (cx, cy)) WITHOUT ROWID`
- `chat_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, rx INTEGER, ry INTEGER, x INTEGER, y INTEGER, username TEXT, message TEXT, created_at INTEGER)` indexed on `(rx, ry, id DESC)`
- `bookmarks (tag TEXT PRIMARY KEY, x INTEGER, y INTEGER, visits INTEGER, last_visited INTEGER) WITHOUT ROWID`

## Quick Start

```powershell
# Install TypeScript / esbuild dev dependencies (once)
npm install

# Run TS tests, Go vet, and Go unit/integration tests
.\build.ps1 test

# Bundle web/src/*.ts -> web/static/app.js and build binary into build/bin/pixelparty.exe
.\build.ps1 build

# Start server (default http://localhost:8080)
.\build.ps1 run
```

Frontend npm scripts:

- `npm run typecheck` — run `tsc --noEmit` across `web/src/**/*.ts`
- `npm run build` — typecheck and bundle `web/src/app.ts` into `web/static/app.js`
- `npm run watch` — watch and rebundle TypeScript changes during development
- `npm test` — run `node --test web/src/*.test.ts`

Flags:

- `-addr :8080` — HTTP listen address
- `-db pixelparty.db` — SQLite file path
- `-web-dir ""` — Optional directory to override embedded static assets during development
- `-max-chunks 2048` — Maximum chunks kept in the RAM LRU cache
- `-rate-limit=true` — Enable HTTP and WebSocket rate limiting
- `-trust-proxy=false` — Trust `X-Real-IP` / `X-Forwarded-For` headers from a reverse proxy for client IP rate limiting
- `-max-conns 2000` — Maximum total concurrent WebSocket connections (`0` = unlimited)
- `-max-conns-per-ip 20` — Maximum concurrent WebSocket connections per client IP (`0` = unlimited)
- `-twitch-client-id ""` (`TWITCH_CLIENT_ID`) — Twitch OAuth 2.0 Client ID (enables Twitch login when set)
- `-twitch-client-secret ""` (`TWITCH_CLIENT_SECRET`) — Twitch OAuth 2.0 Client Secret (optional for public PKCE clients)
- `-base-url ""` (`PIXELPARTY_BASE_URL`) — Public base URL (e.g. `https://pixelparty.mrpoundsign.com`; defaults to `http://localhost:<port>` when Twitch auth is enabled)
- `-twitch-redirect-uri ""` (`TWITCH_REDIRECT_URI`) — Explicit Twitch OAuth redirect URI (defaults to `<base-url>/auth/twitch/callback`; root-path URIs like `http://localhost` or `https://pixelparty.mrpoundsign.com` are also supported)
- `-starter-size 1024` (`PIXELPARTY_STARTER_SIZE`) — Guest starter area size when Twitch auth is active (`0` = unrestricted); the starter area cannot be claimed
- `-starter-tag welcome` (`PIXELPARTY_STARTER_TAG`) — Hashtag bookmark to center the starter area on (empty = origin `(0, 0)`)
- `-allow-guest-draw=true` (`PIXELPARTY_ALLOW_GUEST_DRAW`) — Allow unauthenticated guests to draw and chat inside the starter area when Twitch auth is active (guests can view any linked coordinates read-only)
- `-starter-refresh-idle 30m` (`PIXELPARTY_STARTER_REFRESH_IDLE`) — Reset the starter area to the `"WELCOME TO PIXELPARTY!"` banner + logo after this duration with no edits inside it (`0` = disabled)
- `-chunk-expire 168h` (`PIXELPARTY_CHUNK_EXPIRE`) — Clear unvisited, unclaimed chunks older than this duration while preserving all active claims and the starter area (`0` = disabled)
