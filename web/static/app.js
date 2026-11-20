import {
  CHUNK_SIZE,
  MAX_EXPORT_W,
  MAX_EXPORT_H,
  MAX_VIEWPORT_W,
  MAX_VIEWPORT_H,
  MIN_WORLD,
  MAX_WORLD,
  chunkOf,
  localOf,
  chunkOrigin,
  regionOf,
  clampWorld,
  hashBookmark,
  parseHashTarget,
} from './sha256.js';
import {
  TOOL,
  MAX_STROKE_POINTS,
  rasterizeShape,
  rasterizeStroke,
  brushDisk,
  constrainLine45,
  constrainSquare,
} from './raster.js';
import {
  OP,
  encodeHello,
  encodeViewport,
  encodeStroke,
  encodeShape,
  encodeChatSend,
  encodeCursor,
  decodeMessage,
} from './protocol.js';

const PALETTE = [
  '#000000', '#1e293b', '#475569', '#94a3b8', '#cbd5e1', '#ffffff', '#ef4444', '#f97316',
  '#f59e0b', '#eab308', '#84cc16', '#22c55e', '#10b981', '#14b8a6', '#06b6d4', '#0ea5e9',
  '#3b82f6', '#6366f1', '#8b5cf6', '#a855f7', '#d946ef', '#ec4899', '#f43f5e', '#881337',
  '#7c2d12', '#78350f', '#365314', '#14532d', '#164e63', '#1e3a8a', '#3b0764', '#500724',
];

const ZOOM_LEVELS = [1, 2, 4, 8, 16];
const MAX_LOCAL_CHUNKS = 128;

// DOM refs
const stageFrame = document.getElementById('stage-frame');
const pixelCanvas = document.getElementById('pixel-canvas');
const overlayCanvas = document.getElementById('overlay-canvas');
const pixelCtx = pixelCanvas.getContext('2d', { alpha: false });
const overlayCtx = overlayCanvas.getContext('2d');
const toastEl = document.getElementById('toast');

const locationLabel = document.getElementById('location-label');
const connDot = document.getElementById('conn-dot');
const presenceText = document.getElementById('presence-text');
const usernameLabel = document.getElementById('username-label');
const zoomLabel = document.getElementById('zoom-label');
const telCursor = document.getElementById('tel-cursor');
const telView = document.getElementById('tel-view');
const telChunk = document.getElementById('tel-chunk');
const telRegion = document.getElementById('tel-region');
const chatRegionLabel = document.getElementById('chat-region-label');

const colorPicker = document.getElementById('color-picker');
const colorHex = document.getElementById('color-hex');
const paletteGrid = document.getElementById('palette-swatches');
const optFill = document.getElementById('opt-fill');
const optGrid = document.getElementById('opt-grid');

const chatLog = document.getElementById('chat-log');
const chatForm = document.getElementById('chat-form');
const chatInput = document.getElementById('chat-input');
const recentBookmarksEl = document.getElementById('recent-bookmarks');

// Dialog refs
const userDialog = document.getElementById('user-dialog');
const userForm = document.getElementById('user-form');
const inputUsername = document.getElementById('input-username');

const jumpDialog = document.getElementById('jump-dialog');
const jumpForm = document.getElementById('jump-form');
const inputHashtag = document.getElementById('input-hashtag');
const hashtagPreview = document.getElementById('hashtag-preview');
const inputJumpX = document.getElementById('input-jump-x');
const inputJumpY = document.getElementById('input-jump-y');
const jumpError = document.getElementById('jump-error');

const exportDialog = document.getElementById('export-dialog');
const exportForm = document.getElementById('export-form');
const inputExpX = document.getElementById('input-exp-x');
const inputExpY = document.getElementById('input-exp-y');
const inputExpW = document.getElementById('input-exp-w');
const inputExpH = document.getElementById('input-exp-h');
const exportError = document.getElementById('export-error');
const exportPreviewImg = document.getElementById('export-preview-img');
const exportPlaceholder = document.getElementById('export-preview-placeholder');

// Application state
const state = {
  username: (localStorage.getItem('pixelparty_username') || '').trim() || 'Artist',
  clientId: 0,
  camX: -50n,
  camY: -37n,
  syncedCamX: -50n,
  syncedCamY: -37n,
  zoomIdx: 3, // 8x
  stageW: MAX_VIEWPORT_W,
  stageH: MAX_VIEWPORT_H,
  viewW: 100,
  viewH: 75,
  tool: 'pencil',
  brushSize: 1,
  rgb: { r: 30, g: 41, b: 59 },
  activeTag: '',
  bookmarkCenter: null, // { x: BigInt, y: BigInt }
  hoverWX: 0n,
  hoverWY: 0n,
  spaceHeld: false,
  shiftHeld: false,
  dragging: false,
  dragMode: '', // 'draw' | 'shape' | 'pan' | 'export'
  dragStartWX: 0n,
  dragStartWY: 0n,
  dragEndWX: 0n,
  dragEndWY: 0n,
  lastDrawWX: 0n,
  lastDrawWY: 0n,
  panOriginClientX: 0,
  panOriginClientY: 0,
  panOriginCamX: 0n,
  panOriginCamY: 0n,
  activePointerId: null,
};

const chunkCache = new Map(); // key "cx,cy" -> { cx, cy, canvas, ctx, version }
let pendingStroke = null; // { size, r, g, b, pts: [[BigInt, BigInt]] }
const remoteCursors = new Map(); // clientId -> { clientId, x, y, r, g, b, username, seenAt }

let ws = null;
let reconnectDelayMs = 500;
let viewportSendTimer = null;
let flushFrameScheduled = false;
let renderScheduled = false;
let lastCursorSentAt = 0;
let toastTimer = null;
let exportPreviewURL = '';

// Reusable 1x1 ImageData for fast pixel writes.
const tmpPixelCanvas = document.createElement('canvas');
tmpPixelCanvas.width = 1;
tmpPixelCanvas.height = 1;
const tmpPixelCtx = tmpPixelCanvas.getContext('2d');
const tmpPixelImg = tmpPixelCtx.createImageData(1, 1);

function showToast(msg) {
  toastEl.textContent = msg;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.hidden = true;
  }, 2400);
}

// --- Progressive enhancement fallbacks per modern-web-guidance ---
function initDialogFallbacks() {
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    const outside = (e, dialog) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    for (const dlg of document.querySelectorAll('dialog[closedby="any"]')) {
      let pressedOutside = false;
      dlg.addEventListener('pointerdown', (e) => {
        pressedOutside = outside(e, dlg);
      });
      dlg.addEventListener('pointerup', (e) => {
        if (pressedOutside && outside(e, dlg)) dlg.close();
        pressedOutside = false;
      });
    }
  }

  if (!('commandForElement' in HTMLButtonElement.prototype)) {
    document.addEventListener('click', (e) => {
      const btn = e.target.closest('button[commandfor][command]');
      if (!btn) return;
      const target = document.getElementById(btn.getAttribute('commandfor'));
      if (!target) return;
      const cmd = btn.getAttribute('command');
      if (cmd === 'show-modal' && typeof target.showModal === 'function') {
        target.showModal();
      } else if (cmd === 'close' && typeof target.close === 'function') {
        target.close();
      }
    });
  }

  for (const dlg of document.querySelectorAll('dialog')) {
    dlg.addEventListener('close', () => {
      dlg.returnValue = '';
    });
  }
}

