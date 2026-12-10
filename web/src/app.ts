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
  rasterizeLine,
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
  selectionContains,
  selectionFromPoints,
  unionSelections,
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
import {
  PALETTE_PRESETS,
  MAX_FLOOD_FILL_PIXELS,
  ditherColorAt,
  isPixelPerfectCorner,
  expandSymmetryPoints,
  defaultSymmetryCenter,
  ensureSymmetryAxisInView,
  shadeColor,
  blendRGB,
  floodFillBounded,
  colorsEqual,
  computeOutlinePoints,
  outlineClipboardBuffer,
  parsePaletteText,
  modPos,
  type RGB,
  type DitherMode,
  type SymmetryMode,
  type WorldBounds,
  type WorldPixel,
} from './editor.ts';
import {
  createDraftLayer,
  getLayerPixel,
  setLayerPixel,
  clearLayer,
  layerPixelCount,
  layerAllPixels,
  compositeVisibleLayers,
  mergeLayerDown,
  serializeLayers,
  deserializeLayers,
  batchWorldPixels,
  HistoryStack,
  type DraftLayerData,
  type HistoryEntry,
  type PixelDiff,
} from './layers.ts';

const ZOOM_LEVELS = [1, 2, 4, 8, 16] as const;
const MAX_LOCAL_CHUNKS = 128;

type ToolName =
  | 'pencil'
  | 'eraser'
  | 'fill'
  | 'shade'
  | 'line'
  | 'rect'
  | 'circle'
  | 'eyedropper'
  | 'pan'
  | 'select'
  | 'wand'
  | 'paste';
type DragMode = '' | 'draw' | 'shape' | 'pan' | 'select' | 'paste-position' | 'move-ref' | 'move-sym';
type AfterSelectAction = '' | 'export' | 'overlay' | 'claim';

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
  brushOpacity: number;
  rgb: RGB;
  secondaryRgb: RGB;
  activeColorSlot: 'primary' | 'secondary';
  ditherMode: DitherMode;
  pixelPerfect: boolean;
  symmetryMode: SymmetryMode;
  symmetryAxisX: bigint;
  symmetryAxisY: bigint;
  symAxisPlaced: boolean;
  tileGridSize: number;
  shadeDarken: boolean;
  shadeHueShift: boolean;
  recentColors: string[];
  activePaletteId: string;
  customPalette: string[];
  minimapVisible: boolean;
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
const rateLimitBanner = byId<HTMLDivElement>('rate-limit-banner');
const rateLimitText = byId<HTMLSpanElement>('rate-limit-text');
const btnRateLimitDismiss = byId<HTMLButtonElement>('btn-rate-limit-dismiss');
const toastEl = byId<HTMLDivElement>('toast');
const a11yStatus = byId<HTMLParagraphElement>('a11y-status');

const clipboardToolbar = byId<HTMLDivElement>('clipboard-toolbar');
const btnUndo = byId<HTMLButtonElement>('btn-undo');
const btnRedo = byId<HTMLButtonElement>('btn-redo');
const btnOutline = byId<HTMLButtonElement>('btn-outline');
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
const brushOpacityInput = byId<HTMLInputElement>('brush-opacity');
const brushOpacityVal = byId<HTMLSpanElement>('brush-opacity-val');
const paletteGrid = byId<HTMLDivElement>('palette-swatches');
const optFill = byId<HTMLInputElement>('opt-fill');
const optGrid = byId<HTMLInputElement>('opt-grid');
const optShowClaims = byId<HTMLInputElement>('opt-show-claims');
const optPixelPerfect = byId<HTMLInputElement>('opt-pixel-perfect');
const optShadeDarken = byId<HTMLInputElement>('opt-shade-darken');
const optShadeHueShift = byId<HTMLInputElement>('opt-shade-hueshift');
const optMinimap = byId<HTMLInputElement>('opt-minimap');
const optTileGrid = byId<HTMLSelectElement>('opt-tile-grid');
const btnSymCenter = byId<HTMLButtonElement>('btn-sym-center');

const btnCanvasTool = byId<HTMLButtonElement>('btn-canvas-tool');
const canvasToolIcon = byId<HTMLSpanElement>('canvas-tool-icon');
const canvasToolSize = byId<HTMLSpanElement>('canvas-tool-size');
const canvasColorSwatch = byId<HTMLSpanElement>('canvas-color-swatch');
const canvasColorSecSwatch = byId<HTMLSpanElement>('canvas-color-secondary-swatch');
const btnCanvasLayers = byId<HTMLButtonElement>('btn-canvas-layers');
const canvasLayerBadge = byId<HTMLSpanElement>('canvas-layer-badge');
const canvasToolPopover = byId<HTMLDivElement>('canvas-tool-popover');
const canvasColorPopover = byId<HTMLDivElement>('canvas-color-popover');
const canvasLayersPopover = byId<HTMLDivElement>('canvas-layers-popover');

const btnSlotPrimary = byId<HTMLButtonElement>('btn-slot-primary');
const btnSlotSecondary = byId<HTMLButtonElement>('btn-slot-secondary');
const slotPrimaryChip = byId<HTMLSpanElement>('slot-primary-chip');
const slotSecondaryChip = byId<HTMLSpanElement>('slot-secondary-chip');
const btnSwapColors = byId<HTMLButtonElement>('btn-swap-colors');
const recentColorsWrap = byId<HTMLDivElement>('recent-colors-wrap');
const recentColorsEl = byId<HTMLDivElement>('recent-colors');
const palettePresetSelect = byId<HTMLSelectElement>('palette-preset');
const btnPaletteImport = byId<HTMLButtonElement>('btn-palette-import');
const paletteImportBox = byId<HTMLDivElement>('palette-import-box');
const paletteImportText = byId<HTMLTextAreaElement>('palette-import-text');
const btnPaletteImportApply = byId<HTMLButtonElement>('btn-palette-import-apply');

const btnLayerAdd = byId<HTMLButtonElement>('btn-layer-add');
const layerModeHint = byId<HTMLParagraphElement>('layer-mode-hint');
const layersListEl = byId<HTMLUListElement>('layers-list');
const btnLayerCommit = byId<HTMLButtonElement>('btn-layer-commit');
const btnLayerCommitAll = byId<HTMLButtonElement>('btn-layer-commit-all');
const btnLayerOutline = byId<HTMLButtonElement>('btn-layer-outline');
const layerCommitProgressRow = byId<HTMLDivElement>('layer-commit-progress-row');
const layerCommitStatus = byId<HTMLSpanElement>('layer-commit-status');
const btnLayerCommitCancel = byId<HTMLButtonElement>('btn-layer-commit-cancel');

const refImageInput = byId<HTMLInputElement>('ref-image-input');
const btnRefLoad = byId<HTMLButtonElement>('btn-ref-load');
const refControlsEl = byId<HTMLDivElement>('ref-controls');
const refOpacityInput = byId<HTMLInputElement>('ref-opacity');
const refOpacityVal = byId<HTMLSpanElement>('ref-opacity-val');
const btnRefMove = byId<HTMLButtonElement>('btn-ref-move');
const btnRefFitView = byId<HTMLButtonElement>('btn-ref-fit-view');
const btnRefFitClaim = byId<HTMLButtonElement>('btn-ref-fit-claim');
const btnRefSmaller = byId<HTMLButtonElement>('btn-ref-smaller');
const btnRefLarger = byId<HTMLButtonElement>('btn-ref-larger');
const btnRefVis = byId<HTMLButtonElement>('btn-ref-vis');
const btnRefRemove = byId<HTMLButtonElement>('btn-ref-remove');

const minimapPanel = byId<HTMLDivElement>('minimap-panel');
const minimapDragHandle = byId<HTMLButtonElement>('minimap-drag-handle');
const btnMinimapDock = byId<HTMLButtonElement>('btn-minimap-dock');
const btnMinimapClose = byId<HTMLButtonElement>('btn-minimap-close');
const minimapCanvas = byId<HTMLCanvasElement>('minimap-canvas');
const minimapCtx = mustContext2D(minimapCanvas);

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
  brushOpacity: 1,
  rgb: { r: 30, g: 41, b: 59 },
  secondaryRgb: { r: 255, g: 255, b: 255 },
  activeColorSlot: 'primary',
  ditherMode: 'solid',
  pixelPerfect: false,
  symmetryMode: 'off',
  symmetryAxisX: 0n,
  symmetryAxisY: 0n,
  symAxisPlaced: false,
  tileGridSize: 0,
  shadeDarken: false,
  shadeHueShift: true,
  recentColors: [],
  activePaletteId: 'pixelparty',
  customPalette: [],
  minimapVisible: false,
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

// Client-side Layers, History, Reference Image & Paced Commit Queue
const layerCanvasCache = new Map<
  string,
  Map<string, { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D; dirty: boolean }>
>();
let draftLayers: DraftLayerData[] = [];
let activeLayerId: 'live' | string = 'live';
let layerSeq = 1;
const editHistory = new HistoryStack(40);
let idbSaveTimer: ReturnType<typeof setTimeout> | null = null;

interface RefImageState {
  img: HTMLImageElement;
  x: bigint;
  y: bigint;
  w: number;
  h: number;
  opacity: number;
  visible: boolean;
}
let refImage: RefImageState | null = null;
let movingRefImage = false;
let refDragStartWX = 0n;
let refDragStartWY = 0n;
let refOrigX = 0n;
let refOrigY = 0n;

let shadedThisStroke = new Set<string>();
let activePixelPerfectTrail: PointTuple[] = [];
let strokeOriginalPixels = new Map<string, RGB | null>();
let strokeBlendBasePixels = new Map<string, RGB>();

let liveCommitCancelFn: (() => void) | null = null;
type SymAxisHit = '' | 'sym-x' | 'sym-y' | 'sym-xy';
let symDragKind: SymAxisHit = '';
let hoverSymKind: SymAxisHit = '';
let rateLimitedUntilRelease = false;
let rateLimitBannerTimer: ReturnType<typeof setTimeout> | null = null;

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
  const popovers = [canvasToolPopover, canvasColorPopover, canvasLayersPopover];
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

function syncRangeSlider(el: HTMLInputElement, suffix = '%'): void {
  el.style.setProperty('--attr-min', el.min || '0');
  el.style.setProperty('--attr-max', el.max || '100');
  el.style.setProperty('--control-value', el.value);
  el.setAttribute('aria-valuetext', `${el.value}${suffix}`);
}

function syncColorControlsUI(): void {
  const primHex = rgbToHex(state.rgb.r, state.rgb.g, state.rgb.b);
  const secHex = rgbToHex(state.secondaryRgb.r, state.secondaryRgb.g, state.secondaryRgb.b);
  const activeHex = state.activeColorSlot === 'primary' ? primHex : secHex;

  colorPicker.value = activeHex;
  colorHex.value = activeHex;
  canvasColorSwatch.style.backgroundColor = primHex;
  canvasColorSwatch.style.opacity = String(Math.max(0.2, state.brushOpacity));
  canvasColorSecSwatch.style.backgroundColor = secHex;
  slotPrimaryChip.style.backgroundColor = primHex;
  slotPrimaryChip.style.opacity = String(Math.max(0.2, state.brushOpacity));
  slotSecondaryChip.style.backgroundColor = secHex;
  const opacityPct = Math.round(state.brushOpacity * 100);
  brushOpacityInput.value = String(opacityPct);
  brushOpacityVal.textContent = `${opacityPct}%`;
  syncRangeSlider(brushOpacityInput, '%');

  const primActive = state.activeColorSlot === 'primary';
  btnSlotPrimary.classList.toggle('is-active', primActive);
  btnSlotPrimary.setAttribute('aria-pressed', primActive ? 'true' : 'false');
  btnSlotSecondary.classList.toggle('is-active', !primActive);
  btnSlotSecondary.setAttribute('aria-pressed', !primActive ? 'true' : 'false');

  for (const btn of paletteGrid.querySelectorAll<HTMLButtonElement>('.swatch')) {
    btn.classList.toggle('is-selected', btn.dataset.hex === activeHex);
  }
  for (const btn of recentColorsEl.querySelectorAll<HTMLButtonElement>('.swatch')) {
    btn.classList.toggle('is-selected', btn.dataset.hex === activeHex);
  }
}

function recordRecentColor(hex: string): void {
  const norm = hex.toLowerCase();
  state.recentColors = [norm, ...state.recentColors.filter((c) => c !== norm)].slice(0, 8);
  try {
    localStorage.setItem('pixelparty_recent_colors', JSON.stringify(state.recentColors));
  } catch {
    // Ignore storage quota errors
  }
  renderRecentColors();
}

