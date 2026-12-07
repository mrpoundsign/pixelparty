# Ticket 001: Twitch OAuth 2.0 Login & Unauthenticated Starter Area

- **ID**: `001`
- **Status**: Implemented (deployment pending)
- **Type**: Feature
- **Priority**: Medium
- **Created**: 2026-12-03

---

## Summary & Motivation

Currently, PixelParty uses a zero-auth prototyping identity (`localStorage` display name, `X-PixelParty-User` HTTP header, and `OpHello` WebSocket frames). Anyone can spoof any username to draw inside protected claims, manage claim collaborators, or spam chat/canvas across the full 64-bit world.

This ticket adds **optional Twitch OAuth 2.0 authentication** and an **independently optional starter-area restriction** centered around `(0, 0)` (default `1024×1024`, i.e., `[-512, 511]`) for unauthenticated ("guest") users:
- **OAuth Disabled (Default when unconfigured)**: Preserves today's zero-auth `localStorage` / `OpHello` / `X-PixelParty-User` workflow seamlessly for local development and private/trusted deployments.
- **OAuth Enabled, No Starter Fence (`-starter-size=0`)**: Users can sign in with Twitch for verified identity and claim ownership, while guests remain unrestricted on the canvas.
- **OAuth Enabled + Starter Fence (`-starter-size > 0`, default `1024`)**: Guests are bounded to the starter area around `(0, 0)`, and logged-in Twitch users unlock full 64-bit world exploration, verified identity across chat/cursors/claims, and claim ownership/RBAC.

---

## Part 1 — Twitch OAuth 2.0 Authentication

### OAuth Flow & Endpoints
Implement standard Twitch OAuth 2.0 Authorization Code flow (with PKCE + CSRF `state` cookie) using Go stdlib `net/http` (no external OAuth dependencies):
- `GET /auth/twitch/login` — Generates CSRF `state` + PKCE `code_verifier`/`code_challenge`, stores short-lived `HttpOnly` cookie, redirects to `https://id.twitch.tv/oauth2/authorize` (minimal identity scope, e.g., `user:read:email` or empty scope if only public Helix user lookup is needed).
- `GET /auth/twitch/callback` — Validates `state`, exchanges authorization `code` at `https://id.twitch.tv/oauth2/token`, fetches user profile from `https://api.twitch.tv/helix/users`, upserts user in SQLite, creates session, sets session cookie, and redirects back to `/`.
- `POST /auth/logout` — Deletes session row from SQLite and clears the session cookie.
- `GET /api/me` — Returns current session status (`authenticated`, `user`: `{ id, login, displayName, avatarUrl }`, `authEnabled`, `starterBounds`).

### Session Persistence (`internal/store/sqlite.go`)
- Add SQLite tables:
  - `users (twitch_id TEXT PRIMARY KEY, login TEXT NOT NULL, display_name TEXT NOT NULL, avatar_url TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`
  - `sessions (token_hash TEXT PRIMARY KEY, twitch_id TEXT NOT NULL, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL, FOREIGN KEY (twitch_id) REFERENCES users(twitch_id) ON DELETE CASCADE)`
- Session cookie attributes: `HttpOnly`, `SameSite=Lax`, `Path=/`, and `Secure` (enabled when `-base-url` uses `https://` or configured via flag).
- Store SHA-256 hash of a 32-byte `crypto/rand` session token in SQLite; periodically prune expired sessions.

### Server-Trusted Identity (`internal/hub/hub.go`, `internal/server/server.go`)
- **WebSocket (`HandleWS`)**: Resolve authenticated Twitch user from the session cookie during the HTTP upgrade request; store `authenticated bool`, `twitchID string`, and `username` on `Client`. Ignore client-supplied `OpHello` username overrides when authenticated (or deprecate `OpHello` name changes when auth is active).
- **Claims (`internal/claims`, `internal/server`)**:
  - Require an authenticated session for mutating claim endpoints (`POST /api/claims`, `DELETE /api/claims/{id}`, `PUT /api/claims/{id}/members`, `DELETE /api/claims/{id}/members/{username}`) and `GET /api/claims?mine=1`.
  - Stop trusting the spoofable `X-PixelParty-User` header when auth is enabled.
  - Tie claim ownership and collaborator keys to verified Twitch identities (note: plan migration/compatibility for any existing prototype `owner_key` rows in `claims` / `claim_members`).

### Configuration & Rate Limiting (`cmd/pixelparty/main.go`, `internal/ratelimit`)
- Add CLI flags / env var fallbacks:
  - `-twitch-client-id` (`TWITCH_CLIENT_ID`)
  - `-twitch-client-secret` (`TWITCH_CLIENT_SECRET`)
  - `-base-url` (`PIXELPARTY_BASE_URL`, e.g., `http://localhost:8080`)
  - **Opt-in by default**: When Twitch OAuth credentials are unset, OAuth routes return `404`/`503` (disabled), `GET /api/me` reports `authEnabled: false`, and the server runs in classic zero-auth mode (`localStorage` / `OpHello` / `X-PixelParty-User`).