// --- Color helpers ---
function hexToRgb(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

function rgbToHex(r, g, b) {
  return (
    '#' +
    [r, g, b]
      .map((v) => v.toString(16).padStart(2, '0'))
      .join('')
  );
}

function setColor(hex) {
  const parsed = hexToRgb(hex);
  if (!parsed) return false;
  state.rgb = parsed;
  const norm = rgbToHex(parsed.r, parsed.g, parsed.b);
  colorPicker.value = norm;
  colorHex.value = norm;
  for (const btn of paletteGrid.querySelectorAll('.swatch')) {
    btn.classList.toggle('is-selected', btn.dataset.hex === norm);
  }
  return true;
}

function buildPalette() {
  for (const hex of PALETTE) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'swatch';
    btn.style.backgroundColor = hex;
    btn.dataset.hex = hex;
    btn.title = hex;
    btn.setAttribute('aria-label', `Color ${hex}`);
    btn.addEventListener('click', () => {
      setColor(hex);
      if (state.tool === 'eraser' || state.tool === 'eyedropper' || state.tool === 'pan') {
        selectTool('pencil');
      }
    });
    paletteGrid.appendChild(btn);
  }
  setColor('#1e293b');
}

// --- Coordinate & Chunk cache ---
function currentZoom() {
  return ZOOM_LEVELS[state.zoomIdx];
}

function clampCamX(x) {
  let bx = clampWorld(x);
  const limit = MAX_WORLD - BigInt(state.viewW) + 1n;
  if (bx > limit) bx = limit;
  return bx;
}

function clampCamY(y) {
  let by = clampWorld(y);
  const limit = MAX_WORLD - BigInt(state.viewH) + 1n;
  if (by > limit) by = limit;
  return by;
}

function updateViewportDimensions() {
  const rect = stageFrame.getBoundingClientRect();
  const w = Math.max(240, Math.min(MAX_VIEWPORT_W, Math.round(rect.width) || MAX_VIEWPORT_W));
  const h = Math.max(180, Math.min(MAX_VIEWPORT_H, Math.round(rect.height) || MAX_VIEWPORT_H));
  state.stageW = w;
  state.stageH = h;
  if (pixelCanvas.width !== w || pixelCanvas.height !== h) {
    pixelCanvas.width = w;
    pixelCanvas.height = h;
    overlayCanvas.width = w;
    overlayCanvas.height = h;
  }

  const z = currentZoom();
  state.viewW = Math.min(MAX_VIEWPORT_W, Math.ceil(w / z));
  state.viewH = Math.min(MAX_VIEWPORT_H, Math.ceil(h / z));
  state.camX = clampCamX(state.camX);
  state.camY = clampCamY(state.camY);

  zoomLabel.textContent = `${z}×`;
  telView.textContent = `${state.viewW}×${state.viewH}`;
  updateTelemetry();
  scheduleRender();
  scheduleViewportSync();
}

function centerCameraOn(wx, wy, syncNow = true) {
  const bx = BigInt(wx);
  const by = BigInt(wy);
  state.camX = clampCamX(bx - BigInt(Math.floor(state.viewW / 2)));
  state.camY = clampCamY(by - BigInt(Math.floor(state.viewH / 2)));
  state.hoverWX = bx;
  state.hoverWY = by;
  updateTelemetry();
  scheduleRender();
  if (syncNow) sendViewportNow();
  else scheduleViewportSync();
}

function chunkKey(cx, cy) {
  return `${cx},${cy}`;
}

function getOrCreateChunk(cx, cy) {
  const key = chunkKey(cx, cy);
  let entry = chunkCache.get(key);
  if (entry) {
    // Refresh LRU order
    chunkCache.delete(key);
    chunkCache.set(key, entry);
    return entry;
  }

  const canvas = document.createElement('canvas');
  canvas.width = CHUNK_SIZE;
  canvas.height = CHUNK_SIZE;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, CHUNK_SIZE, CHUNK_SIZE);

  entry = { cx, cy, canvas, ctx, version: 0n };
  chunkCache.set(key, entry);

  while (chunkCache.size > MAX_LOCAL_CHUNKS) {
    const oldestKey = chunkCache.keys().next().value;
    chunkCache.delete(oldestKey);
  }
  return entry;
}

function setPixelInChunk(wx, wy, r, g, b) {
  const cx = chunkOf(wx);
  const cy = chunkOf(wy);
  const lx = localOf(wx);
  const ly = localOf(wy);
  const entry = getOrCreateChunk(cx, cy);
  tmpPixelImg.data[0] = r;
  tmpPixelImg.data[1] = g;
  tmpPixelImg.data[2] = b;
  tmpPixelImg.data[3] = 255;
  entry.ctx.putImageData(tmpPixelImg, lx, ly);
}

function readPixelFromChunk(wx, wy) {
  const cx = chunkOf(wx);
  const cy = chunkOf(wy);
  const entry = chunkCache.get(chunkKey(cx, cy));
  if (!entry) return { r: 255, g: 255, b: 255 };
  const data = entry.ctx.getImageData(localOf(wx), localOf(wy), 1, 1).data;
  return { r: data[0], g: data[1], b: data[2] };
}

// --- Rendering ---
function scheduleRender() {
  if (renderScheduled) return;
  renderScheduled = true;
  requestAnimationFrame(() => {
    renderScheduled = false;
    renderAll();
  });
}