function renderRecentColors(): void {
  recentColorsEl.textContent = '';
  if (state.recentColors.length === 0) {
    recentColorsWrap.hidden = true;
    return;
  }
  recentColorsWrap.hidden = false;
  for (const hex of state.recentColors) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'swatch';
    btn.style.backgroundColor = hex;
    btn.dataset.hex = hex;
    btn.title = `${hex} (Shift+click for Secondary)`;
    btn.setAttribute('aria-label', `Recent color ${hex}`);
    btn.addEventListener('click', (e) => {
      const slot = e.shiftKey ? 'secondary' : state.activeColorSlot;
      setColor(hex, slot);
      if (slot === 'primary' && (state.tool === 'eraser' || state.tool === 'eyedropper' || state.tool === 'pan' || state.tool === 'select' || state.tool === 'paste')) {
        selectTool('pencil');
      }
      if (!e.shiftKey) closePopover(canvasColorPopover);
    });
    btn.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      setColor(hex, 'secondary');
      showToast(`Secondary color: ${hex}`);
    });
    recentColorsEl.appendChild(btn);
  }
  syncColorControlsUI();
}

function setColor(hex: string, slot: 'primary' | 'secondary' = state.activeColorSlot, trackRecent = true): boolean {
  const parsed = hexToRgb(hex);
  if (!parsed) return false;
  const norm = rgbToHex(parsed.r, parsed.g, parsed.b);
  if (slot === 'primary') {
    state.rgb = parsed;
  } else {
    state.secondaryRgb = parsed;
  }
  if (trackRecent) {
    recordRecentColor(norm);
  } else {
    syncColorControlsUI();
  }
  return true;
}

function setActiveColorSlot(slot: 'primary' | 'secondary'): void {
  state.activeColorSlot = slot;
  syncColorControlsUI();
}

function swapPrimarySecondaryColors(): void {
  const prev = state.rgb;
  state.rgb = state.secondaryRgb;
  state.secondaryRgb = prev;
  syncColorControlsUI();
  showToast(`Swapped colors (${rgbToHex(state.rgb.r, state.rgb.g, state.rgb.b)})`);
}

function renderPaletteSwatches(colors: readonly string[]): void {
  paletteGrid.textContent = '';
  for (const hex of colors) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'swatch';
    btn.style.backgroundColor = hex;
    btn.dataset.hex = hex.toLowerCase();
    btn.title = `${hex} (Shift+click or right-click = Secondary)`;
    btn.setAttribute('aria-label', `Color ${hex}`);
    btn.addEventListener('click', (e) => {
      const slot = e.shiftKey ? 'secondary' : state.activeColorSlot;
      setColor(hex, slot);
      if (slot === 'primary' && (state.tool === 'eraser' || state.tool === 'eyedropper' || state.tool === 'pan' || state.tool === 'select' || state.tool === 'paste')) {
        selectTool('pencil');
      }
      if (!e.shiftKey) closePopover(canvasColorPopover);
    });
    btn.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      setColor(hex, 'secondary');
      showToast(`Secondary color: ${hex}`);
    });
    paletteGrid.appendChild(btn);
  }
  syncColorControlsUI();
}

function applyPalettePreset(presetId: string): void {
  state.activePaletteId = presetId;
  if (presetId === 'custom' && state.customPalette.length > 0) {
    renderPaletteSwatches(state.customPalette);
    return;
  }
  const found = PALETTE_PRESETS.find((p) => p.id === presetId) ?? PALETTE_PRESETS[0];
  state.activePaletteId = found.id;
  palettePresetSelect.value = found.id;
  renderPaletteSwatches(found.colors);
}

