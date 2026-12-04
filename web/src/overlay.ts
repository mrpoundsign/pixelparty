import { CHUNK_SIZE, chunkOf, localOf, chunkOrigin } from './sha256.ts';
import { rasterizeShape, rasterizeStroke, type PointTuple } from './raster.ts';
import { OP, encodeViewport, decodeMessage, type PixelDelta } from './protocol.ts';
import { applyClaimBoundsToSpec, parseOverlayURL, type OverlaySpec } from './overlay-url.ts';
import { parseClaimDTO, type ClaimDTO } from './claims.ts';

const MAX_LOCAL_CHUNKS = 128;

interface ChunkCacheEntry {
  cx: bigint;
  cy: bigint;
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  version: bigint;
}

interface RemoteCursor {
  clientId: number;
  x: bigint;
  y: bigint;
  r: number;
  g: number;
  b: number;
  username: string;
  seenAt: number;
}

function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing DOM element #${id}`);
  return el as T;
}

function mustContext2D(canvas: HTMLCanvasElement, opts?: CanvasRenderingContext2DSettings): CanvasRenderingContext2D {
  const ctx = canvas.getContext('2d', opts);
  if (!ctx) throw new Error('2D canvas context unavailable');
  return ctx;
}

const stageEl = byId<HTMLElement>('overlay-stage');
const overlayCanvas = byId<HTMLCanvasElement>('overlay-canvas');
const cursorCanvas = byId<HTMLCanvasElement>('cursor-canvas');
const overlayHud = byId<HTMLDivElement>('overlay-hud');
const hudDot = byId<HTMLSpanElement>('hud-dot');
const hudLabel = byId<HTMLSpanElement>('hud-label');

const ctx = mustContext2D(overlayCanvas, { alpha: true });
const cursorCtx = mustContext2D(cursorCanvas, { alpha: true });

let baseSpec: OverlaySpec = parseOverlayURL(window.location.pathname, window.location.search, window.location.hash);
let spec: OverlaySpec = baseSpec;
type ClaimOverlayState = 'none' | 'loading' | 'resolved' | 'missing' | 'no-user';
let claimState: ClaimOverlayState = baseSpec.claimOwner !== null ? 'loading' : 'none';
let claimFetchSeq = 0;

const chunkCache = new Map<string, ChunkCacheEntry>();
const remoteCursors = new Map<number, RemoteCursor>();

let ws: WebSocket | null = null;
let hasConnectedOnce = false;
let reconnectDelayMs = 500;
let renderScheduled = false;

const tmpPixelCanvas = document.createElement('canvas');
tmpPixelCanvas.width = 1;
tmpPixelCanvas.height = 1;
const tmpPixelCtx = mustContext2D(tmpPixelCanvas);
const tmpPixelImg = tmpPixelCtx.createImageData(1, 1);

function keyWhiteEnabled(): boolean {
  return spec.bg !== '#ffffff';
}

function chunkKey(cx: bigint, cy: bigint): string {
  return `${cx},${cy}`;
}

function getOrCreateChunk(cx: bigint, cy: bigint): ChunkCacheEntry {
  const key = chunkKey(cx, cy);
  const existing = chunkCache.get(key);
  if (existing) {
    chunkCache.delete(key);
    chunkCache.set(key, existing);
    return existing;
  }

  const canvas = document.createElement('canvas');
  canvas.width = CHUNK_SIZE;
  canvas.height = CHUNK_SIZE;
  const cctx = mustContext2D(canvas, { willReadFrequently: true });
  if (keyWhiteEnabled()) {
    cctx.clearRect(0, 0, CHUNK_SIZE, CHUNK_SIZE);
  } else {
    cctx.fillStyle = '#ffffff';
    cctx.fillRect(0, 0, CHUNK_SIZE, CHUNK_SIZE);
  }

  const entry: ChunkCacheEntry = { cx, cy, canvas, ctx: cctx, version: 0n };
  chunkCache.set(key, entry);

  while (chunkCache.size > MAX_LOCAL_CHUNKS) {
    const oldestKey = chunkCache.keys().next().value;
    if (oldestKey !== undefined) chunkCache.delete(oldestKey);
    else break;
  }
  return entry;
}

function setPixelInChunk(wx: bigint, wy: bigint, r: number, g: number, b: number): void {
  const entry = getOrCreateChunk(chunkOf(wx), chunkOf(wy));
  const transparent = keyWhiteEnabled() && r === 255 && g === 255 && b === 255;
  tmpPixelImg.data[0] = transparent ? 0 : r;
  tmpPixelImg.data[1] = transparent ? 0 : g;
  tmpPixelImg.data[2] = transparent ? 0 : b;
  tmpPixelImg.data[3] = transparent ? 0 : 255;
  entry.ctx.putImageData(tmpPixelImg, localOf(wx), localOf(wy));
}