function renderAll() {
  const z = currentZoom();
  const w = pixelCanvas.width;
  const h = pixelCanvas.height;

  pixelCtx.fillStyle = '#ffffff';
  pixelCtx.fillRect(0, 0, w, h);
  pixelCtx.imageSmoothingEnabled = false;

  const minCX = chunkOf(state.camX);
  const maxCX = chunkOf(state.camX + BigInt(state.viewW - 1));
  const minCY = chunkOf(state.camY);
  const maxCY = chunkOf(state.camY + BigInt(state.viewH - 1));

  for (let cy = minCY; cy <= maxCY; cy++) {
    for (let cx = minCX; cx <= maxCX; cx++) {
      const entry = chunkCache.get(chunkKey(cx, cy));
      if (!entry) continue;
      const dx = Number(chunkOrigin(cx) - state.camX) * z;
      const dy = Number(chunkOrigin(cy) - state.camY) * z;
      pixelCtx.drawImage(entry.canvas, dx, dy, CHUNK_SIZE * z, CHUNK_SIZE * z);
    }
  }

  // Subtle pixel grid when zoomed in >= 4x
  if (optGrid.checked && z >= 4) {
    pixelCtx.strokeStyle = 'rgba(128, 128, 128, 0.16)';
    pixelCtx.lineWidth = 1;
    pixelCtx.beginPath();
    for (let x = 0; x <= w; x += z) {
      const gx = x + 0.5;
      pixelCtx.moveTo(gx, 0);
      pixelCtx.lineTo(gx, h);
    }
    for (let y = 0; y <= h; y += z) {
      const gy = y + 0.5;
      pixelCtx.moveTo(0, gy);
      pixelCtx.lineTo(w, gy);
    }
    pixelCtx.stroke();
  }

  renderOverlay();
}

function worldToScreenRect(wx, wy) {
  const z = currentZoom();
  return {
    x: Number(wx - state.camX) * z,
    y: Number(wy - state.camY) * z,
    size: z,
  };
}

function renderOverlay() {
  const w = overlayCanvas.width;
  const h = overlayCanvas.height;
  const z = currentZoom();
  overlayCtx.clearRect(0, 0, w, h);

  // Shape or export box preview
  if (state.dragging && state.dragMode === 'shape') {
    const toolId = activeShapeToolId();
    if (toolId) {
      const [ex, ey] = getConstrainedEnd();
      try {
        const pts = rasterizeShape(toolId, state.dragStartWX, state.dragStartWY, ex, ey, state.brushSize);
        overlayCtx.fillStyle = `rgba(${state.rgb.r}, ${state.rgb.g}, ${state.rgb.b}, 0.72)`;
        for (const [px, py] of pts) {
          const sx = Number(px - state.camX) * z;
          const sy = Number(py - state.camY) * z;
          if (sx + z < 0 || sy + z < 0 || sx >= w || sy >= h) continue;
          overlayCtx.fillRect(sx, sy, z, z);
        }
      } catch {
        // Ignore oversized ghost preview
      }
    }
  } else if (state.dragging && state.dragMode === 'export') {
    const minX = state.dragStartWX < state.dragEndWX ? state.dragStartWX : state.dragEndWX;
    const maxX = state.dragStartWX < state.dragEndWX ? state.dragEndWX : state.dragStartWX;
    const minY = state.dragStartWY < state.dragEndWY ? state.dragStartWY : state.dragEndWY;
    const maxY = state.dragStartWY < state.dragEndWY ? state.dragEndWY : state.dragStartWY;
    const sx = Number(minX - state.camX) * z;
    const sy = Number(minY - state.camY) * z;
    const sw = Number(maxX - minX + 1n) * z;
    const sh = Number(maxY - minY + 1n) * z;
    overlayCtx.fillStyle = 'rgba(56, 189, 248, 0.16)';
    overlayCtx.fillRect(sx, sy, sw, sh);
    overlayCtx.strokeStyle = '#38bdf8';
    overlayCtx.lineWidth = 2;
    overlayCtx.strokeRect(sx + 1, sy + 1, Math.max(1, sw - 2), Math.max(1, sh - 2));
  } else if (!state.dragging && (state.tool === 'pencil' || state.tool === 'eraser')) {
    // Brush footprint outline
    const pts = brushDisk(state.hoverWX, state.hoverWY, state.brushSize);
    overlayCtx.strokeStyle = state.tool === 'eraser' ? 'rgba(239,68,68,0.85)' : 'rgba(56,189,248,0.85)';
    overlayCtx.lineWidth = 1;
    for (const [px, py] of pts) {
      const r = worldToScreenRect(px, py);
      overlayCtx.strokeRect(r.x + 0.5, r.y + 0.5, Math.max(1, z - 1), Math.max(1, z - 1));
    }
  }

  // Remote artist cursors
  const now = Date.now();
  overlayCtx.font = '600 11px system-ui, sans-serif';
  for (const [id, cur] of remoteCursors.entries()) {
    if (now - cur.seenAt > 8000) {
      remoteCursors.delete(id);
      continue;
    }
    const sx = Number(cur.x - state.camX) * z;
    const sy = Number(cur.y - state.camY) * z;
    if (sx < -40 || sy < -40 || sx > w + 40 || sy > h + 40) continue;

    overlayCtx.fillStyle = `rgb(${cur.r}, ${cur.g}, ${cur.b})`;
    overlayCtx.strokeStyle = '#ffffff';
    overlayCtx.lineWidth = 1.5;
    overlayCtx.fillRect(sx, sy, Math.max(4, z), Math.max(4, z));
    overlayCtx.strokeRect(sx, sy, Math.max(4, z), Math.max(4, z));

    const labelW = overlayCtx.measureText(cur.username).width + 10;
    const lx = Math.min(w - labelW - 4, sx + Math.max(6, z) + 4);
    const ly = Math.max(16, sy - 4);
    overlayCtx.fillStyle = 'rgba(15, 23, 42, 0.85)';
    overlayCtx.fillRect(lx, ly - 13, labelW, 16);
    overlayCtx.fillStyle = '#f8fafc';
    overlayCtx.fillText(cur.username, lx + 5, ly - 1);
  }
}

function updateTelemetry() {
  telCursor.textContent = `${state.hoverWX}, ${state.hoverWY}`;
  const cx = chunkOf(state.hoverWX);
  const cy = chunkOf(state.hoverWY);
  telChunk.textContent = `${cx}, ${cy}`;
  const centerX = state.camX + BigInt(Math.floor(state.viewW / 2));
  const centerY = state.camY + BigInt(Math.floor(state.viewH / 2));
  const rx = regionOf(centerX);
  const ry = regionOf(centerY);
  telRegion.textContent = `${rx}, ${ry}`;
  chatRegionLabel.textContent = `R(${rx}, ${ry})`;

  if (state.activeTag && state.bookmarkCenter) {
    const dx = centerX - state.bookmarkCenter.x;
    const dy = centerY - state.bookmarkCenter.y;
    if (dx >= -256n && dx <= 256n && dy >= -256n && dy <= 256n) {
      locationLabel.textContent = `#${state.activeTag}`;
      return;
    }
  }
  locationLabel.textContent = `@${centerX}, ${centerY}`;
}

// --- WebSocket client ---
let hasConnectedOnce = false;

