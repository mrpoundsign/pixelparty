import {
  CHUNK_SIZE,
  MAX_EXPORT_W,
  MAX_EXPORT_H,
  MAX_CLAIM_W,
  MAX_CLAIM_H,
  MAX_VIEWPORT_W,
  MAX_VIEWPORT_H,
  MAX_WORLD,
  chunkOf,
  localOf,
  chunkOrigin,
  regionOf,
  clampWorld,
  hashBookmark,
  parseHashTarget,
} from './sha256.ts';
import {
  TOOL,
  MAX_STROKE_POINTS,
  rasterizeShape,
  rasterizeStroke,
  brushDisk,
  constrainLine45,
  constrainSquare,
  type PointTuple,
  type ToolId,
} from './raster.ts';
import {
  OP,
  encodeHello,
  encodeViewport,
  encodePixelBatch,
  encodeShape,
  encodeStroke,
  encodeChatSend,
  encodeCursor,
  decodeMessage,
  type ChatEntry,
  type PixelDelta,
  type StrokeDelta,
} from './protocol.ts';
import {
  MAX_CLIPBOARD_DIM,
  normalizeSelection,
  computeEditBounds,
  rectWithinBounds,
  stampTopLeft,
  flipHorizontal,
  flipVertical,
  rotateClockwise90,
  buildPreviewRGBA,
  buildStampBatches,
  type SelectionRect,
  type ClipboardBuffer,
} from './clipboard.ts';
import {
  applyClaimBoundsToSpec,
  buildOverlayURL,
  parseClaimTarget,
  parseOverlayURL,
  type OverlayAnchor,
  type OverlayFit,
} from './overlay-url.ts';
import {
  parseClaimDTO,
  normalizeUserKey,
  claimRoleForUser,
  claimCenter,
  viewportClaimBounds,
  findBlockingClaimForPoint,
  findBlockingClaimForRect,
  findOverlappingOtherClaim,
  type Claim,
  type ClaimDTO,
} from './claims.ts';
import {
  parseStarterBounds,
  pointInBounds,
  rectInBounds,
  boundsOverlap,
  buildTwitchLoginURL,
  isSafeAvatarURL,
  type AuthState,
  type MeResponseDTO,
  type StarterBounds,
} from './auth.ts';
import {
  pinchMetrics,
  computePinchZoomIdx,
  computePinchCamera,
  type PinchPoint,
} from './touch.ts';

const PALETTE = [
  '#000000', '#1e293b', '#475569', '#94a3b8', '#cbd5e1', '#ffffff', '#ef4444', '#f97316',
  '#f59e0b', '#eab308', '#84cc16', '#22c55e', '#10b981', '#14b8a6', '#06b6d4', '#0ea5e9',
  '#3b82f6', '#6366f1', '#8b5cf6', '#a855f7', '#d946ef', '#ec4899', '#f43f5e', '#881337',
  '#7c2d12', '#78350f', '#365314', '#14532d', '#164e63', '#1e3a8a', '#3b0764', '#500724',
] as const;

const ZOOM_LEVELS = [1, 2, 4, 8, 16] as const;
const MAX_LOCAL_CHUNKS = 128;

type ToolName = 'pencil' | 'eraser' | 'line' | 'rect' | 'circle' | 'eyedropper' | 'pan' | 'select' | 'paste';
type DragMode = '' | 'draw' | 'shape' | 'pan' | 'select' | 'paste-position';
type AfterSelectAction = '' | 'export' | 'overlay' | 'claim';

interface RGB {
  r: number;
  g: number;
  b: number;
}

interface AppState {
  username: string;
  clientId: number;
  nearbyCount: number;
  camX: bigint;
  camY: bigint;
  syncedCamX: bigint;
  syncedCamY: bigint;
  syncedViewW: number;
  syncedViewH: number;
  zoomIdx: number;
  stageW: number;
  stageH: number;
  viewW: number;
  viewH: number;
  tool: ToolName;
  previousTool: Exclude<ToolName, 'paste'>;
  brushSize: number;
  rgb: RGB;
  activeTag: string;
  bookmarkCenter: { x: bigint; y: bigint } | null;
  hoverWX: bigint;
  hoverWY: bigint;
  spaceHeld: boolean;
  shiftHeld: boolean;
  altHeld: boolean;
  dragging: boolean;
  dragMode: DragMode;
  dragStartWX: bigint;
  dragStartWY: bigint;
  dragEndWX: bigint;
  dragEndWY: bigint;
  lastDrawWX: bigint;
  lastDrawWY: bigint;
  panOriginClientX: number;
  panOriginClientY: number;
  panOriginCamX: bigint;
  panOriginCamY: bigint;
  activePointerId: number | null;
  selection: SelectionRect | null;
  afterSelectAction: AfterSelectAction;
  transparentWhite: boolean;
  hadSelectionBeforeDrag: boolean;
}

interface ChunkCacheEntry {
  cx: bigint;
  cy: bigint;
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  version: bigint;
}

interface PendingStroke {
  size: number;
  r: number;
  g: number;
  b: number;
  pts: PointTuple[];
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

interface BookmarkDTO {
  tag: string;
  x: string;
  y: string;
  visits: number;
  lastVisited: number;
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

// DOM refs
const stageFrame = byId<HTMLDivElement>('stage-frame');
const pixelCanvas = byId<HTMLCanvasElement>('pixel-canvas');
const overlayCanvas = byId<HTMLCanvasElement>('overlay-canvas');
const pixelCtx = mustContext2D(pixelCanvas, { alpha: false });
const overlayCtx = mustContext2D(overlayCanvas);
const guestReadonlyBanner = byId<HTMLDivElement>('guest-readonly-banner');
const btnBannerTwitchLogin = byId<HTMLAnchorElement>('btn-banner-twitch-login');
const btnBannerStarter = byId<HTMLButtonElement>('btn-banner-starter');
const toastEl = byId<HTMLDivElement>('toast');
const a11yStatus = byId<HTMLParagraphElement>('a11y-status');

const clipboardToolbar = byId<HTMLDivElement>('clipboard-toolbar');
const btnSelCopy = byId<HTMLButtonElement>('btn-sel-copy');
const btnSelCut = byId<HTMLButtonElement>('btn-sel-cut');
const btnSelExport = byId<HTMLButtonElement>('btn-sel-export');
const btnSelOverlay = byId<HTMLButtonElement>('btn-sel-overlay');
const btnSelClaim = byId<HTMLButtonElement>('btn-sel-claim');
const btnSelClear = byId<HTMLButtonElement>('btn-sel-clear');
const btnSelPaste = byId<HTMLButtonElement>('btn-sel-paste');
const btnStampFlipH = byId<HTMLButtonElement>('btn-stamp-fliph');
const btnStampFlipV = byId<HTMLButtonElement>('btn-stamp-flipv');
const btnStampRot = byId<HTMLButtonElement>('btn-stamp-rot');
const btnStampTrans = byId<HTMLButtonElement>('btn-stamp-trans');
const clipboardStatus = byId<HTMLSpanElement>('clipboard-status');

const locationLabel = byId<HTMLSpanElement>('location-label');
const connDot = byId<HTMLSpanElement>('conn-dot');
const presenceText = byId<HTMLSpanElement>('presence-text');
const btnUsername = byId<HTMLButtonElement>('btn-username');
const usernameLabel = byId<HTMLSpanElement>('username-label');
const authControls = byId<HTMLDivElement>('auth-controls');
const btnTwitchLogin = byId<HTMLAnchorElement>('btn-twitch-login');
const twitchUserBar = byId<HTMLDivElement>('twitch-user-bar');
const twitchAvatar = byId<HTMLImageElement>('twitch-avatar');
const twitchDisplayName = byId<HTMLSpanElement>('twitch-display-name');
const btnTwitchLogout = byId<HTMLButtonElement>('btn-twitch-logout');
const zoomLabel = byId<HTMLSpanElement>('zoom-label');
const telCursor = byId<HTMLSpanElement>('tel-cursor');
const telView = byId<HTMLSpanElement>('tel-view');
const telChunk = byId<HTMLSpanElement>('tel-chunk');
const telRegion = byId<HTMLSpanElement>('tel-region');
const chatRegionLabel = byId<HTMLSpanElement>('chat-region-label');

const colorPicker = byId<HTMLInputElement>('color-picker');
const colorHex = byId<HTMLInputElement>('color-hex');
const paletteGrid = byId<HTMLDivElement>('palette-swatches');
const optFill = byId<HTMLInputElement>('opt-fill');
const optGrid = byId<HTMLInputElement>('opt-grid');
const optShowClaims = byId<HTMLInputElement>('opt-show-claims');

const btnCanvasTool = byId<HTMLButtonElement>('btn-canvas-tool');
const canvasToolIcon = byId<HTMLSpanElement>('canvas-tool-icon');
const canvasToolSize = byId<HTMLSpanElement>('canvas-tool-size');
const canvasColorSwatch = byId<HTMLSpanElement>('canvas-color-swatch');
const canvasToolPopover = byId<HTMLDivElement>('canvas-tool-popover');
const canvasColorPopover = byId<HTMLDivElement>('canvas-color-popover');

const claimSearchInput = byId<HTMLInputElement>('claim-search-input');
const claimSearchResults = byId<HTMLUListElement>('claim-search-results');
const claimSearchStatus = byId<HTMLParagraphElement>('claim-search-status');

const chatLog = byId<HTMLDivElement>('chat-log');
const chatForm = byId<HTMLFormElement>('chat-form');
const chatInput = byId<HTMLInputElement>('chat-input');
const recentBookmarksEl = byId<HTMLUListElement>('recent-bookmarks');

// Dialog refs
const userDialog = byId<HTMLDialogElement>('user-dialog');
const userForm = byId<HTMLFormElement>('user-form');
const inputUsername = byId<HTMLInputElement>('input-username');

const jumpDialog = byId<HTMLDialogElement>('jump-dialog');
const jumpForm = byId<HTMLFormElement>('jump-form');
const inputHashtag = byId<HTMLInputElement>('input-hashtag');
const hashtagPreview = byId<HTMLSpanElement>('hashtag-preview');
const inputJumpX = byId<HTMLInputElement>('input-jump-x');
const inputJumpY = byId<HTMLInputElement>('input-jump-y');
const jumpError = byId<HTMLParagraphElement>('jump-error');

const exportDialog = byId<HTMLDialogElement>('export-dialog');
const exportForm = byId<HTMLFormElement>('export-form');
const btnExpClaim = byId<HTMLButtonElement>('btn-exp-claim');
const inputExpX = byId<HTMLInputElement>('input-exp-x');
const inputExpY = byId<HTMLInputElement>('input-exp-y');
const inputExpW = byId<HTMLInputElement>('input-exp-w');
const inputExpH = byId<HTMLInputElement>('input-exp-h');
const exportError = byId<HTMLParagraphElement>('export-error');
const exportPreviewImg = byId<HTMLImageElement>('export-preview-img');
const exportPlaceholder = byId<HTMLSpanElement>('export-preview-placeholder');

const overlayDialog = byId<HTMLDialogElement>('overlay-dialog');
const inputOvTarget = byId<HTMLInputElement>('input-ov-target');
const inputOvW = byId<HTMLInputElement>('input-ov-w');
const inputOvH = byId<HTMLInputElement>('input-ov-h');
const inputOvFit = byId<HTMLSelectElement>('input-ov-fit');
const inputOvAnchor = byId<HTMLSelectElement>('input-ov-anchor');
const optOvTrans = byId<HTMLInputElement>('opt-ov-trans');
const optOvCursors = byId<HTMLInputElement>('opt-ov-cursors');
const optOvHud = byId<HTMLInputElement>('opt-ov-hud');
const inputOvUrl = byId<HTMLInputElement>('input-ov-url');
const overlayDimsHint = byId<HTMLSpanElement>('overlay-dims-hint');
const btnOvOpen = byId<HTMLAnchorElement>('btn-ov-open');
const overlayError = byId<HTMLParagraphElement>('overlay-error');
const overlayForm = byId<HTMLFormElement>('overlay-form');

const claimsDialog = byId<HTMLDialogElement>('claims-dialog');
const claimsAuthNotice = byId<HTMLElement>('claims-auth-notice');
const btnClaimsTwitchLogin = byId<HTMLAnchorElement>('btn-claims-twitch-login');
const claimCreateCard = byId<HTMLElement>('claim-create-card');
const claimOverwriteWarning = byId<HTMLParagraphElement>('claim-overwrite-warning');
const claimOverlapWarning = byId<HTMLParagraphElement>('claim-overlap-warning');
const claimOverwriteConfirmRow = byId<HTMLDivElement>('claim-overwrite-confirm-row');
const claimOverwriteConfirmText = byId<HTMLSpanElement>('claim-overwrite-confirm-text');
const btnClaimOverwriteConfirm = byId<HTMLButtonElement>('btn-claim-overwrite-confirm');
const btnClaimOverwriteCancel = byId<HTMLButtonElement>('btn-claim-overwrite-cancel');
const myClaimOwned = byId<HTMLElement>('my-claim-owned');
const claimVpPreview = byId<HTMLParagraphElement>('claim-vp-preview');
const btnClaimViewport = byId<HTMLButtonElement>('btn-claim-viewport');
const claimSelPreview = byId<HTMLParagraphElement>('claim-sel-preview');
const btnClaimSelect = byId<HTMLButtonElement>('btn-claim-select');
const btnClaimCreate = byId<HTMLButtonElement>('btn-claim-create');
const myClaimSize = byId<HTMLSpanElement>('my-claim-size');
const myClaimBounds = byId<HTMLParagraphElement>('my-claim-bounds');
const btnClaimJump = byId<HTMLButtonElement>('btn-claim-jump');
const btnClaimExport = byId<HTMLButtonElement>('btn-claim-export');
const btnClaimOverlay = byId<HTMLButtonElement>('btn-claim-overlay');
const btnClaimDelete = byId<HTMLButtonElement>('btn-claim-delete');
const claimDeleteConfirmRow = byId<HTMLDivElement>('claim-delete-confirm-row');
const btnClaimDeleteConfirm = byId<HTMLButtonElement>('btn-claim-delete-confirm');
const btnClaimDeleteCancel = byId<HTMLButtonElement>('btn-claim-delete-cancel');
const optClaimPublicEdit = byId<HTMLInputElement>('opt-claim-public-edit');
const claimPublicEditLabel = byId<HTMLSpanElement>('claim-public-edit-label');
const claimMemberForm = byId<HTMLFormElement>('claim-member-form');
const inputClaimMember = byId<HTMLInputElement>('input-claim-member');
const inputClaimRole = byId<HTMLSelectElement>('input-claim-role');
const claimMembersList = byId<HTMLUListElement>('claim-members-list');
const collabClaimsSection = byId<HTMLElement>('collab-claims-section');
const collabClaimsList = byId<HTMLUListElement>('collab-claims-list');
const claimsError = byId<HTMLParagraphElement>('claims-error');

const state: AppState = {
  username: (localStorage.getItem('pixelparty_username') || '').trim() || 'Artist',
  clientId: 0,
  nearbyCount: 1,
  camX: -50n,
  camY: -37n,
  syncedCamX: -50n,
  syncedCamY: -37n,
  syncedViewW: 100,
  syncedViewH: 75,
  zoomIdx: 3, // 8x
  stageW: MAX_VIEWPORT_W,
  stageH: MAX_VIEWPORT_H,
  viewW: 100,
  viewH: 75,
  tool: 'pencil',
  previousTool: 'pencil',
  brushSize: 1,
  rgb: { r: 30, g: 41, b: 59 },
  activeTag: '',
  bookmarkCenter: null,
  hoverWX: 0n,
  hoverWY: 0n,
  spaceHeld: false,
  shiftHeld: false,
  altHeld: false,
  dragging: false,
  dragMode: '',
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
  selection: null,
  afterSelectAction: '',
  transparentWhite: true,
  hadSelectionBeforeDrag: false,
};

const chunkCache = new Map<string, ChunkCacheEntry>();
let pendingStroke: PendingStroke | null = null;
const remoteCursors = new Map<number, RemoteCursor>();
let clipboard: ClipboardBuffer | null = null;
let clipboardPreviewCanvas: HTMLCanvasElement | null = null;

let visibleClaims: Claim[] = [];
let ownedClaim: Claim | null = null;
let collabClaims: Claim[] = [];
let pendingClaimAction: {
  minX: bigint;
  minY: bigint;
  maxX: bigint;
  maxY: bigint;
  clearSel: boolean;
} | null = null;
let visibleClaimsFetchTimer: ReturnType<typeof setTimeout> | null = null;
let lastClaimBlockedAt = 0;
let lastGuestBlockedAt = 0;

const authState: AuthState = {
  authEnabled: false,
  authenticated: false,
  allowGuestDraw: true,
  user: null,
  starterBounds: null,
  userKey: '',
};

function activeStarterBounds(): StarterBounds | null {
  if (authState.authEnabled && !authState.authenticated && authState.starterBounds) {
    return authState.starterBounds;
  }
  return null;
}

function effectiveClaimUser(): string {
  if (authState.authEnabled) {
    return authState.authenticated && authState.user ? authState.user.login : '';
  }
  return state.username;
}

function canGuestWrite(): boolean {
  return !authState.authEnabled || authState.authenticated || authState.allowGuestDraw;
}

function notifyGuestBlocked(msg: string): void {
  const now = performance.now();
  if (now - lastGuestBlockedAt < 1200) return;
  lastGuestBlockedAt = now;
  showToast(msg);
}

let ws: WebSocket | null = null;
let hasConnectedOnce = false;
let pendingHelloName: string | null = null;
let reconnectDelayMs = 500;
let viewportSendTimer: ReturnType<typeof setTimeout> | null = null;
let flushFrameScheduled = false;
let renderScheduled = false;
let lastCursorSentAt = 0;
let toastTimer: ReturnType<typeof setTimeout> | null = null;
let exportPreviewURL = '';

// Reusable 1x1 ImageData for fast pixel writes.
const tmpPixelCanvas = document.createElement('canvas');
tmpPixelCanvas.width = 1;
tmpPixelCanvas.height = 1;
const tmpPixelCtx = mustContext2D(tmpPixelCanvas);
const tmpPixelImg = tmpPixelCtx.createImageData(1, 1);

function showToast(msg: string): void {
  toastEl.textContent = msg;
  toastEl.hidden = false;
  a11yStatus.textContent = msg;
  if (toastTimer !== null) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.hidden = true;
  }, 2400);
}