function applyPixelBatchLocal(baseX: bigint, baseY: bigint, pixels: readonly PixelDelta[]): void {
  if (pixels.length === 0) return;
  if (pixels.length <= 64) {
    for (const p of pixels) {
      setPixelInChunk(baseX + BigInt(p.dx), baseY + BigInt(p.dy), p.r, p.g, p.b);
    }
    return;
  }

  const keyWhite = keyWhiteEnabled();
  const byChunk = new Map<
    string,
    { cx: bigint; cy: bigint; items: { lx: number; ly: number; r: number; g: number; b: number }[] }
  >();
  for (const p of pixels) {
    const wx = baseX + BigInt(p.dx);
    const wy = baseY + BigInt(p.dy);
    const cx = chunkOf(wx);
    const cy = chunkOf(wy);
    const key = chunkKey(cx, cy);
    let bucket = byChunk.get(key);
    if (!bucket) {
      bucket = { cx, cy, items: [] };
      byChunk.set(key, bucket);
    }
    bucket.items.push({ lx: localOf(wx), ly: localOf(wy), r: p.r, g: p.g, b: p.b });
  }

  for (const bucket of byChunk.values()) {
    const entry = getOrCreateChunk(bucket.cx, bucket.cy);
    const imgData = entry.ctx.getImageData(0, 0, CHUNK_SIZE, CHUNK_SIZE);
    const data = imgData.data;
    for (const it of bucket.items) {
      const off = (it.ly * CHUNK_SIZE + it.lx) * 4;
      const transparent = keyWhite && it.r === 255 && it.g === 255 && it.b === 255;
      data[off] = transparent ? 0 : it.r;
      data[off + 1] = transparent ? 0 : it.g;
      data[off + 2] = transparent ? 0 : it.b;
      data[off + 3] = transparent ? 0 : 255;
    }
    entry.ctx.putImageData(imgData, 0, 0);
  }
}

function updateFitLayout(): void {
  overlayCanvas.className = `fit-${spec.fit}`;
  if (spec.fit === 'pixel') {
    const scale = Math.max(
      1,
      Math.floor(Math.min(window.innerWidth / spec.viewW, window.innerHeight / spec.viewH))
    );
    overlayCanvas.style.width = `${spec.viewW * scale}px`;
    overlayCanvas.style.height = `${spec.viewH * scale}px`;
  } else {
    overlayCanvas.style.width = '';
    overlayCanvas.style.height = '';
  }

  if (spec.cursors) {
    const sw = Math.max(1, stageEl.clientWidth || window.innerWidth);
    const sh = Math.max(1, stageEl.clientHeight || window.innerHeight);
    if (cursorCanvas.width !== sw || cursorCanvas.height !== sh) {
      cursorCanvas.width = sw;
      cursorCanvas.height = sh;
    }
  }
}

function effectiveClaimOwner(s: OverlaySpec): string {
  if (s.claimOwner === null) return '';
  const explicit = s.claimOwner.trim();
  if (explicit) return explicit;
  return (localStorage.getItem('pixelparty_username') || '').trim();
}

function formatSpecLocation(s: OverlaySpec): string {
  if (s.claimOwner !== null) {
    const owner = effectiveClaimOwner(s);
    return owner ? `claim:${owner}` : 'claim';
  }
  if (s.isOrigin) return '#origin';
  if (s.tag) return `#${s.tag}`;
  return `@${s.targetX},${s.targetY}`;
}

function updateHUD(online: boolean): void {
  overlayHud.hidden = !spec.hud;
  if (!spec.hud) return;
  hudDot.classList.toggle('is-online', online);
  hudDot.classList.toggle('is-offline', !online);
  const loc = formatSpecLocation(spec);
  if (baseSpec.claimOwner !== null && claimState !== 'resolved') {
    const statusSuffix =
      claimState === 'no-user'
        ? ' · set username'
        : claimState === 'missing'
          ? ' · no claim yet'
          : ' · loading claim...';
    hudLabel.textContent = `${loc}${statusSuffix}${online ? '' : ' · reconnecting'}`;
    return;
  }
  hudLabel.textContent = `${loc} · ${spec.viewW}×${spec.viewH}${online ? '' : ' · reconnecting'}`;
}