function connectWS() {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new WebSocket(`${proto}//${window.location.host}/ws`);
  socket.binaryType = 'arraybuffer';
  ws = socket;

  socket.addEventListener('open', () => {
    if (ws !== socket) return;
    reconnectDelayMs = 500;
    connDot.classList.remove('is-offline');
    connDot.classList.add('is-online');
    if (hasConnectedOnce) {
      chunkCache.clear();
      scheduleRender();
    }
    hasConnectedOnce = true;
    socket.send(encodeHello(state.username));
    sendViewportNow();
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
      case OP.WELCOME:
        state.clientId = msg.clientId;
        state.username = msg.username;
        usernameLabel.textContent = msg.username;
        break;

      case OP.CHUNK_PNG: {
        const entry = getOrCreateChunk(msg.cx, msg.cy);
        if (msg.version <= entry.version) break;
        entry.version = msg.version;
        try {
          const blob = new Blob([msg.png], { type: 'image/png' });
          const bmp = await createImageBitmap(blob);
          if (entry.version !== msg.version) {
            bmp.close();
            break;
          }
          entry.ctx.clearRect(0, 0, CHUNK_SIZE, CHUNK_SIZE);
          entry.ctx.drawImage(bmp, 0, 0);
          bmp.close();
          scheduleRender();
        } catch {
          // Ignore malformed image
        }
        break;
      }

      case OP.CHUNK_SPARSE: {
        const entry = getOrCreateChunk(msg.cx, msg.cy);
        if (msg.pixels.length === 0) {
          entry.version = 0n;
          entry.ctx.fillStyle = '#ffffff';
          entry.ctx.fillRect(0, 0, CHUNK_SIZE, CHUNK_SIZE);
          scheduleRender();
          break;
        }
        if (msg.version <= entry.version) break;
        entry.version = msg.version;
        const imgData = entry.ctx.createImageData(CHUNK_SIZE, CHUNK_SIZE);
        imgData.data.fill(255);
        for (const px of msg.pixels) {
          const off = (px.ly * CHUNK_SIZE + px.lx) * 4;
          imgData.data[off] = px.r;
          imgData.data[off + 1] = px.g;
          imgData.data[off + 2] = px.b;
          imgData.data[off + 3] = 255;
        }
        entry.ctx.putImageData(imgData, 0, 0);
        scheduleRender();
        break;
      }

      case OP.PIXEL_BATCH_BROADCAST:
        for (const p of msg.pixels) {
          setPixelInChunk(msg.baseX + BigInt(p.dx), msg.baseY + BigInt(p.dy), p.r, p.g, p.b);
        }
        scheduleRender();
        break;

      case OP.STROKE_BROADCAST:
        try {
          const pts = msg.points.map((d) => [msg.baseX + BigInt(d.dx), msg.baseY + BigInt(d.dy)]);
          const pixels = rasterizeStroke(pts, msg.size);
          for (const [px, py] of pixels) {
            setPixelInChunk(px, py, msg.r, msg.g, msg.b);
          }
          scheduleRender();
        } catch {
          // Ignore invalid stroke broadcast
        }
        break;

      case OP.SHAPE_BROADCAST:
        try {
          const pts = rasterizeShape(msg.tool, msg.x0, msg.y0, msg.x1, msg.y1, msg.size);
          for (const [px, py] of pts) {
            setPixelInChunk(px, py, msg.r, msg.g, msg.b);
          }
          scheduleRender();
        } catch {
          // Ignore invalid shape broadcast
        }
        break;

      case OP.CHAT_HISTORY:
        renderChatHistory(msg.entries);
        break;

      case OP.CHAT_MSG:
        appendChatEntry(msg.entry, true);
        break;

      case OP.PRESENCE:
        presenceText.textContent = `${msg.nearbyCount} nearby · ${msg.totalOnline} online`;
        break;

      case OP.CURSOR_BROADCAST:
        if (msg.clientId !== state.clientId) {
          remoteCursors.set(msg.clientId, { ...msg, seenAt: Date.now() });
          scheduleRender();
        }
        break;

      case OP.CURSOR_LEAVE:
        if (remoteCursors.delete(msg.clientId)) {
          scheduleRender();
        }
        break;

      case OP.ERROR:
        showToast(msg.message);
        break;
    }
  });

  socket.addEventListener('close', () => {
    if (ws !== socket) return;
    ws = null;
    connDot.classList.remove('is-online');
    connDot.classList.add('is-offline');
    presenceText.textContent = 'Reconnecting...';
    const delay = reconnectDelayMs;
    reconnectDelayMs = Math.min(5000, Math.round(reconnectDelayMs * 1.5));
    setTimeout(connectWS, delay);
  });
}

function sendViewportNow() {
  clearTimeout(viewportSendTimer);
  viewportSendTimer = null;
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  state.syncedCamX = state.camX;
  state.syncedCamY = state.camY;
  ws.send(encodeViewport(state.camX, state.camY, state.viewW, state.viewH));
}

function scheduleViewportSync() {
  if (viewportSendTimer) return;
  viewportSendTimer = setTimeout(() => {
    sendViewportNow();
  }, 65);
}

// --- Batching & Drawing ---
function scheduleStrokeFlush() {
  if (flushFrameScheduled) return;
  flushFrameScheduled = true;
  requestAnimationFrame(() => {
    flushFrameScheduled = false;
    if (state.dragging && state.dragMode === 'draw') {
      flushPendingStroke(true);
    } else {
      flushPendingStroke(false);
    }
  });
}

function flushPendingStroke(keepLastAnchor = false) {
  if (!pendingStroke || pendingStroke.pts.length === 0) {
    pendingStroke = null;
    return;
  }

  const { size, r, g, b, pts } = pendingStroke;
  if (keepLastAnchor && pts.length === 1) {
    // Wait until a second vertex arrives (or pointerup flushes a single-dot tap).
    return;
  }

  const anchor = keepLastAnchor ? pts[pts.length - 1] : null;
  pendingStroke = anchor ? { size, r, g, b, pts: [anchor] } : null;

  if (!ws || ws.readyState !== WebSocket.OPEN) return;

  let idx = 0;
  while (idx < pts.length) {
    const base = pts[idx];
    const deltas = [];
    while (idx < pts.length && deltas.length < MAX_STROKE_POINTS) {
      const p = pts[idx];
      const dx = Number(p[0] - base[0]);
      const dy = Number(p[1] - base[1]);
      if (dx < -32000 || dx > 32000 || dy < -32000 || dy > 32000) break;
      deltas.push({ dx, dy });
      idx++;
    }
    if (deltas.length > 0) {
      ws.send(encodeStroke(size, r, g, b, base[0], base[1], deltas));
      if (idx < pts.length) {
        // Overlap one vertex so split chunks stay seamlessly connected.
        idx--;
      }
    }
  }
}

function stampStrokeLocal(pts, size, color) {
  const pixels = rasterizeStroke(pts, size);
  for (const [px, py] of pixels) {
    setPixelInChunk(px, py, color.r, color.g, color.b);
  }
  scheduleRender();
}