function buildPalette(): void {
  try {
    const rawRecent = localStorage.getItem('pixelparty_recent_colors');
    if (rawRecent) {
      const parsed = JSON.parse(rawRecent) as unknown;
      if (Array.isArray(parsed)) {
        state.recentColors = parsed.filter((x): x is string => typeof x === 'string' && hexToRgb(x) !== null).slice(0, 8);
      }
    }
  } catch {
    // Ignore malformed saved recent colors
  }
  applyPalettePreset('pixelparty');
  renderRecentColors();
  setColor('#1e293b', 'primary', false);
  setColor('#ffffff', 'secondary', false);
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

function currentViewportBounds(): WorldBounds {
  return {
    minX: state.camX,
    maxX: state.camX + BigInt(Math.max(0, state.viewW - 1)),
    minY: state.camY,
    maxY: state.camY + BigInt(Math.max(0, state.viewH - 1)),
  };
}

function centerCameraOn(wx: bigint, wy: bigint, syncNow = true): void {
  state.camX = clampCamX(wx - BigInt(Math.floor(state.viewW / 2)));
  state.camY = clampCamY(wy - BigInt(Math.floor(state.viewH / 2)));
  if (state.symAxisPlaced) {
    const vb = currentViewportBounds();
    const inView =
      state.symmetryAxisX >= vb.minX &&
      state.symmetryAxisX <= vb.maxX &&
      state.symmetryAxisY >= vb.minY &&
      state.symmetryAxisY <= vb.maxY;
    if (!inView) {
      if (state.symmetryMode !== 'off') {
        state.symmetryAxisX = wx;
        state.symmetryAxisY = wy;
      } else {
        state.symAxisPlaced = false;
      }
    }
  }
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

function getActiveDraftLayer(): DraftLayerData | null {
  if (activeLayerId === 'live') return null;
  return draftLayers.find((l) => l.id === activeLayerId) ?? null;
}

function effectiveSymAxis(): readonly [bigint, bigint] {
  if (state.symAxisPlaced) return [state.symmetryAxisX, state.symmetryAxisY];
  return defaultSymmetryCenter(currentViewportBounds(), state.selection);
}

function centerSymmetryAxis(): void {
  const [cx, cy] = defaultSymmetryCenter(currentViewportBounds(), state.selection);
  state.symmetryAxisX = cx;
  state.symmetryAxisY = cy;
  state.symAxisPlaced = true;
  showToast(`Symmetry axis centered at (${cx}, ${cy})`);
  scheduleRender();
}

function markLayerChunkDirty(layerId: string, cx: bigint, cy: bigint): void {
  const byChunk = layerCanvasCache.get(layerId);
  if (!byChunk) return;
  const entry = byChunk.get(chunkKey(cx, cy));
  if (entry) entry.dirty = true;
}

function invalidateLayerCache(layerId?: string): void {
  if (layerId) {
    layerCanvasCache.delete(layerId);
  } else {
    layerCanvasCache.clear();
  }
}

function rebuildLayerChunkCanvas(
  layer: DraftLayerData,
  cx: bigint,
  cy: bigint
): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D; dirty: boolean } | null {
  const key = chunkKey(cx, cy);
  const chunk = layer.chunks.get(key);
  let byLayer = layerCanvasCache.get(layer.id);
  if (!byLayer) {
    byLayer = new Map();
    layerCanvasCache.set(layer.id, byLayer);
  }
  if (!chunk || chunk.pixels.size === 0) {
    byLayer.delete(key);
    return null;
  }
  let entry = byLayer.get(key);
  if (!entry) {
    const canvas = document.createElement('canvas');
    canvas.width = CHUNK_SIZE;
    canvas.height = CHUNK_SIZE;
    const ctx = mustContext2D(canvas);
    entry = { canvas, ctx, dirty: true };
    byLayer.set(key, entry);
  }
  if (entry.dirty) {
    const imgData = entry.ctx.createImageData(CHUNK_SIZE, CHUNK_SIZE);
    const data = imgData.data;
    for (const [idx, rgb] of chunk.pixels.entries()) {
      const off = idx * 4;
      data[off] = rgb.r;
      data[off + 1] = rgb.g;
      data[off + 2] = rgb.b;
      data[off + 3] = 255;
    }
    entry.ctx.putImageData(imgData, 0, 0);
    entry.dirty = false;
  }
  return entry;
}

function readCompositeRGB(wx: bigint, wy: bigint): RGB {
  let color = readPixelFromChunk(wx, wy);
  for (const layer of draftLayers) {
    if (!layer.visible || layer.opacity <= 0) continue;
    const lp = getLayerPixel(layer, wx, wy);
    if (!lp) continue;
    if (layer.opacity >= 0.999) {
      color = lp;
    } else {
      const a = layer.opacity;
      color = {
        r: Math.round(color.r * (1 - a) + lp.r * a),
        g: Math.round(color.g * (1 - a) + lp.g * a),
        b: Math.round(color.b * (1 - a) + lp.b * a),
      };
    }
  }
  return color;
}

function openStudioIDB(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open('pixelparty-studio', 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains('state')) {
          req.result.createObjectStore('state');
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function saveLayersDebounced(): void {
  if (idbSaveTimer !== null) clearTimeout(idbSaveTimer);
  idbSaveTimer = setTimeout(async () => {
    idbSaveTimer = null;
    const db = await openStudioIDB();
    if (!db) return;
    try {
      const tx = db.transaction('state', 'readwrite');
      tx.objectStore('state').put(serializeLayers(draftLayers), 'draftLayers');
    } catch {
      // Ignore IDB quota failures
    } finally {
      db.close();
    }
  }, 500);
}

async function loadLayersFromIDB(): Promise<void> {
  const db = await openStudioIDB();
  if (!db) return;
  try {
    const raw = await new Promise<unknown>((resolve) => {
      const tx = db.transaction('state', 'readonly');
      const req = tx.objectStore('state').get('draftLayers');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    });
    const loaded = deserializeLayers(raw);
    if (loaded.length > 0) {
      draftLayers = loaded;
      layerSeq = loaded.length + 1;
      invalidateLayerCache();
      renderLayersUI();
      scheduleRender();
    }
  } catch {
    // Ignore IDB read errors
  } finally {
    db.close();
  }
}

function captureSelectionPixels(sel: SelectionRect): ClipboardBuffer {
  const active = getActiveDraftLayer();
  if (active) {
    const rgba = new Uint8ClampedArray(sel.w * sel.h * 4);
    rgba.fill(255);
    for (let y = 0; y < sel.h; y++) {
      const wy = sel.y + BigInt(y);
      for (let x = 0; x < sel.w; x++) {
        const p = getLayerPixel(active, sel.x + BigInt(x), wy);
        if (!p) continue;
        const off = (y * sel.w + x) * 4;
        rgba[off] = p.r;
        rgba[off + 1] = p.g;
        rgba[off + 2] = p.b;
        rgba[off + 3] = 255;
      }
    }
    if (sel.mask) {
      const total = sel.w * sel.h;
      for (let i = 0; i < total; i++) {
        if (sel.mask[i] !== 1) rgba[i * 4 + 3] = 0;
      }
    }
    return { w: sel.w, h: sel.h, rgba };
  }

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

  if (sel.mask) {
    const total = sel.w * sel.h;
    for (let i = 0; i < total; i++) {
      if (sel.mask[i] !== 1) rgba[i * 4 + 3] = 0;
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

  // Reference image trace overlay (below draft layers so lines sit crisply on top)
  if (refImage && refImage.visible && refImage.opacity > 0) {
    const rx = Number(refImage.x - state.camX) * z;
    const ry = Number(refImage.y - state.camY) * z;
    const rw = refImage.w * z;
    const rh = refImage.h * z;
    if (rx + rw >= 0 && ry + rh >= 0 && rx < w && ry < h) {
      pixelCtx.save();
      pixelCtx.globalAlpha = refImage.opacity;
      pixelCtx.imageSmoothingEnabled = false;
      pixelCtx.drawImage(refImage.img, rx, ry, rw, rh);
      pixelCtx.restore();
    }
  }

  // Client-side draft layers composited bottom-to-top
  for (const layer of draftLayers) {
    if (!layer.visible || layer.opacity <= 0) continue;
    pixelCtx.save();
    pixelCtx.globalAlpha = layer.opacity;
    pixelCtx.imageSmoothingEnabled = false;
    for (let cy = minCY; cy <= maxCY; cy++) {
      for (let cx = minCX; cx <= maxCX; cx++) {
        const entry = rebuildLayerChunkCanvas(layer, cx, cy);
        if (!entry) continue;
        const dx = Number(chunkOrigin(cx) - state.camX) * z;
        const dy = Number(chunkOrigin(cy) - state.camY) * z;
        pixelCtx.drawImage(entry.canvas, dx, dy, CHUNK_SIZE * z, CHUNK_SIZE * z);
      }
    }
    pixelCtx.restore();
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

  if (state.tileGridSize > 0 && z >= 2) {
    const tileN = BigInt(state.tileGridSize);
    const anchorX = ownedClaim ? ownedClaim.minX : 0n;
    const anchorY = ownedClaim ? ownedClaim.minY : 0n;
    const offX = modPos(state.camX - anchorX, tileN);
    const offY = modPos(state.camY - anchorY, tileN);
    const firstWX = offX === 0 ? 0 : state.tileGridSize - offX;
    const firstWY = offY === 0 ? 0 : state.tileGridSize - offY;

    pixelCtx.strokeStyle = 'rgba(56, 189, 248, 0.42)';
    pixelCtx.lineWidth = 1;
    pixelCtx.beginPath();
    for (let px = firstWX * z; px <= w; px += state.tileGridSize * z) {
      const gx = px + 0.5;
      pixelCtx.moveTo(gx, 0);
      pixelCtx.lineTo(gx, h);
    }
    for (let py = firstWY * z; py <= h; py += state.tileGridSize * z) {
      const gy = py + 0.5;
      pixelCtx.moveTo(0, gy);
      pixelCtx.lineTo(w, gy);
    }
    pixelCtx.stroke();
  }

  if (state.minimapVisible) {
    renderMinimap();
  }

  renderOverlay();
}

function renderMinimap(): void {
  const mw = Math.max(40, Math.min(180, state.viewW));
  const mh = Math.max(30, Math.min(135, state.viewH));
  if (minimapCanvas.width !== mw || minimapCanvas.height !== mh) {
    minimapCanvas.width = mw;
    minimapCanvas.height = mh;
  }
  minimapCtx.fillStyle = '#ffffff';
  minimapCtx.fillRect(0, 0, mw, mh);
  minimapCtx.imageSmoothingEnabled = false;
  minimapCtx.drawImage(pixelCanvas, 0, 0, pixelCanvas.width, pixelCanvas.height, 0, 0, mw, mh);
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

function drawMaskedSelection(
  sel: SelectionRect,
  strokeColor: string,
  fillColor: string,
  label: string
): void {
  const mask = sel.mask;
  if (!mask) {
    drawMarqueeBox(sel.x, sel.y, sel.w, sel.h, strokeColor, fillColor, label);
    return;
  }
  const z = currentZoom();
  const sx = Number(sel.x - state.camX) * z;
  const sy = Number(sel.y - state.camY) * z;
  const sw = sel.w * z;
  const sh = sel.h * z;
  const w = overlayCanvas.width;
  const h = overlayCanvas.height;
  if (sx + sw < -4 || sy + sh < -4 || sx > w + 4 || sy > h + 4) return;

  const vx0 = Math.max(0, Math.floor(-sx / z) - 1);
  const vy0 = Math.max(0, Math.floor(-sy / z) - 1);
  const vx1 = Math.min(sel.w - 1, Math.ceil((w - sx) / z) + 1);
  const vy1 = Math.min(sel.h - 1, Math.ceil((h - sy) / z) + 1);

  overlayCtx.save();
  if (fillColor) {
    overlayCtx.fillStyle = fillColor;
    for (let y = vy0; y <= vy1; y++) {
      const row = y * sel.w;
      const py = sy + y * z;
      for (let x = vx0; x <= vx1; x++) {
        if (mask[row + x] === 1) {
          overlayCtx.fillRect(sx + x * z, py, z, z);
        }
      }
    }
  }

  overlayCtx.beginPath();
  for (let y = vy0; y <= vy1; y++) {
    const row = y * sel.w;
    const py = sy + y * z;
    for (let x = vx0; x <= vx1; x++) {
      if (mask[row + x] !== 1) continue;
      const px = sx + x * z;
      if (y === 0 || mask[(y - 1) * sel.w + x] !== 1) {
        overlayCtx.moveTo(px, py);
        overlayCtx.lineTo(px + z, py);
      }
      if (y === sel.h - 1 || mask[(y + 1) * sel.w + x] !== 1) {
        overlayCtx.moveTo(px, py + z);
        overlayCtx.lineTo(px + z, py + z);
      }
      if (x === 0 || mask[row + (x - 1)] !== 1) {
        overlayCtx.moveTo(px, py);
        overlayCtx.lineTo(px, py + z);
      }
      if (x === sel.w - 1 || mask[row + (x + 1)] !== 1) {
        overlayCtx.moveTo(px + z, py);
        overlayCtx.lineTo(px + z, py + z);
      }
    }
  }
  overlayCtx.lineWidth = 2;
  overlayCtx.setLineDash([5, 5]);
  overlayCtx.strokeStyle = '#0f172a';
  overlayCtx.lineDashOffset = 0;
  overlayCtx.stroke();
  overlayCtx.strokeStyle = strokeColor;
  overlayCtx.lineDashOffset = 5;
  overlayCtx.stroke();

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

  if (state.symmetryMode !== 'off') {
    const [ax, ay] = effectiveSymAxis();
    const sx = Number(ax - state.camX) * z + z / 2;
    const sy = Number(ay - state.camY) * z + z / 2;
    const activeSym = symDragKind || hoverSymKind;
    overlayCtx.save();

    if ((state.symmetryMode === 'h' || state.symmetryMode === 'quad') && sx >= -12 && sx <= w + 12) {
      const litX = activeSym === 'sym-x' || activeSym === 'sym-xy';
      overlayCtx.lineWidth = litX ? 2.5 : 1.5;
      overlayCtx.setLineDash([6, 4]);
      overlayCtx.strokeStyle = litX ? '#f472b6' : 'rgba(236, 72, 153, 0.85)';
      overlayCtx.beginPath();
      overlayCtx.moveTo(sx, 0);
      overlayCtx.lineTo(sx, h);
      overlayCtx.stroke();

      overlayCtx.setLineDash([]);
      overlayCtx.fillStyle = litX ? '#f472b6' : '#ec4899';
      overlayCtx.strokeStyle = '#ffffff';
      overlayCtx.lineWidth = 1.5;
      const hx = Math.max(8, Math.min(w - 8, sx));
      overlayCtx.beginPath();
      overlayCtx.arc(hx, 18, 5, 0, Math.PI * 2);
      overlayCtx.fill();
      overlayCtx.stroke();
    }

    if ((state.symmetryMode === 'v' || state.symmetryMode === 'quad') && sy >= -12 && sy <= h + 12) {
      const litY = activeSym === 'sym-y' || activeSym === 'sym-xy';
      overlayCtx.lineWidth = litY ? 2.5 : 1.5;
      overlayCtx.setLineDash([6, 4]);
      overlayCtx.strokeStyle = litY ? '#f472b6' : 'rgba(236, 72, 153, 0.85)';
      overlayCtx.beginPath();
      overlayCtx.moveTo(0, sy);
      overlayCtx.lineTo(w, sy);
      overlayCtx.stroke();

      overlayCtx.setLineDash([]);
      overlayCtx.fillStyle = litY ? '#f472b6' : '#ec4899';
      overlayCtx.strokeStyle = '#ffffff';
      overlayCtx.lineWidth = 1.5;
      const hy = Math.max(8, Math.min(h - 8, sy));
      overlayCtx.beginPath();
      overlayCtx.arc(18, hy, 5, 0, Math.PI * 2);
      overlayCtx.fill();
      overlayCtx.stroke();
    }

    if (state.symmetryMode === 'quad' && sx >= -8 && sx <= w + 8 && sy >= -8 && sy <= h + 8) {
      overlayCtx.setLineDash([]);
      overlayCtx.fillStyle = activeSym === 'sym-xy' ? '#f472b6' : '#ec4899';
      overlayCtx.strokeStyle = '#ffffff';
      overlayCtx.lineWidth = 1.5;
      overlayCtx.beginPath();
      overlayCtx.arc(sx, sy, 5.5, 0, Math.PI * 2);
      overlayCtx.fill();
      overlayCtx.stroke();
    }
    overlayCtx.restore();
  }

  if (state.dragging && state.dragMode === 'shape') {
    const toolId = activeShapeToolId();
    if (toolId !== 0) {
      const [ex, ey] = getConstrainedEnd();
      try {
        const basePts = rasterizeShape(toolId, state.dragStartWX, state.dragStartWY, ex, ey, state.brushSize);
        const [ax, ay] = effectiveSymAxis();
        const expanded: PointTuple[] = [];
        const seen = new Set<string>();
        for (const [bx, by] of basePts) {
          for (const [mx, my] of expandSymmetryPoints(bx, by, state.symmetryMode, ax, ay)) {
            if (!isInsideSelection(mx, my)) continue;
            const k = `${mx},${my}`;
            if (seen.has(k)) continue;
            seen.add(k);
            expanded.push([mx, my]);
          }
        }
        const checkClaims = activeLayerId === 'live';
        let blocked = false;
        if (checkClaims) {
          for (const [px, py] of expanded) {
            if (findBlockingClaimForPoint(visibleClaims, px, py, effectiveClaimUser())) {
              blocked = true;
              break;
            }
          }
        }
        for (const [px, py] of expanded) {
          const sx = Number(px - state.camX) * z;
          const sy = Number(py - state.camY) * z;
          if (sx + z < 0 || sy + z < 0 || sx >= w || sy >= h) continue;
          if (blocked) {
            overlayCtx.fillStyle = 'rgba(239, 68, 68, 0.72)';
            overlayCtx.fillRect(sx, sy, z, z);
          } else {
            const col = ditherColorAt(px, py, state.ditherMode, state.rgb, state.secondaryRgb);
            if (!col) continue;
            overlayCtx.fillStyle = `rgba(${col.r}, ${col.g}, ${col.b}, ${Math.max(0.15, Math.min(0.9, 0.78 * state.brushOpacity)).toFixed(2)})`;
            overlayCtx.fillRect(sx, sy, z, z);
          }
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
      drawMaskedSelection(
        state.selection,
        '#38bdf8',
        'rgba(56, 189, 248, 0.12)',
        `${state.selection.w}×${state.selection.h}`
      );
    }
    if (!state.dragging && (state.tool === 'pencil' || state.tool === 'eraser' || state.tool === 'shade' || state.tool === 'fill')) {
      const hoverPts = state.tool === 'fill' ? ([[state.hoverWX, state.hoverWY]] as const) : brushDisk(state.hoverWX, state.hoverWY, state.brushSize);
      const [ax, ay] = effectiveSymAxis();
      const activeStroke =
        state.tool === 'eraser'
          ? 'rgba(239,68,68,0.85)'
          : state.tool === 'shade'
            ? 'rgba(245,158,11,0.9)'
            : 'rgba(56,189,248,0.85)';
      overlayCtx.lineWidth = 1;
      for (const [bx, by] of hoverPts) {
        for (const [px, py] of expandSymmetryPoints(bx, by, state.symmetryMode, ax, ay)) {
          overlayCtx.strokeStyle = isInsideSelection(px, py) ? activeStroke : 'rgba(148, 163, 184, 0.3)';
          const r = worldToScreenRect(px, py);
          overlayCtx.strokeRect(r.x + 0.5, r.y + 0.5, Math.max(1, z - 1), Math.max(1, z - 1));
        }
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
        if ('message' in msg) {
          if (/rate limit/i.test(msg.message)) {
            const drawingBlocked = /drawing rate limit/i.test(msg.message);
            showRateLimitNotice(
              drawingBlocked
                ? 'Drawing too fast — rate limit reached. Release the button and pause a moment before drawing again.'
                : msg.message
            );
            if (drawingBlocked) {
              pendingStroke = null;
              customBatchPixels.clear();
              cancelLiveCommit();
              if (state.dragging && (state.dragMode === 'draw' || state.dragMode === 'shape')) {
                rateLimitedUntilRelease = true;
                editHistory.commit();
                updateClipboardUI();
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
            }
          } else {
            showToast(msg.message);
          }
        }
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

// --- Batching, Layers Commit, Undo/Redo & Drawing ---
let customBatchPixels = new Map<string, WorldPixel>();
let customBatchScheduled = false;

function scheduleCustomBatchFlush(): void {
  if (customBatchScheduled) return;
  customBatchScheduled = true;
  requestAnimationFrame(() => {
    customBatchScheduled = false;
    flushCustomBatch();
  });
}

function flushCustomBatch(): void {
  if (customBatchPixels.size === 0) return;
  const list = Array.from(customBatchPixels.values());
  customBatchPixels.clear();
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  if (viewportSendTimer !== null) {
    sendViewportNow();
  }
  const bounds = computeEditBounds(state.syncedCamX, state.syncedCamY, state.syncedViewW, state.syncedViewH);
  const res = batchWorldPixels(list, bounds);
  for (const b of res.batches) {
    ws.send(encodePixelBatch(b.baseX, b.baseY, b.pixels));
  }
}

function cancelLiveCommit(): void {
  if (liveCommitCancelFn) {
    liveCommitCancelFn();
    liveCommitCancelFn = null;
  }
}

function showRateLimitNotice(message: string): void {
  rateLimitText.textContent = message;
  rateLimitBanner.hidden = false;
  a11yStatus.textContent = message;
  if (rateLimitBannerTimer !== null) clearTimeout(rateLimitBannerTimer);
  rateLimitBannerTimer = setTimeout(() => {
    rateLimitBanner.hidden = true;
  }, 5500);
}

btnRateLimitDismiss.addEventListener('click', () => {
  rateLimitBanner.hidden = true;
  if (rateLimitBannerTimer !== null) {
    clearTimeout(rateLimitBannerTimer);
    rateLimitBannerTimer = null;
  }
});

function paceBatchesToLive(
  pixels: readonly WorldPixel[],
  label: string,
  historyTarget: 'live' | null,
  onComplete?: (sentPixels: number, skipped: number) => void
): void {
  cancelLiveCommit();
  if (!canGuestWrite()) {
    showToast('Sign in with Twitch to draw');
    return;
  }
  if (viewportSendTimer !== null) {
    sendViewportNow();
  }
  const sb = activeStarterBounds();
  const claimUser = effectiveClaimUser();
  const allowed: WorldPixel[] = [];
  let skipped = 0;

  for (const p of pixels) {
    if (sb && !pointInBounds(p.x, p.y, sb)) {
      skipped++;
      continue;
    }
    if (findBlockingClaimForPoint(visibleClaims, p.x, p.y, claimUser)) {
      skipped++;
      continue;
    }
    allowed.push(p);
  }

  if (allowed.length === 0) {
    showToast(skipped > 0 ? 'All pixels are blocked by claims or starter bounds' : 'Nothing to send');
    onComplete?.(0, skipped);
    return;
  }

  const bounds = computeEditBounds(state.syncedCamX, state.syncedCamY, state.syncedViewW, state.syncedViewH);
  const res = batchWorldPixels(allowed, bounds);
  skipped += res.clippedPixels;

  const MAX_HISTORY_DIFFS = 262_144;
  const collectedDiffs: PixelDiff[] = [];

  const applyOneBatch = (bIdx: number): void => {
    const b = res.batches[bIdx];
    for (const d of b.pixels) {
      const px = b.baseX + BigInt(d.dx);
      const py = b.baseY + BigInt(d.dy);
      const after: RGB = { r: d.r, g: d.g, b: d.b };
      if (historyTarget === 'live' && collectedDiffs.length < MAX_HISTORY_DIFFS) {
        const before = readPixelFromChunk(px, py);
        if (before.r !== after.r || before.g !== after.g || before.b !== after.b) {
          collectedDiffs.push({ x: px, y: py, before, after });
        }
      }
      setPixelInChunk(px, py, after.r, after.g, after.b);
    }
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(encodePixelBatch(b.baseX, b.baseY, b.pixels));
    }
  };

  if (res.batches.length <= 6) {
    for (let i = 0; i < res.batches.length; i++) {
      applyOneBatch(i);
    }
    if (historyTarget === 'live' && collectedDiffs.length > 0) {
      editHistory.push({ target: 'live', label, diffs: collectedDiffs });
      updateClipboardUI();
    }
    scheduleRender();
    onComplete?.(res.totalPixels, skipped);
    return;
  }

  // Paced queue for large commits/fills (collects full diffs across ticks for atomic Ctrl+Z).
  let batchIdx = 0;
  let timerId: ReturnType<typeof setTimeout> | null = null;
  let finished = false;
  layerCommitProgressRow.hidden = false;
  layerCommitStatus.textContent = `${label} 0/${res.batches.length}…`;

  const finish = (cancelled: boolean): void => {
    if (finished) return;
    finished = true;
    if (timerId !== null) clearTimeout(timerId);
    liveCommitCancelFn = null;
    layerCommitProgressRow.hidden = true;
    layerCommitStatus.textContent = '';
    if (historyTarget === 'live' && collectedDiffs.length > 0) {
      editHistory.push({ target: 'live', label, diffs: collectedDiffs });
      updateClipboardUI();
    }
    scheduleRender();
    if (cancelled) {
      showToast(`${label} cancelled`);
    } else {
      onComplete?.(res.totalPixels, skipped);
    }
  };

  liveCommitCancelFn = () => finish(true);

  const step = (): void => {
    if (finished) return;
    if (batchIdx >= res.batches.length) {
      finish(false);
      return;
    }
    applyOneBatch(batchIdx++);
    layerCommitStatus.textContent = `${label} ${batchIdx}/${res.batches.length}…`;
    scheduleRender();
    timerId = setTimeout(step, 75);
  };
  step();
}

function applyHistoryEntry(entry: HistoryEntry, direction: 'undo' | 'redo'): void {
  const applyAfter = direction === 'redo';
  if (entry.target === 'live') {
    if (!canGuestWrite()) {
      showToast('Sign in with Twitch to undo/redo live pixels');
      return;
    }
    const sb = activeStarterBounds();
    const claimUser = effectiveClaimUser();
    const liveOps: WorldPixel[] = [];
    for (const d of entry.diffs) {
      const col = applyAfter ? d.after : d.before;
      if (!col) continue;
      if (sb && !pointInBounds(d.x, d.y, sb)) continue;
      if (findBlockingClaimForPoint(visibleClaims, d.x, d.y, claimUser)) continue;
      liveOps.push({ x: d.x, y: d.y, r: col.r, g: col.g, b: col.b });
    }
    if (liveOps.length > 0) {
      paceBatchesToLive(liveOps, direction === 'undo' ? 'Undo' : 'Redo', null);
    }
    return;
  }

  const layer = draftLayers.find((l) => l.id === entry.target);
  if (!layer) {
    showToast('Target layer no longer exists');
    return;
  }
  for (const d of entry.diffs) {
    const col = applyAfter ? d.after : d.before;
    setLayerPixel(layer, d.x, d.y, col);
    markLayerChunkDirty(layer.id, chunkOf(d.x), chunkOf(d.y));
  }
  saveLayersDebounced();
  renderLayersUI();
  scheduleRender();
}

function performUndo(): void {
  cancelLiveCommit();
  const entry = editHistory.undo();
  if (!entry) {
    showToast('Nothing to undo');
    return;
  }
  applyHistoryEntry(entry, 'undo');
  updateClipboardUI();
  showToast(`Undid ${entry.label}`);
}

function performRedo(): void {
  cancelLiveCommit();
  const entry = editHistory.redo();
  if (!entry) {
    showToast('Nothing to redo');
    return;
  }
  applyHistoryEntry(entry, 'redo');
  updateClipboardUI();
  showToast(`Redid ${entry.label}`);
}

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

function canEditLivePoints(pts: readonly PointTuple[]): boolean {
  if (!canGuestWrite()) {
    notifyGuestBlocked('Sign in with Twitch to draw');
    return false;
  }
  const sb = activeStarterBounds();
  if (sb) {
    for (const [px, py] of pts) {
      if (!pointInBounds(px, py, sb)) {
        notifyGuestBlocked('Sign in with Twitch to draw outside the starter area');
        return false;
      }
    }
  }
  const blocker = findBlockingForPoints(pts);
  if (blocker) {
    notifyClaimBlocked(blocker.owner);
    return false;
  }
  return true;
}

function isInsideSelection(wx: bigint, wy: bigint): boolean {
  const sel = state.selection;
  if (!sel) return true;
  return selectionContains(sel, wx, wy);
}

function shouldUseCustomStrokePath(): boolean {
  return (
    activeLayerId !== 'live' ||
    state.ditherMode !== 'solid' ||
    state.symmetryMode !== 'off' ||
    state.selection !== null ||
    (state.brushOpacity < 1 && state.tool !== 'eraser') ||
    (state.pixelPerfect && state.brushSize === 1 && state.tool === 'pencil')
  );
}

function colorForToolAt(px: bigint, py: bigint, isEraser: boolean): RGB | null {
  if (isEraser) {
    return activeLayerId === 'live' ? { r: 255, g: 255, b: 255 } : null;
  }
  return ditherColorAt(px, py, state.ditherMode, state.rgb, state.secondaryRgb);
}

function applyBrushPointCustom(
  cx: bigint,
  cy: bigint,
  isEraser: boolean,
  layer: DraftLayerData | null
): boolean {
  const [ax, ay] = effectiveSymAxis();
  const baseDisk = brushDisk(cx, cy, state.brushSize);
  const targets: PointTuple[] = [];
  for (const [bx, by] of baseDisk) {
    for (const pt of expandSymmetryPoints(bx, by, state.symmetryMode, ax, ay)) {
      if (!isInsideSelection(pt[0], pt[1])) continue;
      targets.push(pt);
    }
  }
  if (targets.length === 0) return true;

  if (layer) {
    if (layer.locked) return false;
    for (const [px, py] of targets) {
      const k = `${px},${py}`;
      if (!strokeOriginalPixels.has(k)) {
        const orig = getLayerPixel(layer, px, py);
        strokeOriginalPixels.set(k, orig);
        if (!isEraser && state.brushOpacity < 1) {
          strokeBlendBasePixels.set(k, orig ?? readCompositeRGB(px, py));
        }
      }
      let next = colorForToolAt(px, py, isEraser);
      if (!isEraser && next === null) continue;
      if (!isEraser && next !== null && state.brushOpacity < 1) {
        const base = strokeBlendBasePixels.get(k) ?? readCompositeRGB(px, py);
        next = blendRGB(base, next, state.brushOpacity);
      }
      const before = getLayerPixel(layer, px, py);
      setLayerPixel(layer, px, py, next);
      markLayerChunkDirty(layer.id, chunkOf(px), chunkOf(py));
      editHistory.record(px, py, before, next);
    }
    return true;
  }

  if (!canEditLivePoints(targets)) return false;
  for (const [px, py] of targets) {
    const k = `${px},${py}`;
    if (!strokeOriginalPixels.has(k)) {
      strokeOriginalPixels.set(k, readPixelFromChunk(px, py));
    }
    let next = colorForToolAt(px, py, isEraser);
    if (next === null) continue;
    if (!isEraser && state.brushOpacity < 1) {
      const base = strokeOriginalPixels.get(k) ?? readPixelFromChunk(px, py);
      next = blendRGB(base, next, state.brushOpacity);
    }
    const before = readPixelFromChunk(px, py);
    setPixelInChunk(px, py, next.r, next.g, next.b);
    editHistory.record(px, py, before, next);
    customBatchPixels.set(k, { x: px, y: py, r: next.r, g: next.g, b: next.b });
  }
  return true;
}

function revertPixelPerfectCenter(cx: bigint, cy: bigint, layer: DraftLayerData | null): void {
  const [ax, ay] = effectiveSymAxis();
  for (const [px, py] of expandSymmetryPoints(cx, cy, state.symmetryMode, ax, ay)) {
    if (!isInsideSelection(px, py)) continue;
    const k = `${px},${py}`;
    if (!strokeOriginalPixels.has(k)) continue;
    const orig = strokeOriginalPixels.get(k) ?? null;
    if (layer) {
      const cur = getLayerPixel(layer, px, py);
      setLayerPixel(layer, px, py, orig);
      markLayerChunkDirty(layer.id, chunkOf(px), chunkOf(py));
      editHistory.record(px, py, cur, orig);
    } else if (orig) {
      const cur = readPixelFromChunk(px, py);
      setPixelInChunk(px, py, orig.r, orig.g, orig.b);
      editHistory.record(px, py, cur, orig);
      customBatchPixels.set(k, { x: px, y: py, r: orig.r, g: orig.g, b: orig.b });
    }
  }
}

function stampStrokeLocal(pts: readonly PointTuple[], size: number, color: RGB): boolean {
  const pixels = rasterizeStroke(pts, size);
  if (!canEditLivePoints(pixels)) return false;
  for (const [px, py] of pixels) {
    const before = readPixelFromChunk(px, py);
    editHistory.record(px, py, before, color);
    setPixelInChunk(px, py, color.r, color.g, color.b);
  }
  scheduleRender();
  return true;
}

function beginBrushStroke(wx: bigint, wy: bigint, color: RGB): void {
  flushPendingStroke(false);
  flushCustomBatch();
  strokeOriginalPixels.clear();
  strokeBlendBasePixels.clear();
  activePixelPerfectTrail = [];

  const layer = getActiveDraftLayer();
  if (layer && layer.locked) {
    showToast(`${layer.name} is locked`);
    return;
  }

  editHistory.begin(layer ? layer.id : 'live', state.tool === 'eraser' ? 'Eraser' : 'Brush');

  if (shouldUseCustomStrokePath()) {
    const isEraser = state.tool === 'eraser';
    if (!applyBrushPointCustom(wx, wy, isEraser, layer)) {
      editHistory.abort();
      return;
    }
    activePixelPerfectTrail.push([wx, wy]);
    if (layer) saveLayersDebounced();
    else scheduleCustomBatchFlush();
    scheduleRender();
    return;
  }

  if (!stampStrokeLocal([[wx, wy]], state.brushSize, color)) {
    editHistory.abort();
    return;
  }
  pendingStroke = { size: state.brushSize, r: color.r, g: color.g, b: color.b, pts: [[wx, wy]] };
  scheduleStrokeFlush();
}

function extendBrushStroke(x0: bigint, y0: bigint, x1: bigint, y1: bigint, color: RGB): void {
  if (x0 === x1 && y0 === y1) return;

  const layer = getActiveDraftLayer();
  if (layer && layer.locked) return;

  if (shouldUseCustomStrokePath()) {
    const isEraser = state.tool === 'eraser';
    const ppEnabled = state.pixelPerfect && state.brushSize === 1 && !isEraser;
    const linePts = rasterizeLine(x0, y0, x1, y1);
    for (let i = 1; i < linePts.length; i++) {
      const pt = linePts[i];
      if (ppEnabled && activePixelPerfectTrail.length >= 2) {
        const prev2 = activePixelPerfectTrail[activePixelPerfectTrail.length - 2];
        const prev1 = activePixelPerfectTrail[activePixelPerfectTrail.length - 1];
        if (isPixelPerfectCorner(prev2, prev1, pt)) {
          revertPixelPerfectCenter(prev1[0], prev1[1], layer);
          activePixelPerfectTrail.pop();
        }
      }
      if (!applyBrushPointCustom(pt[0], pt[1], isEraser, layer)) {
        break;
      }
      activePixelPerfectTrail.push(pt);
    }
    if (layer) {
      saveLayersDebounced();
    } else {
      scheduleCustomBatchFlush();
    }
    scheduleRender();
    return;
  }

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

function applyShadeSegment(x0: bigint, y0: bigint, x1: bigint, y1: bigint): void {
  const layer = getActiveDraftLayer();
  if (layer && layer.locked) return;
  const darken = state.shiftHeld ? !state.shadeDarken : state.shadeDarken;
  const mode = darken ? 'darken' : 'lighten';
  const [ax, ay] = effectiveSymAxis();
  const pts = rasterizeStroke([[x0, y0], [x1, y1]], state.brushSize);

  const liveCheck: PointTuple[] = [];
  const expanded: PointTuple[] = [];
  for (const [bx, by] of pts) {
    for (const pt of expandSymmetryPoints(bx, by, state.symmetryMode, ax, ay)) {
      if (!isInsideSelection(pt[0], pt[1])) continue;
      const k = `${pt[0]},${pt[1]}`;
      if (shadedThisStroke.has(k)) continue;
      shadedThisStroke.add(k);
      expanded.push(pt);
      if (!layer) liveCheck.push(pt);
    }
  }
  if (expanded.length === 0) return;
  if (!layer && !canEditLivePoints(liveCheck)) return;

  for (const [px, py] of expanded) {
    if (layer) {
      const existing = getLayerPixel(layer, px, py);
      const base = existing ?? readCompositeRGB(px, py);
      const next = shadeColor(base, mode, state.shadeHueShift);
      if (colorsEqual(base, next)) continue;
      setLayerPixel(layer, px, py, next);
      markLayerChunkDirty(layer.id, chunkOf(px), chunkOf(py));
      editHistory.record(px, py, existing, next);
    } else {
      const cur = readPixelFromChunk(px, py);
      const next = shadeColor(cur, mode, state.shadeHueShift);
      if (colorsEqual(cur, next)) continue;
      setPixelInChunk(px, py, next.r, next.g, next.b);
      editHistory.record(px, py, cur, next);
      customBatchPixels.set(`${px},${py}`, { x: px, y: py, r: next.r, g: next.g, b: next.b });
    }
  }
  if (layer) saveLayersDebounced();
  else scheduleCustomBatchFlush();
  scheduleRender();
}

function resolveFillBounds(
  wx: bigint,
  wy: bigint,
  ignoreSelection = false
): { bounds: WorldBounds; source: 'selection' | 'claim' | 'viewport' } {
  if (!ignoreSelection && state.selection) {
    const sx1 = state.selection.x + BigInt(state.selection.w - 1);
    const sy1 = state.selection.y + BigInt(state.selection.h - 1);
    if (wx >= state.selection.x && wx <= sx1 && wy >= state.selection.y && wy <= sy1) {
      return {
        bounds: { minX: state.selection.x, maxX: sx1, minY: state.selection.y, maxY: sy1 },
        source: 'selection',
      };
    }
  }
  const user = effectiveClaimUser();
  for (const cl of visibleClaims) {
    if (wx >= cl.minX && wx <= cl.maxX && wy >= cl.minY && wy <= cl.maxY) {
      const role = claimRoleForUser(cl, user);
      if (role === 'owner' || role === 'admin' || role === 'editor' || (cl.publicEdit && user)) {
        return {
          bounds: { minX: cl.minX, maxX: cl.maxX, minY: cl.minY, maxY: cl.maxY },
          source: 'claim',
        };
      }
    }
  }
  return {
    bounds: {
      minX: state.camX,
      maxX: state.camX + BigInt(state.viewW - 1),
      minY: state.camY,
      maxY: state.camY + BigInt(state.viewH - 1),
    },
    source: 'viewport',
  };
}

function performBucketFill(wx: bigint, wy: bigint): void {
  const layer = getActiveDraftLayer();
  if (layer && layer.locked) {
    showToast(`${layer.name} is locked`);
    return;
  }
  if (!layer && !canGuestWrite()) {
    notifyGuestBlocked('Sign in with Twitch to draw');
    return;
  }
  if (state.selection !== null && !isInsideSelection(wx, wy)) {
    showToast('Click inside the selection to fill (Esc clears selection)');
    return;
  }

  const [ax, ay] = effectiveSymAxis();
  const seeds = expandSymmetryPoints(wx, wy, state.symmetryMode, ax, ay);
  const allPoints: PointTuple[] = [];
  const seen = new Set<string>();

  for (const [sx, sy] of seeds) {
    if (state.selection !== null && !isInsideSelection(sx, sy)) continue;
    const { bounds, source } = resolveFillBounds(sx, sy);
    const maxPixels = source === 'selection' ? 65_536 : MAX_FLOOD_FILL_PIXELS;
    const target = layer ? getLayerPixel(layer, sx, sy) : readPixelFromChunk(sx, sy);
    if (state.ditherMode === 'solid' && colorsEqual(target, state.rgb)) {
      continue;
    }
    const res = floodFillBounded(
      sx,
      sy,
      bounds,
      (x, y) => (layer ? getLayerPixel(layer, x, y) : readPixelFromChunk(x, y)),
      (c) => colorsEqual(c, target),
      maxPixels
    );
    if (res.exceededLimit) {
      showToast(`Fill aborted: area exceeds ${maxPixels.toLocaleString()} px limit — close the outline or use a Selection`);
      return;
    }
    if (source === 'viewport' && res.touchedBounds) {
      showToast('Fill aborted: unbounded open area — close the outline or draw a Selection first');
      return;
    }
    for (const pt of res.points) {
      const k = `${pt[0]},${pt[1]}`;
      if (seen.has(k)) continue;
      seen.add(k);
      allPoints.push(pt);
    }
  }

  if (allPoints.length === 0) return;

  const ops: WorldPixel[] = [];
  for (const [px, py] of allPoints) {
    let col = ditherColorAt(px, py, state.ditherMode, state.rgb, state.secondaryRgb);
    if (!col) continue;
    if (state.brushOpacity < 1) {
      const base = layer ? (getLayerPixel(layer, px, py) ?? readCompositeRGB(px, py)) : readPixelFromChunk(px, py);
      col = blendRGB(base, col, state.brushOpacity);
    }
    ops.push({ x: px, y: py, r: col.r, g: col.g, b: col.b });
  }
  if (ops.length === 0) return;

  if (layer) {
    editHistory.begin(layer.id, 'Bucket Fill');
    for (const op of ops) {
      const before = getLayerPixel(layer, op.x, op.y);
      const after: RGB = { r: op.r, g: op.g, b: op.b };
      if (colorsEqual(before, after)) continue;
      setLayerPixel(layer, op.x, op.y, after);
      markLayerChunkDirty(layer.id, chunkOf(op.x), chunkOf(op.y));
      editHistory.record(op.x, op.y, before, after);
    }
    editHistory.commit();
    updateClipboardUI();
    saveLayersDebounced();
    renderLayersUI();
    scheduleRender();
    return;
  }

  paceBatchesToLive(ops, 'Bucket Fill', 'live', (sent, skipped) => {
    if (skipped > 0) {
      showToast(`Filled ${sent} px (${skipped} blocked/clipped)`);
    }
  });
}

function performMagicWand(wx: bigint, wy: bigint, additive: boolean): void {
  const layer = getActiveDraftLayer();
  const { bounds, source } = resolveFillBounds(wx, wy, true);
  const target = layer ? getLayerPixel(layer, wx, wy) : readPixelFromChunk(wx, wy);
  const res = floodFillBounded(
    wx,
    wy,
    bounds,
    (x, y) => (layer ? getLayerPixel(layer, x, y) : readPixelFromChunk(x, y)),
    (c) => colorsEqual(c, target),
    MAX_FLOOD_FILL_PIXELS
  );
  if (res.exceededLimit) {
    showToast(`Wand aborted: area exceeds ${MAX_FLOOD_FILL_PIXELS.toLocaleString()} px limit`);
    return;
  }
  if (source === 'viewport' && res.touchedBounds) {
    showToast('Wand aborted: unbounded open area — zoom out or select inside a claim');
    return;
  }
  const wandSel = selectionFromPoints(res.points);
  if (!wandSel) {
    showToast('Selection too large');
    return;
  }
  if (additive && state.selection) {
    const merged = unionSelections(state.selection, wandSel);
    if (!merged) {
      showToast('Combined selection too large');
      return;
    }
    state.selection = merged;
  } else {
    state.selection = wandSel;
  }
  updateClipboardUI();
  scheduleRender();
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

function hitTestSymmetryAxis(clientX: number, clientY: number, isTouch: boolean): SymAxisHit {
  if (state.symmetryMode === 'off' || state.spaceHeld || movingRefImage) return '';
  const rect = pixelCanvas.getBoundingClientRect();
  const scaleX = pixelCanvas.width / Math.max(1, rect.width);
  const scaleY = pixelCanvas.height / Math.max(1, rect.height);
  const cx = (clientX - rect.left) * scaleX;
  const cy = (clientY - rect.top) * scaleY;
  const z = currentZoom();
  const [ax, ay] = effectiveSymAxis();
  const sx = Number(ax - state.camX) * z + z / 2;
  const sy = Number(ay - state.camY) * z + z / 2;
  const tol = isTouch ? 18 : 10;

  const hitX = (state.symmetryMode === 'h' || state.symmetryMode === 'quad') && Math.abs(cx - sx) <= tol;
  const hitY = (state.symmetryMode === 'v' || state.symmetryMode === 'quad') && Math.abs(cy - sy) <= tol;
  if (hitX && hitY) return 'sym-xy';
  if (hitX) return 'sym-x';
  if (hitY) return 'sym-y';
  return '';
}

function captureCanvasPointer(pointerId: number): void {
  try {
    pixelCanvas.setPointerCapture(pointerId);
  } catch {
    // Ignore if unsupported or already captured
  }
}

pixelCanvas.addEventListener('contextmenu', (e) => e.preventDefault());

pixelCanvas.addEventListener('pointerdown', (e) => {
  rateLimitedUntilRelease = false;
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
        editHistory.commit();
        updateClipboardUI();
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

  const symHit = hitTestSymmetryAxis(e.clientX, e.clientY, e.pointerType === 'touch');
  if (symHit) {
    if (!state.symAxisPlaced) {
      const [ax, ay] = effectiveSymAxis();
      state.symmetryAxisX = ax;
      state.symmetryAxisY = ay;
    }
    state.activePointerId = e.pointerId;
    captureCanvasPointer(e.pointerId);
    state.dragging = true;
    state.dragMode = 'move-sym';
    symDragKind = symHit;
    state.symAxisPlaced = true;
    updateCanvasCursor();
    scheduleRender();
    return;
  }

  if (movingRefImage && refImage) {
    state.activePointerId = e.pointerId;
    captureCanvasPointer(e.pointerId);
    state.dragging = true;
    state.dragMode = 'move-ref';
    refDragStartWX = wx;
    refDragStartWY = wy;
    refOrigX = refImage.x;
    refOrigY = refImage.y;
    updateCanvasCursor();
    return;
  }

  if (e.altKey || state.tool === 'eyedropper') {
    const picked = readCompositeRGB(wx, wy);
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

  if (state.tool === 'fill') {
    performBucketFill(wx, wy);
    return;
  }

  if (state.tool === 'wand') {
    performMagicWand(wx, wy, e.shiftKey);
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
  } else if (state.tool === 'shade') {
    state.dragMode = 'draw';
    shadedThisStroke.clear();
    const layer = getActiveDraftLayer();
    if (layer && layer.locked) {
      showToast(`${layer.name} is locked`);
      return;
    }
    editHistory.begin(layer ? layer.id : 'live', 'Shade');
    applyShadeSegment(wx, wy, wx, wy);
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

  if (rateLimitedUntilRelease) {
    return;
  }

  if (!state.dragging || e.pointerId !== state.activePointerId) {
    const nextHoverSym = e.pointerType === 'touch' ? '' : hitTestSymmetryAxis(e.clientX, e.clientY, false);
    if (nextHoverSym !== hoverSymKind) {
      hoverSymKind = nextHoverSym;
      updateCanvasCursor();
      scheduleRender();
    }
    if (state.tool === 'pencil' || state.tool === 'eraser' || state.tool === 'shade' || state.tool === 'fill' || state.tool === 'paste') {
      scheduleRender();
    }
    return;
  }

  if (state.dragMode === 'move-sym') {
    if (symDragKind === 'sym-x' || symDragKind === 'sym-xy') {
      state.symmetryAxisX = wx;
    }
    if (symDragKind === 'sym-y' || symDragKind === 'sym-xy') {
      state.symmetryAxisY = wy;
    }
    scheduleRender();
    return;
  }

  if (state.dragMode === 'move-ref' && refImage) {
    refImage.x = clampWorld(refOrigX + (wx - refDragStartWX));
    refImage.y = clampWorld(refOrigY + (wy - refDragStartWY));
    scheduleRender();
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
    if (state.tool === 'shade') {
      applyShadeSegment(state.lastDrawWX, state.lastDrawWY, wx, wy);
      state.lastDrawWX = wx;
      state.lastDrawWY = wy;
      return;
    }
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
    rateLimitedUntilRelease = false;
    return;
  }
  try {
    pixelCanvas.releasePointerCapture(e.pointerId);
  } catch {
    // Ignore if already released
  }
  rateLimitedUntilRelease = false;
  const mode = state.dragMode;
  state.dragging = false;
  state.dragMode = '';
  state.activePointerId = null;

  if (mode === 'move-sym') {
    symDragKind = '';
    updateCanvasCursor();
    showToast(`Mirror axis set to (${state.symmetryAxisX}, ${state.symmetryAxisY})`);
    scheduleRender();
    return;
  }

  updateCanvasCursor();

  if (mode === 'move-ref') {
    scheduleRender();
    return;
  }

  if (mode === 'draw') {
    if (state.tool === 'shade') {
      shadedThisStroke.clear();
      flushCustomBatch();
      editHistory.commit();
      renderLayersUI();
      updateClipboardUI();
      return;
    }
    if (pendingTouchDraw && pendingTouchDraw.pointerId === e.pointerId) {
      const pending = pendingTouchDraw;
      pendingTouchDraw = null;
      if (!cancelled && !pending.committed && !ignoreTouchesUntilAllUp) {
        beginBrushStroke(pending.wx, pending.wy, pending.col);
      }
    }
    flushPendingStroke(false);
    flushCustomBatch();
    editHistory.commit();
    renderLayersUI();
    updateClipboardUI();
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
      const layer = getActiveDraftLayer();
      if (layer && layer.locked) {
        showToast(`${layer.name} is locked`);
        scheduleRender();
        return;
      }
      try {
        const basePts = rasterizeShape(toolId, state.dragStartWX, state.dragStartWY, ex, ey, state.brushSize);
        const useCustom =
          layer !== null ||
          state.ditherMode !== 'solid' ||
          state.symmetryMode !== 'off' ||
          state.selection !== null ||
          state.brushOpacity < 1;

        if (!useCustom) {
          if (!canEditLivePoints(basePts)) {
            scheduleRender();
            return;
          }
          editHistory.begin('live', state.tool);
          for (const [px, py] of basePts) {
            const before = readPixelFromChunk(px, py);
            editHistory.record(px, py, before, state.rgb);
            setPixelInChunk(px, py, state.rgb.r, state.rgb.g, state.rgb.b);
          }
          editHistory.commit();
          updateClipboardUI();
          if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(
              encodeShape(toolId, state.dragStartWX, state.dragStartWY, ex, ey, state.rgb.r, state.rgb.g, state.rgb.b, state.brushSize)
            );
          }
        } else {
          const [ax, ay] = effectiveSymAxis();
          const seen = new Set<string>();
          const ops: WorldPixel[] = [];
          const liveCheck: PointTuple[] = [];
          for (const [bx, by] of basePts) {
            for (const [px, py] of expandSymmetryPoints(bx, by, state.symmetryMode, ax, ay)) {
              if (!isInsideSelection(px, py)) continue;
              const k = `${px},${py}`;
              if (seen.has(k)) continue;
              seen.add(k);
              let col = ditherColorAt(px, py, state.ditherMode, state.rgb, state.secondaryRgb);
              if (!col) continue;
              if (state.brushOpacity < 1) {
                const base = layer ? (getLayerPixel(layer, px, py) ?? readCompositeRGB(px, py)) : readPixelFromChunk(px, py);
                col = blendRGB(base, col, state.brushOpacity);
              }
              ops.push({ x: px, y: py, r: col.r, g: col.g, b: col.b });
              if (!layer) liveCheck.push([px, py]);
            }
          }
          if (layer) {
            editHistory.begin(layer.id, state.tool);
            for (const op of ops) {
              const before = getLayerPixel(layer, op.x, op.y);
              const after: RGB = { r: op.r, g: op.g, b: op.b };
              setLayerPixel(layer, op.x, op.y, after);
              markLayerChunkDirty(layer.id, chunkOf(op.x), chunkOf(op.y));
              editHistory.record(op.x, op.y, before, after);
            }
            editHistory.commit();
            saveLayersDebounced();
            renderLayersUI();
            updateClipboardUI();
          } else if (canEditLivePoints(liveCheck)) {
            paceBatchesToLive(ops, state.tool, 'live');
          }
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
    if (sel.w === 1 && sel.h === 1 && state.hadSelectionBeforeDrag && !e.shiftKey) {
      state.selection = null;
      updateClipboardUI();
      showToast('Selection cleared');
    } else if (e.shiftKey && state.selection) {
      const merged = unionSelections(state.selection, sel);
      if (!merged) {
        showToast('Combined selection too large');
      } else {
        state.selection = merged;
        updateClipboardUI();
        showToast(`Selection expanded to ${merged.w}×${merged.h}`);
      }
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
  const activeDraft = getActiveDraftLayer();
  const canOutlineDraft = activeDraft !== null && layerPixelCount(activeDraft) > 0;

  setToolbarDisabled(btnUndo, !editHistory.canUndo());
  setToolbarDisabled(btnRedo, !editHistory.canRedo());
  setToolbarDisabled(btnOutline, !(inPaste || hasSel || canOutlineDraft));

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
    clipboardStatus.textContent = `Sel ${state.selection.w}×${state.selection.h} (masked · Esc clears)${clipInfo}`;
  } else if (clipboard) {
    clipboardStatus.textContent = `Clip ${clipboard.w}×${clipboard.h}`;
  } else {
    clipboardStatus.textContent = activeDraft ? `Layer: ${activeDraft.name}` : 'Live Canvas';
  }
}

function updateCanvasCursor(): void {
  let mode: string = state.tool;
  if (state.dragging && state.dragMode === 'pan') {
    mode = 'grabbing';
  } else if (state.spaceHeld || state.tool === 'pan') {
    mode = 'pan';
  } else if (symDragKind || hoverSymKind) {
    mode = symDragKind || hoverSymKind;
  } else if (movingRefImage) {
    mode = 'move-ref';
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
  const layer = getActiveDraftLayer();
  if (layer) {
    if (layer.locked) {
      showToast(`${layer.name} is locked`);
      return false;
    }
    editHistory.begin(layer.id, 'Erase Selection');
    for (let y = 0; y < sel.h; y++) {
      const wy = sel.y + BigInt(y);
      for (let x = 0; x < sel.w; x++) {
        const wx = sel.x + BigInt(x);
        const before = getLayerPixel(layer, wx, wy);
        if (!before) continue;
        setLayerPixel(layer, wx, wy, null);
        markLayerChunkDirty(layer.id, chunkOf(wx), chunkOf(wy));
        editHistory.record(wx, wy, before, null);
      }
    }
    editHistory.commit();
    state.selection = null;
    saveLayersDebounced();
    renderLayersUI();
    updateClipboardUI();
    scheduleRender();
    return true;
  }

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
  if (sel.w * sel.h <= 65_536) {
    editHistory.begin('live', 'Erase Selection');
    const white: RGB = { r: 255, g: 255, b: 255 };
    for (let y = 0; y < sel.h; y++) {
      const wy = sel.y + BigInt(y);
      for (let x = 0; x < sel.w; x++) {
        const wx = sel.x + BigInt(x);
        const before = readPixelFromChunk(wx, wy);
        editHistory.record(wx, wy, before, white);
      }
    }
    editHistory.commit();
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
  const layer = getActiveDraftLayer();
  if (!layer) {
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
  } else if (layer.locked) {
    showToast(`${layer.name} is locked`);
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
  const [ox, oy] = stampTopLeft(wx, wy, clipboard.w, clipboard.h);
  const layer = getActiveDraftLayer();
  if (layer) {
    if (layer.locked) {
      showToast(`${layer.name} is locked`);
      return;
    }
    editHistory.begin(layer.id, 'Stamp');
    let stamped = 0;
    for (let y = 0; y < clipboard.h; y++) {
      const py = oy + BigInt(y);
      for (let x = 0; x < clipboard.w; x++) {
        const off = (y * clipboard.w + x) * 4;
        const r = clipboard.rgba[off];
        const g = clipboard.rgba[off + 1];
        const b = clipboard.rgba[off + 2];
        if (clipboard.rgba[off + 3] === 0) continue;
        if (state.transparentWhite && r === 255 && g === 255 && b === 255) continue;
        const px = ox + BigInt(x);
        const before = getLayerPixel(layer, px, py);
        const after: RGB = { r, g, b };
        setLayerPixel(layer, px, py, after);
        markLayerChunkDirty(layer.id, chunkOf(px), chunkOf(py));
        editHistory.record(px, py, before, after);
        stamped++;
      }
    }
    editHistory.commit();
    saveLayersDebounced();
    renderLayersUI();
    updateClipboardUI();
    scheduleRender();
    showToast(stamped > 0 ? `Stamped ${clipboard.w}×${clipboard.h} on ${layer.name}` : 'Nothing to stamp');
    return;
  }

  if (!canGuestWrite()) {
    showToast('Sign in with Twitch to draw');
    return;
  }
  if (viewportSendTimer !== null) {
    sendViewportNow();
  }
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

  editHistory.begin('live', 'Stamp');
  for (const batch of res.batches) {
    for (const p of batch.pixels) {
      const px = batch.baseX + BigInt(p.dx);
      const py = batch.baseY + BigInt(p.dy);
      editHistory.record(px, py, readPixelFromChunk(px, py), { r: p.r, g: p.g, b: p.b });
    }
    applyPixelBatchLocal(batch.baseX, batch.baseY, batch.pixels);
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(encodePixelBatch(batch.baseX, batch.baseY, batch.pixels));
    }
  }
  editHistory.commit();
  updateClipboardUI();
  scheduleRender();
  if (res.clippedPixels > 0) {
    showToast(`Stamped ${clipboard.w}×${clipboard.h} (${res.clippedPixels} px clipped)`);
  } else {
    showToast(`Stamped ${clipboard.w}×${clipboard.h}`);
  }
}

function outlineActiveSelection(): void {
  const sel = state.selection;
  if (!sel) return;
  if (sel.w > MAX_CLIPBOARD_DIM || sel.h > MAX_CLIPBOARD_DIM) {
    showToast(`Selection too large to outline (max ${MAX_CLIPBOARD_DIM}×${MAX_CLIPBOARD_DIM})`);
    return;
  }

  const layer = getActiveDraftLayer();
  const filled: PointTuple[] = [];
  if (layer) {
    if (layer.locked) {
      showToast(`${layer.name} is locked`);
      return;
    }
    for (let y = 0; y < sel.h; y++) {
      const wy = sel.y + BigInt(y);
      for (let x = 0; x < sel.w; x++) {
        const wx = sel.x + BigInt(x);
        if (getLayerPixel(layer, wx, wy)) {
          filled.push([wx, wy]);
        }
      }
    }
    if (filled.length === 0) {
      showToast('No pixels inside selection to outline');
      return;
    }
    const outlinePts = computeOutlinePoints(filled);
    if (outlinePts.length === 0) return;
    editHistory.begin(layer.id, 'Outline 1px');
    for (const [ox, oy] of outlinePts) {
      const before = getLayerPixel(layer, ox, oy);
      setLayerPixel(layer, ox, oy, state.rgb);
      markLayerChunkDirty(layer.id, chunkOf(ox), chunkOf(oy));
      editHistory.record(ox, oy, before, state.rgb);
    }
    editHistory.commit();
    saveLayersDebounced();
    renderLayersUI();
    updateClipboardUI();
    scheduleRender();
    showToast(`Added ${outlinePts.length}px outline to ${layer.name}`);
    return;
  }

  for (let y = 0; y < sel.h; y++) {
    const wy = sel.y + BigInt(y);
    for (let x = 0; x < sel.w; x++) {
      const wx = sel.x + BigInt(x);
      const p = readPixelFromChunk(wx, wy);
      if (p.r === 255 && p.g === 255 && p.b === 255) continue;
      filled.push([wx, wy]);
    }
  }
  if (filled.length === 0) {
    showToast('No non-white pixels inside selection to outline');
    return;
  }
  const outlinePts = computeOutlinePoints(filled);
  if (outlinePts.length === 0) return;
  const ops: WorldPixel[] = outlinePts.map(([ox, oy]) => ({
    x: ox,
    y: oy,
    r: state.rgb.r,
    g: state.rgb.g,
    b: state.rgb.b,
  }));
  paceBatchesToLive(ops, 'Outline 1px', 'live', (sent, skipped) => {
    if (sent > 0 || skipped > 0) {
      showToast(
        skipped > 0
          ? `Added ${sent}px outline (${skipped} blocked/clipped)`
          : `Added ${sent}px outline`
      );
    }
  });
}

function outlineActiveDraftLayer(): void {
  const layer = getActiveDraftLayer();
  if (!layer) {
    showToast('Select a canvas area, draft layer, or Paste stamp first');
    return;
  }
  if (layer.locked) {
    showToast(`${layer.name} is locked`);
    return;
  }
  const pixels = layerAllPixels(layer);
  if (pixels.length === 0) {
    showToast(`${layer.name} is empty`);
    return;
  }
  const outlinePts = computeOutlinePoints(pixels.map((p) => [p.x, p.y] as const));
  if (outlinePts.length === 0) return;

  editHistory.begin(layer.id, 'Outline 1px');
  for (const [ox, oy] of outlinePts) {
    const before = getLayerPixel(layer, ox, oy);
    setLayerPixel(layer, ox, oy, state.rgb);
    markLayerChunkDirty(layer.id, chunkOf(ox), chunkOf(oy));
    editHistory.record(ox, oy, before, state.rgb);
  }
  editHistory.commit();
  saveLayersDebounced();
  renderLayersUI();
  updateClipboardUI();
  scheduleRender();
  showToast(`Added ${outlinePts.length}px outline to ${layer.name}`);
}

onToolbarAction(btnUndo, () => performUndo());
onToolbarAction(btnRedo, () => performRedo());
onToolbarAction(btnOutline, () => {
  if (state.tool === 'paste' && clipboard) {
    clipboard = outlineClipboardBuffer(clipboard, state.rgb, state.transparentWhite);
    rebuildClipboardPreview();
    updateClipboardUI();
    scheduleRender();
    showToast(`Outlined stamp (${clipboard.w}×${clipboard.h})`);
    return;
  }
  if (state.selection) {
    outlineActiveSelection();
    return;
  }
  outlineActiveDraftLayer();
});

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
    const active = state.activeColorSlot === 'primary' ? state.rgb : state.secondaryRgb;
    colorHex.value = rgbToHex(active.r, active.g, active.b);
  }
});
brushOpacityInput.addEventListener('input', () => {
  const pct = Math.max(5, Math.min(100, Number.parseInt(brushOpacityInput.value, 10) || 100));
  state.brushOpacity = pct / 100;
  syncColorControlsUI();
});

btnSlotPrimary.addEventListener('click', () => setActiveColorSlot('primary'));
btnSlotSecondary.addEventListener('click', () => setActiveColorSlot('secondary'));
btnSwapColors.addEventListener('click', () => swapPrimarySecondaryColors());

palettePresetSelect.addEventListener('change', () => {
  applyPalettePreset(palettePresetSelect.value);
});
btnPaletteImport.addEventListener('click', () => {
  paletteImportBox.hidden = !paletteImportBox.hidden;
  if (!paletteImportBox.hidden) {
    paletteImportText.focus();
  }
});
btnPaletteImportApply.addEventListener('click', () => {
  const parsed = parsePaletteText(paletteImportText.value);
  if (parsed.length === 0) {
    showToast('No #rrggbb hex or .gpl RGB colors found');
    return;
  }
  state.customPalette = parsed;
  let customOpt = palettePresetSelect.querySelector<HTMLOptionElement>('option[value="custom"]');
  if (!customOpt) {
    customOpt = document.createElement('option');
    customOpt.value = 'custom';
    palettePresetSelect.appendChild(customOpt);
  }
  customOpt.textContent = `Custom (${parsed.length})`;
  palettePresetSelect.value = 'custom';
  applyPalettePreset('custom');
  paletteImportBox.hidden = true;
  showToast(`Loaded ${parsed.length} palette colors`);
});

for (const btn of document.querySelectorAll<HTMLButtonElement>('[data-dither]')) {
  btn.addEventListener('click', () => {
    const mode = btn.dataset.dither as DitherMode | undefined;
    if (!mode) return;
    state.ditherMode = mode;
    for (const b of document.querySelectorAll<HTMLButtonElement>('[data-dither]')) {
      const on = b.dataset.dither === mode;
      b.classList.toggle('is-active', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    showToast(`Pattern: ${btn.textContent?.trim() || mode}`);
    scheduleRender();
  });
}

for (const btn of document.querySelectorAll<HTMLButtonElement>('[data-sym]')) {
  btn.addEventListener('click', () => {
    const sym = btn.dataset.sym as SymmetryMode | undefined;
    if (!sym) return;
    if (sym !== 'off') {
      const next = ensureSymmetryAxisInView(
        { axisX: state.symmetryAxisX, axisY: state.symmetryAxisY, placed: state.symAxisPlaced },
        sym,
        currentViewportBounds(),
        state.selection
      );
      state.symmetryAxisX = next.axisX;
      state.symmetryAxisY = next.axisY;
      state.symAxisPlaced = next.placed;
    }
    state.symmetryMode = sym;
    for (const b of document.querySelectorAll<HTMLButtonElement>('[data-sym]')) {
      const on = b.dataset.sym === sym;
      b.classList.toggle('is-active', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    showToast(
      sym === 'off' ? 'Symmetry: Off' : `Symmetry: ${btn.textContent?.trim()} (drag pink line to move)`
    );
    scheduleRender();
  });
}

btnSymCenter.addEventListener('click', () => centerSymmetryAxis());

optPixelPerfect.addEventListener('change', () => {
  state.pixelPerfect = optPixelPerfect.checked;
  showToast(state.pixelPerfect ? 'Pixel-perfect 1px strokes: On' : 'Pixel-perfect: Off');
});

optShadeDarken.addEventListener('change', () => {
  state.shadeDarken = optShadeDarken.checked;
  if (state.tool !== 'shade') {
    selectTool('shade');
  }
  showToast(state.shadeDarken ? 'Shade brush: Darken' : 'Shade brush: Lighten');
});
optShadeHueShift.addEventListener('change', () => {
  state.shadeHueShift = optShadeHueShift.checked;
});

optTileGrid.addEventListener('change', () => {
  state.tileGridSize = Number(optTileGrid.value) || 0;
  scheduleRender();
});

optMinimap.addEventListener('change', () => {
  state.minimapVisible = optMinimap.checked;
  minimapPanel.hidden = !state.minimapVisible;
  if (state.minimapVisible) {
    clampMinimapToViewport();
    scheduleRender();
  }
});

// --- Client-Side Layers & Reference Trace UI ---
function setActiveLayer(id: 'live' | string): void {
  if (id !== 'live' && !draftLayers.some((l) => l.id === id)) {
    activeLayerId = 'live';
  } else {
    activeLayerId = id;
  }
  const activeDraft = getActiveDraftLayer();
  if (activeDraft) {
    canvasLayerBadge.textContent = activeDraft.name.slice(0, 8);
    btnCanvasLayers.classList.add('is-draft');
    layerModeHint.textContent = `Sketching locally on "${activeDraft.name}" (stored on this device until committed).`;
  } else {
    canvasLayerBadge.textContent = 'Live';
    btnCanvasLayers.classList.remove('is-draft');
    layerModeHint.textContent = 'Drawing directly on the shared live canvas.';
  }
  renderLayersUI();
  updateClipboardUI();
}

function renderLayersUI(): void {
  layersListEl.textContent = '';

  const activeDraft = getActiveDraftLayer();
  const hasVisibleDraftPixels = draftLayers.some((l) => l.visible && layerPixelCount(l) > 0);
  btnLayerCommit.disabled = !activeDraft || layerPixelCount(activeDraft) === 0;
  btnLayerCommitAll.disabled = !hasVisibleDraftPixels;
  btnLayerOutline.disabled = !activeDraft || layerPixelCount(activeDraft) === 0;

  // Render draft layers top-to-bottom (reversed array index for visual stack order).
  for (let i = draftLayers.length - 1; i >= 0; i--) {
    const layer = draftLayers[i];
    const isActive = activeLayerId === layer.id;
    const count = layerPixelCount(layer);

    const li = document.createElement('li');
    li.className = `layer-row${isActive ? ' is-active' : ''}`;

    const top = document.createElement('div');
    top.className = 'layer-row-top';

    const selBtn = document.createElement('button');
    selBtn.type = 'button';
    selBtn.className = 'layer-select-btn';
    const nameSpan = document.createElement('span');
    nameSpan.className = 'layer-name';
    nameSpan.textContent = layer.name;
    const metaSpan = document.createElement('span');
    metaSpan.className = 'layer-meta mono-readout';
    metaSpan.textContent = `${count} px`;
    selBtn.append(nameSpan, metaSpan);
    selBtn.addEventListener('click', () => setActiveLayer(layer.id));

    const visBtn = document.createElement('button');
    visBtn.type = 'button';
    visBtn.className = 'ghost-btn mini-btn';
    visBtn.textContent = layer.visible ? 'Hide' : 'Show';
    visBtn.setAttribute('aria-pressed', layer.visible ? 'true' : 'false');
    visBtn.addEventListener('click', () => {
      layer.visible = !layer.visible;
      saveLayersDebounced();
      renderLayersUI();
      scheduleRender();
    });

    const lockBtn = document.createElement('button');
    lockBtn.type = 'button';
    lockBtn.className = 'ghost-btn mini-btn';
    lockBtn.textContent = layer.locked ? 'Unlock' : 'Lock';
    lockBtn.setAttribute('aria-pressed', layer.locked ? 'true' : 'false');
    lockBtn.addEventListener('click', () => {
      layer.locked = !layer.locked;
      saveLayersDebounced();
      renderLayersUI();
    });

    top.append(selBtn, visBtn, lockBtn);

    const controls = document.createElement('div');
    controls.className = 'layer-row-controls';

    const opLabel = document.createElement('label');
    opLabel.className = 'popover-sublabel';
    opLabel.textContent = `${Math.round(layer.opacity * 100)}%`;

    const opSlider = document.createElement('input');
    opSlider.type = 'range';
    opSlider.className = 'studio-slider';
    opSlider.min = '0';
    opSlider.max = '100';
    opSlider.step = '5';
    opSlider.value = String(Math.round(layer.opacity * 100));
    opSlider.setAttribute('aria-label', `${layer.name} opacity`);
    syncRangeSlider(opSlider);
    opSlider.addEventListener('input', () => {
      syncRangeSlider(opSlider);
      layer.opacity = Number(opSlider.value) / 100;
      opLabel.textContent = `${opSlider.value}%`;
      scheduleRender();
    });
    opSlider.addEventListener('change', () => saveLayersDebounced());

    const upBtn = document.createElement('button');
    upBtn.type = 'button';
    upBtn.className = 'ghost-btn mini-btn';
    upBtn.textContent = '↑';
    upBtn.title = 'Move layer up';
    upBtn.disabled = i === draftLayers.length - 1;
    upBtn.addEventListener('click', () => {
      [draftLayers[i], draftLayers[i + 1]] = [draftLayers[i + 1], draftLayers[i]];
      saveLayersDebounced();
      renderLayersUI();
      scheduleRender();
    });

    const downBtn = document.createElement('button');
    downBtn.type = 'button';
    downBtn.className = 'ghost-btn mini-btn';
    downBtn.textContent = '↓';
    downBtn.title = 'Move layer down';
    downBtn.disabled = i === 0;
    downBtn.addEventListener('click', () => {
      [draftLayers[i], draftLayers[i - 1]] = [draftLayers[i - 1], draftLayers[i]];
      saveLayersDebounced();
      renderLayersUI();
      scheduleRender();
    });

    const mergeBtn = document.createElement('button');
    mergeBtn.type = 'button';
    mergeBtn.className = 'ghost-btn mini-btn';
    mergeBtn.textContent = 'Merge ↓';
    mergeBtn.title = i === 0 ? 'Merge down into Live Shared Canvas' : `Merge down into ${draftLayers[i - 1].name}`;
    mergeBtn.disabled = count === 0;
    mergeBtn.addEventListener('click', () => {
      if (i === 0) {
        commitDraftLayerToLive(layer, true);
        return;
      }
      const lower = draftLayers[i - 1];
      if (!lower || lower.locked) {
        showToast('Lower layer is locked');
        return;
      }
      mergeLayerDown(layer, lower);
      invalidateLayerCache(lower.id);
      invalidateLayerCache(layer.id);
      editHistory.purgeLayer(layer.id);
      draftLayers.splice(i, 1);
      setActiveLayer(lower.id);
      saveLayersDebounced();
      scheduleRender();
      showToast(`Merged into ${lower.name}`);
    });

    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className = 'ghost-btn mini-btn';
    clearBtn.textContent = 'Clear';
    clearBtn.disabled = count === 0 || layer.locked;
    clearBtn.addEventListener('click', () => {
      const removed = clearLayer(layer);
      if (removed.length > 0) {
        editHistory.push({
          target: layer.id,
          label: `Clear ${layer.name}`,
          diffs: removed.map((r) => ({ x: r.x, y: r.y, before: r.before, after: null })),
        });
      }
      invalidateLayerCache(layer.id);
      saveLayersDebounced();
      renderLayersUI();
      updateClipboardUI();
      scheduleRender();
    });

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'danger-btn mini-btn';
    delBtn.textContent = '×';
    delBtn.title = 'Delete layer';
    delBtn.addEventListener('click', () => {
      draftLayers.splice(i, 1);
      invalidateLayerCache(layer.id);
      editHistory.purgeLayer(layer.id);
      if (activeLayerId === layer.id) {
        setActiveLayer(draftLayers.length > 0 ? draftLayers[draftLayers.length - 1].id : 'live');
      } else {
        renderLayersUI();
      }
      saveLayersDebounced();
      scheduleRender();
    });

    controls.append(opSlider, opLabel, upBtn, downBtn, mergeBtn, clearBtn, delBtn);
    li.append(top, controls);
    layersListEl.appendChild(li);
  }

  // Pinned shared Live Canvas row at bottom
  const liveLi = document.createElement('li');
  liveLi.className = `layer-row${activeLayerId === 'live' ? ' is-active' : ''}`;
  const liveTop = document.createElement('div');
  liveTop.className = 'layer-row-top';
  const liveBtn = document.createElement('button');
  liveBtn.type = 'button';
  liveBtn.className = 'layer-select-btn';
  const liveName = document.createElement('span');
  liveName.className = 'layer-name';
  liveName.textContent = 'Live Shared Canvas';
  const liveMeta = document.createElement('span');
  liveMeta.className = 'layer-meta';
  liveMeta.textContent = 'Multiplayer';
  liveBtn.append(liveName, liveMeta);
  liveBtn.addEventListener('click', () => setActiveLayer('live'));
  liveTop.appendChild(liveBtn);
  liveLi.appendChild(liveTop);
  layersListEl.appendChild(liveLi);
}

btnLayerAdd.addEventListener('click', () => {
  const id = `layer-${Date.now()}-${layerSeq}`;
  const name = `Layer ${layerSeq++}`;
  draftLayers.push(createDraftLayer(id, name));
  setActiveLayer(id);
  saveLayersDebounced();
  scheduleRender();
});

function commitDraftLayerToLive(layer: DraftLayerData, removeAfterMerge: boolean): void {
  const pixels =
    layer.opacity >= 0.999
      ? layerAllPixels(layer)
      : compositeVisibleLayers([{ ...layer, visible: true }], readPixelFromChunk);
  if (pixels.length === 0) {
    showToast(`${layer.name} is empty`);
    return;
  }
  const label = removeAfterMerge ? `Merge ${layer.name} to Live` : `Commit ${layer.name}`;
  paceBatchesToLive(pixels, label, 'live', (sent, skipped) => {
    if (removeAfterMerge) {
      const idx = draftLayers.indexOf(layer);
      if (idx >= 0) draftLayers.splice(idx, 1);
      invalidateLayerCache(layer.id);
      editHistory.purgeLayer(layer.id);
      saveLayersDebounced();
      setActiveLayer(draftLayers.length > 0 ? draftLayers[draftLayers.length - 1].id : 'live');
      scheduleRender();
      showToast(
        skipped > 0
          ? `Merged ${sent} px to Live Canvas (${skipped} blocked/clipped)`
          : `Merged ${sent} px into Live Canvas`
      );
      return;
    }
    layer.visible = false;
    saveLayersDebounced();
    setActiveLayer('live');
    scheduleRender();
    showToast(
      skipped > 0
        ? `Committed ${sent} px (${skipped} blocked/clipped) · ${layer.name} hidden`
        : `Committed ${sent} px to live canvas · ${layer.name} hidden`
    );
  });
}

btnLayerCommit.addEventListener('click', () => {
  const layer = getActiveDraftLayer();
  if (!layer) return;
  commitDraftLayerToLive(layer, false);
});

btnLayerCommitAll.addEventListener('click', () => {
  const visible = draftLayers.filter((l) => l.visible && layerPixelCount(l) > 0);
  if (visible.length === 0) return;
  const pixels = compositeVisibleLayers(draftLayers, readPixelFromChunk);
  if (pixels.length === 0) return;
  paceBatchesToLive(pixels, 'Commit Visible Layers', 'live', (sent, skipped) => {
    for (const l of visible) l.visible = false;
    saveLayersDebounced();
    setActiveLayer('live');
    scheduleRender();
    showToast(
      skipped > 0
        ? `Committed ${sent} px (${skipped} blocked/clipped) · layers hidden`
        : `Committed ${sent} px from visible layers`
    );
  });
});

btnLayerOutline.addEventListener('click', () => outlineActiveDraftLayer());
btnLayerCommitCancel.addEventListener('click', () => cancelLiveCommit());

// --- Reference Trace Image ---
function syncRefUI(): void {
  if (!refImage) {
    refControlsEl.hidden = true;
    movingRefImage = false;
    btnRefMove.setAttribute('aria-pressed', 'false');
    updateCanvasCursor();
    return;
  }
  refControlsEl.hidden = false;
  refOpacityInput.value = String(Math.round(refImage.opacity * 100));
  refOpacityVal.textContent = `${refOpacityInput.value}%`;
  syncRangeSlider(refOpacityInput);
  btnRefMove.setAttribute('aria-pressed', movingRefImage ? 'true' : 'false');
  btnRefVis.textContent = refImage.visible ? 'Hide' : 'Show';
}

btnRefLoad.addEventListener('click', () => refImageInput.click());
refImageInput.addEventListener('change', () => {
  const file = refImageInput.files?.[0];
  refImageInput.value = '';
  if (!file) return;
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.onload = () => {
    URL.revokeObjectURL(url);
    const w = Math.max(1, img.naturalWidth);
    const h = Math.max(1, img.naturalHeight);
    refImage = {
      img,
      x: state.camX + BigInt(Math.max(0, Math.floor((state.viewW - Math.min(state.viewW, w)) / 2))),
      y: state.camY + BigInt(Math.max(0, Math.floor((state.viewH - Math.min(state.viewH, h)) / 2))),
      w,
      h,
      opacity: 0.35,
      visible: true,
    };
    syncRefUI();
    scheduleRender();
    showToast(`Loaded reference image (${w}×${h})`);
  };
  img.onerror = () => {
    URL.revokeObjectURL(url);
    showToast('Failed to load image file');
  };
  img.src = url;
});

refOpacityInput.addEventListener('input', () => {
  syncRangeSlider(refOpacityInput);
  refOpacityVal.textContent = `${refOpacityInput.value}%`;
  if (refImage) {
    refImage.opacity = Number(refOpacityInput.value) / 100;
    scheduleRender();
  }
});

btnRefMove.addEventListener('click', () => {
  if (!refImage) return;
  movingRefImage = !movingRefImage;
  syncRefUI();
  updateCanvasCursor();
  if (movingRefImage) closePopover(canvasLayersPopover);
  showToast(movingRefImage ? 'Drag canvas to move reference image' : 'Stopped moving reference image');
});

btnRefFitView.addEventListener('click', () => {
  if (!refImage) return;
  const scale = Math.min(state.viewW / Math.max(1, refImage.img.naturalWidth), state.viewH / Math.max(1, refImage.img.naturalHeight));
  refImage.w = Math.max(1, Math.round(refImage.img.naturalWidth * scale));
  refImage.h = Math.max(1, Math.round(refImage.img.naturalHeight * scale));
  refImage.x = state.camX + BigInt(Math.floor((state.viewW - refImage.w) / 2));
  refImage.y = state.camY + BigInt(Math.floor((state.viewH - refImage.h) / 2));
  scheduleRender();
});

btnRefFitClaim.addEventListener('click', () => {
  if (!refImage) return;
  if (!ownedClaim) {
    showToast('No personal claim found — create a claim first');
    return;
  }
  const scale = Math.min(ownedClaim.width / Math.max(1, refImage.img.naturalWidth), ownedClaim.height / Math.max(1, refImage.img.naturalHeight));
  refImage.w = Math.max(1, Math.round(refImage.img.naturalWidth * scale));
  refImage.h = Math.max(1, Math.round(refImage.img.naturalHeight * scale));
  refImage.x = ownedClaim.minX + BigInt(Math.floor((ownedClaim.width - refImage.w) / 2));
  refImage.y = ownedClaim.minY + BigInt(Math.floor((ownedClaim.height - refImage.h) / 2));
  scheduleRender();
});

btnRefSmaller.addEventListener('click', () => {
  if (!refImage) return;
  refImage.w = Math.max(2, Math.round(refImage.w * 0.5));
  refImage.h = Math.max(2, Math.round(refImage.h * 0.5));
  scheduleRender();
});

btnRefLarger.addEventListener('click', () => {
  if (!refImage) return;
  refImage.w = Math.min(4096, refImage.w * 2);
  refImage.h = Math.min(4096, refImage.h * 2);
  scheduleRender();
});

btnRefVis.addEventListener('click', () => {
  if (!refImage) return;
  refImage.visible = !refImage.visible;
  syncRefUI();
  scheduleRender();
});

btnRefRemove.addEventListener('click', () => {
  refImage = null;
  syncRefUI();
  scheduleRender();
});

// --- Draggable 1x Minimap Preview (per drag guide) ---
let minimapDockIdx = 0;

function moveMinimapTo(left: number, top: number): void {
  const maxLeft = Math.max(0, window.innerWidth - minimapPanel.offsetWidth);
  const maxTop = Math.max(0, window.innerHeight - minimapPanel.offsetHeight);
  minimapPanel.style.right = 'auto';
  minimapPanel.style.bottom = 'auto';
  minimapPanel.style.left = `${Math.max(0, Math.min(left, maxLeft))}px`;
  minimapPanel.style.top = `${Math.max(0, Math.min(top, maxTop))}px`;
}

function clampMinimapToViewport(): void {
  if (minimapPanel.hidden || !minimapPanel.style.left) return;
  const r = minimapPanel.getBoundingClientRect();
  moveMinimapTo(r.left, r.top);
}

function initDraggableMinimap(): void {
  let offsetX = 0;
  let offsetY = 0;
  let startX = 0;
  let startY = 0;
  let moved = false;

  minimapDragHandle.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const rect = minimapPanel.getBoundingClientRect();
    offsetX = e.clientX - rect.left;
    offsetY = e.clientY - rect.top;
    startX = e.clientX;
    startY = e.clientY;
    moved = false;
    minimapDragHandle.setPointerCapture(e.pointerId);
  });

  minimapDragHandle.addEventListener('pointermove', (e) => {
    if (!minimapDragHandle.hasPointerCapture(e.pointerId)) return;
    if (!moved && Math.hypot(e.clientX - startX, e.clientY - startY) < 4) return;
    moved = true;
    minimapDragHandle.classList.add('dragging');
    moveMinimapTo(e.clientX - offsetX, e.clientY - offsetY);
  });

  minimapDragHandle.addEventListener('lostpointercapture', () => {
    minimapDragHandle.classList.remove('dragging');
  });

  minimapDragHandle.addEventListener('keydown', (e) => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
    e.preventDefault();
    const r = minimapPanel.getBoundingClientRect();
    const step = 16;
    if (e.key === 'ArrowLeft') {
      moveMinimapTo(r.left - step, r.top);
      a11yStatus.textContent = '1x preview moved left';
    } else if (e.key === 'ArrowRight') {
      moveMinimapTo(r.left + step, r.top);
      a11yStatus.textContent = '1x preview moved right';
    } else if (e.key === 'ArrowUp') {
      moveMinimapTo(r.left, r.top - step);
      a11yStatus.textContent = '1x preview moved up';
    } else if (e.key === 'ArrowDown') {
      moveMinimapTo(r.left, r.top + step);
      a11yStatus.textContent = '1x preview moved down';
    }
  });

  btnMinimapDock.addEventListener('click', () => {
    const pad = 16;
    const w = minimapPanel.offsetWidth || 180;
    const h = minimapPanel.offsetHeight || 150;
    const corners = [
      { left: window.innerWidth - w - pad, top: window.innerHeight - h - pad, label: 'bottom right' },
      { left: pad, top: window.innerHeight - h - pad, label: 'bottom left' },
      { left: pad, top: pad + 56, label: 'top left' },
      { left: window.innerWidth - w - pad, top: pad + 56, label: 'top right' },
    ];
    minimapDockIdx = (minimapDockIdx + 1) % corners.length;
    const target = corners[minimapDockIdx];
    moveMinimapTo(target.left, target.top);
    a11yStatus.textContent = `1x preview moved ${target.label}`;
  });

  btnMinimapClose.addEventListener('click', () => {
    state.minimapVisible = false;
    optMinimap.checked = false;
    minimapPanel.hidden = true;
  });

  window.addEventListener('resize', clampMinimapToViewport);
}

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
    if (lower === 'z' && !selectedText) {
      e.preventDefault();
      if (e.shiftKey) performRedo();
      else performUndo();
    } else if (lower === 'y' && !selectedText) {
      e.preventDefault();
      performRedo();
    } else if (lower === 'c' && state.selection && !selectedText) {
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
    if (movingRefImage) {
      movingRefImage = false;
      syncRefUI();
      updateCanvasCursor();
      showToast('Stopped moving reference image');
      return;
    }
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
    case 'p': selectTool('pencil'); break;
    case 'b': selectTool('fill'); break;
    case 'd': selectTool('shade'); break;
    case 'e': selectTool('eraser'); break;
    case 'l': selectTool('line'); break;
    case 'r': selectTool('rect'); break;
    case 'c': selectTool('circle'); break;
    case 'i': selectTool('eyedropper'); break;
    case 'h': selectTool('pan'); break;
    case 's':
    case 'm':
      selectTool('select');
      break;
    case 'w':
      selectTool('wand');
      break;
    case 'x':
      swapPrimarySecondaryColors();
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
  rateLimitedUntilRelease = false;
  symDragKind = '';
  hoverSymKind = '';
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
  initDraggableMinimap();
  initCopyCommandHandler();
  initToolbarRovingFallback(clipboardToolbar);
  buildPalette();
  renderLayersUI();
  void loadLayersFromIDB();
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