- Apply HTTP write/auth rate limits (`HTTPWrite` or dedicated auth limiter) on `/auth/twitch/login`, `/auth/twitch/callback`, and `/auth/logout`.

---

## Part 2 — Optional Unauthenticated Guest Starter Area

### Starter Area Bounds (`internal/coord`, `cmd/pixelparty/main.go`)
- Define an optional configurable square bounding box centered at `(0, 0)` via `-starter-size` (default `1024` -> `1024×1024` pixels, `[-512, 511]` = `4×4` chunks; `0` = disabled/unrestricted).
- When OAuth is disabled (`authEnabled == false`), starter-area restrictions are automatically inactive even if `-starter-size` is non-zero (so local/unconfigured instances aren't locked out of the world).

### Server-Side Enforcement (`internal/hub/hub.go`)
- **Viewport (`handleViewport`)**:
  - For unauthenticated regular clients, clamp requested `(camX, camY)` and `(viewW, viewH)` to the starter area (or reject out-of-bounds viewports with a clear `OpError` prompting Twitch login) before subscribing to `chunkSubs` and `regionSubs`.
- **Drawing (`handlePixelBatch`, `handleShape`, `handleStroke`)**:
  - Enforce starter bounds on all target pixel coordinates alongside `pointNearViewport`, ensuring guests cannot paint outside the starter box even using the `viewportEditMargin` (`256px`) or crafted binary frames.
  - Reject out-of-bounds drawing with `OpError` (`"Sign in with Twitch to draw outside the starter area"`) and trigger chunk resync if needed.
- **Read-Only Overlay Exemption**:
  - Keep read-only OBS/screen `/overlay` WebSocket connections (`?mode=overlay`) exempt from starter-area restrictions so streamer overlays continue rendering any `#hashtag` or `@x,y` coordinate without session cookies.

### Frontend UX (`web/src/app.ts`, `web/static/index.html`, `web/static/styles.css`)
- Fetch `/api/me` on startup (`authEnabled`, `authenticated`, `user`, `starterBounds`).
- When `authEnabled` is `false`: hide Twitch login/logout controls and keep the existing editable username dialog (`localStorage` + `OpHello`) and unrestricted canvas behavior.
- When `authEnabled` is `true`:
  - Replace editable free-text username input when logged in with a Twitch user badge + **Log out** button; when signed out, show a **Sign in with Twitch** button in the top bar.
  - If signed out and `starterBounds` is non-null:
    - Render a subtle visual border/overlay on the canvas showing the starter area boundary.
    - Clamp panning to the starter area and show a toast/prompt to sign in with Twitch when attempting to pan outside, jump to `#hashtag` / `@x,y` coordinates outside the starter area, or create/manage claims.

---

## Open Questions / Decisions

1. **Guest Permissions Inside Starter Area**: Can guests draw and chat inside the starter area (perhaps with stricter guest rate limits / `-allow-guest-draw=true`), or should guests be view-only until they sign in with Twitch?
2. **HTTP Read Endpoints for Guests**: Should `/api/chunk` and `/api/export` remain public read-only across the whole world (needed for previews/sharing) or also enforce starter bounds when unauthenticated?
3. **Username Migration for Claims**: Clear/reset prototype claims on first OAuth deploy, or map matching lowercase Twitch `login` names to existing `owner_key` rows?

---

## Acceptance Criteria & Test Plan

- [x] When Twitch OAuth flags/env vars are unset, the server runs in classic zero-auth mode (`authEnabled: false`) with zero breaking changes to existing workflows or tests.
- [x] Twitch OAuth 2.0 login (`/auth/twitch/login`, `/auth/twitch/callback`), `/auth/logout`, and `/api/me` work end-to-end when enabled, verified with mocked Twitch token/Helix endpoints in tests.
- [x] CSRF `state` mismatch and invalid/expired sessions are rejected cleanly (`401`/`400`); session cookies use `HttpOnly` and `SameSite=Lax`.
- [x] Rate limiting is applied to `/auth/twitch/*` endpoints.
- [x] Claims mutations reject unauthenticated callers (`401`) and never trust spoofable `X-PixelParty-User` headers when auth is enabled.
- [x] Starter area enforcement is independently toggleable (`-starter-size=0` disables it; default `1024` covers `[-512, 511]`); when enabled with auth active, unauthenticated WebSocket clients cannot subscribe to viewports or apply pixels/shapes/strokes outside the starter area (verified by `internal/hub` integration tests).
- [x] Authenticated WebSocket clients can pan and draw across the full 64-bit world.
- [x] Read-only `/overlay` WebSocket connections (`?mode=overlay`) continue to work at arbitrary coordinates without authentication.
- [x] Frontend UI hides Twitch/starter UI when `authEnabled: false`, shows Twitch login/logout state when enabled, and displays starter boundary + sign-in prompts only when `starterBounds` is active and signed out.