function beginBrushStroke(wx, wy, color) {
  flushPendingStroke(false);
  stampStrokeLocal([[wx, wy]], state.brushSize, color);
  pendingStroke = { size: state.brushSize, r: color.r, g: color.g, b: color.b, pts: [[wx, wy]] };
  scheduleStrokeFlush();
}

function extendBrushStroke(x0, y0, x1, y1, color) {
  if (x0 === x1 && y0 === y1) return;
  stampStrokeLocal([[x0, y0], [x1, y1]], state.brushSize, color);
  if (
    !pendingStroke ||
    pendingStroke.size !== state.brushSize ||
    pendingStroke.r !== color.r ||
    pendingStroke.g !== color.g ||
    pendingStroke.b !== color.b
  ) {
    flushPendingStroke(false);
    pendingStroke = { size: state.brushSize, r: color.r, g: color.g, b: color.b, pts: [[x0, y0], [x1, y1]] };
  } else {
    pendingStroke.pts.push([x1, y1]);
  }
  if (pendingStroke.pts.length >= MAX_STROKE_POINTS) {
    flushPendingStroke(true);
  } else {
    scheduleStrokeFlush();
  }
}

function activeShapeToolId() {
  const filled = optFill.checked;
  switch (state.tool) {
    case 'line':
      return TOOL.LINE;
    case 'rect':
      return filled ? TOOL.RECT_FILLED : TOOL.RECT;
    case 'circle':
      return filled ? TOOL.CIRCLE_FILLED : TOOL.CIRCLE;
    default:
      return 0;
  }
}

function getConstrainedEnd() {
  if (!state.shiftHeld) return [state.dragEndWX, state.dragEndWY];
  if (state.tool === 'line') {
    return constrainLine45(state.dragStartWX, state.dragStartWY, state.dragEndWX, state.dragEndWY);
  }
  if (state.tool === 'rect' || state.tool === 'circle') {
    return constrainSquare(state.dragStartWX, state.dragStartWY, state.dragEndWX, state.dragEndWY);
  }
  return [state.dragEndWX, state.dragEndWY];
}

function screenToWorld(clientX, clientY) {
  const rect = pixelCanvas.getBoundingClientRect();
  const scaleX = pixelCanvas.width / Math.max(1, rect.width);
  const scaleY = pixelCanvas.height / Math.max(1, rect.height);
  const cx = (clientX - rect.left) * scaleX;
  const cy = (clientY - rect.top) * scaleY;
  const z = currentZoom();
  const wx = clampWorld(state.camX + BigInt(Math.floor(cx / z)));
  const wy = clampWorld(state.camY + BigInt(Math.floor(cy / z)));
  return [wx, wy];
}

function sendCursorPosition(wx, wy) {
  const now = performance.now();
  if (now - lastCursorSentAt < 75) return;
  lastCursorSentAt = now;
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  const dx = Number(wx - state.syncedCamX);
  const dy = Number(wy - state.syncedCamY);
  if (dx < -32000 || dx > 32000 || dy < -32000 || dy > 32000) return;
  ws.send(encodeCursor(dx, dy, state.rgb.r, state.rgb.g, state.rgb.b));
}

// --- Canvas Pointer Events ---
pixelCanvas.addEventListener('contextmenu', (e) => e.preventDefault());

pixelCanvas.addEventListener('pointerdown', (e) => {
  if (state.activePointerId !== null) return;
  const [wx, wy] = screenToWorld(e.clientX, e.clientY);
  state.hoverWX = wx;
  state.hoverWY = wy;
  updateTelemetry();

  const isPanButton = e.button === 1 || e.button === 2 || state.spaceHeld || state.tool === 'pan';
  if (isPanButton) {
    state.activePointerId = e.pointerId;
    pixelCanvas.setPointerCapture(e.pointerId);
    state.dragging = true;
    state.dragMode = 'pan';
    state.panOriginClientX = e.clientX;
    state.panOriginClientY = e.clientY;
    state.panOriginCamX = state.camX;
    state.panOriginCamY = state.camY;
    return;
  }

  if (e.button !== 0) return;

  if (e.altKey || state.tool === 'eyedropper') {
    const picked = readPixelFromChunk(wx, wy);
    setColor(rgbToHex(picked.r, picked.g, picked.b));
    showToast(`Picked ${rgbToHex(picked.r, picked.g, picked.b)}`);
    if (state.tool === 'eyedropper') selectTool('pencil');
    return;
  }

  state.activePointerId = e.pointerId;
  pixelCanvas.setPointerCapture(e.pointerId);
  state.dragging = true;
  state.dragStartWX = wx;
  state.dragStartWY = wy;
  state.dragEndWX = wx;
  state.dragEndWY = wy;
  state.lastDrawWX = wx;
  state.lastDrawWY = wy;

  if (state.tool === 'pencil' || state.tool === 'eraser') {
    state.dragMode = 'draw';
    const col = state.tool === 'eraser' ? { r: 255, g: 255, b: 255 } : state.rgb;
    beginBrushStroke(wx, wy, col);
  } else if (state.tool === 'export-select') {
    state.dragMode = 'export';
    scheduleRender();
  } else if (activeShapeToolId()) {
    state.dragMode = 'shape';
    scheduleRender();
  }
});

pixelCanvas.addEventListener('pointermove', (e) => {
  const [wx, wy] = screenToWorld(e.clientX, e.clientY);
  state.hoverWX = wx;
  state.hoverWY = wy;
  updateTelemetry();
  sendCursorPosition(wx, wy);

  if (!state.dragging || e.pointerId !== state.activePointerId) {
    if (state.tool === 'pencil' || state.tool === 'eraser') {
      scheduleRender();
    }
    return;
  }

  if (state.dragMode === 'pan') {
    const z = currentZoom();
    const rect = pixelCanvas.getBoundingClientRect();
    const scaleX = pixelCanvas.width / Math.max(1, rect.width);
    const scaleY = pixelCanvas.height / Math.max(1, rect.height);
    const dxWorld = Math.round(((e.clientX - state.panOriginClientX) * scaleX) / z);
    const dyWorld = Math.round(((e.clientY - state.panOriginClientY) * scaleY) / z);
    state.camX = clampCamX(state.panOriginCamX - BigInt(dxWorld));
    state.camY = clampCamY(state.panOriginCamY - BigInt(dyWorld));
    updateTelemetry();
    scheduleRender();
    scheduleViewportSync();
    return;
  }

  if (state.dragMode === 'draw') {
    const col = state.tool === 'eraser' ? { r: 255, g: 255, b: 255 } : state.rgb;
    extendBrushStroke(state.lastDrawWX, state.lastDrawWY, wx, wy, col);
    state.lastDrawWX = wx;
    state.lastDrawWY = wy;
    return;
  }

  state.dragEndWX = wx;
  state.dragEndWY = wy;
  scheduleRender();
});