function initToolbarRovingFallback(bar: HTMLElement): void {
  if ('focusGroup' in HTMLElement.prototype) return;
  const items = Array.from(bar.querySelectorAll<HTMLButtonElement>('button'));
  if (items.length === 0) return;

  items.forEach((b, i) => {
    b.tabIndex = i === 0 ? 0 : -1;
  });

  bar.addEventListener('focusin', (e) => {
    if (!(e.target instanceof HTMLButtonElement)) return;
    if (!items.includes(e.target)) return;
    for (const b of items) {
      b.tabIndex = b === e.target ? 0 : -1;
    }
  });

  bar.addEventListener('keydown', (e) => {
    if (!(e.target instanceof HTMLButtonElement)) return;
    const idx = items.indexOf(e.target);
    if (idx < 0) return;

    const vertical = bar.getAttribute('aria-orientation') === 'vertical';
    const rtl = getComputedStyle(bar).direction === 'rtl';
    let nextIdx = -1;
    if (vertical) {
      if (e.key === 'ArrowDown') nextIdx = (idx + 1) % items.length;
      else if (e.key === 'ArrowUp') nextIdx = (idx - 1 + items.length) % items.length;
    } else {
      const fwd = rtl ? -1 : 1;
      if (e.key === 'ArrowRight') nextIdx = (idx + fwd + items.length) % items.length;
      else if (e.key === 'ArrowLeft') nextIdx = (idx - fwd + items.length) % items.length;
    }
    if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = items.length - 1;

    if (nextIdx >= 0) {
      e.preventDefault();
      items[nextIdx].focus();
    }
  });
}

// --- Progressive enhancement fallbacks per modern-web-guidance ---
function initDialogFallbacks(): void {
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    const outside = (e: PointerEvent, dialog: HTMLDialogElement): boolean => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    for (const dlg of document.querySelectorAll<HTMLDialogElement>('dialog[closedby="any"]')) {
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
      if (!(e.target instanceof Element)) return;
      const btn = e.target.closest<HTMLButtonElement>('button[commandfor][command]');
      if (!btn) return;
      const targetId = btn.getAttribute('commandfor');
      if (!targetId) return;
      const target = document.getElementById(targetId);
      if (!(target instanceof HTMLDialogElement)) return;
      const cmd = btn.getAttribute('command');
      if (cmd === 'show-modal') {
        target.showModal();
      } else if (cmd === 'close') {
        target.close();
      }
    });
  }

  for (const dlg of document.querySelectorAll<HTMLDialogElement>('dialog')) {
    dlg.addEventListener('close', () => {
      dlg.returnValue = '';
    });
  }
}

// --- Color helpers ---
function hexToRgb(hex: string): RGB | null {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

function rgbToHex(r: number, g: number, b: number): string {
  return (
    '#' +
    [r, g, b]
      .map((v) => v.toString(16).padStart(2, '0'))
      .join('')
  );
}

const HAS_NATIVE_POPOVER = Object.hasOwn(HTMLElement.prototype, 'popover');

function closePopover(el: HTMLElement): void {
  if (HAS_NATIVE_POPOVER && typeof el.hidePopover === 'function') {
    try {
      el.hidePopover();
    } catch {
      // Ignore if not currently open
    }
  } else {
    el.classList.remove('is-open');
  }
}

function initPopoverFallback(): void {
  if (HAS_NATIVE_POPOVER) return;
  const popovers = [canvasToolPopover, canvasColorPopover];
  document.addEventListener('click', (e) => {
    if (!(e.target instanceof Element)) return;
    const trigger = e.target.closest<HTMLButtonElement>('button[popovertarget]');
    if (trigger) {
      const targetId = trigger.getAttribute('popovertarget');
      const target = targetId ? document.getElementById(targetId) : null;
      if (!target) return;
      const wasOpen = target.classList.contains('is-open');
      for (const p of popovers) p.classList.remove('is-open');
      if (!wasOpen) target.classList.add('is-open');
      return;
    }
    if (e.target.closest('.canvas-popover')) return;
    for (const p of popovers) p.classList.remove('is-open');
  });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      for (const p of popovers) p.classList.remove('is-open');
    }
  });
}

function setColor(hex: string): boolean {
  const parsed = hexToRgb(hex);
  if (!parsed) return false;
  state.rgb = parsed;
  const norm = rgbToHex(parsed.r, parsed.g, parsed.b);
  colorPicker.value = norm;
  colorHex.value = norm;
  canvasColorSwatch.style.backgroundColor = norm;
  for (const btn of paletteGrid.querySelectorAll<HTMLButtonElement>('.swatch')) {
    btn.classList.toggle('is-selected', btn.dataset.hex === norm);
  }
  return true;
}

function buildPalette(): void {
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
      if (
        state.tool === 'eraser' ||
        state.tool === 'eyedropper' ||
        state.tool === 'pan' ||
        state.tool === 'select' ||
        state.tool === 'paste'
      ) {
        selectTool('pencil');
      }
      closePopover(canvasColorPopover);
    });
    paletteGrid.appendChild(btn);
  }
  setColor('#1e293b');
}

// --- Coordinate & Chunk cache ---
function currentZoom(): number {
  return ZOOM_LEVELS[state.zoomIdx];
}

function clampCamX(x: bigint): bigint {
  let bx = clampWorld(x);
  const limit = MAX_WORLD - BigInt(state.viewW) + 1n;
  if (bx > limit) bx = limit;
  return bx;
}

function clampCamY(y: bigint): bigint {
  let by = clampWorld(y);
  const limit = MAX_WORLD - BigInt(state.viewH) + 1n;
  if (by > limit) by = limit;
  return by;
}

function updateViewportDimensions(): void {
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

function centerCameraOn(wx: bigint, wy: bigint, syncNow = true): void {
  state.camX = clampCamX(wx - BigInt(Math.floor(state.viewW / 2)));
  state.camY = clampCamY(wy - BigInt(Math.floor(state.viewH / 2)));
  state.hoverWX = wx;
  state.hoverWY = wy;
  updateTelemetry();
  scheduleRender();
  if (syncNow) sendViewportNow();
  else scheduleViewportSync();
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
  const ctx = mustContext2D(canvas, { willReadFrequently: true });
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, CHUNK_SIZE, CHUNK_SIZE);

  const entry: ChunkCacheEntry = { cx, cy, canvas, ctx, version: 0n };
  chunkCache.set(key, entry);

  while (chunkCache.size > MAX_LOCAL_CHUNKS) {
    const oldestKey = chunkCache.keys().next().value;
    if (oldestKey !== undefined) chunkCache.delete(oldestKey);
    else break;
  }
  return entry;
}

function setPixelInChunk(wx: bigint, wy: bigint, r: number, g: number, b: number): void {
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

function readPixelFromChunk(wx: bigint, wy: bigint): RGB {
  const cx = chunkOf(wx);
  const cy = chunkOf(wy);
  const entry = chunkCache.get(chunkKey(cx, cy));
  if (!entry) return { r: 255, g: 255, b: 255 };
  const data = entry.ctx.getImageData(localOf(wx), localOf(wy), 1, 1).data;
  return { r: data[0], g: data[1], b: data[2] };
}

function applyPixelBatchLocal(baseX: bigint, baseY: bigint, pixels: readonly PixelDelta[]): void {
  if (pixels.length === 0) return;
  if (pixels.length <= 64) {
    for (const p of pixels) {
      setPixelInChunk(baseX + BigInt(p.dx), baseY + BigInt(p.dy), p.r, p.g, p.b);
    }
    return;
  }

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
      data[off] = it.r;
      data[off + 1] = it.g;
      data[off + 2] = it.b;
      data[off + 3] = 255;
    }
    entry.ctx.putImageData(imgData, 0, 0);
  }
}

function fillWorldRectLocal(sel: SelectionRect, fillStyle: string): void {
  const endX = sel.x + BigInt(sel.w - 1);
  const endY = sel.y + BigInt(sel.h - 1);
  const minCX = chunkOf(sel.x);
  const maxCX = chunkOf(endX);
  const minCY = chunkOf(sel.y);
  const maxCY = chunkOf(endY);

  for (let cy = minCY; cy <= maxCY; cy++) {
    const cyOrigin = chunkOrigin(cy);
    const cyEnd = cyOrigin + BigInt(CHUNK_SIZE - 1);
    const iy0 = cyOrigin > sel.y ? cyOrigin : sel.y;
    const iy1 = cyEnd < endY ? cyEnd : endY;
    const ih = Number(iy1 - iy0 + 1n);
    if (ih <= 0) continue;

    for (let cx = minCX; cx <= maxCX; cx++) {
      const entry = chunkCache.get(chunkKey(cx, cy));
      if (!entry && fillStyle === '#ffffff') continue;
      const target = entry ?? getOrCreateChunk(cx, cy);
      const cxOrigin = chunkOrigin(cx);
      const cxEnd = cxOrigin + BigInt(CHUNK_SIZE - 1);
      const ix0 = cxOrigin > sel.x ? cxOrigin : sel.x;
      const ix1 = cxEnd < endX ? cxEnd : endX;
      const iw = Number(ix1 - ix0 + 1n);
      if (iw <= 0) continue;

      target.ctx.fillStyle = fillStyle;
      target.ctx.fillRect(Number(ix0 - cxOrigin), Number(iy0 - cyOrigin), iw, ih);
    }
  }
}

function captureSelectionPixels(sel: SelectionRect): ClipboardBuffer {
  const rgba = new Uint8ClampedArray(sel.w * sel.h * 4);
  rgba.fill(255);

  const selEndX = sel.x + BigInt(sel.w - 1);
  const selEndY = sel.y + BigInt(sel.h - 1);
  const minCX = chunkOf(sel.x);
  const maxCX = chunkOf(selEndX);
  const minCY = chunkOf(sel.y);
  const maxCY = chunkOf(selEndY);

  for (let cy = minCY; cy <= maxCY; cy++) {
    const cyOrigin = chunkOrigin(cy);
    const cyEnd = cyOrigin + BigInt(CHUNK_SIZE - 1);
    const iy0 = cyOrigin > sel.y ? cyOrigin : sel.y;
    const iy1 = cyEnd < selEndY ? cyEnd : selEndY;
    const ih = Number(iy1 - iy0 + 1n);
    if (ih <= 0) continue;

    for (let cx = minCX; cx <= maxCX; cx++) {
      const entry = chunkCache.get(chunkKey(cx, cy));
      if (!entry) continue;

      const cxOrigin = chunkOrigin(cx);
      const cxEnd = cxOrigin + BigInt(CHUNK_SIZE - 1);
      const ix0 = cxOrigin > sel.x ? cxOrigin : sel.x;
      const ix1 = cxEnd < selEndX ? cxEnd : selEndX;
      const iw = Number(ix1 - ix0 + 1n);
      if (iw <= 0) continue;

      const src = entry.ctx.getImageData(Number(ix0 - cxOrigin), Number(iy0 - cyOrigin), iw, ih).data;
      const dstX = Number(ix0 - sel.x);
      const dstY = Number(iy0 - sel.y);
      for (let row = 0; row < ih; row++) {
        const srcStart = row * iw * 4;
        const dstStart = ((dstY + row) * sel.w + dstX) * 4;
        rgba.set(src.subarray(srcStart, srcStart + iw * 4), dstStart);
      }
    }
  }

  return { w: sel.w, h: sel.h, rgba };
}

// --- Rendering ---
function scheduleRender(): void {
  if (renderScheduled) return;
  renderScheduled = true;
  requestAnimationFrame(() => {
    renderScheduled = false;
    renderAll();
  });
}