function applySpecVisuals(): void {
  if (overlayCanvas.width !== spec.viewW || overlayCanvas.height !== spec.viewH) {
    overlayCanvas.width = spec.viewW;
    overlayCanvas.height = spec.viewH;
  }

  const isTransparent = spec.bg === 'transparent';
  document.documentElement.classList.toggle('is-transparent', isTransparent);
  document.body.style.backgroundColor = isTransparent ? '' : spec.bg;

  cursorCanvas.hidden = !spec.cursors;
  updateFitLayout();
  updateHUD(ws !== null && ws.readyState === WebSocket.OPEN);

  const locTitle = formatSpecLocation(spec);
  document.title = `PixelParty Overlay — ${locTitle} (${spec.viewW}×${spec.viewH})`;
}

function computeContentBox(): { ox: number; oy: number; sx: number; sy: number } {
  const stageRect = stageEl.getBoundingClientRect();
  const rect = overlayCanvas.getBoundingClientRect();
  const relLeft = rect.left - stageRect.left;
  const relTop = rect.top - stageRect.top;
  const cw = spec.viewW;
  const ch = spec.viewH;

  if (spec.fit === 'pixel' || spec.fit === 'fill') {
    return { ox: relLeft, oy: relTop, sx: rect.width / cw, sy: rect.height / ch };
  }
  const scale =
    spec.fit === 'cover'
      ? Math.max(rect.width / cw, rect.height / ch)
      : Math.min(rect.width / cw, rect.height / ch);
  const dw = cw * scale;
  const dh = ch * scale;
  return {
    ox: relLeft + (rect.width - dw) / 2,
    oy: relTop + (rect.height - dh) / 2,
    sx: scale,
    sy: scale,
  };
}

function renderCursors(): void {
  if (!spec.cursors) return;
  const w = cursorCanvas.width;
  const h = cursorCanvas.height;
  cursorCtx.clearRect(0, 0, w, h);

  const box = computeContentBox();
  const now = Date.now();
  cursorCtx.font = '600 11px system-ui, sans-serif';

  for (const [id, cur] of remoteCursors.entries()) {
    if (now - cur.seenAt > 8000) {
      remoteCursors.delete(id);
      continue;
    }
    const rx = Number(cur.x - spec.camX);
    const ry = Number(cur.y - spec.camY);
    if (rx < -20 || ry < -20 || rx > spec.viewW + 20 || ry > spec.viewH + 20) continue;

    const px = box.ox + rx * box.sx;
    const py = box.oy + ry * box.sy;
    const dotW = Math.max(4, box.sx);
    const dotH = Math.max(4, box.sy);

    cursorCtx.fillStyle = `rgb(${cur.r}, ${cur.g}, ${cur.b})`;
    cursorCtx.strokeStyle = '#ffffff';
    cursorCtx.lineWidth = 1.5;
    cursorCtx.fillRect(px, py, dotW, dotH);
    cursorCtx.strokeRect(px, py, dotW, dotH);

    const labelW = cursorCtx.measureText(cur.username).width + 10;
    const lx = Math.min(w - labelW - 4, px + dotW + 4);
    const ly = Math.max(16, py - 4);
    cursorCtx.fillStyle = 'rgba(15, 23, 42, 0.85)';
    cursorCtx.fillRect(lx, ly - 13, labelW, 16);
    cursorCtx.fillStyle = '#f8fafc';
    cursorCtx.fillText(cur.username, lx + 5, ly - 1);
  }
}

function scheduleRender(): void {
  if (renderScheduled) return;
  renderScheduled = true;
  requestAnimationFrame(() => {
    renderScheduled = false;
    renderAll();
  });
}

function renderAll(): void {
  const w = overlayCanvas.width;
  const h = overlayCanvas.height;
  if (spec.bg === 'transparent') {
    ctx.clearRect(0, 0, w, h);
  } else {
    ctx.fillStyle = spec.bg;
    ctx.fillRect(0, 0, w, h);
  }
  ctx.imageSmoothingEnabled = false;

  if (baseSpec.claimOwner !== null && claimState !== 'resolved') {
    if (spec.cursors) {
      cursorCtx.clearRect(0, 0, cursorCanvas.width, cursorCanvas.height);
    }
    return;
  }

  const minCX = chunkOf(spec.camX);
  const maxCX = chunkOf(spec.camX + BigInt(spec.viewW - 1));
  const minCY = chunkOf(spec.camY);
  const maxCY = chunkOf(spec.camY + BigInt(spec.viewH - 1));

  for (let cy = minCY; cy <= maxCY; cy++) {
    for (let cx = minCX; cx <= maxCX; cx++) {
      const entry = chunkCache.get(chunkKey(cx, cy));
      if (!entry) continue;
      const dx = Number(chunkOrigin(cx) - spec.camX);
      const dy = Number(chunkOrigin(cy) - spec.camY);
      ctx.drawImage(entry.canvas, dx, dy);
    }
  }

  renderCursors();
}

