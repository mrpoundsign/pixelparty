# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- **Magic Wand & Arbitrary Selections**: Added the **Wand** (`W`) tool for contiguous same-color pixel selections (with the same bounds and 16,384 px limits as Bucket Fill), plus `Shift+Click` (Wand) and `Shift+Drag` (Select) to union into arbitrary pixel-masked selections.
- **Brush Opacity Slider**: Added a compact `5%–100%` Opacity slider inside the Color & Palette popover that alpha-blends strokes, shapes, and bucket fills against underlying pixels without compounding during a stroke.
- **Unvisited Area Expiration (Except Claims)**: Tracks per-chunk visit timestamps (`last_visited`) and periodically clears unvisited, unclaimed chunks after 7 days (`-chunk-expire` / `PIXELPARTY_CHUNK_EXPIRE`, default `168h`), while preserving all land claims, active viewer areas, and the `#welcome` starter area.

### Changed
- **Brand Tagline**: Updated the header subtitle and page title to `"Live Multiplayer Pixel Art"`.
- **Selection Paint Masking & Shade Brush Precision**: Active marquee selections (`S`) now clip Pencil, Eraser, Shade, Shapes, and Bucket Fill strictly inside the selected rectangle; the Shade (`D`) cursor uses a centered crosshair with a smaller half-shaded badge, auto-activates when toggling `Shade: Darken`, and samples underlying composite artwork when shading on draft layers.

### Fixed
- **Near-White/Near-Black Shade Brush Saturation**: Clamped `shadeColor` saturation against source RGB chroma so darkening off-by-1 near-white pixels (or lightening near-black pixels) produces neutral grays instead of pastel pink or red spikes.
- **Crosshair Cursor Hotspot Alignment**: Replaced SVG crosshair cursors (`Shade`, `Line`, `Square`, `Circle`, `Select`, `Paste`) with native multi-resolution `.cur` files (`32×32`, `48×48`, `64×64` + embedded centered hotspots and center dots, plus `25×25` SVG fallback) so click targets stay dead-center across Windows DPI scaling and browser zoom.
- **Symmetry Axis Placement**: Enabling `Horiz` / `Vert` / `Quad` or clicking `Center Axis` now places the mirror axis on the active selection or current viewport center instead of jumping to an off-screen claim or stale off-screen coordinates, and teleporting re-centers it.

## v0.2.0 — 2026-12-08

### Added
- **Pixel-Art Studio Toolkit**:
  - **Auto-Checkerboarding & Ordered Dithering**: `Solid`, `50% Checker`, `Dual Checker` (alternates Primary/Secondary), `25% Bayer`, and `75% Bayer` world-aligned patterns across Pencil, Bucket Fill, and Shapes.
  - **Client-Side Session Layers & Trace Overlay**: Per-session sparse 64-bit local draft layers (auto-saved in IndexedDB) with visibility, opacity sliders, lock, reorder, merge down (including `Merge ↓` straight into the Live Canvas), clear, 1px auto-outline (for selections, stamps, or layers), a Reference Trace Image loader, and a rate-limit-paced `Commit Layer` / `Commit All` uploader.
  - **Pixel-Perfect Strokes, Symmetry, Shading Brush & Bucket Fill**: 1px L-corner cleanup, draggable Horizontal/Vertical/Quad mirror lines (`Center Axis`), Hue-Shift Shading brush (`D` / `Shift` to invert), bounded Flood Fill (`B`, aborting cleanly on open/oversized regions), and rate-limit release lock with live warning banner.
  - **Primary/Secondary Colors, Curated Palettes, Undo/Redo & 1× Preview**: Swappable Primary/Secondary slots (`X`), Recent colors strip, built-in PICO-8 / Sweetie 16 / Endesga 32 / Apollo / GameBoy presets plus Lospec `.hex`/`.gpl` import, local `Ctrl+Z` / `Ctrl+Y` Undo/Redo, configurable `8×8`–`64×64` Tile Sub-Grid, and a draggable `1× Preview` minimap window.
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
