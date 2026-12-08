# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- **30-Minute `#welcome` Starter Area Auto-Refresh**: Clears the starter area after 30 minutes of inactivity (`-starter-refresh-idle` / `PIXELPARTY_STARTER_REFRESH_IDLE`, default `30m`), paints a centered pixel-art `"WELCOME TO PIXELPARTY!"` banner with the PixelParty logo, and broadcasts the refreshed chunks live to connected viewers.
- **Personal Claim PNG Export**: Added a `My Claim` preset in the Export PNG modal, an `Export PNG` button on your owned claim card in the Claims modal, and `/api/export?claim=<owner|mine>` endpoint support producing `pixelparty_claim_<owner>.png`.

## v0.1.0 — 2026-12-07

### Added
- **Infinite 64-bit SQLite Canvas & Binary Protocol**: Sparse/paletted `256×256` chunk persistence (`modernc.org/sqlite`), compact binary WebSocket sync, regional 3×3 live cursor/chat broadcasting (`2048×2048` cells), hashtag coordinate hashing (`#tag` / `#@x,y`), and chunked PNG export.
- **Strict TypeScript Drawing Workbench**: Pixel pencil, eraser, line, rectangle, ellipse/circle, eyedropper, pan, marquee select (`Copy`, `Cut`, `Delete`, ghost-stamp `Paste` with flip/rotate/`Skip White`), inline SVG tool icons, keyboard hotkeys, and custom high-contrast SVG cursors per mode.
- **Always-On Floating Selectors & Mobile Pinch Zoom**: Compact floating tool/color/brush/zoom popovers docked directly on the canvas across all screen sizes plus two-finger pinch-to-zoom and two-finger pan on touch screens.
- **Land Claims & Collaborator RBAC**: Up to `512×512` plot claiming per user, `admin`/`editor` collaborator roles, signed-in-only open-edit toggle, username claim search, and HTTP/WebSocket rate limiting.
- **Live OBS / Screen Overlays**: Read-only `/overlay/<tag>/<W>x<H>`, `/overlay/<x0>,<y0>..<x1>,<y1>`, and `/overlay/claim/<user>` views up to `1920×1080` with transparent background, cursor display, and HUD options.
- **Twitch OAuth 2.0 + `#welcome` Starter Area**: Optional Twitch PKCE (`S256`) login with HTTP-only session cookies, unclaimable `#welcome` public starter area for guests, and SHA-256 content-hashed asset cache busting plus pixel-art SVG/ICO favicons.