function sendViewport(): void {
  if (baseSpec.claimOwner !== null && claimState !== 'resolved') return;
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(encodeViewport(spec.camX, spec.camY, spec.viewW, spec.viewH));
}

async function resolveClaimTarget(): Promise<void> {
  if (baseSpec.claimOwner === null) {
    claimState = 'none';
    spec = baseSpec;
    return;
  }

  const owner = effectiveClaimOwner(baseSpec);
  if (!owner) {
    claimFetchSeq++;
    claimState = 'no-user';
    spec = baseSpec;
    chunkCache.clear();
    remoteCursors.clear();
    applySpecVisuals();
    scheduleRender();
    return;
  }

  const seq = ++claimFetchSeq;
  if (claimState === 'none' || claimState === 'no-user') {
    claimState = 'loading';
    applySpecVisuals();
  }

  try {
    const res = await fetch(`/api/claims?owner=${encodeURIComponent(owner)}`, { cache: 'no-store' });
    if (seq !== claimFetchSeq || !res.ok) return;
    const data = (await res.json()) as { claim: ClaimDTO | null };
    if (seq !== claimFetchSeq) return;

    if (data.claim) {
      const parsed = parseClaimDTO(data.claim);
      const nextSpec = applyClaimBoundsToSpec(baseSpec, parsed);
      const changed =
        claimState !== 'resolved' ||
        nextSpec.camX !== spec.camX ||
        nextSpec.camY !== spec.camY ||
        nextSpec.viewW !== spec.viewW ||
        nextSpec.viewH !== spec.viewH ||
        nextSpec.claimOwner !== spec.claimOwner;
      spec = nextSpec;
      claimState = 'resolved';
      if (changed) {
        remoteCursors.clear();
      }
      applySpecVisuals();
      scheduleRender();
      if (changed) {
        sendViewport();
      }
    } else {
      claimState = 'missing';
      spec = baseSpec;
      chunkCache.clear();
      remoteCursors.clear();
      applySpecVisuals();
      scheduleRender();
    }
  } catch {
    // Keep existing state on transient network error; reconnect or CLAIMS_CHANGED will retry.
  }
}