function finishPointerDrag(e) {
  if (!state.dragging || e.pointerId !== state.activePointerId) return;
  try {
    pixelCanvas.releasePointerCapture(e.pointerId);
  } catch {
    // Ignore if already released
  }
  const mode = state.dragMode;
  state.dragging = false;
  state.dragMode = '';
  state.activePointerId = null;

  if (mode === 'draw') {
    flushPendingStroke(false);
    return;
  }

  if (mode === 'pan') {
    sendViewportNow();
    return;
  }

  if (mode === 'shape') {
    const toolId = activeShapeToolId();
    const [ex, ey] = getConstrainedEnd();
    if (toolId) {
      try {
        const pts = rasterizeShape(toolId, state.dragStartWX, state.dragStartWY, ex, ey, state.brushSize);
        for (const [px, py] of pts) {
          setPixelInChunk(px, py, state.rgb.r, state.rgb.g, state.rgb.b);
        }
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(encodeShape(toolId, state.dragStartWX, state.dragStartWY, ex, ey, state.rgb.r, state.rgb.g, state.rgb.b, state.brushSize));
        }
      } catch (err) {
        showToast(err.message || 'Shape too large');
      }
    }
    scheduleRender();
    return;
  }

  if (mode === 'export') {
    const minX = state.dragStartWX < state.dragEndWX ? state.dragStartWX : state.dragEndWX;
    const maxX = state.dragStartWX < state.dragEndWX ? state.dragEndWX : state.dragStartWX;
    const minY = state.dragStartWY < state.dragEndWY ? state.dragStartWY : state.dragEndWY;
    const maxY = state.dragStartWY < state.dragEndWY ? state.dragEndWY : state.dragStartWY;
    const w = Math.min(MAX_EXPORT_W, Number(maxX - minX + 1n));
    const h = Math.min(MAX_EXPORT_H, Number(maxY - minY + 1n));
    openExportWithBounds(minX, minY, w, h);
    selectTool('pencil');
    scheduleRender();
  }
}

pixelCanvas.addEventListener('pointerup', finishPointerDrag);
pixelCanvas.addEventListener('pointercancel', finishPointerDrag);

pixelCanvas.addEventListener(
  'wheel',
  (e) => {
    e.preventDefault();
    const [anchorX, anchorY] = screenToWorld(e.clientX, e.clientY);
    const oldZ = currentZoom();
    const nextIdx = e.deltaY < 0
      ? Math.min(ZOOM_LEVELS.length - 1, state.zoomIdx + 1)
      : Math.max(0, state.zoomIdx - 1);
    if (nextIdx === state.zoomIdx) return;

    const fracX = Number(anchorX - state.camX) / Math.max(1, state.viewW);
    const fracY = Number(anchorY - state.camY) / Math.max(1, state.viewH);
    state.zoomIdx = nextIdx;
    const newZ = currentZoom();
    state.viewW = Math.min(MAX_VIEWPORT_W, Math.ceil(state.stageW / newZ));
    state.viewH = Math.min(MAX_VIEWPORT_H, Math.ceil(state.stageH / newZ));
    state.camX = clampCamX(anchorX - BigInt(Math.round(fracX * state.viewW)));
    state.camY = clampCamY(anchorY - BigInt(Math.round(fracY * state.viewH)));
    if (oldZ !== newZ) {
      zoomLabel.textContent = `${newZ}×`;
      telView.textContent = `${state.viewW}×${state.viewH}`;
      updateTelemetry();
      scheduleRender();
      scheduleViewportSync();
    }
  },
  { passive: false }
);

// --- Tool & Brush UI ---
function selectTool(toolName) {
  state.tool = toolName;
  for (const btn of document.querySelectorAll('.tool-btn')) {
    const active = btn.dataset.tool === toolName;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  }
  pixelCanvas.style.cursor = toolName === 'pan' ? 'grab' : 'crosshair';
  scheduleRender();
}

for (const btn of document.querySelectorAll('.tool-btn')) {
  btn.addEventListener('click', () => selectTool(btn.dataset.tool));
}