function renderAll(): void {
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

function worldToScreenRect(wx: bigint, wy: bigint): { x: number; y: number; size: number } {
  const z = currentZoom();
  return {
    x: Number(wx - state.camX) * z,
    y: Number(wy - state.camY) * z,
    size: z,
  };
}

function drawMarqueeBox(
  minX: bigint,
  minY: bigint,
  wPx: number,
  hPx: number,
  strokeColor: string,
  fillColor: string,
  label: string
): void {
  const z = currentZoom();
  const sx = Number(minX - state.camX) * z;
  const sy = Number(minY - state.camY) * z;
  const sw = wPx * z;
  const sh = hPx * z;
  const w = overlayCanvas.width;
  const h = overlayCanvas.height;
  if (sx + sw < -4 || sy + sh < -4 || sx > w + 4 || sy > h + 4) return;

  overlayCtx.save();
  if (fillColor) {
    overlayCtx.fillStyle = fillColor;
    overlayCtx.fillRect(sx, sy, sw, sh);
  }
  overlayCtx.lineWidth = 2;
  overlayCtx.setLineDash([5, 5]);
  overlayCtx.strokeStyle = '#0f172a';
  overlayCtx.lineDashOffset = 0;
  overlayCtx.strokeRect(sx + 1, sy + 1, Math.max(1, sw - 2), Math.max(1, sh - 2));
  overlayCtx.strokeStyle = strokeColor;
  overlayCtx.lineDashOffset = 5;
  overlayCtx.strokeRect(sx + 1, sy + 1, Math.max(1, sw - 2), Math.max(1, sh - 2));

  if (label) {
    overlayCtx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace';
    const labelW = overlayCtx.measureText(label).width + 10;
    const lx = Math.max(2, Math.min(w - labelW - 2, sx));
    const ly = sy >= 20 ? sy - 18 : Math.min(h - 18, sy + 2);
    overlayCtx.fillStyle = 'rgba(15, 23, 42, 0.88)';
    overlayCtx.fillRect(lx, ly, labelW, 16);
    overlayCtx.fillStyle = '#f8fafc';
    overlayCtx.fillText(label, lx + 5, ly + 12);
  }
  overlayCtx.restore();
}

function drawClaimBox(cl: Claim): void {
  const role = claimRoleForUser(cl, effectiveClaimUser());
  let strokeColor = '#ef4444';
  let fillColor = 'rgba(239, 68, 68, 0.06)';
  let label = `🔒 ${cl.owner}`;
  let dashed = true;
  if (role === 'owner') {
    strokeColor = '#f59e0b';
    fillColor = 'rgba(245, 158, 11, 0.08)';
    label = `★ ${cl.owner} (${cl.publicEdit ? 'yours · open' : 'yours'})`;
    dashed = false;
  } else if (role === 'admin' || role === 'editor') {
    strokeColor = '#10b981';
    fillColor = 'rgba(16, 185, 129, 0.08)';
    label = `✓ ${cl.owner} (${cl.publicEdit ? `${role} · open` : role})`;
    dashed = false;
  } else if (cl.publicEdit) {
    strokeColor = '#0ea5e9';
    fillColor = 'rgba(14, 165, 233, 0.07)';
    label = authState.authEnabled && !authState.authenticated
      ? `🔓 ${cl.owner} (open · sign in)`
      : `🔓 ${cl.owner} (open)`;
    dashed = false;
  }

  const z = currentZoom();
  const sx = Number(cl.minX - state.camX) * z;
  const sy = Number(cl.minY - state.camY) * z;
  const sw = cl.width * z;
  const sh = cl.height * z;
  const w = overlayCanvas.width;
  const h = overlayCanvas.height;
  if (sx + sw < -4 || sy + sh < -4 || sx > w + 4 || sy > h + 4) return;

  const visX0 = Math.max(0, sx);
  const visY0 = Math.max(0, sy);
  const visX1 = Math.min(w, sx + sw);
  const visY1 = Math.min(h, sy + sh);

  overlayCtx.save();
  if (visX1 > visX0 && visY1 > visY0) {
    overlayCtx.fillStyle = fillColor;
    overlayCtx.fillRect(visX0, visY0, visX1 - visX0, visY1 - visY0);
  }
  overlayCtx.lineWidth = 2;
  if (dashed) {
    overlayCtx.setLineDash([6, 4]);
  }
  overlayCtx.strokeStyle = strokeColor;
  overlayCtx.strokeRect(sx + 1, sy + 1, Math.max(1, sw - 2), Math.max(1, sh - 2));

  overlayCtx.setLineDash([]);
  overlayCtx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace';
  const labelW = overlayCtx.measureText(label).width + 10;
  const badgeVisX0 = Math.max(2, visX0 + 2);
  const badgeVisX1 = Math.min(w - labelW - 2, visX1 - labelW - 2);
  const lx =
    badgeVisX0 <= badgeVisX1
      ? badgeVisX0
      : Math.max(2, Math.min(w - labelW - 2, sx + 2));
  const maxLy = Math.max(2, Math.min(h - 17, visY1 - 17));
  const ly = sy >= 18 ? sy - 17 : Math.max(2, Math.min(maxLy, sy + 2));
  overlayCtx.fillStyle = 'rgba(15, 23, 42, 0.88)';
  overlayCtx.fillRect(lx, ly, labelW, 15);
  overlayCtx.fillStyle = '#f8fafc';
  overlayCtx.fillText(label, lx + 5, ly + 11);
  overlayCtx.restore();
}

function drawStarterBoundary(sb: StarterBounds): void {
  if (!boundsOverlap(state.camX, state.camY, state.camX + BigInt(state.viewW - 1), state.camY + BigInt(state.viewH - 1), sb)) {
    return;
  }
  const z = currentZoom();
  const w = overlayCanvas.width;
  const h = overlayCanvas.height;
  const sx = Number(sb.minX - state.camX) * z;
  const sy = Number(sb.minY - state.camY) * z;
  const sw = Number(sb.maxX - sb.minX + 1n) * z;
  const sh = Number(sb.maxY - sb.minY + 1n) * z;

  const ix0 = Math.max(0, Math.min(w, sx));
  const iy0 = Math.max(0, Math.min(h, sy));

  overlayCtx.save();
  overlayCtx.lineWidth = 2;
  overlayCtx.setLineDash([8, 6]);
  overlayCtx.strokeStyle = '#9146ff';
  overlayCtx.strokeRect(sx + 1, sy + 1, Math.max(1, sw - 2), Math.max(1, sh - 2));

  overlayCtx.setLineDash([]);
  const tagPrefix = sb.tag ? `#${sb.tag} ` : '';
  const label = authState.authenticated
    ? `${tagPrefix}Starter Area — public, unclaimed`
    : `${tagPrefix}Starter Area — guests can draw here`;
  overlayCtx.font = '600 11px system-ui, sans-serif';
  const labelW = overlayCtx.measureText(label).width + 14;
  const lx = Math.max(8, Math.min(w - labelW - 8, ix0 + 8));
  const ly = Math.max(8, Math.min(h - 26, iy0 + 8));
  overlayCtx.fillStyle = 'rgba(145, 70, 255, 0.92)';
  overlayCtx.fillRect(lx, ly, labelW, 20);
  overlayCtx.fillStyle = '#ffffff';
  overlayCtx.fillText(label, lx + 7, ly + 14);
  overlayCtx.restore();
}

function renderOverlay(): void {
  const w = overlayCanvas.width;
  const h = overlayCanvas.height;
  const z = currentZoom();
  overlayCtx.clearRect(0, 0, w, h);

  if (authState.authEnabled && authState.starterBounds) {
    if (!authState.authenticated || optShowClaims.checked) {
      drawStarterBoundary(authState.starterBounds);
    }
  }

  if (optShowClaims.checked && visibleClaims.length > 0) {
    for (const cl of visibleClaims) {
      drawClaimBox(cl);
    }
  }

  if (state.dragging && state.dragMode === 'shape') {
    const toolId = activeShapeToolId();
    if (toolId !== 0) {
      const [ex, ey] = getConstrainedEnd();
      try {
        const pts = rasterizeShape(toolId, state.dragStartWX, state.dragStartWY, ex, ey, state.brushSize);
        let blocked = false;
        for (const [px, py] of pts) {
          if (findBlockingClaimForPoint(visibleClaims, px, py, effectiveClaimUser())) {
            blocked = true;
            break;
          }
        }
        overlayCtx.fillStyle = blocked
          ? 'rgba(239, 68, 68, 0.72)'
          : `rgba(${state.rgb.r}, ${state.rgb.g}, ${state.rgb.b}, 0.72)`;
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
  } else if (state.dragging && state.dragMode === 'select') {
    const [ex, ey] = getConstrainedEnd();
    const sel = normalizeSelection(state.dragStartWX, state.dragStartWY, ex, ey);
    drawMarqueeBox(sel.x, sel.y, sel.w, sel.h, '#38bdf8', 'rgba(56, 189, 248, 0.16)', `${sel.w}×${sel.h}`);
  } else if (state.tool === 'paste' && clipboard !== null && clipboardPreviewCanvas !== null && state.dragMode !== 'pan') {
    const [ox, oy] = stampTopLeft(state.hoverWX, state.hoverWY, clipboard.w, clipboard.h);
    const sx = Number(ox - state.camX) * z;
    const sy = Number(oy - state.camY) * z;
    const sw = clipboard.w * z;
    const sh = clipboard.h * z;

    overlayCtx.save();
    overlayCtx.imageSmoothingEnabled = false;
    overlayCtx.globalAlpha = 0.72;
    overlayCtx.drawImage(clipboardPreviewCanvas, sx, sy, sw, sh);
    overlayCtx.restore();

    const blocker = findBlockingClaimForRect(
      visibleClaims,
      ox,
      oy,
      ox + BigInt(clipboard.w - 1),
      oy + BigInt(clipboard.h - 1),
      effectiveClaimUser()
    );
    const hint = blocker
      ? `Overlaps ${blocker.owner}'s claim`
      : state.dragMode === 'paste-position'
        ? `Release to stamp ${clipboard.w}×${clipboard.h}`
        : `Stamp ${clipboard.w}×${clipboard.h}`;
    drawMarqueeBox(
      ox,
      oy,
      clipboard.w,
      clipboard.h,
      blocker ? '#ef4444' : '#22c55e',
      blocker ? 'rgba(239, 68, 68, 0.12)' : 'rgba(34, 197, 94, 0.08)',
      hint
    );
  } else {
    if (state.selection !== null) {
      drawMarqueeBox(
        state.selection.x,
        state.selection.y,
        state.selection.w,
        state.selection.h,
        '#38bdf8',
        'rgba(56, 189, 248, 0.12)',
        `${state.selection.w}×${state.selection.h}`
      );
    }
    if (!state.dragging && (state.tool === 'pencil' || state.tool === 'eraser')) {
      const pts = brushDisk(state.hoverWX, state.hoverWY, state.brushSize);
      overlayCtx.strokeStyle = state.tool === 'eraser' ? 'rgba(239,68,68,0.85)' : 'rgba(56,189,248,0.85)';
      overlayCtx.lineWidth = 1;
      for (const [px, py] of pts) {
        const r = worldToScreenRect(px, py);
        overlayCtx.strokeRect(r.x + 0.5, r.y + 0.5, Math.max(1, z - 1), Math.max(1, z - 1));
      }
    }
  }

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

function isNearActiveBookmark(centerX: bigint, centerY: bigint): boolean {
  if (!state.activeTag || !state.bookmarkCenter) return false;
  const dx = centerX - state.bookmarkCenter.x;
  const dy = centerY - state.bookmarkCenter.y;
  return dx >= -256n && dx <= 256n && dy >= -256n && dy <= 256n;
}

function updateChatRegionBadge(centerX?: bigint, centerY?: bigint): void {
  const cx = centerX ?? state.camX + BigInt(Math.floor(state.viewW / 2));
  const cy = centerY ?? state.camY + BigInt(Math.floor(state.viewH / 2));
  const rx = regionOf(cx);
  const ry = regionOf(cy);
  const nearbySuffix = `${state.nearbyCount} nearby`;
  if (isNearActiveBookmark(cx, cy)) {
    chatRegionLabel.textContent = `#${state.activeTag} · ${nearbySuffix}`;
  } else {
    chatRegionLabel.textContent = `R(${rx}, ${ry}) · ${nearbySuffix}`;
  }
  chatRegionLabel.title = `Chat region (${rx}, ${ry})`;
}

function updateGuestReadonlyBanner(): void {
  const sb = activeStarterBounds();
  if (!sb) {
    guestReadonlyBanner.hidden = true;
    return;
  }
  const inStarter = boundsOverlap(
    state.camX,
    state.camY,
    state.camX + BigInt(state.viewW - 1),
    state.camY + BigInt(state.viewH - 1),
    sb
  );
  guestReadonlyBanner.hidden = inStarter;
  if (!inStarter) {
    btnBannerStarter.textContent = sb.tag ? `Go to #${sb.tag}` : 'Go to Starter Area';
  }
}

function updateTelemetry(): void {
  telCursor.textContent = `${state.hoverWX}, ${state.hoverWY}`;
  const cx = chunkOf(state.hoverWX);
  const cy = chunkOf(state.hoverWY);
  telChunk.textContent = `${cx}, ${cy}`;
  const centerX = state.camX + BigInt(Math.floor(state.viewW / 2));
  const centerY = state.camY + BigInt(Math.floor(state.viewH / 2));
  const rx = regionOf(centerX);
  const ry = regionOf(centerY);
  telRegion.textContent = `${rx}, ${ry}`;
  updateChatRegionBadge(centerX, centerY);
  updateGuestReadonlyBanner();

  if (isNearActiveBookmark(centerX, centerY)) {
    locationLabel.textContent = `#${state.activeTag}`;
    return;
  }
  locationLabel.textContent = `@${centerX}, ${centerY}`;
}

// --- WebSocket client ---
function connectWS(): void {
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
    if (!authState.authEnabled) {
      pendingHelloName = state.username;
      socket.send(encodeHello(state.username));
    } else {
      pendingHelloName = null;
    }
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
        if ('clientId' in msg) {
          state.clientId = msg.clientId;
          if (authState.authEnabled) {
            state.username = msg.username;
            usernameLabel.textContent = msg.username;
            scheduleRender();
          } else if (
            pendingHelloName === null ||
            msg.username === pendingHelloName ||
            msg.username !== `Artist-${msg.clientId}`
          ) {
            state.username = msg.username;
            usernameLabel.textContent = msg.username;
            void fetchMyClaims();
            scheduleRender();
            if (msg.username === pendingHelloName) {
              pendingHelloName = null;
            }
          }
        }
        break;

      case OP.CHUNK_PNG:
        if ('png' in msg) {
          const entry = getOrCreateChunk(msg.cx, msg.cy);
          if (msg.version < entry.version) break;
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
            scheduleRender();
          } catch {
            // Ignore malformed image
          }
        }
        break;

      case OP.CHUNK_SPARSE:
        if ('pixels' in msg && 'cx' in msg) {
          const entry = getOrCreateChunk(msg.cx, msg.cy);
          if (msg.pixels.length === 0) {
            entry.version = 0n;
            entry.ctx.fillStyle = '#ffffff';
            entry.ctx.fillRect(0, 0, CHUNK_SIZE, CHUNK_SIZE);
            scheduleRender();
            break;
          }
          if (msg.version < entry.version) break;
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

      case OP.CHAT_HISTORY:
        if ('entries' in msg) renderChatHistory(msg.entries);
        break;

      case OP.CHAT_MSG:
        if ('entry' in msg) appendChatEntry(msg.entry, true);
        break;

      case OP.PRESENCE:
        if ('nearbyCount' in msg) {
          state.nearbyCount = msg.nearbyCount;
          presenceText.textContent = `${msg.nearbyCount} nearby · ${msg.totalOnline} online`;
          updateChatRegionBadge();
        }
        break;

      case OP.CURSOR_BROADCAST:
        if ('x' in msg && msg.clientId !== state.clientId) {
          remoteCursors.set(msg.clientId, { ...msg, seenAt: Date.now() });
          scheduleRender();
        }
        break;

      case OP.CURSOR_LEAVE:
        if ('clientId' in msg && !('x' in msg)) {
          if (remoteCursors.delete(msg.clientId)) {
            scheduleRender();
          }
        }
        break;

      case OP.CLAIMS_CHANGED:
        void fetchVisibleClaims();
        void fetchMyClaims();
        break;

      case OP.ERROR:
        if ('message' in msg) showToast(msg.message);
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

function sendViewportNow(): void {
  if (viewportSendTimer !== null) {
    clearTimeout(viewportSendTimer);
    viewportSendTimer = null;
  }
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    scheduleVisibleClaimsFetch();
    return;
  }
  state.syncedCamX = state.camX;
  state.syncedCamY = state.camY;
  state.syncedViewW = state.viewW;
  state.syncedViewH = state.viewH;
  ws.send(encodeViewport(state.camX, state.camY, state.viewW, state.viewH));
  scheduleVisibleClaimsFetch();
}

function scheduleViewportSync(): void {
  if (viewportSendTimer !== null) return;
  viewportSendTimer = setTimeout(() => {
    sendViewportNow();
  }, 65);
}

// --- Batching & Drawing ---
function scheduleStrokeFlush(): void {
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

function flushPendingStroke(keepLastAnchor = false): void {
  if (!pendingStroke || pendingStroke.pts.length === 0) {
    pendingStroke = null;
    return;
  }

  const { size, r, g, b, pts } = pendingStroke;
  if (keepLastAnchor && pts.length === 1) {
    return;
  }

  const anchor = keepLastAnchor ? pts[pts.length - 1] : null;
  pendingStroke = anchor ? { size, r, g, b, pts: [anchor] } : null;

  if (!ws || ws.readyState !== WebSocket.OPEN) return;

  let idx = 0;
  while (idx < pts.length) {
    const base = pts[idx];
    const deltas: StrokeDelta[] = [];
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
        idx--;
      }
    }
  }
}

function notifyClaimBlocked(owner: string): void {
  const now = performance.now();
  if (now - lastClaimBlockedAt < 1200) return;
  lastClaimBlockedAt = now;
  showToast(`Area is protected by ${owner}'s claim`);
}

function findBlockingForPoints(pts: readonly PointTuple[]): Claim | null {
  if (visibleClaims.length === 0) return null;
  const user = effectiveClaimUser();
  for (const [px, py] of pts) {
    const blocker = findBlockingClaimForPoint(visibleClaims, px, py, user);
    if (blocker) return blocker;
  }
  return null;
}

function stampStrokeLocal(pts: readonly PointTuple[], size: number, color: RGB): boolean {
  if (!canGuestWrite()) {
    notifyGuestBlocked('Sign in with Twitch to draw');
    return false;
  }
  const pixels = rasterizeStroke(pts, size);
  const sb = activeStarterBounds();
  if (sb) {
    for (const [px, py] of pixels) {
      if (!pointInBounds(px, py, sb)) {
        notifyGuestBlocked('Sign in with Twitch to draw outside the starter area');
        return false;
      }
    }
  }
  const blocker = findBlockingForPoints(pixels);
  if (blocker) {
    notifyClaimBlocked(blocker.owner);
    return false;
  }
  for (const [px, py] of pixels) {
    setPixelInChunk(px, py, color.r, color.g, color.b);
  }
  scheduleRender();
  return true;
}

function beginBrushStroke(wx: bigint, wy: bigint, color: RGB): void {
  flushPendingStroke(false);
  if (!stampStrokeLocal([[wx, wy]], state.brushSize, color)) return;
  pendingStroke = { size: state.brushSize, r: color.r, g: color.g, b: color.b, pts: [[wx, wy]] };
  scheduleStrokeFlush();
}

function extendBrushStroke(x0: bigint, y0: bigint, x1: bigint, y1: bigint, color: RGB): void {
  if (x0 === x1 && y0 === y1) return;
  if (!stampStrokeLocal([[x0, y0], [x1, y1]], state.brushSize, color)) {
    flushPendingStroke(false);
    return;
  }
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

function activeShapeToolId(): ToolId | 0 {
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

function getConstrainedEnd(): PointTuple {
  if (!state.shiftHeld) return [state.dragEndWX, state.dragEndWY];
  if (state.tool === 'line') {
    return constrainLine45(state.dragStartWX, state.dragStartWY, state.dragEndWX, state.dragEndWY);
  }
  if (state.tool === 'rect' || state.tool === 'circle' || state.tool === 'select') {
    return constrainSquare(state.dragStartWX, state.dragStartWY, state.dragEndWX, state.dragEndWY);
  }
  return [state.dragEndWX, state.dragEndWY];
}

function screenToWorld(clientX: number, clientY: number): PointTuple {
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

function sendCursorPosition(wx: bigint, wy: bigint): void {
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
const activeTouches = new Map<number, PinchPoint>();
let pinchState: {
  startDist: number;
  startZoomIdx: number;
  anchorWX: bigint;
  anchorWY: bigint;
} | null = null;
let ignoreTouchesUntilAllUp = false;
let pendingTouchDraw: {
  pointerId: number;
  startX: number;
  startY: number;
  wx: bigint;
  wy: bigint;
  col: RGB;
  committed: boolean;
} | null = null;

function captureCanvasPointer(pointerId: number): void {
  try {
    pixelCanvas.setPointerCapture(pointerId);
  } catch {
    // Ignore if unsupported or already captured
  }
}

pixelCanvas.addEventListener('contextmenu', (e) => e.preventDefault());

pixelCanvas.addEventListener('pointerdown', (e) => {
  if (e.pointerType === 'touch') {
    activeTouches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    captureCanvasPointer(e.pointerId);
    if (activeTouches.size >= 2) {
      pendingTouchDraw = null;
      if (state.dragging) {
        if (state.activePointerId !== null) {
          try {
            pixelCanvas.releasePointerCapture(state.activePointerId);
          } catch {
            // Ignore
          }
        }
        state.dragging = false;
        state.dragMode = '';
        state.activePointerId = null;
        updateCanvasCursor();
        scheduleRender();
      }
      ignoreTouchesUntilAllUp = true;
      const pts = Array.from(activeTouches.values());
      const { midX, midY, dist } = pinchMetrics(pts[0], pts[1]);
      const [anchorWX, anchorWY] = screenToWorld(midX, midY);
      pinchState = {
        startDist: Math.max(10, dist),
        startZoomIdx: state.zoomIdx,
        anchorWX,
        anchorWY,
      };
      return;
    }
    if (ignoreTouchesUntilAllUp) return;
  }

  if (state.activePointerId !== null) return;
  const [wx, wy] = screenToWorld(e.clientX, e.clientY);
  state.hoverWX = wx;
  state.hoverWY = wy;
  updateTelemetry();

  const isPanButton = e.button === 1 || e.button === 2 || state.spaceHeld || state.tool === 'pan';
  if (isPanButton) {
    state.activePointerId = e.pointerId;
    captureCanvasPointer(e.pointerId);
    state.dragging = true;
    state.dragMode = 'pan';
    state.panOriginClientX = e.clientX;
    state.panOriginClientY = e.clientY;
    state.panOriginCamX = state.camX;
    state.panOriginCamY = state.camY;
    updateCanvasCursor();
    return;
  }

  if (e.button !== 0) return;

  if (e.altKey || state.tool === 'eyedropper') {
    const picked = readPixelFromChunk(wx, wy);
    const hex = rgbToHex(picked.r, picked.g, picked.b);
    setColor(hex);
    showToast(`Picked ${hex}`);
    if (state.tool === 'eyedropper') selectTool('pencil');
    return;
  }

  if (state.tool === 'paste') {
    if (e.pointerType === 'touch') {
      state.activePointerId = e.pointerId;
      captureCanvasPointer(e.pointerId);
      state.dragging = true;
      state.dragMode = 'paste-position';
      scheduleRender();
    } else {
      stampClipboardAt(wx, wy);
    }
    return;
  }

  state.activePointerId = e.pointerId;
  captureCanvasPointer(e.pointerId);
  state.dragging = true;
  state.dragStartWX = wx;
  state.dragStartWY = wy;
  state.dragEndWX = wx;
  state.dragEndWY = wy;
  state.lastDrawWX = wx;
  state.lastDrawWY = wy;

  if (state.tool === 'pencil' || state.tool === 'eraser') {
    state.dragMode = 'draw';
    const col: RGB = state.tool === 'eraser' ? { r: 255, g: 255, b: 255 } : state.rgb;
    if (e.pointerType === 'touch') {
      // Defer 1-finger touch pixel placement briefly so a 2nd finger for pinch-zoom paints nothing.
      pendingTouchDraw = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        wx,
        wy,
        col,
        committed: false,
      };
    } else {
      beginBrushStroke(wx, wy, col);
    }
  } else if (state.tool === 'select') {
    state.dragMode = 'select';
    state.hadSelectionBeforeDrag = state.selection !== null;
    scheduleRender();
  } else if (activeShapeToolId() !== 0) {
    state.dragMode = 'shape';
    scheduleRender();
  }
});

pixelCanvas.addEventListener('pointermove', (e) => {
  if (e.pointerType === 'touch' && activeTouches.has(e.pointerId)) {
    activeTouches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinchState && activeTouches.size >= 2) {
      const pts = Array.from(activeTouches.values());
      const { midX, midY, dist } = pinchMetrics(pts[0], pts[1]);
      const rect = pixelCanvas.getBoundingClientRect();
      const nextIdx = computePinchZoomIdx(pinchState.startZoomIdx, pinchState.startDist, dist, ZOOM_LEVELS.length);
      state.zoomIdx = nextIdx;
      const newZ = currentZoom();
      state.viewW = Math.min(MAX_VIEWPORT_W, Math.ceil(state.stageW / newZ));
      state.viewH = Math.min(MAX_VIEWPORT_H, Math.ceil(state.stageH / newZ));
      const nextCam = computePinchCamera(
        pinchState.anchorWX,
        pinchState.anchorWY,
        midX,
        midY,
        rect.left,
        rect.top,
        rect.width,
        rect.height,
        state.viewW,
        state.viewH
      );
      state.camX = clampCamX(nextCam.camX);
      state.camY = clampCamY(nextCam.camY);
      zoomLabel.textContent = `${newZ}×`;
      telView.textContent = `${state.viewW}×${state.viewH}`;
      updateTelemetry();
      scheduleRender();
      scheduleViewportSync();
      return;
    }
    if (ignoreTouchesUntilAllUp) return;
  }

  const [wx, wy] = screenToWorld(e.clientX, e.clientY);
  state.hoverWX = wx;
  state.hoverWY = wy;
  updateTelemetry();
  sendCursorPosition(wx, wy);

  if (!state.dragging || e.pointerId !== state.activePointerId) {
    if (state.tool === 'pencil' || state.tool === 'eraser' || state.tool === 'paste') {
      scheduleRender();
    }
    return;
  }

  if (state.dragMode === 'paste-position') {
    scheduleRender();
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
    if (pendingTouchDraw && pendingTouchDraw.pointerId === e.pointerId && !pendingTouchDraw.committed) {
      if (Math.hypot(e.clientX - pendingTouchDraw.startX, e.clientY - pendingTouchDraw.startY) < 4) {
        return;
      }
      pendingTouchDraw.committed = true;
      beginBrushStroke(pendingTouchDraw.wx, pendingTouchDraw.wy, pendingTouchDraw.col);
    }
    const col: RGB = state.tool === 'eraser' ? { r: 255, g: 255, b: 255 } : state.rgb;
    extendBrushStroke(state.lastDrawWX, state.lastDrawWY, wx, wy, col);
    state.lastDrawWX = wx;
    state.lastDrawWY = wy;
    return;
  }

  state.dragEndWX = wx;
  state.dragEndWY = wy;
  scheduleRender();
});

function finishPointerDrag(e: PointerEvent, cancelled = false): void {
  if (e.pointerType === 'touch') {
    activeTouches.delete(e.pointerId);
    try {
      pixelCanvas.releasePointerCapture(e.pointerId);
    } catch {
      // Ignore if already released
    }
    if (pinchState && activeTouches.size < 2) {
      pinchState = null;
      sendViewportNow();
    }
    if (activeTouches.size === 0) {
      ignoreTouchesUntilAllUp = false;
    }
  }

  if (!state.dragging || e.pointerId !== state.activePointerId) {
    if (pendingTouchDraw && pendingTouchDraw.pointerId === e.pointerId) {
      pendingTouchDraw = null;
    }
    return;
  }
  try {
    pixelCanvas.releasePointerCapture(e.pointerId);
  } catch {
    // Ignore if already released
  }
  const mode = state.dragMode;
  state.dragging = false;
  state.dragMode = '';
  state.activePointerId = null;
  updateCanvasCursor();

  if (mode === 'draw') {
    if (pendingTouchDraw && pendingTouchDraw.pointerId === e.pointerId) {
      const pending = pendingTouchDraw;
      pendingTouchDraw = null;
      if (!cancelled && !pending.committed && !ignoreTouchesUntilAllUp) {
        beginBrushStroke(pending.wx, pending.wy, pending.col);
      }
    }
    flushPendingStroke(false);
    return;
  }

  if (mode === 'pan') {
    sendViewportNow();
    return;
  }

  if (mode === 'paste-position') {
    if (!cancelled) {
      stampClipboardAt(state.hoverWX, state.hoverWY);
    }
    scheduleRender();
    return;
  }

  if (mode === 'shape') {
    const toolId = activeShapeToolId();
    const [ex, ey] = getConstrainedEnd();
    if (toolId !== 0 && !cancelled) {
      if (!canGuestWrite()) {
        notifyGuestBlocked('Sign in with Twitch to draw');
        scheduleRender();
        return;
      }
      try {
        const pts = rasterizeShape(toolId, state.dragStartWX, state.dragStartWY, ex, ey, state.brushSize);
        const sb = activeStarterBounds();
        if (sb) {
          for (const [px, py] of pts) {
            if (!pointInBounds(px, py, sb)) {
              notifyGuestBlocked('Sign in with Twitch to draw outside the starter area');
              scheduleRender();
              return;
            }
          }
        }
        const blocker = findBlockingForPoints(pts);
        if (blocker) {
          notifyClaimBlocked(blocker.owner);
          scheduleRender();
          return;
        }
        for (const [px, py] of pts) {
          setPixelInChunk(px, py, state.rgb.r, state.rgb.g, state.rgb.b);
        }
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(
            encodeShape(toolId, state.dragStartWX, state.dragStartWY, ex, ey, state.rgb.r, state.rgb.g, state.rgb.b, state.brushSize)
          );
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Shape too large');
      }
    }
    scheduleRender();
    return;
  }

  if (mode === 'select') {
    if (cancelled) {
      scheduleRender();
      return;
    }
    const [ex, ey] = getConstrainedEnd();
    const sel = normalizeSelection(state.dragStartWX, state.dragStartWY, ex, ey);
    if (state.afterSelectAction === 'export') {
      state.afterSelectAction = '';
      state.selection = sel;
      updateClipboardUI();
      openExportWithBounds(sel.x, sel.y, Math.min(MAX_EXPORT_W, sel.w), Math.min(MAX_EXPORT_H, sel.h));
      selectTool('pencil');
      scheduleRender();
      return;
    }
    if (state.afterSelectAction === 'overlay') {
      state.afterSelectAction = '';
      state.selection = sel;
      updateClipboardUI();
      openOverlayFromSelection();
      selectTool('pencil');
      scheduleRender();
      return;
    }
    if (state.afterSelectAction === 'claim') {
      state.afterSelectAction = '';
      state.selection = sel;
      updateClipboardUI();
      openClaimsModal();
      selectTool('pencil');
      scheduleRender();
      return;
    }
    if (sel.w === 1 && sel.h === 1 && state.hadSelectionBeforeDrag) {
      state.selection = null;
      updateClipboardUI();
      showToast('Selection cleared');
    } else {
      state.selection = sel;
      updateClipboardUI();
      showToast(`Selected ${sel.w}×${sel.h} — click Copy, Cut, Export, Overlay, or Claim`);
    }
    scheduleRender();
  }
}

pixelCanvas.addEventListener('pointerup', (e) => finishPointerDrag(e, false));
pixelCanvas.addEventListener('pointercancel', (e) => finishPointerDrag(e, true));

pixelCanvas.addEventListener(
  'wheel',
  (e) => {
    e.preventDefault();
    const [anchorX, anchorY] = screenToWorld(e.clientX, e.clientY);
    const oldZ = currentZoom();
    const nextIdx =
      e.deltaY < 0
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

// --- Tool, Selection & Stamp Clipboard UI ---
function rebuildClipboardPreview(): void {
  if (!clipboard) {
    clipboardPreviewCanvas = null;
    return;
  }
  const c = clipboardPreviewCanvas ?? document.createElement('canvas');
  c.width = clipboard.w;
  c.height = clipboard.h;
  const ctx = mustContext2D(c);
  const masked = buildPreviewRGBA(clipboard, state.transparentWhite);
  const imgData = ctx.createImageData(clipboard.w, clipboard.h);
  imgData.data.set(masked);
  ctx.putImageData(imgData, 0, 0);
  clipboardPreviewCanvas = c;
}

function setToolbarDisabled(btn: HTMLButtonElement, disabled: boolean): void {
  btn.setAttribute('aria-disabled', disabled ? 'true' : 'false');
}

function updateClipboardUI(): void {
  const hasSel = state.selection !== null;
  const hasClip = clipboard !== null;
  const inPaste = state.tool === 'paste' && hasClip;

  setToolbarDisabled(btnSelCopy, !hasSel);
  setToolbarDisabled(btnSelCut, !hasSel);
  setToolbarDisabled(btnSelExport, !hasSel);
  setToolbarDisabled(btnSelOverlay, !hasSel);
  setToolbarDisabled(btnSelClear, !hasSel && !inPaste);
  setToolbarDisabled(btnSelPaste, !hasClip);
  setToolbarDisabled(btnStampFlipH, !hasClip);
  setToolbarDisabled(btnStampFlipV, !hasClip);
  setToolbarDisabled(btnStampRot, !hasClip);

  btnSelPaste.setAttribute('aria-pressed', inPaste ? 'true' : 'false');
  btnStampTrans.setAttribute('aria-pressed', state.transparentWhite ? 'true' : 'false');

  if (inPaste && clipboard) {
    clipboardStatus.textContent = `Stamp ${clipboard.w}×${clipboard.h} · Click to stamp`;
  } else if (state.selection) {
    const clipInfo = clipboard ? ` · Clip ${clipboard.w}×${clipboard.h}` : '';
    clipboardStatus.textContent = `Sel ${state.selection.w}×${state.selection.h}${clipInfo}`;
  } else if (clipboard) {
    clipboardStatus.textContent = `Clip ${clipboard.w}×${clipboard.h}`;
  } else {
    clipboardStatus.textContent = 'No selection';
  }
}

function updateCanvasCursor(): void {
  let mode: string = state.tool;
  if (state.dragging && state.dragMode === 'pan') {
    mode = 'grabbing';
  } else if (state.spaceHeld || state.tool === 'pan') {
    mode = 'pan';
  } else if (state.altHeld) {
    mode = 'eyedropper';
  }
  pixelCanvas.dataset.cursor = mode;
}

function selectTool(toolName: ToolName): void {
  if (toolName === 'paste' && !clipboard) {
    showToast('Copy an area first before pasting');
    return;
  }
  if (toolName !== 'paste') {
    state.previousTool = toolName;
  }
  if (toolName !== 'select') {
    state.afterSelectAction = '';
  }
  state.tool = toolName;
  for (const btn of document.querySelectorAll<HTMLButtonElement>('.tool-btn')) {
    const active = btn.dataset.tool === toolName;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  }
  const sourceBtn = document.querySelector<HTMLButtonElement>(`.tool-btn[data-tool="${toolName}"]`);
  const iconSvg = sourceBtn?.querySelector('svg');
  if (iconSvg) {
    canvasToolIcon.replaceChildren(iconSvg.cloneNode(true));
  }
  btnCanvasTool.title = `Tool: ${toolName} (${state.brushSize}px)`;
  updateCanvasCursor();
  updateClipboardUI();
  scheduleRender();
}

function copySelection(silentToast = false): boolean {
  const sel = state.selection;
  if (!sel) return false;
  if (sel.w > MAX_CLIPBOARD_DIM || sel.h > MAX_CLIPBOARD_DIM) {
    showToast(`Selection too large to copy (max ${MAX_CLIPBOARD_DIM}×${MAX_CLIPBOARD_DIM})`);
    return false;
  }
  clipboard = captureSelectionPixels(sel);
  rebuildClipboardPreview();
  updateClipboardUI();
  if (!silentToast) {
    showToast(`Copied ${clipboard.w}×${clipboard.h} — click Paste or Ctrl+V to stamp`);
  }
  return true;
}

function eraseSelection(): boolean {
  const sel = state.selection;
  if (!sel) return false;
  if (!canGuestWrite()) {
    showToast('Sign in with Twitch to draw');
    return false;
  }
  if (viewportSendTimer !== null) {
    sendViewportNow();
  }
  const bounds = computeEditBounds(state.syncedCamX, state.syncedCamY, state.syncedViewW, state.syncedViewH);
  if (sel.w > MAX_VIEWPORT_W || sel.h > MAX_VIEWPORT_H || !rectWithinBounds(sel, bounds)) {
    showToast('Move selection into view before cutting or erasing');
    return false;
  }

  const x1 = sel.x + BigInt(sel.w - 1);
  const y1 = sel.y + BigInt(sel.h - 1);
  const sb = activeStarterBounds();
  if (sb && !rectInBounds(sel.x, sel.y, x1, y1, sb)) {
    showToast('Sign in with Twitch to draw outside the starter area');
    return false;
  }
  const blocker = findBlockingClaimForRect(visibleClaims, sel.x, sel.y, x1, y1, effectiveClaimUser());
  if (blocker) {
    notifyClaimBlocked(blocker.owner);
    return false;
  }
  fillWorldRectLocal(sel, '#ffffff');
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(encodeShape(TOOL.RECT_FILLED, sel.x, sel.y, x1, y1, 255, 255, 255, 1));
  }
  state.selection = null;
  updateClipboardUI();
  scheduleRender();
  return true;
}

function cutSelection(): void {
  const sel = state.selection;
  if (!sel) return;
  if (!canGuestWrite()) {
    showToast('Sign in with Twitch to draw');
    return;
  }
  if (sel.w > MAX_CLIPBOARD_DIM || sel.h > MAX_CLIPBOARD_DIM) {
    showToast(`Selection too large to cut (max ${MAX_CLIPBOARD_DIM}×${MAX_CLIPBOARD_DIM})`);
    return;
  }
  if (viewportSendTimer !== null) {
    sendViewportNow();
  }
  const bounds = computeEditBounds(state.syncedCamX, state.syncedCamY, state.syncedViewW, state.syncedViewH);
  if (!rectWithinBounds(sel, bounds)) {
    showToast('Move selection into view before cutting');
    return;
  }
  const sb = activeStarterBounds();
  if (sb && !rectInBounds(sel.x, sel.y, sel.x + BigInt(sel.w - 1), sel.y + BigInt(sel.h - 1), sb)) {
    showToast('Sign in with Twitch to draw outside the starter area');
    return;
  }
  const blocker = findBlockingClaimForRect(
    visibleClaims,
    sel.x,
    sel.y,
    sel.x + BigInt(sel.w - 1),
    sel.y + BigInt(sel.h - 1),
    effectiveClaimUser()
  );
  if (blocker) {
    notifyClaimBlocked(blocker.owner);
    return;
  }
  if (!copySelection(true)) return;
  if (eraseSelection() && clipboard) {
    showToast(`Cut ${clipboard.w}×${clipboard.h} — click Paste or Ctrl+V to stamp`);
  }
}

function enterPasteMode(): void {
  if (!clipboard) {
    showToast('Nothing copied yet — use Select (S) and Copy first');
    return;
  }
  const minVX = state.camX;
  const maxVX = state.camX + BigInt(state.viewW - 1);
  const minVY = state.camY;
  const maxVY = state.camY + BigInt(state.viewH - 1);
  if (state.hoverWX < minVX || state.hoverWX > maxVX || state.hoverWY < minVY || state.hoverWY > maxVY) {
    state.hoverWX = state.camX + BigInt(Math.floor(state.viewW / 2));
    state.hoverWY = state.camY + BigInt(Math.floor(state.viewH / 2));
  }
  selectTool('paste');
  showToast(`Stamp mode (${clipboard.w}×${clipboard.h}) — click canvas to stamp, Esc to exit`);
}

function exitPasteMode(): void {
  if (state.tool !== 'paste') return;
  selectTool(state.previousTool || 'pencil');
}

function clearSelectionOrPaste(): void {
  if (state.tool === 'paste') {
    exitPasteMode();
    showToast('Exited stamp mode');
    return;
  }
  if (state.selection) {
    state.selection = null;
    updateClipboardUI();
    scheduleRender();
    showToast('Selection cleared');
  }
}

function stampClipboardAt(wx: bigint, wy: bigint): void {
  if (!clipboard) return;
  if (!canGuestWrite()) {
    showToast('Sign in with Twitch to draw');
    return;
  }
  if (viewportSendTimer !== null) {
    sendViewportNow();
  }
  const [ox, oy] = stampTopLeft(wx, wy, clipboard.w, clipboard.h);
  const bounds = computeEditBounds(state.syncedCamX, state.syncedCamY, state.syncedViewW, state.syncedViewH);
  const res = buildStampBatches(clipboard, ox, oy, bounds, state.transparentWhite);
  if (res.totalPixels === 0) {
    if (res.clippedPixels > 0) {
      showToast('Stamp is outside editable viewport area');
    } else if (state.transparentWhite) {
      showToast('Nothing to stamp — toggle Skip White off to paste blank pixels');
    }
    return;
  }

  const sb = activeStarterBounds();
  const claimUser = effectiveClaimUser();
  for (const batch of res.batches) {
    for (const p of batch.pixels) {
      const px = batch.baseX + BigInt(p.dx);
      const py = batch.baseY + BigInt(p.dy);
      if (sb && !pointInBounds(px, py, sb)) {
        showToast('Sign in with Twitch to draw outside the starter area');
        return;
      }
      const blocker = findBlockingClaimForPoint(visibleClaims, px, py, claimUser);
      if (blocker) {
        notifyClaimBlocked(blocker.owner);
        return;
      }
    }
  }

  for (const batch of res.batches) {
    applyPixelBatchLocal(batch.baseX, batch.baseY, batch.pixels);
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(encodePixelBatch(batch.baseX, batch.baseY, batch.pixels));
    }
  }
  scheduleRender();
  if (res.clippedPixels > 0) {
    showToast(`Stamped ${clipboard.w}×${clipboard.h} (${res.clippedPixels} px clipped)`);
  } else {
    showToast(`Stamped ${clipboard.w}×${clipboard.h}`);
  }
}

function onToolbarAction(btn: HTMLButtonElement, fn: () => void): void {
  btn.addEventListener('click', () => {
    if (btn.getAttribute('aria-disabled') === 'true') return;
    fn();
  });
}

onToolbarAction(btnSelCopy, () => copySelection());
onToolbarAction(btnSelCut, () => cutSelection());
onToolbarAction(btnSelExport, () => {
  const sel = state.selection;
  if (!sel) return;
  openExportWithBounds(sel.x, sel.y, Math.min(MAX_EXPORT_W, sel.w), Math.min(MAX_EXPORT_H, sel.h));
});
onToolbarAction(btnSelOverlay, () => {
  openOverlayFromSelection();
});
onToolbarAction(btnSelClaim, () => {
  openClaimsModal();
});
onToolbarAction(btnSelClear, () => clearSelectionOrPaste());
onToolbarAction(btnSelPaste, () => {
  if (state.tool === 'paste') {
    exitPasteMode();
    showToast('Exited stamp mode');
  } else {
    enterPasteMode();
  }
});
onToolbarAction(btnStampFlipH, () => {
  if (!clipboard) return;
  clipboard = flipHorizontal(clipboard);
  rebuildClipboardPreview();
  updateClipboardUI();
  scheduleRender();
  showToast('Flipped stamp horizontally');
});
onToolbarAction(btnStampFlipV, () => {
  if (!clipboard) return;
  clipboard = flipVertical(clipboard);
  rebuildClipboardPreview();
  updateClipboardUI();
  scheduleRender();
  showToast('Flipped stamp vertically');
});
onToolbarAction(btnStampRot, () => {
  if (!clipboard) return;
  clipboard = rotateClockwise90(clipboard);
  rebuildClipboardPreview();
  updateClipboardUI();
  scheduleRender();
  showToast(`Rotated stamp to ${clipboard.w}×${clipboard.h}`);
});
btnStampTrans.addEventListener('click', () => {
  state.transparentWhite = !state.transparentWhite;
  rebuildClipboardPreview();
  updateClipboardUI();
  scheduleRender();
  showToast(state.transparentWhite ? 'Skip White enabled (white transparent)' : 'Skip White disabled (opaque stamp)');
});

for (const btn of document.querySelectorAll<HTMLButtonElement>('.tool-btn')) {
  btn.addEventListener('click', () => {
    const tool = btn.dataset.tool as ToolName | undefined;
    if (tool) {
      selectTool(tool);
      closePopover(canvasToolPopover);
    }
  });
}

const BRUSH_SIZES = [1, 2, 4, 6] as const;

function selectBrushSize(size: number, announce = false): void {
  state.brushSize = size;
  canvasToolSize.textContent = `${size}px`;
  btnCanvasTool.title = `Tool: ${state.tool} (${size}px)`;
  for (const btn of document.querySelectorAll<HTMLButtonElement>('.size-btn')) {
    const active = (Number(btn.dataset.size) || 1) === size;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  }
  if (announce) {
    showToast(`Brush size: ${size}px`);
  }
  scheduleRender();
}

function stepBrushSize(delta: number): void {
  const idx = BRUSH_SIZES.indexOf(state.brushSize as (typeof BRUSH_SIZES)[number]);
  const curIdx = idx >= 0 ? idx : 0;
  const nextIdx = Math.max(0, Math.min(BRUSH_SIZES.length - 1, curIdx + delta));
  if (nextIdx !== curIdx) {
    selectBrushSize(BRUSH_SIZES[nextIdx], true);
  }
}

for (const btn of document.querySelectorAll<HTMLButtonElement>('.size-btn')) {
  btn.addEventListener('click', () => {
    selectBrushSize(Number(btn.dataset.size) || 1);
  });
}

colorPicker.addEventListener('input', () => setColor(colorPicker.value));
colorHex.addEventListener('change', () => {
  if (!setColor(colorHex.value)) {
    colorHex.value = rgbToHex(state.rgb.r, state.rgb.g, state.rgb.b);
  }
});

optGrid.addEventListener('change', () => scheduleRender());
optShowClaims.addEventListener('change', () => {
  localStorage.setItem('pixelparty_show_claims', optShowClaims.checked ? '1' : '0');
  scheduleRender();
});

byId<HTMLButtonElement>('btn-zoom-in').addEventListener('click', () => stepZoom(1));
byId<HTMLButtonElement>('btn-zoom-out').addEventListener('click', () => stepZoom(-1));

function stepZoom(delta: number): void {
  const nextIdx = Math.max(0, Math.min(ZOOM_LEVELS.length - 1, state.zoomIdx + delta));
  if (nextIdx === state.zoomIdx) return;
  const centerX = state.camX + BigInt(Math.floor(state.viewW / 2));
  const centerY = state.camY + BigInt(Math.floor(state.viewH / 2));
  state.zoomIdx = nextIdx;
  updateViewportDimensions();
  centerCameraOn(centerX, centerY, false);
}

// --- Keyboard Shortcuts ---
function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || target.isContentEditable;
}

window.addEventListener('keydown', (e) => {
  if (e.key === 'Shift') {
    state.shiftHeld = true;
    if (state.dragging && (state.dragMode === 'shape' || state.dragMode === 'select')) scheduleRender();
  }
  if (isTypingTarget(e.target) || document.querySelector('dialog[open]')) return;

  if (e.key === 'Alt') {
    state.altHeld = true;
    updateCanvasCursor();
    return;
  }

  if ((e.ctrlKey || e.metaKey) && !e.altKey) {
    const lower = e.key.toLowerCase();
    const selectedText = window.getSelection()?.toString() ?? '';
    if (lower === 'c' && state.selection && !selectedText) {
      e.preventDefault();
      copySelection();
    } else if (lower === 'x' && state.selection && !selectedText) {
      e.preventDefault();
      cutSelection();
    } else if (lower === 'v' && clipboard) {
      e.preventDefault();
      enterPasteMode();
    }
    return;
  }
  if (e.altKey) return;

  if (e.key === 'Escape') {
    if (state.tool === 'paste' || state.selection !== null) {
      e.preventDefault();
      clearSelectionOrPaste();
    }
    return;
  }

  if (e.key === 'Delete' || e.key === 'Backspace') {
    if (state.selection !== null) {
      e.preventDefault();
      if (eraseSelection()) showToast('Selection erased');
    }
    return;
  }

  if (e.code === 'Space') {
    e.preventDefault();
    state.spaceHeld = true;
    updateCanvasCursor();
    return;
  }

  switch (e.key.toLowerCase()) {
    case 'p':
    case 'b':
      selectTool('pencil');
      break;
    case 'e': selectTool('eraser'); break;
    case 'l': selectTool('line'); break;
    case 'r': selectTool('rect'); break;
    case 'c': selectTool('circle'); break;
    case 'i': selectTool('eyedropper'); break;
    case 'h': selectTool('pan'); break;
    case 's':
    case 'm':
    case 'x':
      selectTool('select');
      break;
    case 'f':
      optFill.checked = !optFill.checked;
      showToast(optFill.checked ? 'Fill shapes: On' : 'Fill shapes: Off');
      break;
    case 'g':
      optGrid.checked = !optGrid.checked;
      scheduleRender();
      showToast(optGrid.checked ? 'Pixel grid: On' : 'Pixel grid: Off');
      break;
    case '1': selectBrushSize(BRUSH_SIZES[0], true); break;
    case '2': selectBrushSize(BRUSH_SIZES[1], true); break;
    case '3': selectBrushSize(BRUSH_SIZES[2], true); break;
    case '4': selectBrushSize(BRUSH_SIZES[3], true); break;
    case '[': stepBrushSize(-1); break;
    case ']': stepBrushSize(1); break;
    case '?':
      byId<HTMLDialogElement>('help-dialog').showModal();
      break;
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
    if (state.dragging && (state.dragMode === 'shape' || state.dragMode === 'select')) scheduleRender();
  }
  if (e.key === 'Alt') {
    state.altHeld = false;
    updateCanvasCursor();
  }
  if (e.code === 'Space') {
    state.spaceHeld = false;
    updateCanvasCursor();
  }
});

window.addEventListener('blur', () => {
  state.shiftHeld = false;
  state.altHeld = false;
  state.spaceHeld = false;
  activeTouches.clear();
  pinchState = null;
  pendingTouchDraw = null;
  ignoreTouchesUntilAllUp = false;
  updateCanvasCursor();
});

// --- Regional Chat ---
function formatTime(unixSec: number): string {
  try {
    return new Date(unixSec * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

function createChatElement(entry: ChatEntry): HTMLDivElement {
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

function renderChatHistory(entries: readonly ChatEntry[]): void {
  chatLog.textContent = '';
  if (entries.length === 0) {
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

function appendChatEntry(entry: ChatEntry, forceScroll = false): void {
  const placeholder = chatLog.querySelector('.hint');
  if (placeholder) placeholder.remove();
  const nearBottom = chatLog.scrollHeight - chatLog.scrollTop - chatLog.clientHeight < 48;
  chatLog.appendChild(createChatElement(entry));
  while (chatLog.children.length > 100) {
    chatLog.firstElementChild?.remove();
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
  if (!canGuestWrite()) {
    showToast('Sign in with Twitch to chat');
    return;
  }
  const sb = activeStarterBounds();
  if (sb) {
    const centerX = state.camX + BigInt(Math.floor(state.viewW / 2));
    const centerY = state.camY + BigInt(Math.floor(state.viewH / 2));
    if (!pointInBounds(centerX, centerY, sb)) {
      showToast('Sign in with Twitch to chat outside the starter area');
      return;
    }
  }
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
byId<HTMLButtonElement>('btn-username').addEventListener('click', () => {
  inputUsername.value = state.username;
});

userForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const clean = Array.from(inputUsername.value.trim()).slice(0, 25).join('').trim();
  if (!clean) return;
  state.username = clean;
  localStorage.setItem('pixelparty_username', clean);
  usernameLabel.textContent = clean;
  if (ws && ws.readyState === WebSocket.OPEN) {
    pendingHelloName = clean;
    ws.send(encodeHello(clean));
  }
  void fetchMyClaims();
  scheduleRender();
  userDialog.close('saved');
});

// --- Bookmarks & Hash Routing ---
async function refreshBookmarks(): Promise<void> {
  try {
    const res = await fetch('/api/bookmarks');
    if (!res.ok) return;
    const list = (await res.json()) as BookmarkDTO[];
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

async function applyHashLocation(rawHash: string): Promise<void> {
  const trimmed = rawHash.trim();
  if ((trimmed === '' || trimmed === '#') && authState.starterBounds) {
    const sb = authState.starterBounds;
    if (sb.tag) {
      state.activeTag = sb.tag;
      state.bookmarkCenter = { x: sb.centerX, y: sb.centerY };
      centerCameraOn(sb.centerX, sb.centerY, true);
      return;
    }
    state.activeTag = 'origin';
    state.bookmarkCenter = { x: sb.centerX, y: sb.centerY };
    centerCameraOn(sb.centerX, sb.centerY, true);
    return;
  }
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
      void refreshBookmarks();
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
  void applyHashLocation(window.location.hash);
});

const bookmarksPanel = document.querySelector('.bookmarks-panel');
bookmarksPanel?.addEventListener('click', (e) => {
  if (!(e.target instanceof Element)) return;
  const link = e.target.closest<HTMLAnchorElement>('a[href^="#"]');
  if (!link) return;
  const href = link.getAttribute('href') || '';
  if (window.location.hash === href || (href === '#' && window.location.hash === '')) {
    e.preventDefault();
    void applyHashLocation(href);
  }
});

function currentLocationHash(): string {
  const centerX = state.camX + BigInt(Math.floor(state.viewW / 2));
  const centerY = state.camY + BigInt(Math.floor(state.viewH / 2));
  if (isNearActiveBookmark(centerX, centerY)) {
    return state.activeTag === 'origin' ? '#@0,0' : `#${state.activeTag}`;
  }
  return `#@${centerX},${centerY}`;
}

byId<HTMLButtonElement>('btn-copy-link').addEventListener('click', async () => {
  const hash = currentLocationHash();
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

byId<HTMLButtonElement>('btn-jump-origin').addEventListener('click', () => {
  navigateToHash('#@0,0');
  jumpDialog.close('origin');
});

function navigateToHash(targetHash: string): void {
  if (window.location.hash === targetHash) {
    void applyHashLocation(targetHash);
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
function populateExportViewport(): void {
  inputExpX.value = state.camX.toString();
  inputExpY.value = state.camY.toString();
  inputExpW.value = String(Math.min(MAX_EXPORT_W, state.viewW));
  inputExpH.value = String(Math.min(MAX_EXPORT_H, state.viewH));
  exportError.hidden = true;
}

function populateExportFromClaim(): boolean {
  if (!ownedClaim) return false;
  inputExpX.value = ownedClaim.minX.toString();
  inputExpY.value = ownedClaim.minY.toString();
  inputExpW.value = String(Math.min(MAX_EXPORT_W, ownedClaim.width));
  inputExpH.value = String(Math.min(MAX_EXPORT_H, ownedClaim.height));
  exportError.hidden = true;
  return true;
}

function openExportWithBounds(x: bigint, y: bigint, w: number, h: number): void {
  inputExpX.value = x.toString();
  inputExpY.value = y.toString();
  inputExpW.value = String(w);
  inputExpH.value = String(h);
  exportError.hidden = true;
  exportDialog.showModal();
  void loadExportPreview();
}

byId<HTMLButtonElement>('btn-export-open').addEventListener('click', () => {
  if (state.selection) {
    inputExpX.value = state.selection.x.toString();
    inputExpY.value = state.selection.y.toString();
    inputExpW.value = String(Math.min(MAX_EXPORT_W, state.selection.w));
    inputExpH.value = String(Math.min(MAX_EXPORT_H, state.selection.h));
    exportError.hidden = true;
  } else if (!inputExpW.value) {
    populateExportViewport();
  } else {
    inputExpX.value = state.camX.toString();
    inputExpY.value = state.camY.toString();
  }
});

byId<HTMLButtonElement>('btn-exp-viewport').addEventListener('click', populateExportViewport);
btnExpClaim.addEventListener('click', async () => {
  if (!ownedClaim) {
    await fetchMyClaims();
  }
  if (!populateExportFromClaim()) {
    if (authState.authEnabled && !authState.authenticated) {
      exportError.textContent = 'Sign in with Twitch and claim an area to export your claim.';
      exportError.hidden = false;
      showToast('Sign in with Twitch to export your claim');
    } else {
      exportError.textContent = 'You do not have a personal claim yet. Open Claims to claim an area first.';
      exportError.hidden = false;
      showToast('No personal claim yet — claim an area first');
    }
    return;
  }
  void loadExportPreview();
});
byId<HTMLButtonElement>('btn-exp-720').addEventListener('click', () => {
  const cx = state.camX + BigInt(Math.floor(state.viewW / 2)) - 640n;
  const cy = state.camY + BigInt(Math.floor(state.viewH / 2)) - 360n;
  inputExpX.value = clampWorld(cx).toString();
  inputExpY.value = clampWorld(cy).toString();
  inputExpW.value = '1280';
  inputExpH.value = '720';
});
byId<HTMLButtonElement>('btn-exp-1080').addEventListener('click', () => {
  const cx = state.camX + BigInt(Math.floor(state.viewW / 2)) - 960n;
  const cy = state.camY + BigInt(Math.floor(state.viewH / 2)) - 540n;
  inputExpX.value = clampWorld(cx).toString();
  inputExpY.value = clampWorld(cy).toString();
  inputExpW.value = '1920';
  inputExpH.value = '1080';
});
byId<HTMLButtonElement>('btn-exp-select').addEventListener('click', () => {
  state.afterSelectAction = 'export';
  exportDialog.close('select');
  selectTool('select');
  showToast('Drag across the canvas to select an export area');
});

function validateExportInputs(): { x: bigint; y: bigint; w: number; h: number } | null {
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

async function loadExportPreview(): Promise<void> {
  const params = validateExportInputs();
  if (!params) return;
  const url = `/api/export?x=${params.x}&y=${params.y}&w=${params.w}&h=${params.h}&inline=1`;
  try {
    const res = await fetch(url);
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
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

byId<HTMLButtonElement>('btn-exp-preview').addEventListener('click', () => {
  void loadExportPreview();
});

exportForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const params = validateExportInputs();
  if (!params) return;
  const matchesOwnedClaim =
    ownedClaim !== null &&
    params.x === ownedClaim.minX &&
    params.y === ownedClaim.minY &&
    params.w === ownedClaim.width &&
    params.h === ownedClaim.height;
  let url = `/api/export?x=${params.x}&y=${params.y}&w=${params.w}&h=${params.h}`;
  let downloadName = `pixelparty_${params.x}_${params.y}_${params.w}x${params.h}.png`;
  if (matchesOwnedClaim && ownedClaim) {
    const safeOwner =
      ownedClaim.owner
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '_')
        .replace(/^_+|_+$/g, '') || 'claim';
    url = `/api/export?claim=${encodeURIComponent(ownedClaim.owner)}`;
    downloadName = `pixelparty_claim_${safeOwner}.png`;
  }
  const a = document.createElement('a');
  a.href = url;
  a.download = downloadName;
  document.body.appendChild(a);
  a.click();
  a.remove();
});

// --- Copy Button Invoker Commands & Overlay URL Modal ---
interface CommandInvokerEvent extends Event {
  command: string;
  source: Element | null;
}

const copyTimers = new WeakMap<HTMLButtonElement, ReturnType<typeof setTimeout>>();
let lastCopyLiveMsg = '';

function reportCopyOutcome(button: HTMLButtonElement, ok: boolean): void {
  const tip = button.nextElementSibling;
  if (!(tip instanceof HTMLElement)) return;
  const prevTimer = copyTimers.get(button);
  if (prevTimer !== undefined) clearTimeout(prevTimer);

  button.removeAttribute('data-copied');
  button.removeAttribute('data-failed');
  let msg = ok ? 'Copied' : 'Copy failed';
  if (msg === lastCopyLiveMsg) msg += '\u00A0';
  lastCopyLiveMsg = msg;

  tip.textContent = '';
  void button.offsetWidth;
  button.setAttribute(ok ? 'data-copied' : 'data-failed', '');
  requestAnimationFrame(() => {
    tip.textContent = msg;
  });

  copyTimers.set(
    button,
    setTimeout(() => {
      button.removeAttribute('data-copied');
      button.removeAttribute('data-failed');
      tip.textContent = '';
    }, 2000)
  );
}

function legacyCopy(text: string): boolean {
  const field = document.createElement('textarea');
  field.value = text;
  field.setAttribute('readonly', '');
  field.style.cssText = 'position:fixed;inset-block-start:0;opacity:0';
  document.body.append(field);
  field.select();
  try {
    return document.execCommand('copy');
  } finally {
    field.remove();
  }
}

async function copyFromCommand(button: HTMLButtonElement, target: HTMLElement): Promise<void> {
  const text =
    target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement
      ? target.value
      : target.innerText.trim();
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    reportCopyOutcome(button, true);
  } catch {
    if (legacyCopy(text)) {
      reportCopyOutcome(button, true);
    } else {
      reportCopyOutcome(button, false);
    }
  }
}

function initCopyCommandHandler(): void {
  if ('CommandEvent' in window) {
    document.addEventListener(
      'command',
      (event) => {
        const ce = event as CommandInvokerEvent;
        if (!ce.command?.startsWith('--copy')) return;
        if (ce.source instanceof HTMLButtonElement && ce.target instanceof HTMLElement) {
          void copyFromCommand(ce.source, ce.target);
        }
      },
      true
    );
    return;
  }

  document.addEventListener('click', (event) => {
    if (!(event.target instanceof Element)) return;
    const button = event.target.closest<HTMLButtonElement>('button[command^="--copy"]');
    if (!button) return;
    const targetId = button.getAttribute('commandfor');
    if (!targetId) return;
    const target = document.getElementById(targetId);
    if (target) {
      void copyFromCommand(button, target);
    }
  });
}

function populateOverlayFromViewport(): void {
  const centerX = state.camX + BigInt(Math.floor(state.viewW / 2));
  const centerY = state.camY + BigInt(Math.floor(state.viewH / 2));
  if (isNearActiveBookmark(centerX, centerY)) {
    inputOvTarget.value = state.activeTag === 'origin' ? '#origin' : `#${state.activeTag}`;
  } else {
    inputOvTarget.value = `${centerX},${centerY}`;
  }
  inputOvW.value = String(Math.min(MAX_EXPORT_W, state.viewW));
  inputOvH.value = String(Math.min(MAX_EXPORT_H, state.viewH));
  inputOvAnchor.value = 'center';
  refreshOverlayURL();
}

function populateOverlayFromSelection(): boolean {
  const sel = state.selection;
  if (!sel) return false;
  inputOvTarget.value = `${sel.x},${sel.y}`;
  inputOvW.value = String(Math.min(MAX_EXPORT_W, sel.w));
  inputOvH.value = String(Math.min(MAX_EXPORT_H, sel.h));
  inputOvAnchor.value = 'tl';
  refreshOverlayURL();
  return true;
}

function findKnownClaimByOwner(owner: string): Claim | null {
  const key = normalizeUserKey(owner);
  if (!key) return null;
  if (ownedClaim && ownedClaim.ownerKey === key) return ownedClaim;
  for (const cl of collabClaims) {
    if (cl.ownerKey === key) return cl;
  }
  for (const cl of visibleClaims) {
    if (cl.ownerKey === key) return cl;
  }
  return null;
}

function populateOverlayFromClaim(): boolean {
  if (ownedClaim) {
    inputOvTarget.value = `claim:${ownedClaim.owner}`;
    inputOvW.value = String(Math.min(MAX_EXPORT_W, ownedClaim.width));
    inputOvH.value = String(Math.min(MAX_EXPORT_H, ownedClaim.height));
    inputOvAnchor.value = 'tl';
    refreshOverlayURL();
    return true;
  }
  const owner = effectiveClaimUser().trim();
  inputOvTarget.value = owner ? `claim:${owner}` : 'claim';
  inputOvW.value = String(MAX_CLAIM_W);
  inputOvH.value = String(MAX_CLAIM_H);
  inputOvAnchor.value = 'tl';
  refreshOverlayURL();
  return false;
}

function openOverlayFromSelection(): void {
  if (!populateOverlayFromSelection()) return;
  overlayDialog.showModal();
}

function refreshOverlayURL(): void {
  const target = inputOvTarget.value.trim();
  const w = Number(inputOvW.value.trim());
  const h = Number(inputOvH.value.trim());

  inputOvTarget.removeAttribute('aria-invalid');
  inputOvW.removeAttribute('aria-invalid');
  inputOvH.removeAttribute('aria-invalid');

  if (!target) {
    inputOvTarget.setAttribute('aria-invalid', 'true');
    overlayError.textContent = 'Enter a #hashtag, 64-bit x,y coordinate, or claim:username.';
    overlayError.hidden = false;
    overlayDimsHint.textContent = '';
    return;
  }
  if (!Number.isInteger(w) || w < 1 || w > MAX_EXPORT_W) {
    inputOvW.setAttribute('aria-invalid', 'true');
    overlayError.textContent = `Width must be between 1 and ${MAX_EXPORT_W}.`;
    overlayError.hidden = false;
    overlayDimsHint.textContent = '';
    return;
  }
  if (!Number.isInteger(h) || h < 1 || h > MAX_EXPORT_H) {
    inputOvH.setAttribute('aria-invalid', 'true');
    overlayError.textContent = `Height must be between 1 and ${MAX_EXPORT_H}.`;
    overlayError.hidden = false;
    overlayDimsHint.textContent = '';
    return;
  }

  overlayError.hidden = true;
  const anchor: OverlayAnchor = inputOvAnchor.value === 'tl' ? 'tl' : 'center';
  const bg = optOvTrans.checked ? 'transparent' : '#ffffff';
  const fit = (inputOvFit.value as OverlayFit) || 'contain';
  const cursors = optOvCursors.checked;
  const hud = optOvHud.checked;

  const claimTarget = parseClaimTarget(target);
  if (claimTarget) {
    const resolvedOwner = claimTarget.owner || effectiveClaimUser().trim();
    const matched = resolvedOwner ? findKnownClaimByOwner(resolvedOwner) : null;
    const useExactClaimBounds =
      anchor === 'tl' &&
      (matched ? w === matched.width && h === matched.height : w === MAX_CLAIM_W && h === MAX_CLAIM_H);

    const built = buildOverlayURL(
      window.location.origin,
      useExactClaimBounds
        ? {
            target: resolvedOwner ? `claim:${resolvedOwner}` : 'claim',
            bg,
            fit,
            cursors,
            hud,
          }
        : {
            target: resolvedOwner ? `claim:${resolvedOwner}` : 'claim',
            viewW: w,
            viewH: h,
            bg,
            fit,
            anchor,
            cursors,
            hud,
          }
    );
    inputOvUrl.value = built;
    btnOvOpen.href = built;

    if (matched) {
      try {
        const u = new URL(built);
        const parsed = parseOverlayURL(u.pathname, u.search, u.hash);
        const resolved = applyClaimBoundsToSpec(parsed, matched);
        const endX = resolved.camX + BigInt(resolved.viewW - 1);
        const endY = resolved.camY + BigInt(resolved.viewH - 1);
        let hintText = `Claim (${matched.owner}): (${resolved.camX}, ${resolved.camY}) → (${endX}, ${endY}) · ${resolved.viewW}×${resolved.viewH} · auto-tracks updates`;
        if (resolved.viewW < 400 && resolved.viewH < 300) {
          const mult = Math.max(1, Math.min(8, Math.floor(Math.min(1280 / resolved.viewW, 720 / resolved.viewH))));
          if (mult > 1) {
            hintText += ` · OBS ${mult}×: ${resolved.viewW * mult}×${resolved.viewH * mult}`;
          }
        }
        overlayDimsHint.textContent = hintText;
      } catch {
        overlayDimsHint.textContent = '';
      }
    } else {
      overlayDimsHint.textContent = `Personal claim (${resolvedOwner || 'current user'}) · no claim found yet — will auto-appear once claimed`;
    }
    return;
  }

  const built = buildOverlayURL(window.location.origin, {
    target,
    viewW: w,
    viewH: h,
    bg,
    fit,
    anchor,
    cursors,
    hud,
  });
  inputOvUrl.value = built;
  btnOvOpen.href = built;

  try {
    const u = new URL(built);
    const parsed = parseOverlayURL(u.pathname, u.search, u.hash);
    const endX = parsed.camX + BigInt(parsed.viewW - 1);
    const endY = parsed.camY + BigInt(parsed.viewH - 1);
    let hintText = `Live rect: (${parsed.camX}, ${parsed.camY}) → (${endX}, ${endY}) · ${parsed.viewW}×${parsed.viewH}`;
    if (parsed.viewW < 400 && parsed.viewH < 300) {
      const mult = Math.max(1, Math.min(8, Math.floor(Math.min(1280 / parsed.viewW, 720 / parsed.viewH))));
      if (mult > 1) {
        hintText += ` · OBS ${mult}×: ${parsed.viewW * mult}×${parsed.viewH * mult}`;
      }
    }
    overlayDimsHint.textContent = hintText;
  } catch {
    overlayDimsHint.textContent = '';
  }
}

byId<HTMLButtonElement>('btn-overlay-open').addEventListener('click', () => {
  if (!populateOverlayFromSelection()) {
    populateOverlayFromViewport();
  }
});
byId<HTMLButtonElement>('btn-ov-viewport').addEventListener('click', populateOverlayFromViewport);
byId<HTMLButtonElement>('btn-ov-selection').addEventListener('click', () => {
  if (!populateOverlayFromSelection()) {
    showToast('Draw a marquee selection first');
  }
});
byId<HTMLButtonElement>('btn-ov-claim').addEventListener('click', async () => {
  if (!ownedClaim) {
    await fetchMyClaims();
  }
  if (!populateOverlayFromClaim()) {
    showToast('No personal claim yet — URL will auto-track once you claim an area');
  }
});
byId<HTMLButtonElement>('btn-ov-select').addEventListener('click', () => {
  state.afterSelectAction = 'overlay';
  overlayDialog.close('select');
  selectTool('select');
  showToast('Drag any rectangle on the canvas to create a live overlay URL');
});
byId<HTMLButtonElement>('btn-ov-800').addEventListener('click', () => {
  inputOvW.value = '800';
  inputOvH.value = '600';
  refreshOverlayURL();
});
byId<HTMLButtonElement>('btn-ov-720').addEventListener('click', () => {
  inputOvW.value = '1280';
  inputOvH.value = '720';
  refreshOverlayURL();
});
byId<HTMLButtonElement>('btn-ov-1080').addEventListener('click', () => {
  inputOvW.value = '1920';
  inputOvH.value = '1080';
  refreshOverlayURL();
});
for (const el of [inputOvTarget, inputOvW, inputOvH, inputOvFit, inputOvAnchor, optOvTrans, optOvCursors, optOvHud]) {
  el.addEventListener('input', refreshOverlayURL);
  el.addEventListener('change', refreshOverlayURL);
}
overlayForm.addEventListener('submit', (e) => {
  e.preventDefault();
  refreshOverlayURL();
});

// --- Claims, RBAC & Type-Ahead Search ---
function claimAuthHeaders(): Record<string, string> {
  if (authState.authEnabled) {
    return {};
  }
  return { 'X-PixelParty-User': state.username };
}

function claimHeaders(): Record<string, string> {
  return {
    ...claimAuthHeaders(),
    'Content-Type': 'application/json',
  };
}

function scheduleVisibleClaimsFetch(): void {
  if (visibleClaimsFetchTimer !== null) clearTimeout(visibleClaimsFetchTimer);
  visibleClaimsFetchTimer = setTimeout(() => {
    visibleClaimsFetchTimer = null;
    void fetchVisibleClaims();
  }, 150);
}

async function fetchVisibleClaims(): Promise<void> {
  try {
    const b = computeEditBounds(state.camX, state.camY, state.viewW, state.viewH);
    const res = await fetch(`/api/claims?minX=${b.minX}&minY=${b.minY}&maxX=${b.maxX}&maxY=${b.maxY}`);
    if (!res.ok) return;
    const list = (await res.json()) as ClaimDTO[];
    visibleClaims = list.map(parseClaimDTO);
    scheduleRender();
  } catch {
    // Ignore transient network errors
  }
}

async function fetchMyClaims(): Promise<void> {
  if (authState.authEnabled && !authState.authenticated) {
    ownedClaim = null;
    collabClaims = [];
    renderClaimsModal();
    return;
  }
  try {
    const res = await fetch(`/api/claims?mine=1`, {
      headers: claimAuthHeaders(),
    });
    if (!res.ok) return;
    const data = (await res.json()) as { owned: ClaimDTO | null; collaborating: ClaimDTO[] };
    ownedClaim = data.owned ? parseClaimDTO(data.owned) : null;
    collabClaims = (data.collaborating ?? []).map(parseClaimDTO);
    renderClaimsModal();
  } catch {
    // Ignore transient errors
  }
}

function jumpToClaim(cl: Claim): void {
  const [cx, cy] = claimCenter(cl);
  state.activeTag = '';
  state.bookmarkCenter = null;
  if (!optShowClaims.checked) {
    optShowClaims.checked = true;
    localStorage.setItem('pixelparty_show_claims', '1');
  }
  history.replaceState(null, '', `#@${cx},${cy}`);
  centerCameraOn(cx, cy, true);
  void fetchVisibleClaims();
  showToast(`Jumped to ${cl.owner}'s claim (${cl.width}×${cl.height})`);
}

function setClaimsError(msg: string): void {
  if (!msg) {
    claimsError.hidden = true;
    claimsError.textContent = '';
    return;
  }
  claimsError.textContent = msg;
  claimsError.hidden = false;
}

async function setClaimPublicEdit(claimId: number, publicEdit: boolean): Promise<boolean> {
  setClaimsError('');
  try {
    const res = await fetch(`/api/claims/${claimId}`, {
      method: 'PATCH',
      headers: claimHeaders(),
      body: JSON.stringify({ publicEdit }),
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      setClaimsError(data.error || 'Failed to update public editing');
      return false;
    }
    await Promise.all([fetchMyClaims(), fetchVisibleClaims()]);
    return true;
  } catch {
    setClaimsError('Request failed');
    return false;
  }
}

async function mutateClaimMember(claimId: number, username: string, role: string): Promise<boolean> {
  setClaimsError('');
  try {
    const res = await fetch(`/api/claims/${claimId}/members`, {
      method: 'PUT',
      headers: claimHeaders(),
      body: JSON.stringify({ username, role }),
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      setClaimsError(data.error || 'Failed to update collaborator');
      return false;
    }
    await Promise.all([fetchMyClaims(), fetchVisibleClaims()]);
    return true;
  } catch {
    setClaimsError('Request failed');
    return false;
  }
}

async function removeClaimMember(claimId: number, username: string): Promise<boolean> {
  setClaimsError('');
  try {
    const res = await fetch(`/api/claims/${claimId}/members/${encodeURIComponent(username)}`, {
      method: 'DELETE',
      headers: claimAuthHeaders(),
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      setClaimsError(data.error || 'Failed to remove collaborator');
      return false;
    }
    await Promise.all([fetchMyClaims(), fetchVisibleClaims()]);
    return true;
  } catch {
    setClaimsError('Request failed');
    return false;
  }
}

function makeRoleBadge(role: string): HTMLSpanElement {
  const span = document.createElement('span');
  span.className = `claim-role-badge role-${role}`;
  span.textContent = role;
  return span;
}

function renderClaimsModal(): void {
  claimDeleteConfirmRow.hidden = true;

  if (authState.authEnabled && !authState.authenticated) {
    claimsAuthNotice.hidden = false;
    claimCreateCard.hidden = true;
    myClaimOwned.hidden = true;
    collabClaimsSection.hidden = true;
    return;
  }
  claimsAuthNotice.hidden = true;
  claimCreateCard.hidden = false;

  const claimUser = effectiveClaimUser();
  const vp = viewportClaimBounds(state.camX, state.camY, state.viewW, state.viewH);
  claimVpPreview.textContent = `(${vp.minX}, ${vp.minY}) → (${vp.maxX}, ${vp.maxY}) · ${vp.width}×${vp.height} centered on viewport`;

  const overlap = findOverlappingOtherClaim(
    visibleClaims,
    vp.minX,
    vp.minY,
    vp.maxX,
    vp.maxY,
    claimUser
  );
  const starter = authState.starterBounds;
  const starterLabel = starter?.tag ? `#${starter.tag}` : 'the';
  const starterVpOverlap = starter ? boundsOverlap(vp.minX, vp.minY, vp.maxX, vp.maxY, starter) : false;
  if (starterVpOverlap) {
    claimOverlapWarning.textContent = `Overlaps the public ${starterLabel} starter area — pan outside to claim.`;
    claimOverlapWarning.hidden = false;
    btnClaimViewport.disabled = true;
  } else if (overlap) {
    claimOverlapWarning.textContent = `Overlaps ${overlap.owner}'s claim — pan to an unclaimed spot to claim here.`;
    claimOverlapWarning.hidden = false;
    btnClaimViewport.disabled = false;
  } else {
    claimOverlapWarning.hidden = true;
    claimOverlapWarning.textContent = '';
    btnClaimViewport.disabled = false;
  }

  if (ownedClaim) {
    const collabWarn =
      ownedClaim.members.length > 0
        ? ` and remove ${ownedClaim.members.length} collaborator${ownedClaim.members.length === 1 ? '' : 's'}`
        : '';
    claimOverwriteWarning.textContent = `Warning: You already own a claim at (${ownedClaim.minX}, ${ownedClaim.minY}) → (${ownedClaim.maxX}, ${ownedClaim.maxY}). Claiming a new area will overwrite your existing claim and release its protection${collabWarn}.`;
    claimOverwriteWarning.hidden = false;
    btnClaimViewport.textContent = `Overwrite Claim Here (${MAX_CLAIM_W}×${MAX_CLAIM_H})`;
    btnClaimCreate.textContent = 'Overwrite with Selection';

    if (pendingClaimAction) {
      claimOverwriteConfirmText.textContent = `Overwrite your claim at (${ownedClaim.minX}, ${ownedClaim.minY}) → (${ownedClaim.maxX}, ${ownedClaim.maxY}) with (${pendingClaimAction.minX}, ${pendingClaimAction.minY}) → (${pendingClaimAction.maxX}, ${pendingClaimAction.maxY})?`;
      claimOverwriteConfirmRow.hidden = false;
    } else {
      claimOverwriteConfirmRow.hidden = true;
      claimOverwriteConfirmText.textContent = '';
    }
  } else {
    pendingClaimAction = null;
    claimOverwriteWarning.hidden = true;
    claimOverwriteWarning.textContent = '';
    claimOverwriteConfirmRow.hidden = true;
    claimOverwriteConfirmText.textContent = '';
    btnClaimViewport.textContent = `Claim Here (${MAX_CLAIM_W}×${MAX_CLAIM_H})`;
    btnClaimCreate.textContent = 'Claim Selection';
  }

  const sel = state.selection;
  if (!sel) {
    claimSelPreview.textContent = 'Drag a rectangle on the canvas with Select (S) first.';
    btnClaimCreate.disabled = true;
  } else {
    const maxX = sel.x + BigInt(sel.w - 1);
    const maxY = sel.y + BigInt(sel.h - 1);
    const tooBig = sel.w > MAX_CLAIM_W || sel.h > MAX_CLAIM_H;
    const starterSelOverlap = starter ? boundsOverlap(sel.x, sel.y, maxX, maxY, starter) : false;
    if (tooBig) {
      claimSelPreview.textContent = `Selected ${sel.w}×${sel.h} exceeds ${MAX_CLAIM_W}×${MAX_CLAIM_H} maximum.`;
      btnClaimCreate.disabled = true;
    } else if (starterSelOverlap) {
      claimSelPreview.textContent = `Selection overlaps the public ${starterLabel} starter area and cannot be claimed.`;
      btnClaimCreate.disabled = true;
    } else {
      claimSelPreview.textContent = `Ready to claim ${sel.w}×${sel.h} at (${sel.x}, ${sel.y}) → (${maxX}, ${maxY})`;
      btnClaimCreate.disabled = false;
    }
  }

  if (ownedClaim) {
    myClaimOwned.hidden = false;
    myClaimSize.textContent = `${ownedClaim.width}×${ownedClaim.height} px`;
    myClaimBounds.textContent = `(${ownedClaim.minX}, ${ownedClaim.minY}) → (${ownedClaim.maxX}, ${ownedClaim.maxY})`;
    optClaimPublicEdit.checked = ownedClaim.publicEdit;

    claimMembersList.textContent = '';
    if (ownedClaim.members.length === 0) {
      const li = document.createElement('li');
      li.className = 'hint';
      li.textContent = 'No collaborators added yet.';
      claimMembersList.appendChild(li);
    } else {
      for (const m of ownedClaim.members) {
        const li = document.createElement('li');
        li.className = 'claim-member-row';
        const row = document.createElement('div');
        row.className = 'claim-member-row-inline';

        const info = document.createElement('span');
        info.className = 'claim-member-info';
        const nameEl = document.createElement('strong');
        nameEl.textContent = m.username;
        info.append(nameEl, makeRoleBadge(m.role));

        const rmBtn = document.createElement('button');
        rmBtn.type = 'button';
        rmBtn.className = 'ghost-btn';
        rmBtn.textContent = 'Remove';
        rmBtn.setAttribute('aria-label', `Remove ${m.username} from claim`);
        const cid = ownedClaim.id;
        rmBtn.addEventListener('click', () => {
          void removeClaimMember(cid, m.username);
        });

        row.append(info, rmBtn);
        li.appendChild(row);
        claimMembersList.appendChild(li);
      }
    }
  } else {
    myClaimOwned.hidden = true;
  }

  collabClaimsList.textContent = '';
  if (collabClaims.length === 0) {
    collabClaimsSection.hidden = true;
  } else {
    collabClaimsSection.hidden = false;
    for (const cl of collabClaims) {
      const myRole = claimRoleForUser(cl, claimUser);
      const li = document.createElement('li');
      li.className = 'collab-claim-item';

      const top = document.createElement('div');
      top.className = 'claim-member-row-inline';
      const titleSpan = document.createElement('span');
      titleSpan.className = 'claim-member-info';
      const ownerStrong = document.createElement('strong');
      ownerStrong.textContent = cl.owner;
      const sizeHint = document.createElement('span');
      sizeHint.className = 'hint mono-readout';
      sizeHint.textContent = `${cl.width}×${cl.height}`;
      titleSpan.append(ownerStrong, makeRoleBadge(myRole));
      if (cl.publicEdit) {
        titleSpan.appendChild(makeRoleBadge('open'));
      }
      titleSpan.appendChild(sizeHint);

      const btns = document.createElement('div');
      btns.className = 'claim-actions-row';

      const jumpBtn = document.createElement('button');
      jumpBtn.type = 'button';
      jumpBtn.className = 'ghost-btn';
      jumpBtn.textContent = 'Jump';
      jumpBtn.setAttribute('aria-label', `Jump to ${cl.owner}'s claim`);
      jumpBtn.addEventListener('click', () => {
        claimsDialog.close();
        jumpToClaim(cl);
      });

      const leaveBtn = document.createElement('button');
      leaveBtn.type = 'button';
      leaveBtn.className = 'danger-btn';
      leaveBtn.textContent = 'Leave';
      leaveBtn.setAttribute('aria-label', `Leave ${cl.owner}'s claim`);
      leaveBtn.addEventListener('click', () => {
        void removeClaimMember(cl.id, claimUser);
      });

      btns.append(jumpBtn, leaveBtn);
      top.append(titleSpan, btns);
      li.appendChild(top);

      if (myRole === 'admin') {
        const pubLabel = document.createElement('label');
        pubLabel.className = 'claim-public-toggle';
        const pubCheck = document.createElement('input');
        pubCheck.type = 'checkbox';
        pubCheck.checked = cl.publicEdit;
        pubCheck.addEventListener('change', async () => {
          const desired = pubCheck.checked;
          pubCheck.disabled = true;
          const ok = await setClaimPublicEdit(cl.id, desired);
          pubCheck.disabled = false;
          if (!ok) {
            pubCheck.checked = !desired;
            return;
          }
          showToast(
            desired
              ? (authState.authEnabled
                  ? `Any signed-in Twitch user can now edit ${cl.owner}'s claim`
                  : `Anyone can now edit ${cl.owner}'s claim`)
              : `${cl.owner}'s claim restricted to collaborators`
          );
        });
        const pubText = document.createElement('span');
        pubText.textContent = authState.authEnabled
          ? 'Allow any signed-in Twitch user to edit this area'
          : 'Allow anyone to edit this area';
        pubLabel.append(pubCheck, pubText);
        li.appendChild(pubLabel);

        const subForm = document.createElement('form');
        subForm.className = 'chat-form';
        const subInput = document.createElement('input');
        subInput.type = 'text';
        subInput.maxLength = 25;
        subInput.required = true;
        subInput.placeholder = 'Add editor username...';
        subInput.setAttribute('aria-label', `Add editor to ${cl.owner}'s claim`);
        const subBtn = document.createElement('button');
        subBtn.type = 'submit';
        subBtn.className = 'ghost-btn';
        subBtn.textContent = 'Add Editor';
        subForm.append(subInput, subBtn);
        subForm.addEventListener('submit', (e) => {
          e.preventDefault();
          const u = subInput.value.trim();
          if (!u) return;
          void mutateClaimMember(cl.id, u, 'editor').then((ok) => {
            if (ok) {
              subInput.value = '';
              showToast(`Granted editor on ${cl.owner}'s claim`);
            }
          });
        });
        li.appendChild(subForm);

        const editors = cl.members.filter((m) => m.role === 'editor');
        for (const ed of editors) {
          const erow = document.createElement('div');
          erow.className = 'claim-member-row-inline';
          const einfo = document.createElement('span');
          einfo.className = 'claim-member-info';
          einfo.textContent = ed.username;
          einfo.appendChild(makeRoleBadge(ed.role));
          const erm = document.createElement('button');
          erm.type = 'button';
          erm.className = 'ghost-btn';
          erm.textContent = 'Remove';
          erm.setAttribute('aria-label', `Remove editor ${ed.username} from ${cl.owner}'s claim`);
          erm.addEventListener('click', () => {
            void removeClaimMember(cl.id, ed.username);
          });
          erow.append(einfo, erm);
          li.appendChild(erow);
        }
      }

      collabClaimsList.appendChild(li);
    }
  }
}

function prepareClaimsModal(): void {
  pendingClaimAction = null;
  setClaimsError('');
  renderClaimsModal();
  void fetchMyClaims();
}

function openClaimsModal(): void {
  prepareClaimsModal();
  claimsDialog.showModal();
}

byId<HTMLButtonElement>('btn-claims-open').addEventListener('click', prepareClaimsModal);
byId<HTMLButtonElement>('btn-claims-manage').addEventListener('click', prepareClaimsModal);
claimsDialog.addEventListener('close', () => {
  pendingClaimAction = null;
});

btnClaimSelect.addEventListener('click', () => {
  state.afterSelectAction = 'claim';
  claimsDialog.close('select');
  selectTool('select');
  showToast(`Drag up to ${MAX_CLAIM_W}×${MAX_CLAIM_H} to claim`);
});

function requestCreateClaim(
  minX: bigint,
  minY: bigint,
  maxX: bigint,
  maxY: bigint,
  clearSel: boolean
): void {
  setClaimsError('');
  if (ownedClaim !== null) {
    pendingClaimAction = { minX, minY, maxX, maxY, clearSel };
    renderClaimsModal();
    btnClaimOverwriteConfirm.focus();
    return;
  }
  void submitCreateClaim(minX, minY, maxX, maxY, clearSel, false);
}

async function submitCreateClaim(
  minX: bigint,
  minY: bigint,
  maxX: bigint,
  maxY: bigint,
  clearSel: boolean,
  replace: boolean
): Promise<void> {
  setClaimsError('');
  btnClaimViewport.disabled = true;
  btnClaimCreate.disabled = true;
  btnClaimOverwriteConfirm.disabled = true;
  try {
    const res = await fetch('/api/claims', {
      method: 'POST',
      headers: claimHeaders(),
      body: JSON.stringify({
        minX: minX.toString(),
        minY: minY.toString(),
        maxX: maxX.toString(),
        maxY: maxY.toString(),
        replace,
      }),
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      const msg = data.error || 'Failed to create claim';
      if (!replace && res.status === 409) {
        await fetchMyClaims();
        if (ownedClaim !== null && /already owns?/i.test(msg)) {
          pendingClaimAction = { minX, minY, maxX, maxY, clearSel };
          btnClaimOverwriteConfirm.focus();
          return;
        }
      }
      setClaimsError(msg);
      return;
    }
    pendingClaimAction = null;
    if (clearSel) {
      state.selection = null;
      updateClipboardUI();
    }
    await Promise.all([fetchMyClaims(), fetchVisibleClaims()]);
    showToast(replace ? 'Claim overwritten' : 'Claim created');
  } catch {
    setClaimsError('Create claim request failed');
  } finally {
    btnClaimViewport.disabled = false;
    btnClaimOverwriteConfirm.disabled = false;
    renderClaimsModal();
  }
}

btnClaimViewport.addEventListener('click', () => {
  const vp = viewportClaimBounds(state.camX, state.camY, state.viewW, state.viewH);
  requestCreateClaim(vp.minX, vp.minY, vp.maxX, vp.maxY, false);
});

btnClaimCreate.addEventListener('click', () => {
  const sel = state.selection;
  if (!sel) return;
  requestCreateClaim(
    sel.x,
    sel.y,
    sel.x + BigInt(sel.w - 1),
    sel.y + BigInt(sel.h - 1),
    true
  );
});

btnClaimOverwriteConfirm.addEventListener('click', () => {
  if (!pendingClaimAction) return;
  const p = pendingClaimAction;
  void submitCreateClaim(p.minX, p.minY, p.maxX, p.maxY, p.clearSel, true);
});

btnClaimOverwriteCancel.addEventListener('click', () => {
  pendingClaimAction = null;
  renderClaimsModal();
});

btnClaimJump.addEventListener('click', () => {
  if (!ownedClaim) return;
  claimsDialog.close();
  jumpToClaim(ownedClaim);
});

btnClaimExport.addEventListener('click', () => {
  if (!ownedClaim) return;
  claimsDialog.close();
  openExportWithBounds(
    ownedClaim.minX,
    ownedClaim.minY,
    Math.min(MAX_EXPORT_W, ownedClaim.width),
    Math.min(MAX_EXPORT_H, ownedClaim.height)
  );
});

btnClaimOverlay.addEventListener('click', () => {
  if (!ownedClaim) return;
  claimsDialog.close();
  populateOverlayFromClaim();
  overlayDialog.showModal();
});

btnClaimDelete.addEventListener('click', () => {
  claimDeleteConfirmRow.hidden = false;
});
btnClaimDeleteCancel.addEventListener('click', () => {
  claimDeleteConfirmRow.hidden = true;
});
btnClaimDeleteConfirm.addEventListener('click', async () => {
  if (!ownedClaim) return;
  setClaimsError('');
  try {
    const res = await fetch(`/api/claims/${ownedClaim.id}`, {
      method: 'DELETE',
      headers: claimAuthHeaders(),
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      setClaimsError(data.error || 'Failed to remove claim');
      return;
    }
    await Promise.all([fetchMyClaims(), fetchVisibleClaims()]);
    showToast('Claim removed');
  } catch {
    setClaimsError('Remove claim request failed');
  }
});

optClaimPublicEdit.addEventListener('change', async () => {
  if (!ownedClaim) return;
  const desired = optClaimPublicEdit.checked;
  optClaimPublicEdit.disabled = true;
  const ok = await setClaimPublicEdit(ownedClaim.id, desired);
  optClaimPublicEdit.disabled = false;
  if (!ok) {
    optClaimPublicEdit.checked = !desired;
    return;
  }
  showToast(
    desired
      ? (authState.authEnabled
          ? 'Any signed-in Twitch user can now edit your claim'
          : 'Anyone can now edit your claim')
      : 'Claim restricted to collaborators'
  );
});

claimMemberForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!ownedClaim) return;
  const target = inputClaimMember.value.trim();
  if (!target) return;
  const ok = await mutateClaimMember(ownedClaim.id, target, inputClaimRole.value);
  if (ok) {
    inputClaimMember.value = '';
    showToast(`Granted ${inputClaimRole.value} to ${target}`);
  }
});

// Type-ahead username search combobox
let searchDebounceTimer: ReturnType<typeof setTimeout> | null = null;
let searchStatusTimer: ReturnType<typeof setTimeout> | null = null;
let searchSeq = 0;
let searchResults: Claim[] = [];
let activeSearchIdx = -1;

function closeClaimSearch(): void {
  claimSearchResults.hidden = true;
  claimSearchInput.setAttribute('aria-expanded', 'false');
  claimSearchInput.removeAttribute('aria-activedescendant');
  activeSearchIdx = -1;
}

function setActiveSearchOption(idx: number): void {
  const options = claimSearchResults.querySelectorAll<HTMLLIElement>('li[role="option"]');
  if (options.length === 0) {
    activeSearchIdx = -1;
    claimSearchInput.removeAttribute('aria-activedescendant');
    return;
  }
  activeSearchIdx = Math.max(0, Math.min(options.length - 1, idx));
  options.forEach((opt, i) => {
    const selected = i === activeSearchIdx;
    opt.setAttribute('aria-selected', selected ? 'true' : 'false');
    if (selected) {
      claimSearchInput.setAttribute('aria-activedescendant', opt.id);
      opt.scrollIntoView({ block: 'nearest' });
    }
  });
}

function renderClaimSearchList(): void {
  claimSearchResults.textContent = '';
  if (searchResults.length === 0) {
    const empty = document.createElement('li');
    empty.className = 'hint';
    empty.textContent = 'No matching claims';
    claimSearchResults.appendChild(empty);
    claimSearchResults.hidden = false;
    claimSearchInput.setAttribute('aria-expanded', 'true');
    claimSearchInput.removeAttribute('aria-activedescendant');
    activeSearchIdx = -1;
    return;
  }

  searchResults.forEach((cl, i) => {
    const li = document.createElement('li');
    li.id = `claim-opt-${i}`;
    li.setAttribute('role', 'option');
    li.setAttribute('aria-selected', i === 0 ? 'true' : 'false');

    const nameEl = document.createElement('strong');
    nameEl.textContent = cl.owner;

    const meta = document.createElement('span');
    meta.className = 'typeahead-opt-meta';
    const [cx, cy] = claimCenter(cl);
    meta.textContent = `${cl.width}×${cl.height} (${cx}, ${cy})`;

    li.append(nameEl, meta);
    li.addEventListener('mousedown', (e) => {
      e.preventDefault();
      jumpToClaim(cl);
      closeClaimSearch();
    });
    claimSearchResults.appendChild(li);
  });

  claimSearchResults.hidden = false;
  claimSearchInput.setAttribute('aria-expanded', 'true');
  setActiveSearchOption(0);
}

async function runClaimSearch(query: string): Promise<void> {
  const seq = ++searchSeq;
  try {
    const res = await fetch(`/api/claims/search?q=${encodeURIComponent(query)}&limit=8`);
    if (!res.ok || seq !== searchSeq) return;
    const list = (await res.json()) as ClaimDTO[];
    searchResults = list.map(parseClaimDTO);
    renderClaimSearchList();
    if (searchStatusTimer !== null) clearTimeout(searchStatusTimer);
    searchStatusTimer = setTimeout(() => {
      claimSearchStatus.textContent =
        searchResults.length === 0 ? 'No matching claims' : `${searchResults.length} matching claims`;
    }, 300);
  } catch {
    // Ignore transient errors
  }
}

claimSearchInput.addEventListener('input', () => {
  if (searchDebounceTimer !== null) clearTimeout(searchDebounceTimer);
  const q = claimSearchInput.value.trim();
  searchDebounceTimer = setTimeout(() => {
    void runClaimSearch(q);
  }, 120);
});

claimSearchInput.addEventListener('focus', () => {
  if (claimSearchResults.hidden) {
    void runClaimSearch(claimSearchInput.value.trim());
  }
});

claimSearchInput.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown') {
    if (searchResults.length > 0) {
      e.preventDefault();
      setActiveSearchOption((activeSearchIdx + 1) % searchResults.length);
    }
    return;
  }
  if (e.key === 'ArrowUp') {
    if (searchResults.length > 0) {
      e.preventDefault();
      setActiveSearchOption((activeSearchIdx - 1 + searchResults.length) % searchResults.length);
    }
    return;
  }
  if (e.key === 'Escape') {
    if (!claimSearchResults.hidden) {
      e.preventDefault();
      closeClaimSearch();
    }
    return;
  }
  if (e.key === 'Enter') {
    e.preventDefault();
    if (e.isComposing || e.keyCode === 229) {
      return;
    }
    const picked = searchResults[activeSearchIdx >= 0 ? activeSearchIdx : 0];
    if (picked) {
      jumpToClaim(picked);
      closeClaimSearch();
    }
  }
});

document.addEventListener('click', (e) => {
  if (!(e.target instanceof Element)) return;
  if (!e.target.closest('.claims-panel')) {
    closeClaimSearch();
  }
});

// --- Twitch OAuth & Startup ---
async function fetchMe(): Promise<void> {
  try {
    const res = await fetch('/api/me');
    if (!res.ok) return;
    const data = (await res.json()) as MeResponseDTO;
    authState.authEnabled = Boolean(data.authEnabled);
    authState.authenticated = Boolean(data.authenticated);
    authState.allowGuestDraw = data.allowGuestDraw !== false;
    authState.user = data.user ?? null;
    authState.starterBounds = parseStarterBounds(data.starterBounds);
    authState.userKey = authState.user ? normalizeUserKey(authState.user.login) : '';
  } catch {
    // Fallback to default zero-auth state on transient failure.
  }
}

function applyAuthUI(): void {
  const publicEditLabel = authState.authEnabled
    ? 'Allow any signed-in Twitch user to edit this area'
    : 'Allow anyone to edit this area';
  claimPublicEditLabel.textContent = publicEditLabel;

  if (!authState.authEnabled) {
    authControls.hidden = true;
    btnUsername.hidden = false;
    claimsAuthNotice.hidden = true;
    claimCreateCard.hidden = false;
    return;
  }

  authControls.hidden = false;
  btnUsername.hidden = true;

  if (authState.authenticated && authState.user) {
    btnTwitchLogin.hidden = true;
    twitchUserBar.hidden = false;
    const label = authState.user.displayName || authState.user.login;
    twitchDisplayName.textContent = label;
    state.username = label;
    if (isSafeAvatarURL(authState.user.avatarUrl)) {
      twitchAvatar.src = authState.user.avatarUrl;
      twitchAvatar.hidden = false;
    } else {
      twitchAvatar.hidden = true;
      twitchAvatar.removeAttribute('src');
    }
  } else {
    btnTwitchLogin.hidden = false;
    twitchUserBar.hidden = true;
    twitchAvatar.hidden = true;
    twitchAvatar.removeAttribute('src');
  }
  renderClaimsModal();
  updateGuestReadonlyBanner();
}

for (const loginLink of [btnTwitchLogin, btnClaimsTwitchLogin, btnBannerTwitchLogin]) {
  const updateHref = () => {
    loginLink.href = buildTwitchLoginURL(currentLocationHash());
  };
  loginLink.addEventListener('click', updateHref);
  loginLink.addEventListener('pointerdown', updateHref);
  loginLink.addEventListener('focus', updateHref);
}

btnBannerStarter.addEventListener('click', () => {
  const sb = authState.starterBounds;
  if (!sb) return;
  navigateToHash(sb.tag ? `#${sb.tag}` : `#@${sb.centerX},${sb.centerY}`);
});

btnTwitchLogout.addEventListener('click', async () => {
  btnTwitchLogout.disabled = true;
  try {
    await fetch('/auth/logout', { method: 'POST' });
  } catch {
    // Proceed with reload even on transient network error
  }
  window.location.reload();
});

async function initApp(): Promise<void> {
  optShowClaims.checked = localStorage.getItem('pixelparty_show_claims') !== '0';
  initDialogFallbacks();
  initPopoverFallback();
  initCopyCommandHandler();
  initToolbarRovingFallback(clipboardToolbar);
  buildPalette();
  selectTool('pencil');
  selectBrushSize(state.brushSize);
  updateClipboardUI();

  await fetchMe();

  const url = new URL(window.location.href);
  if (url.searchParams.has('auth_error')) {
    showToast('Twitch sign-in was cancelled or failed');
    url.searchParams.delete('auth_error');
    const clean = url.pathname + (url.searchParams.toString() ? `?${url.searchParams.toString()}` : '') + url.hash;
    history.replaceState(null, '', clean);
  }

  applyAuthUI();

  populateExportViewport();
  populateOverlayFromViewport();

  const ro = new ResizeObserver(() => updateViewportDimensions());
  ro.observe(stageFrame);
  updateViewportDimensions();
  await applyHashLocation(window.location.hash);
  void refreshBookmarks();
  void fetchMyClaims();
  connectWS();

  if (!authState.authEnabled && !localStorage.getItem('pixelparty_username')) {
    inputUsername.value = state.username;
    userDialog.showModal();
  }
}

void initApp();

// Periodically fade expired remote cursors cleanly.
setInterval(() => {
  if (remoteCursors.size > 0) scheduleRender();
}, 2000);