function connectWS(): void {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new WebSocket(`${proto}//${window.location.host}/ws?mode=overlay`);
  socket.binaryType = 'arraybuffer';
  ws = socket;

  socket.addEventListener('open', () => {
    if (ws !== socket) return;
    reconnectDelayMs = 500;
    const reconnected = hasConnectedOnce;
    if (hasConnectedOnce) {
      chunkCache.clear();
      scheduleRender();
    }
    hasConnectedOnce = true;
    updateHUD(true);
    if (reconnected && baseSpec.claimOwner !== null) {
      void resolveClaimTarget();
    }
    sendViewport();
  });

  socket.addEventListener('message', async (event) => {
    if (!(event.data instanceof ArrayBuffer)) return;
    let msg;
    try {
      msg = decodeMessage(event.data);
    } catch {
      return;
    }

    switch (msg.op) {
      case OP.CHUNK_PNG:
        if ('png' in msg) {
          const entry = getOrCreateChunk(msg.cx, msg.cy);
          if (msg.version <= entry.version) break;
          entry.version = msg.version;
          try {
            const copy = new Uint8Array(msg.png.byteLength);
            copy.set(msg.png);
            const blob = new Blob([copy.buffer], { type: 'image/png' });
            const bmp = await createImageBitmap(blob);
            if (entry.version !== msg.version) {
              bmp.close();
              break;
            }
            entry.ctx.clearRect(0, 0, CHUNK_SIZE, CHUNK_SIZE);
            entry.ctx.drawImage(bmp, 0, 0);
            bmp.close();

            if (keyWhiteEnabled()) {
              const imgData = entry.ctx.getImageData(0, 0, CHUNK_SIZE, CHUNK_SIZE);
              const d = imgData.data;
              for (let i = 0; i < d.length; i += 4) {
                if (d[i] === 255 && d[i + 1] === 255 && d[i + 2] === 255) {
                  d[i + 3] = 0;
                }
              }
              entry.ctx.putImageData(imgData, 0, 0);
            }
            scheduleRender();
          } catch {
            // Ignore malformed chunk PNG
          }
        }
        break;

      case OP.CHUNK_SPARSE:
        if ('pixels' in msg && 'cx' in msg) {
          const entry = getOrCreateChunk(msg.cx, msg.cy);
          const keyWhite = keyWhiteEnabled();
          if (msg.pixels.length === 0) {
            entry.version = 0n;
            if (keyWhite) {
              entry.ctx.clearRect(0, 0, CHUNK_SIZE, CHUNK_SIZE);
            } else {
              entry.ctx.fillStyle = '#ffffff';
              entry.ctx.fillRect(0, 0, CHUNK_SIZE, CHUNK_SIZE);
            }
            scheduleRender();
            break;
          }
          if (msg.version <= entry.version) break;
          entry.version = msg.version;
          const imgData = entry.ctx.createImageData(CHUNK_SIZE, CHUNK_SIZE);
          if (!keyWhite) {
            imgData.data.fill(255);
          }
          for (const px of msg.pixels) {
            if (keyWhite && px.r === 255 && px.g === 255 && px.b === 255) continue;
            const off = (px.ly * CHUNK_SIZE + px.lx) * 4;
            imgData.data[off] = px.r;
            imgData.data[off + 1] = px.g;
            imgData.data[off + 2] = px.b;
            imgData.data[off + 3] = 255;
          }
          entry.ctx.putImageData(imgData, 0, 0);
          scheduleRender();
        }
        break;

      case OP.PIXEL_BATCH_BROADCAST:
        if ('pixels' in msg && 'baseX' in msg) {
          applyPixelBatchLocal(msg.baseX, msg.baseY, msg.pixels);
          scheduleRender();
        }
        break;

      case OP.STROKE_BROADCAST:
        if ('points' in msg && 'size' in msg) {
          try {
            const pts: PointTuple[] = msg.points.map((d) => [msg.baseX + BigInt(d.dx), msg.baseY + BigInt(d.dy)]);
            const pixels = rasterizeStroke(pts, msg.size);
            for (const [px, py] of pixels) {
              setPixelInChunk(px, py, msg.r, msg.g, msg.b);
            }
            scheduleRender();
          } catch {
            // Ignore invalid stroke broadcast
          }
        }
        break;

      case OP.SHAPE_BROADCAST:
        if ('tool' in msg) {
          try {
            const pts = rasterizeShape(msg.tool, msg.x0, msg.y0, msg.x1, msg.y1, msg.size);
            for (const [px, py] of pts) {
              setPixelInChunk(px, py, msg.r, msg.g, msg.b);
            }
            scheduleRender();
          } catch {
            // Ignore invalid shape broadcast
          }
        }
        break;

      case OP.CURSOR_BROADCAST:
        if (spec.cursors && 'x' in msg) {
          remoteCursors.set(msg.clientId, { ...msg, seenAt: Date.now() });
          scheduleRender();
        }
        break;

      case OP.CURSOR_LEAVE:
        if (spec.cursors && 'clientId' in msg && !('x' in msg)) {
          if (remoteCursors.delete(msg.clientId)) {
            scheduleRender();
          }
        }
        break;

      case OP.CLAIMS_CHANGED:
        if (baseSpec.claimOwner !== null) {
          void resolveClaimTarget();
        }
        break;
    }
  });

  socket.addEventListener('close', () => {
    if (ws !== socket) return;
    ws = null;
    updateHUD(false);
    const delay = reconnectDelayMs;
    reconnectDelayMs = Math.min(5000, Math.round(reconnectDelayMs * 1.5));
    setTimeout(connectWS, delay);
  });
}

window.addEventListener('resize', () => {
  updateFitLayout();
  renderCursors();
});

window.addEventListener('hashchange', () => {
  baseSpec = parseOverlayURL(window.location.pathname, window.location.search, window.location.hash);
  spec = baseSpec;
  claimState = baseSpec.claimOwner !== null ? 'loading' : 'none';
  claimFetchSeq++;
  chunkCache.clear();
  remoteCursors.clear();
  applySpecVisuals();
  scheduleRender();
  if (baseSpec.claimOwner !== null) {
    void resolveClaimTarget();
  } else {
    sendViewport();
  }
});

window.addEventListener('storage', (e) => {
  if (e.key === 'pixelparty_username' && baseSpec.claimOwner === '') {
    void resolveClaimTarget();
  }
});

applySpecVisuals();
scheduleRender();
connectWS();
if (baseSpec.claimOwner !== null) {
  void resolveClaimTarget();
}

setInterval(() => {
  if (spec.cursors && remoteCursors.size > 0) renderCursors();
}, 2000);