for (const btn of document.querySelectorAll('.size-btn')) {
  btn.addEventListener('click', () => {
    state.brushSize = Number(btn.dataset.size);
    for (const other of document.querySelectorAll('.size-btn')) {
      const active = other === btn;
      other.classList.toggle('is-active', active);
      other.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
    scheduleRender();
  });
}

colorPicker.addEventListener('input', () => setColor(colorPicker.value));
colorHex.addEventListener('change', () => {
  if (!setColor(colorHex.value)) {
    colorHex.value = rgbToHex(state.rgb.r, state.rgb.g, state.rgb.b);
  }
});

optGrid.addEventListener('change', () => scheduleRender());

document.getElementById('btn-zoom-in').addEventListener('click', () => stepZoom(1));
document.getElementById('btn-zoom-out').addEventListener('click', () => stepZoom(-1));

function stepZoom(delta) {
  const nextIdx = Math.max(0, Math.min(ZOOM_LEVELS.length - 1, state.zoomIdx + delta));
  if (nextIdx === state.zoomIdx) return;
  const centerX = state.camX + BigInt(Math.floor(state.viewW / 2));
  const centerY = state.camY + BigInt(Math.floor(state.viewH / 2));
  state.zoomIdx = nextIdx;
  updateViewportDimensions();
  centerCameraOn(centerX, centerY, false);
}

// --- Keyboard Shortcuts ---
function isTypingTarget(target) {
  if (!target) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || target.isContentEditable;
}

window.addEventListener('keydown', (e) => {
  if (e.key === 'Shift') {
    state.shiftHeld = true;
    if (state.dragging && state.dragMode === 'shape') scheduleRender();
  }
  if (isTypingTarget(e.target) || document.querySelector('dialog[open]')) return;

  if (e.code === 'Space') {
    e.preventDefault();
    state.spaceHeld = true;
    pixelCanvas.style.cursor = 'grab';
    return;
  }

  switch (e.key.toLowerCase()) {
    case 'p': selectTool('pencil'); break;
    case 'e': selectTool('eraser'); break;
    case 'l': selectTool('line'); break;
    case 'r': selectTool('rect'); break;
    case 'c': selectTool('circle'); break;
    case 'i': selectTool('eyedropper'); break;
    case 'h': selectTool('pan'); break;
    case 'x': selectTool('export-select'); break;
    case '=':
    case '+':
      stepZoom(1);
      break;
    case '-':
    case '_':
      stepZoom(-1);
      break;
    case 'arrowleft':
    case 'arrowright':
    case 'arrowup':
    case 'arrowdown': {
      e.preventDefault();
      const step = BigInt(Math.max(4, Math.floor(32 / currentZoom())));
      if (e.key === 'ArrowLeft') state.camX = clampCamX(state.camX - step);
      if (e.key === 'ArrowRight') state.camX = clampCamX(state.camX + step);
      if (e.key === 'ArrowUp') state.camY = clampCamY(state.camY - step);
      if (e.key === 'ArrowDown') state.camY = clampCamY(state.camY + step);
      updateTelemetry();
      scheduleRender();
      scheduleViewportSync();
      break;
    }
  }
});

window.addEventListener('keyup', (e) => {
  if (e.key === 'Shift') {
    state.shiftHeld = false;
    if (state.dragging && state.dragMode === 'shape') scheduleRender();
  }
  if (e.code === 'Space') {
    state.spaceHeld = false;
    pixelCanvas.style.cursor = state.tool === 'pan' ? 'grab' : 'crosshair';
  }
});

// --- Regional Chat ---
function formatTime(unixSec) {
  try {
    return new Date(unixSec * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

function createChatElement(entry) {
  const wrap = document.createElement('div');
  wrap.className = 'chat-entry';

  const meta = document.createElement('div');
  meta.className = 'chat-meta';

  const userEl = document.createElement('span');
  userEl.className = 'chat-user';
  userEl.textContent = `${entry.username} · ${formatTime(entry.createdAt)}`;

  const coordBtn = document.createElement('button');
  coordBtn.type = 'button';
  coordBtn.className = 'chat-coord-btn';
  coordBtn.textContent = `(${entry.x}, ${entry.y})`;
  coordBtn.title = 'Jump to message coordinates';
  coordBtn.addEventListener('click', () => {
    state.activeTag = '';
    state.bookmarkCenter = null;
    history.replaceState(null, '', `#@${entry.x},${entry.y}`);
    centerCameraOn(entry.x, entry.y, true);
  });

  meta.append(userEl, coordBtn);

  const body = document.createElement('div');
  body.textContent = entry.message;

  wrap.append(meta, body);
  return wrap;
}

function renderChatHistory(entries) {
  chatLog.textContent = '';
  if (!entries || entries.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'hint';
    empty.textContent = 'No messages in this 2048×2048 region yet.';
    chatLog.appendChild(empty);
    return;
  }
  for (const entry of entries) {
    chatLog.appendChild(createChatElement(entry));
  }
  chatLog.scrollTop = chatLog.scrollHeight;
}

function appendChatEntry(entry, forceScroll = false) {
  const placeholder = chatLog.querySelector('.hint');
  if (placeholder) placeholder.remove();
  const nearBottom = chatLog.scrollHeight - chatLog.scrollTop - chatLog.clientHeight < 48;
  chatLog.appendChild(createChatElement(entry));
  while (chatLog.children.length > 100) {
    chatLog.firstElementChild.remove();
  }
  if (forceScroll || nearBottom) {
    chatLog.scrollTop = chatLog.scrollHeight;
  }
}

chatInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.isComposing) {
    e.preventDefault();
  }
});

chatForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = chatInput.value.trim();
  if (!text) return;
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    showToast('Offline — message not sent');
    return;
  }
  ws.send(encodeChatSend(text));
  chatInput.value = '';
});

// --- Username Modal ---
usernameLabel.textContent = state.username;
document.getElementById('btn-username').addEventListener('click', () => {
  inputUsername.value = state.username;
});

userForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const clean = Array.from(inputUsername.value.trim()).slice(0, 24).join('').trim();
  if (!clean) return;
  state.username = clean;
  localStorage.setItem('pixelparty_username', clean);
  usernameLabel.textContent = clean;
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(encodeHello(clean));
  }
  userDialog.close('saved');
});

// --- Bookmarks & Hash Routing ---
async function refreshBookmarks() {
  try {
    const res = await fetch('/api/bookmarks');
    if (!res.ok) return;
    const list = await res.json();
    recentBookmarksEl.textContent = '';
    for (const bm of list) {
      const li = document.createElement('li');
      const a = document.createElement('a');
      a.href = `#${bm.tag}`;
      a.textContent = `#${bm.tag}`;
      const visits = document.createElement('span');
      visits.className = 'hint';
      visits.textContent = `${bm.visits}×`;
      li.append(a, visits);
      recentBookmarksEl.appendChild(li);
    }
  } catch {
    // Ignore transient network errors
  }
}

async function applyHashLocation(rawHash) {
  const parsed = parseHashTarget(rawHash);
  if (!parsed) {
    showToast('Invalid URL coordinate or bookmark');
    return;
  }
  if (parsed.tag) {
    state.activeTag = parsed.tag;
    state.bookmarkCenter = { x: parsed.x, y: parsed.y };
    centerCameraOn(parsed.x, parsed.y, true);
    try {
      await fetch(`/api/bookmark?tag=${encodeURIComponent(parsed.tag)}&visit=1`);
      refreshBookmarks();
    } catch {
      // Ignore recording error
    }
  } else {
    state.activeTag = parsed.isOrigin ? 'origin' : '';
    state.bookmarkCenter = parsed.isOrigin ? { x: 0n, y: 0n } : null;
    centerCameraOn(parsed.x, parsed.y, true);
  }
}

window.addEventListener('hashchange', () => {
  applyHashLocation(window.location.hash);
});

document.querySelector('.bookmarks-panel').addEventListener('click', (e) => {
  const link = e.target.closest('a[href^="#"]');
  if (!link) return;
  const href = link.getAttribute('href') || '';
  if (window.location.hash === href || (href === '#' && window.location.hash === '')) {
    e.preventDefault();
    applyHashLocation(href);
  }
});

document.getElementById('btn-copy-link').addEventListener('click', async () => {
  const centerX = state.camX + BigInt(Math.floor(state.viewW / 2));
  const centerY = state.camY + BigInt(Math.floor(state.viewH / 2));
  let hash = `#@${centerX},${centerY}`;
  if (state.activeTag && state.bookmarkCenter) {
    const dx = centerX - state.bookmarkCenter.x;
    const dy = centerY - state.bookmarkCenter.y;
    if (dx >= -256n && dx <= 256n && dy >= -256n && dy <= 256n) {
      hash = state.activeTag === 'origin' ? '#' : `#${state.activeTag}`;
    }
  }
  const url = `${window.location.origin}/${hash}`;
  try {
    await navigator.clipboard.writeText(url);
    showToast(`Copied ${hash}`);
  } catch {
    window.location.hash = hash;
    showToast(`Updated URL to ${hash}`);
  }
});

// Jump modal preview & submit
inputHashtag.addEventListener('input', () => {
  jumpError.hidden = true;
  inputJumpX.removeAttribute('aria-invalid');
  inputJumpY.removeAttribute('aria-invalid');
  const bm = hashBookmark(inputHashtag.value);
  if (!bm) {
    hashtagPreview.textContent = 'Type a hashtag to preview its hashed 64-bit (X, Y) coordinates.';
    return;
  }
  hashtagPreview.textContent = `#${bm.tag} → (${bm.x}, ${bm.y})`;
  inputJumpX.value = bm.x.toString();
  inputJumpY.value = bm.y.toString();
});

for (const el of [inputJumpX, inputJumpY]) {
  el.addEventListener('input', () => {
    jumpError.hidden = true;
    el.removeAttribute('aria-invalid');
  });
}

document.getElementById('btn-jump-origin').addEventListener('click', () => {
  window.location.hash = '';
  applyHashLocation('');
  jumpDialog.close('origin');
});

function navigateToHash(targetHash) {
  if (window.location.hash === targetHash) {
    applyHashLocation(targetHash);
    return;
  }
  window.location.hash = targetHash;
}

jumpForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const rawTag = inputHashtag.value.trim();
  const bm = hashBookmark(rawTag);
  if (bm && (!inputJumpX.value.trim() || inputJumpX.value.trim() === bm.x.toString())) {
    navigateToHash(`#${bm.tag}`);
    jumpDialog.close('tag');
    return;
  }
  const xs = inputJumpX.value.trim();
  const ys = inputJumpY.value.trim();
  if (!/^-?\d+$/.test(xs) || !/^-?\d+$/.test(ys)) {
    jumpError.textContent = 'Enter valid 64-bit signed integers for X and Y, or enter a hashtag.';
    jumpError.hidden = false;
    if (!/^-?\d+$/.test(xs)) inputJumpX.setAttribute('aria-invalid', 'true');
    if (!/^-?\d+$/.test(ys)) inputJumpY.setAttribute('aria-invalid', 'true');
    return;
  }
  const x = clampWorld(BigInt(xs));
  const y = clampWorld(BigInt(ys));
  navigateToHash(`#@${x},${y}`);
  jumpDialog.close('coords');
});

// --- Export Modal ---
function populateExportViewport() {
  inputExpX.value = state.camX.toString();
  inputExpY.value = state.camY.toString();
  inputExpW.value = String(Math.min(MAX_EXPORT_W, state.viewW));
  inputExpH.value = String(Math.min(MAX_EXPORT_H, state.viewH));
  exportError.hidden = true;
}

function openExportWithBounds(x, y, w, h) {
  inputExpX.value = x.toString();
  inputExpY.value = y.toString();
  inputExpW.value = String(w);
  inputExpH.value = String(h);
  exportError.hidden = true;
  exportDialog.showModal();
  loadExportPreview();
}

document.getElementById('btn-export-open').addEventListener('click', () => {
  if (!inputExpW.value) populateExportViewport();
  else {
    inputExpX.value = state.camX.toString();
    inputExpY.value = state.camY.toString();
  }
});

document.getElementById('btn-exp-viewport').addEventListener('click', populateExportViewport);
document.getElementById('btn-exp-720').addEventListener('click', () => {
  const cx = state.camX + BigInt(Math.floor(state.viewW / 2)) - 640n;
  const cy = state.camY + BigInt(Math.floor(state.viewH / 2)) - 360n;
  inputExpX.value = clampWorld(cx).toString();
  inputExpY.value = clampWorld(cy).toString();
  inputExpW.value = '1280';
  inputExpH.value = '720';
});
document.getElementById('btn-exp-1080').addEventListener('click', () => {
  const cx = state.camX + BigInt(Math.floor(state.viewW / 2)) - 960n;
  const cy = state.camY + BigInt(Math.floor(state.viewH / 2)) - 540n;
  inputExpX.value = clampWorld(cx).toString();
  inputExpY.value = clampWorld(cy).toString();
  inputExpW.value = '1920';
  inputExpH.value = '1080';
});
document.getElementById('btn-exp-select').addEventListener('click', () => {
  exportDialog.close('select');
  selectTool('export-select');
  showToast('Drag across the canvas to select an export area');
});

function validateExportInputs() {
  const xs = inputExpX.value.trim();
  const ys = inputExpY.value.trim();
  const w = Number(inputExpW.value.trim());
  const h = Number(inputExpH.value.trim());
  for (const el of [inputExpX, inputExpY, inputExpW, inputExpH]) {
    el.removeAttribute('aria-invalid');
  }
  if (!/^-?\d+$/.test(xs) || !/^-?\d+$/.test(ys)) {
    exportError.textContent = 'X and Y must be signed 64-bit integers.';
    exportError.hidden = false;
    return null;
  }
  if (!Number.isInteger(w) || w < 1 || w > MAX_EXPORT_W) {
    inputExpW.setAttribute('aria-invalid', 'true');
    exportError.textContent = `Width must be between 1 and ${MAX_EXPORT_W}.`;
    exportError.hidden = false;
    return null;
  }
  if (!Number.isInteger(h) || h < 1 || h > MAX_EXPORT_H) {
    inputExpH.setAttribute('aria-invalid', 'true');
    exportError.textContent = `Height must be between 1 and ${MAX_EXPORT_H}.`;
    exportError.hidden = false;
    return null;
  }
  exportError.hidden = true;
  return { x: BigInt(xs), y: BigInt(ys), w, h };
}

async function loadExportPreview() {
  const params = validateExportInputs();
  if (!params) return;
  const url = `/api/export?x=${params.x}&y=${params.y}&w=${params.w}&h=${params.h}&inline=1`;
  try {
    const res = await fetch(url);
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      exportError.textContent = data.error || 'Preview failed';
      exportError.hidden = false;
      return;
    }
    const blob = await res.blob();
    if (exportPreviewURL) URL.revokeObjectURL(exportPreviewURL);
    exportPreviewURL = URL.createObjectURL(blob);
    exportPreviewImg.src = exportPreviewURL;
    exportPreviewImg.hidden = false;
    exportPlaceholder.hidden = true;
  } catch {
    exportError.textContent = 'Preview request failed';
    exportError.hidden = false;
  }
}

document.getElementById('btn-exp-preview').addEventListener('click', loadExportPreview);

exportForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const params = validateExportInputs();
  if (!params) return;
  const url = `/api/export?x=${params.x}&y=${params.y}&w=${params.w}&h=${params.h}`;
  const a = document.createElement('a');
  a.href = url;
  a.download = `pixelparty_${params.x}_${params.y}_${params.w}x${params.h}.png`;
  document.body.appendChild(a);
  a.click();
  a.remove();
});

// --- Startup ---
initDialogFallbacks();
buildPalette();
selectTool('pencil');
populateExportViewport();

const ro = new ResizeObserver(() => updateViewportDimensions());
ro.observe(stageFrame);
updateViewportDimensions();
applyHashLocation(window.location.hash);
refreshBookmarks();
connectWS();

if (!localStorage.getItem('pixelparty_username')) {
  inputUsername.value = state.username;
  userDialog.showModal();
}

// Periodically fade expired remote cursors cleanly.
setInterval(() => {
  if (remoteCursors.size > 0) scheduleRender();
}, 2000);
