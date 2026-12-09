package hub

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"math"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode"

	"github.com/coder/websocket"

	"github.com/mrpoundsign/pixelparty/internal/auth"
	"github.com/mrpoundsign/pixelparty/internal/claims"
	"github.com/mrpoundsign/pixelparty/internal/coord"
	"github.com/mrpoundsign/pixelparty/internal/protocol"
	"github.com/mrpoundsign/pixelparty/internal/raster"
	"github.com/mrpoundsign/pixelparty/internal/ratelimit"
	"github.com/mrpoundsign/pixelparty/internal/store"
	"github.com/mrpoundsign/pixelparty/internal/world"
)

const (
	sendQueueSize       = 128
	maxReadBytes        = 64 * 1024
	writeTimeout        = 10 * time.Second
	pingInterval        = 45 * time.Second
	viewportEditMargin  = int64(256)
	chatHistoryLimit    = 50
	maxSentChunkTracked = 512
	rateResyncDelay     = 150 * time.Millisecond
	maxResyncChunks     = 64
)

type Client struct {
	hub  *Hub
	conn *websocket.Conn
	id   uint32
	ip   string

	send         chan []byte
	resyncNotify chan struct{}
	resyncLater  chan struct{}
	done         chan struct{}
	closeOnce    sync.Once

	resyncMu     sync.Mutex
	resyncChunks map[coord.ChunkKey]struct{}

	// Protected by hub.mu
	readOnly      bool
	authenticated bool
	twitchID      string
	username      string
	hasViewport   bool
	camX          int64
	camY          int64
	viewW         uint16
	viewH         uint16
	minCX         int64
	maxCX         int64
	minCY         int64
	maxCY         int64
	region        coord.RegionKey

	// Only accessed by the single readLoop goroutine of this client
	sentChunks        map[coord.ChunkKey]uint64
	lastViewportSet   bool
	lastRegion        coord.RegionKey
	drawFrameBucket   ratelimit.Bucket
	drawPixelBucket   ratelimit.Bucket
	chatBucket        ratelimit.Bucket
	viewportBucket    ratelimit.Bucket
	helloBucket       ratelimit.Bucket
	errorNoticeBucket ratelimit.Bucket
	lastCursorSent    time.Time
}

func (c *Client) closeDone() {
	c.closeOnce.Do(func() {
		close(c.done)
	})
}

func (c *Client) enqueue(frame []byte, fallbackChunks []coord.ChunkKey) {
	select {
	case <-c.done:
		return
	default:
	}
	select {
	case c.send <- frame:
	default:
		if len(fallbackChunks) > 0 {
			c.resyncMu.Lock()
			for _, ck := range fallbackChunks {
				c.resyncChunks[ck] = struct{}{}
			}
			c.resyncMu.Unlock()
			select {
			case c.resyncNotify <- struct{}{}:
			default:
			}
		}
	}
}

// Option configures Hub behavior.
type Option func(*Hub)

// WithRateLimits overrides the default WebSocket and per-client rate limiting configuration.
func WithRateLimits(cfg ratelimit.Config) Option {
	return func(h *Hub) {
		h.rlCfg = cfg
	}
}

// WithAuth enables Twitch OAuth session verification for WebSocket connections.
func WithAuth(am *auth.Manager) Option {
	return func(h *Hub) {
		h.auth = am
	}
}

// WithStarterBounds restricts unauthenticated clients to b when auth is active.
func WithStarterBounds(b coord.Bounds) Option {
	return func(h *Hub) {
		h.hasStarterBounds = true
		h.starterBounds = b
	}
}

// WithAllowGuestDraw controls whether unauthenticated guests can draw and chat when auth is active.
func WithAllowGuestDraw(allow bool) Option {
	return func(h *Hub) {
		h.allowGuestDraw = allow
	}
}

// WithClock overrides time.Now on the Hub for deterministic testing.
func WithClock(fn func() time.Time) Option {
	return func(h *Hub) {
		if fn != nil {
			h.nowFn = fn
		}
	}
}

// Hub coordinates WebSocket clients, spatial chunk subscriptions, regional chat, and presence.
type Hub struct {
	world  *world.World
	store  *store.Store
	auth   *auth.Manager
	claims atomic.Pointer[claims.Manager]
	nextID atomic.Uint32

	hasStarterBounds bool
	starterBounds    coord.Bounds
	allowGuestDraw   bool

	nowFn           func() time.Time
	starterModMu    sync.Mutex
	starterModified bool
	starterLastMod  time.Time
	starterStop     chan struct{}
	starterStopOnce sync.Once
	starterWG       sync.WaitGroup

	rlCfg            ratelimit.Config
	wsUpgradeLimiter *ratelimit.KeyedLimiter
	connTracker      *ratelimit.ConnTracker
	ipPixelLimiter   *ratelimit.KeyedLimiter
	ipChatLimiter    *ratelimit.KeyedLimiter

	mu         sync.RWMutex
	clients    map[*Client]struct{}
	chunkSubs  map[coord.ChunkKey]map[*Client]struct{}
	regionSubs map[coord.RegionKey]map[*Client]struct{}
}

func New(w *world.World, st *store.Store, opts ...Option) *Hub {
	h := &Hub{
		world:          w,
		store:          st,
		allowGuestDraw: true,
		nowFn:          time.Now,
		starterStop:    make(chan struct{}),
		rlCfg:          ratelimit.DefaultConfig(),
		clients:        make(map[*Client]struct{}),
		chunkSubs:      make(map[coord.ChunkKey]map[*Client]struct{}),
		regionSubs:     make(map[coord.RegionKey]map[*Client]struct{}),
	}
	for _, opt := range opts {
		if opt != nil {
			opt(h)
		}
	}
	if !h.rlCfg.Disabled {
		h.wsUpgradeLimiter = ratelimit.NewKeyedLimiter(h.rlCfg.WSUpgrade, h.rlCfg.IdleTTL, h.rlCfg.MaxTrackedIPs, nil)
		h.connTracker = ratelimit.NewConnTracker(h.rlCfg.MaxConnsPerIP, h.rlCfg.MaxConnsTotal)
		h.ipPixelLimiter = ratelimit.NewKeyedLimiter(h.rlCfg.IPDrawPixels, h.rlCfg.IdleTTL, h.rlCfg.MaxTrackedIPs, nil)
		h.ipChatLimiter = ratelimit.NewKeyedLimiter(h.rlCfg.IPChat, h.rlCfg.IdleTTL, h.rlCfg.MaxTrackedIPs, nil)
	}
	return h
}

func (h *Hub) SetClaims(cm *claims.Manager) {
	h.claims.Store(cm)
}

func (h *Hub) authEnabled() bool {
	return h != nil && h.auth != nil && h.auth.Enabled()
}

func (c *Client) starterBounds() (coord.Bounds, bool) {
	if c.readOnly || !c.hub.authEnabled() || c.authenticated || !c.hub.hasStarterBounds {
		return coord.Bounds{}, false
	}
	return c.hub.starterBounds, true
}

func (c *Client) canGuestWrite() bool {
	if c.readOnly || !c.hub.authEnabled() || c.authenticated {
		return true
	}
	return c.hub.allowGuestDraw
}

func (h *Hub) now() time.Time {
	if h.nowFn != nil {
		return h.nowFn()
	}
	return time.Now()
}

func (h *Hub) noteStarterOps(ops []world.PixelOp) {
	if !h.hasStarterBounds || len(ops) == 0 {
		return
	}
	for _, op := range ops {
		if h.starterBounds.Contains(op.X, op.Y) {
			h.starterModMu.Lock()
			h.starterModified = true
			h.starterLastMod = h.now()
			h.starterModMu.Unlock()
			return
		}
	}
}

// BroadcastChunks pushes full chunk wire snapshots for the specified chunks to all subscribed clients.
func (h *Hub) BroadcastChunks(ctx context.Context, chunks []coord.ChunkKey) {
	for _, ck := range chunks {
		snap, ok, err := h.world.GetChunkWire(ctx, ck)
		if err != nil {
			continue
		}
		var frame []byte
		if !ok {
			frame, err = protocol.EncodeChunkSparse(protocol.ChunkSparseMsg{
				CX:      ck.CX,
				CY:      ck.CY,
				Version: 0,
				Pixels:  nil,
			})
		} else {
			frame, err = encodeChunkWireFrame(snap)
		}
		if err != nil {
			continue
		}
		h.broadcastToChunks([]coord.ChunkKey{ck}, frame, nil)
	}
}

// RefreshStarterArea clears the starter area, paints bannerOps, and broadcasts changed chunks to viewers.
func (h *Hub) RefreshStarterArea(ctx context.Context, bannerOps []world.PixelOp) (bool, error) {
	if !h.hasStarterBounds {
		return false, nil
	}
	touched, changed, err := h.world.ResetRegion(ctx, h.starterBounds, bannerOps)
	if err != nil {
		return false, err
	}
	if changed {
		h.BroadcastChunks(ctx, touched)
	}
	return changed, nil
}

// StartStarterRefresher ensures the starter area displays the welcome banner when blank on startup and
// automatically resets it after idleTimeout with no edits inside the starter bounds.
func (h *Hub) StartStarterRefresher(ctx context.Context, idleTimeout, checkInterval time.Duration, bannerOps []world.PixelOp) {
	if !h.hasStarterBounds || idleTimeout <= 0 {
		return
	}
	if checkInterval <= 0 {
		checkInterval = 30 * time.Second
	}

	nonWhite, latestUpdatedAt, err := h.world.RegionStats(ctx, h.starterBounds)
	if err == nil && nonWhite == 0 {
		if _, resetErr := h.RefreshStarterArea(ctx, bannerOps); resetErr != nil {
			log.Printf("initial starter banner paint error: %v", resetErr)
		}
	} else if err == nil {
		h.starterModMu.Lock()
		h.starterModified = true
		if latestUpdatedAt > 0 {
			h.starterLastMod = time.Unix(latestUpdatedAt, 0)
		} else {
			h.starterLastMod = h.now()
		}
		h.starterModMu.Unlock()
	} else {
		log.Printf("starter region stats check error: %v", err)
	}

	h.starterWG.Go(func() {
		ticker := time.NewTicker(checkInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-h.starterStop:
				return
			case <-ticker.C:
				h.starterModMu.Lock()
				due := h.starterModified && h.now().Sub(h.starterLastMod) >= idleTimeout
				modSnapshot := h.starterLastMod
				h.starterModMu.Unlock()
				if !due {
					continue
				}
				changed, refreshErr := h.RefreshStarterArea(ctx, bannerOps)
				if refreshErr != nil {
					log.Printf("starter area refresh error: %v", refreshErr)
					continue
				}
				h.starterModMu.Lock()
				if h.starterLastMod.Equal(modSnapshot) {
					h.starterModified = false
				}
				h.starterModMu.Unlock()
				if changed {
					log.Printf("Refreshed starter area welcome banner after %s idle", idleTimeout)
				}
			}
		}
	})
}

// ExpireStaleChunksOnce deletes or trims up to maxChunks stored chunks whose last_visited and updated_at
// timestamps are older than ttl, while protecting all active viewer chunks, active claims, and the starter area.
func (h *Hub) ExpireStaleChunksOnce(ctx context.Context, ttl time.Duration, maxChunks int) (world.ExpireResult, error) {
	if ttl <= 0 || h.world == nil {
		return world.ExpireResult{}, nil
	}
	now := h.now()
	cutoff := now.Add(-ttl)

	h.mu.RLock()
	activeKeys := make(map[coord.ChunkKey]struct{}, len(h.chunkSubs))
	for ck := range h.chunkSubs {
		activeKeys[ck] = struct{}{}
	}
	h.mu.RUnlock()

	cm := h.claims.Load()
	protectedFn := func(cb coord.Bounds) []coord.Bounds {
		var protected []coord.Bounds
		if h.hasStarterBounds && cb.Overlaps(h.starterBounds) {
			protected = append(protected, h.starterBounds)
		}
		if cm != nil {
			for _, cl := range cm.QueryRect(cb.MinX, cb.MinY, cb.MaxX, cb.MaxY) {
				protected = append(protected, coord.Bounds{
					MinX: cl.MinX,
					MinY: cl.MinY,
					MaxX: cl.MaxX,
					MaxY: cl.MaxY,
				})
			}
		}
		return protected
	}

	res, err := h.world.ExpireStaleChunks(ctx, now, cutoff, activeKeys, protectedFn, maxChunks)
	if err == nil && len(res.ChangedChunks) > 0 {
		h.BroadcastChunks(ctx, res.ChangedChunks)
	}
	return res, err
}

// StartChunkExpiration runs an initial sweep and periodic background sweeps to clear unvisited,
// unclaimed chunks older than ttl while preserving claims and the starter area.
func (h *Hub) StartChunkExpiration(ctx context.Context, ttl, checkInterval time.Duration) {
	if ttl <= 0 || h.world == nil {
		return
	}
	if checkInterval <= 0 {
		checkInterval = time.Hour
	}

	const batchSize = 256
	const maxBatchesPerRun = 4
	runSweep := func() {
		totalDeleted := 0
		totalTrimmed := 0
		totalPixels := 0
		for range maxBatchesPerRun {
			res, err := h.ExpireStaleChunksOnce(ctx, ttl, batchSize)
			if err != nil {
				log.Printf("chunk expiration sweep error: %v", err)
				break
			}
			totalDeleted += res.DeletedChunks
			totalTrimmed += res.TrimmedChunks
			totalPixels += res.ClearedPixels
			if res.CheckedChunks < batchSize {
				break
			}
		}
		if totalDeleted > 0 || totalTrimmed > 0 {
			log.Printf("Expired unvisited unclaimed canvas areas: deleted=%d trimmed=%d clearedPixels=%d (ttl=%s)", totalDeleted, totalTrimmed, totalPixels, ttl)
		}
	}

	runSweep()
	h.starterWG.Go(func() {
		ticker := time.NewTicker(checkInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-h.starterStop:
				return
			case <-ticker.C:
				runSweep()
			}
		}
	})
}

func (h *Hub) BroadcastClaimsChanged() {
	frame := protocol.EncodeClaimsChanged()
	h.mu.RLock()
	targets := make([]*Client, 0, len(h.clients))
	for cl := range h.clients {
		targets = append(targets, cl)
	}
	h.mu.RUnlock()

	for _, cl := range targets {
		cl.enqueue(frame, nil)
	}
}

func (h *Hub) OnlineCount() int {
	h.mu.RLock()
	defer h.mu.RUnlock()
	count := 0
	for cl := range h.clients {
		if !cl.readOnly {
			count++
		}
	}
	return count
}

func (h *Hub) Shutdown() {
	h.starterStopOnce.Do(func() {
		close(h.starterStop)
	})
	h.starterWG.Wait()

	h.mu.RLock()
	list := make([]*Client, 0, len(h.clients))
	for c := range h.clients {
		list = append(list, c)
	}
	h.mu.RUnlock()

	for _, c := range list {
		c.closeDone()
		_ = c.conn.Close(websocket.StatusGoingAway, "server shutting down")
	}
}

func writeUpgradeError(w http.ResponseWriter, status int, retryAfter, msg string) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	if retryAfter != "" {
		w.Header().Set("Retry-After", retryAfter)
	}
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": msg})
}

func (h *Hub) HandleWS(w http.ResponseWriter, r *http.Request) {
	ip := ratelimit.ClientIP(r, h.rlCfg.TrustProxy)
	if !h.rlCfg.Disabled {
		if h.wsUpgradeLimiter != nil {
			if ok, retry := h.wsUpgradeLimiter.Allow(ip); !ok {
				writeUpgradeError(w, http.StatusTooManyRequests, ratelimit.RetryAfterSeconds(retry), "too many connection attempts; please retry shortly")
				return
			}
		}
		if h.connTracker != nil {
			release, reason, statusCode, ok := h.connTracker.Acquire(ip)
			if !ok {
				writeUpgradeError(w, statusCode, "5", reason)
				return
			}
			defer release()
		}
	}

	conn, err := websocket.Accept(w, r, nil)
	if err != nil {
		return
	}
	conn.SetReadLimit(maxReadBytes)

	var (
		drawFrameLimit ratelimit.Limit
		drawPixelLimit ratelimit.Limit
		chatLimit      ratelimit.Limit
		viewportLimit  ratelimit.Limit
		helloLimit     ratelimit.Limit
		errNoticeLimit ratelimit.Limit
	)
	if !h.rlCfg.Disabled {
		drawFrameLimit = h.rlCfg.ClientDrawFrames
		drawPixelLimit = h.rlCfg.ClientDrawPixels
		chatLimit = h.rlCfg.ClientChat
		viewportLimit = h.rlCfg.ClientViewport
		helloLimit = h.rlCfg.ClientHello
		errNoticeLimit = h.rlCfg.ClientErrorNotice
	}

	readOnly := r.URL.Query().Get("mode") == "overlay"
	var (
		authed   bool
		twitchID string
	)
	id := h.nextID.Add(1)
	username := defaultUsername(id)
	if h.authEnabled() {
		if !readOnly {
			if user, ok := h.auth.AuthenticateRequest(r); ok {
				authed = true
				twitchID = user.ID
				username = sanitizeUsername(user.Handle(), id)
			} else {
				username = guestUsername(id)
			}
		} else {
			username = guestUsername(id)
		}
	}

	client := &Client{
		hub:               h,
		conn:              conn,
		id:                id,
		ip:                ip,
		readOnly:          readOnly,
		authenticated:     authed,
		twitchID:          twitchID,
		username:          username,
		send:              make(chan []byte, sendQueueSize),
		resyncNotify:      make(chan struct{}, 1),
		resyncLater:       make(chan struct{}, 1),
		done:              make(chan struct{}),
		resyncChunks:      make(map[coord.ChunkKey]struct{}),
		sentChunks:        make(map[coord.ChunkKey]uint64),
		drawFrameBucket:   ratelimit.NewBucket(drawFrameLimit, nil),
		drawPixelBucket:   ratelimit.NewBucket(drawPixelLimit, nil),
		chatBucket:        ratelimit.NewBucket(chatLimit, nil),
		viewportBucket:    ratelimit.NewBucket(viewportLimit, nil),
		helloBucket:       ratelimit.NewBucket(helloLimit, nil),
		errorNoticeBucket: ratelimit.NewBucket(errNoticeLimit, nil),
	}

	h.register(client)
	defer h.unregister(client)

	maxViewW := uint16(coord.MaxViewportW)
	maxViewH := uint16(coord.MaxViewportH)
	if readOnly {
		maxViewW = coord.MaxExportW
		maxViewH = coord.MaxExportH
	}
	if frame, err := protocol.EncodeWelcome(protocol.WelcomeMsg{
		ClientID:   client.id,
		MaxViewW:   maxViewW,
		MaxViewH:   maxViewH,
		ChunkSize:  coord.ChunkSize,
		RegionSize: coord.RegionSize,
		Username:   client.username,
	}); err == nil {
		client.enqueue(frame, nil)
	}

	ctx := r.Context()
	go client.writeLoop(ctx)
	client.readLoop(ctx)
}

func defaultUsername(id uint32) string {
	return "Artist-" + formatUint32(id)
}

func guestUsername(id uint32) string {
	return "Guest-" + formatUint32(id)
}

func formatUint32(n uint32) string {
	if n == 0 {
		return "0"
	}
	var buf [10]byte
	i := len(buf)
	for n > 0 {
		i--
		buf[i] = byte('0' + n%10)
		n /= 10
	}
	return string(buf[i:])
}

func (h *Hub) register(c *Client) {
	h.mu.Lock()
	h.clients[c] = struct{}{}
	h.mu.Unlock()
}

func (h *Hub) unregister(c *Client) {
	c.closeDone()

	var (
		hadViewport bool
		oldRegion   coord.RegionKey
		affected    []*Client
		leaveFrame  []byte
	)

	h.mu.Lock()
	delete(h.clients, c)
	hadViewport = c.hasViewport
	oldRegion = c.region
	if hadViewport {
		for cy := c.minCY; cy <= c.maxCY; cy++ {
			for cx := c.minCX; cx <= c.maxCX; cx++ {
				k := coord.ChunkKey{CX: cx, CY: cy}
				if subs, ok := h.chunkSubs[k]; ok {
					delete(subs, c)
					if len(subs) == 0 {
						delete(h.chunkSubs, k)
					}
				}
			}
		}
		if rsubs, ok := h.regionSubs[oldRegion]; ok {
			delete(rsubs, c)
			if len(rsubs) == 0 {
				delete(h.regionSubs, oldRegion)
			}
		}
		affected = h.collectNeighborhoodLocked(oldRegion, c)
	}
	h.mu.Unlock()

	if hadViewport && !c.readOnly {
		leaveFrame = protocol.EncodeCursorLeave(c.id)
		for _, peer := range affected {
			peer.enqueue(leaveFrame, nil)
		}
	}
	if !c.readOnly {
		h.broadcastPresence()
	}
	_ = c.conn.CloseNow()
}

func (c *Client) writeLoop(ctx context.Context) {
	pingTicker := time.NewTicker(pingInterval)
	defer pingTicker.Stop()

	var (
		deferredTimer *time.Timer
		deferredC     <-chan time.Time
	)
	defer func() {
		if deferredTimer != nil {
			deferredTimer.Stop()
		}
	}()

	for {
		select {
		case <-c.done:
			return
		case <-ctx.Done():
			return
		case <-pingTicker.C:
			pctx, cancel := context.WithTimeout(ctx, writeTimeout)
			err := c.conn.Ping(pctx)
			cancel()
			if err != nil {
				c.closeDone()
				_ = c.conn.CloseNow()
				return
			}
		case frame := <-c.send:
			wctx, cancel := context.WithTimeout(ctx, writeTimeout)
			err := c.conn.Write(wctx, websocket.MessageBinary, frame)
			cancel()
			if err != nil {
				c.closeDone()
				_ = c.conn.CloseNow()
				return
			}
		case <-c.resyncNotify:
			if deferredTimer != nil {
				deferredTimer.Stop()
				deferredTimer = nil
				deferredC = nil
			}
			c.flushResyncChunks(ctx)
		case <-c.resyncLater:
			if deferredTimer == nil {
				deferredTimer = time.NewTimer(rateResyncDelay)
				deferredC = deferredTimer.C
			}
		case <-deferredC:
			deferredTimer = nil
			deferredC = nil
			c.flushResyncChunks(ctx)
		}
	}
}

func encodeChunkWireFrame(snap world.ChunkWireSnapshot) ([]byte, error) {
	if snap.Kind == world.WireSparse {
		return protocol.EncodeChunkSparse(protocol.ChunkSparseMsg{
			CX:      snap.Key.CX,
			CY:      snap.Key.CY,
			Version: snap.Version,
			Pixels:  snap.Sparse,
		})
	}
	return protocol.EncodeChunkPNG(protocol.ChunkPNGMsg{
		CX:      snap.Key.CX,
		CY:      snap.Key.CY,
		Version: snap.Version,
		PNG:     snap.PNG,
	}), nil
}

func (c *Client) flushResyncChunks(ctx context.Context) {
	c.resyncMu.Lock()
	if len(c.resyncChunks) == 0 {
		c.resyncMu.Unlock()
		return
	}
	keys := make([]coord.ChunkKey, 0, len(c.resyncChunks))
	for k := range c.resyncChunks {
		keys = append(keys, k)
	}
	clear(c.resyncChunks)
	c.resyncMu.Unlock()

	for _, k := range keys {
		snap, ok, err := c.hub.world.GetChunkWire(ctx, k)
		if err != nil {
			continue
		}
		var frame []byte
		if !ok {
			frame, err = protocol.EncodeChunkSparse(protocol.ChunkSparseMsg{
				CX:      k.CX,
				CY:      k.CY,
				Version: 0,
				Pixels:  nil,
			})
		} else {
			frame, err = encodeChunkWireFrame(snap)
		}
		if err != nil {
			continue
		}
		wctx, cancel := context.WithTimeout(ctx, writeTimeout)
		err = c.conn.Write(wctx, websocket.MessageBinary, frame)
		cancel()
		if err != nil {
			c.closeDone()
			_ = c.conn.CloseNow()
			return
		}
	}
}

func (c *Client) readLoop(ctx context.Context) {
	for {
		msgType, data, err := c.conn.Read(ctx)
		if err != nil {
			var ce websocket.CloseError
			if !errors.As(err, &ce) && ctx.Err() == nil && !errors.Is(err, context.Canceled) {
				select {
				case <-c.done:
				default:
					log.Printf("ws client %d read error: %v", c.id, err)
				}
			}
			return
		}
		if msgType != websocket.MessageBinary || len(data) == 0 {
			c.sendError("binary frames required")
			continue
		}

		if c.readOnly {
			switch data[0] {
			case protocol.OpViewport:
				c.handleViewport(ctx, data)
			case protocol.OpHello:
				// Ignored on read-only overlay connections.
			case protocol.OpPixelBatch, protocol.OpShape, protocol.OpStroke, protocol.OpChatSend, protocol.OpCursor:
				c.sendError("overlay connection is read-only")
			default:
				c.sendError("unknown opcode")
			}
			continue
		}

		switch data[0] {
		case protocol.OpHello:
			c.handleHello(data)
		case protocol.OpViewport:
			c.handleViewport(ctx, data)
		case protocol.OpPixelBatch:
			c.handlePixelBatch(ctx, data)
		case protocol.OpShape:
			c.handleShape(ctx, data)
		case protocol.OpStroke:
			c.handleStroke(ctx, data)
		case protocol.OpChatSend:
			c.handleChatSend(ctx, data)
		case protocol.OpCursor:
			c.handleCursor(data)
		default:
			c.sendError("unknown opcode")
		}
	}
}

func (c *Client) sendError(msg string) {
	if frame, err := protocol.EncodeError(msg); err == nil {
		c.enqueue(frame, nil)
	}
}

func (c *Client) sendRateLimitError(msg string) {
	if c.hub.rlCfg.Disabled {
		c.sendError(msg)
		return
	}
	if ok, _ := c.errorNoticeBucket.Allow(1); ok {
		c.sendError(msg)
	}
}

func (c *Client) allowDrawPixels(pixelCost int) bool {
	if c.hub.rlCfg.Disabled {
		return true
	}
	if pixelCost < 1 {
		pixelCost = 1
	}
	cost := float64(pixelCost)
	if ok, _ := c.drawPixelBucket.Allow(cost); !ok {
		c.sendRateLimitError("drawing rate limit exceeded")
		return false
	}
	if c.hub.ipPixelLimiter != nil {
		if ok, _ := c.hub.ipPixelLimiter.AllowCost(c.ip, cost); !ok {
			c.drawPixelBucket.Refund(cost)
			c.sendRateLimitError("drawing rate limit exceeded")
			return false
		}
	}
	return true
}

func absDiffU64(a, b int64) uint64 {
	if a >= b {
		return uint64(a) - uint64(b)
	}
	return uint64(b) - uint64(a)
}

func estimateShapePixels(msg protocol.ShapeMsg) (int, bool) {
	spanX := absDiffU64(msg.X0, msg.X1)
	spanY := absDiffU64(msg.Y0, msg.Y1)
	if spanX > uint64(coord.MaxViewportW) || spanY > uint64(coord.MaxViewportH) {
		return 0, false
	}
	size := msg.Size
	if size < 1 {
		size = 1
	} else if size > raster.MaxBrushSize {
		size = raster.MaxBrushSize
	}
	w := int(spanX) + 1
	h := int(spanY) + 1
	s := int(size)
	switch raster.Tool(msg.Tool) {
	case raster.ToolRectFilled:
		return w * h, true
	case raster.ToolCircleFilled:
		return max(1, (w*h*4+4)/5), true
	case raster.ToolLine:
		return max(w, h)*s + s*s, true
	case raster.ToolRect, raster.ToolCircle:
		return 2*(w+h)*s + s*s, true
	default:
		return 0, false
	}
}

func estimateStrokePixels(pts []raster.Point, size uint8) (int, bool) {
	if len(pts) == 0 {
		return 0, false
	}
	if size < 1 {
		size = 1
	} else if size > raster.MaxBrushSize {
		size = raster.MaxBrushSize
	}
	s := int(size)
	if len(pts) == 1 {
		return s * s, true
	}
	steps := 0
	for i := 0; i < len(pts)-1; i++ {
		dx := absDiffU64(pts[i].X, pts[i+1].X)
		dy := absDiffU64(pts[i].Y, pts[i+1].Y)
		if dx > uint64(coord.MaxViewportW) || dy > uint64(coord.MaxViewportH) {
			return 0, false
		}
		steps += max(int(dx), int(dy))
	}
	return steps*s + s*s, true
}

func sanitizeUsername(raw string, id uint32) string {
	s := strings.TrimSpace(raw)
	var b strings.Builder
	count := 0
	for _, r := range s {
		if unicode.IsControl(r) {
			continue
		}
		b.WriteRune(r)
		count++
		if count >= 25 {
			break
		}
	}
	out := strings.TrimSpace(b.String())
	if out == "" {
		return defaultUsername(id)
	}
	return out
}

func sanitizeChatMessage(raw string) string {
	s := strings.TrimSpace(raw)
	var b strings.Builder
	count := 0
	for _, r := range s {
		if r == '\n' || r == '\r' || r == '\t' {
			r = ' '
		} else if unicode.IsControl(r) {
			continue
		}
		b.WriteRune(r)
		count++
		if count >= 300 {
			break
		}
	}
	return strings.TrimSpace(b.String())
}

func (c *Client) handleHello(data []byte) {
	if !c.hub.rlCfg.Disabled {
		if ok, _ := c.helloBucket.Allow(1); !ok {
			c.sendRateLimitError("username change rate limit exceeded")
			return
		}
	}

	rawName, err := protocol.DecodeHello(data)
	if err != nil {
		c.sendError("invalid hello frame")
		return
	}

	var clean string
	if c.hub.authEnabled() {
		// When OAuth is active, identity is server-assigned (Twitch handle or Guest-N).
		c.hub.mu.RLock()
		clean = c.username
		c.hub.mu.RUnlock()
	} else {
		clean = sanitizeUsername(rawName, c.id)
		c.hub.mu.Lock()
		c.username = clean
		c.hub.mu.Unlock()
	}

	if frame, err := protocol.EncodeWelcome(protocol.WelcomeMsg{
		ClientID:   c.id,
		MaxViewW:   coord.MaxViewportW,
		MaxViewH:   coord.MaxViewportH,
		ChunkSize:  coord.ChunkSize,
		RegionSize: coord.RegionSize,
		Username:   clean,
	}); err == nil {
		c.enqueue(frame, nil)
	}
}

func (c *Client) handleViewport(ctx context.Context, data []byte) {
	if !c.hub.rlCfg.Disabled {
		if ok, _ := c.viewportBucket.Allow(1); !ok {
			c.sendRateLimitError("viewport update rate limit exceeded")
			return
		}
	}

	msg, err := protocol.DecodeViewport(data)
	if err != nil {
		c.sendError("invalid viewport frame")
		return
	}

	maxW := uint16(coord.MaxViewportW)
	maxH := uint16(coord.MaxViewportH)
	if c.readOnly {
		maxW = coord.MaxExportW
		maxH = coord.MaxExportH
	}

	vw := msg.ViewW
	if vw < 1 {
		vw = 1
	} else if vw > maxW {
		vw = maxW
	}
	vh := msg.ViewH
	if vh < 1 {
		vh = 1
	} else if vh > maxH {
		vh = maxH
	}

	camX := min(coord.ClampWorld(msg.CamX), coord.MaxWorld-int64(vw)+1)
	camY := min(coord.ClampWorld(msg.CamY), coord.MaxWorld-int64(vh)+1)

	minCX := coord.ChunkOf(camX)
	maxCX := coord.ChunkOf(camX + int64(vw) - 1)
	minCY := coord.ChunkOf(camY)
	maxCY := coord.ChunkOf(camY + int64(vh) - 1)

	centerX := camX + int64(vw)/2
	centerY := camY + int64(vh)/2
	newRegion := coord.RegionOfPoint(centerX, centerY)

	if !c.hub.rlCfg.Disabled {
		extraCost := 0.0
		if c.readOnly {
			extraCost += 3.0
		}
		if c.lastViewportSet && c.lastRegion != newRegion {
			extraCost += 2.0
		}
		if extraCost > 0 {
			if ok, _ := c.viewportBucket.Allow(extraCost); !ok {
				c.sendRateLimitError("viewport update rate limit exceeded")
				return
			}
		}
	}
	c.lastViewportSet = true
	c.lastRegion = newRegion

	var (
		hadViewport   bool
		oldRegion     coord.RegionKey
		regionChanged bool
		oldNeighbors  []*Client
	)

	c.hub.mu.Lock()
	hadViewport = c.hasViewport
	oldRegion = c.region

	if hadViewport {
		for cy := c.minCY; cy <= c.maxCY; cy++ {
			for cx := c.minCX; cx <= c.maxCX; cx++ {
				if cx >= minCX && cx <= maxCX && cy >= minCY && cy <= maxCY {
					continue
				}
				k := coord.ChunkKey{CX: cx, CY: cy}
				if subs, ok := c.hub.chunkSubs[k]; ok {
					delete(subs, c)
					if len(subs) == 0 {
						delete(c.hub.chunkSubs, k)
					}
				}
			}
		}
	}

	for cy := minCY; cy <= maxCY; cy++ {
		for cx := minCX; cx <= maxCX; cx++ {
			if hadViewport && cx >= c.minCX && cx <= c.maxCX && cy >= c.minCY && cy <= c.maxCY {
				continue
			}
			k := coord.ChunkKey{CX: cx, CY: cy}
			subs, ok := c.hub.chunkSubs[k]
			if !ok {
				subs = make(map[*Client]struct{})
				c.hub.chunkSubs[k] = subs
			}
			subs[c] = struct{}{}
		}
	}

	regionChanged = !hadViewport || oldRegion != newRegion
	if regionChanged {
		if hadViewport {
			if rsubs, ok := c.hub.regionSubs[oldRegion]; ok {
				delete(rsubs, c)
				if len(rsubs) == 0 {
					delete(c.hub.regionSubs, oldRegion)
				}
			}
			oldNeighbors = c.hub.collectNeighborhoodLocked(oldRegion, c)
		}
		rsubs, ok := c.hub.regionSubs[newRegion]
		if !ok {
			rsubs = make(map[*Client]struct{})
			c.hub.regionSubs[newRegion] = rsubs
		}
		rsubs[c] = struct{}{}
	}

	c.hasViewport = true
	c.camX = camX
	c.camY = camY
	c.viewW = vw
	c.viewH = vh
	c.minCX = minCX
	c.maxCX = maxCX
	c.minCY = minCY
	c.maxCY = maxCY
	c.region = newRegion
	c.hub.mu.Unlock()

	if regionChanged && hadViewport && !c.readOnly {
		leaveFrame := protocol.EncodeCursorLeave(c.id)
		for _, peer := range oldNeighbors {
			// Only notify peers that are no longer within the 3x3 neighborhood of newRegion.
			c.hub.mu.RLock()
			stillNear := regionsAdjacent(peer.region, newRegion)
			c.hub.mu.RUnlock()
			if !stillNear {
				peer.enqueue(leaveFrame, nil)
			}
		}
	}

	snapshots, err := c.hub.world.GetExistingChunksInRect(ctx, minCX, minCY, maxCX, maxCY)
	if err != nil {
		c.sendError("failed to load viewport chunks")
		return
	}
	if len(snapshots) > 0 {
		visited := make([]coord.ChunkKey, len(snapshots))
		for i, snap := range snapshots {
			visited[i] = snap.Key
		}
		c.hub.world.MarkVisited(c.hub.now(), visited...)
	}

	if len(c.sentChunks) > maxSentChunkTracked {
		clear(c.sentChunks)
	}
	for _, snap := range snapshots {
		if prevVer, seen := c.sentChunks[snap.Key]; seen && prevVer == snap.Version {
			continue
		}
		c.sentChunks[snap.Key] = snap.Version
		if frame, err := encodeChunkWireFrame(snap); err == nil {
			c.enqueue(frame, []coord.ChunkKey{snap.Key})
		}
	}

	if regionChanged && !c.readOnly {
		if c.hub.store != nil {
			hist, err := c.hub.store.GetRegionalChatHistory(ctx, newRegion.RX, newRegion.RY, chatHistoryLimit)
			if err == nil {
				entries := make([]protocol.ChatEntry, len(hist))
				for i, m := range hist {
					entries[i] = protocol.ChatEntry{
						ID:        m.ID,
						CreatedAt: m.CreatedAt,
						X:         m.X,
						Y:         m.Y,
						Username:  m.Username,
						Message:   m.Message,
					}
				}
				if frame, err := protocol.EncodeChatHistory(protocol.ChatHistoryMsg{
					RX:      newRegion.RX,
					RY:      newRegion.RY,
					Entries: entries,
				}); err == nil {
					c.enqueue(frame, nil)
				}
			}
		}

		c.hub.broadcastPresence()
	}
}

func (c *Client) viewportCopy() (ok bool, camX, camY int64, vw, vh uint16, region coord.RegionKey, username string) {
	c.hub.mu.RLock()
	defer c.hub.mu.RUnlock()
	return c.hasViewport, c.camX, c.camY, c.viewW, c.viewH, c.region, c.username
}

func pointNearViewport(x, y, camX, camY int64, vw, vh uint16) bool {
	if !coord.InWorldBounds(x) || !coord.InWorldBounds(y) {
		return false
	}
	minX := camX - viewportEditMargin
	if camX < coord.MinWorld+viewportEditMargin {
		minX = coord.MinWorld
	}
	maxX := min(camX+int64(vw)-1+viewportEditMargin, coord.MaxWorld)
	minY := camY - viewportEditMargin
	if camY < coord.MinWorld+viewportEditMargin {
		minY = coord.MinWorld
	}
	maxY := min(camY+int64(vh)-1+viewportEditMargin, coord.MaxWorld)
	return x >= minX && x <= maxX && y >= minY && y <= maxY
}

func (c *Client) resyncPixelOps(ops []world.PixelOp) {
	if len(ops) == 0 {
		return
	}
	seen := make(map[coord.ChunkKey]struct{})
	c.resyncMu.Lock()
	for _, op := range ops {
		ck := coord.ChunkKey{CX: coord.ChunkOf(op.X), CY: coord.ChunkOf(op.Y)}
		if _, ok := seen[ck]; ok {
			continue
		}
		seen[ck] = struct{}{}
		c.resyncChunks[ck] = struct{}{}
	}
	c.resyncMu.Unlock()

	select {
	case c.resyncNotify <- struct{}{}:
	default:
	}
}

func (c *Client) queueDeferredResync(keys []coord.ChunkKey) {
	if len(keys) == 0 {
		return
	}
	c.resyncMu.Lock()
	for _, ck := range keys {
		if len(c.resyncChunks) >= maxResyncChunks {
			break
		}
		c.resyncChunks[ck] = struct{}{}
	}
	c.resyncMu.Unlock()

	select {
	case c.resyncLater <- struct{}{}:
	default:
	}
}

func (c *Client) resyncViewportDeferred() {
	c.hub.mu.RLock()
	if !c.hasViewport {
		c.hub.mu.RUnlock()
		return
	}
	minCX, maxCX, minCY, maxCY := c.minCX, c.maxCX, c.minCY, c.maxCY
	c.hub.mu.RUnlock()

	keys := make([]coord.ChunkKey, 0, min(maxResyncChunks, int((maxCX-minCX+1)*(maxCY-minCY+1))))
	for cy := minCY; cy <= maxCY && len(keys) < maxResyncChunks; cy++ {
		for cx := minCX; cx <= maxCX && len(keys) < maxResyncChunks; cx++ {
			keys = append(keys, coord.ChunkKey{CX: cx, CY: cy})
		}
	}
	c.queueDeferredResync(keys)
}

func (c *Client) resyncPixelOpsDeferred(ops []world.PixelOp) {
	if len(ops) == 0 {
		return
	}
	keys := make([]coord.ChunkKey, 0, min(len(ops), maxResyncChunks))
	seen := make(map[coord.ChunkKey]struct{})
	for _, op := range ops {
		ck := coord.ChunkKey{CX: coord.ChunkOf(op.X), CY: coord.ChunkOf(op.Y)}
		if _, ok := seen[ck]; ok {
			continue
		}
		seen[ck] = struct{}{}
		keys = append(keys, ck)
		if len(keys) >= maxResyncChunks {
			break
		}
	}
	c.queueDeferredResync(keys)
}

func (c *Client) resyncRectDeferred(x0, y0, x1, y1 int64, brushSize uint8) {
	minX, maxX := min(x0, x1), max(x0, x1)
	minY, maxY := min(y0, y1), max(y0, y1)
	pad := min(int64(brushSize), int64(raster.MaxBrushSize))
	minX = coord.ClampWorld(minX - pad)
	maxX = coord.ClampWorld(maxX + pad)
	minY = coord.ClampWorld(minY - pad)
	maxY = coord.ClampWorld(maxY + pad)

	minCX := coord.ChunkOf(minX)
	maxCX := coord.ChunkOf(maxX)
	minCY := coord.ChunkOf(minY)
	maxCY := coord.ChunkOf(maxY)

	keys := make([]coord.ChunkKey, 0, maxResyncChunks)
	for cy := minCY; cy <= maxCY && len(keys) < maxResyncChunks; cy++ {
		for cx := minCX; cx <= maxCX && len(keys) < maxResyncChunks; cx++ {
			keys = append(keys, coord.ChunkKey{CX: cx, CY: cy})
		}
	}
	c.queueDeferredResync(keys)
}

func (c *Client) resyncPointsDeferred(pts []raster.Point, brushSize uint8) {
	if len(pts) == 0 {
		return
	}
	minX, maxX := pts[0].X, pts[0].X
	minY, maxY := pts[0].Y, pts[0].Y
	for _, pt := range pts[1:] {
		if pt.X < minX {
			minX = pt.X
		}
		if pt.X > maxX {
			maxX = pt.X
		}
		if pt.Y < minY {
			minY = pt.Y
		}
		if pt.Y > maxY {
			maxY = pt.Y
		}
	}
	c.resyncRectDeferred(minX, minY, maxX, maxY, brushSize)
}

func (c *Client) enforceClaims(username string, ops []world.PixelOp) bool {
	cm := c.hub.claims.Load()
	if cm == nil {
		return true
	}
	checkUser := username
	if c.hub.authEnabled() && !c.authenticated {
		// Guests are never permitted to draw inside any claim, including publicEdit claims.
		checkUser = ""
	}
	if owner, blocked := cm.CheckBlocked(checkUser, ops); blocked {
		c.sendError("Area is protected by " + owner + "'s claim")
		c.resyncPixelOps(ops)
		return false
	}
	return true
}

func (c *Client) handlePixelBatch(ctx context.Context, data []byte) {
	if !c.canGuestWrite() {
		c.sendRateLimitError("Sign in with Twitch to draw")
		c.resyncViewportDeferred()
		return
	}
	if !c.hub.rlCfg.Disabled {
		if ok, _ := c.drawFrameBucket.Allow(1); !ok {
			c.sendRateLimitError("drawing rate limit exceeded")
			c.resyncViewportDeferred()
			return
		}
	}

	msg, err := protocol.DecodePixelBatch(data)
	if err != nil {
		c.sendError("invalid pixel batch")
		return
	}

	ok, camX, camY, vw, vh, _, username := c.viewportCopy()
	if !ok {
		c.sendError("viewport required before drawing")
		return
	}

	ops := make([]world.PixelOp, len(msg.Pixels))
	for i, p := range msg.Pixels {
		px := msg.BaseX + int64(p.DX)
		py := msg.BaseY + int64(p.DY)
		if !pointNearViewport(px, py, camX, camY, vw, vh) {
			c.sendError("pixel outside active viewport")
			return
		}
		ops[i] = world.PixelOp{X: px, Y: py, R: p.R, G: p.G, B: p.B}
	}

	if sb, restricted := c.starterBounds(); restricted {
		for _, op := range ops {
			if !sb.Contains(op.X, op.Y) {
				c.sendRateLimitError("Sign in with Twitch to draw outside the starter area")
				c.resyncPixelOps(ops)
				return
			}
		}
	}

	if !c.allowDrawPixels(len(ops)) {
		c.resyncPixelOpsDeferred(ops)
		return
	}

	if !c.enforceClaims(username, ops) {
		return
	}

	touched, err := c.hub.world.ApplyPixels(ctx, ops)
	if err != nil {
		c.sendError("failed to apply pixels")
		return
	}
	c.hub.noteStarterOps(ops)

	frame, err := protocol.EncodePixelBatchBroadcast(msg)
	if err != nil {
		return
	}
	c.hub.broadcastToChunks(touched, frame, c)
}

func (c *Client) handleShape(ctx context.Context, data []byte) {
	if !c.hub.rlCfg.Disabled {
		if ok, _ := c.drawFrameBucket.Allow(1); !ok {
			c.sendRateLimitError("drawing rate limit exceeded")
			c.resyncViewportDeferred()
			return
		}
	}

	msg, err := protocol.DecodeShape(data)
	if err != nil {
		c.sendError("invalid shape frame")
		return
	}
	if !c.canGuestWrite() {
		c.sendRateLimitError("Sign in with Twitch to draw")
		c.resyncRectDeferred(msg.X0, msg.Y0, msg.X1, msg.Y1, msg.Size)
		return
	}

	ok, camX, camY, vw, vh, _, username := c.viewportCopy()
	if !ok {
		c.sendError("viewport required before drawing")
		return
	}
	if !pointNearViewport(msg.X0, msg.Y0, camX, camY, vw, vh) ||
		!pointNearViewport(msg.X1, msg.Y1, camX, camY, vw, vh) {
		c.sendError("shape outside active viewport")
		return
	}
	if sb, restricted := c.starterBounds(); restricted {
		if !sb.Contains(msg.X0, msg.Y0) || !sb.Contains(msg.X1, msg.Y1) {
			c.sendRateLimitError("Sign in with Twitch to draw outside the starter area")
			c.resyncRectDeferred(msg.X0, msg.Y0, msg.X1, msg.Y1, msg.Size)
			return
		}
	}

	if msg.Size < 1 {
		msg.Size = 1
	} else if msg.Size > raster.MaxBrushSize {
		msg.Size = raster.MaxBrushSize
	}

	if est, ok := estimateShapePixels(msg); ok {
		if !c.allowDrawPixels(est) {
			c.resyncRectDeferred(msg.X0, msg.Y0, msg.X1, msg.Y1, msg.Size)
			return
		}
	}

	pts, err := raster.RasterizeShape(raster.Tool(msg.Tool), msg.X0, msg.Y0, msg.X1, msg.Y1, msg.Size)
	if err != nil {
		c.sendError(err.Error())
		return
	}

	ops := make([]world.PixelOp, len(pts))
	for i, pt := range pts {
		ops[i] = world.PixelOp{X: pt.X, Y: pt.Y, R: msg.R, G: msg.G, B: msg.B}
	}
	if sb, restricted := c.starterBounds(); restricted {
		for _, op := range ops {
			if !sb.Contains(op.X, op.Y) {
				c.sendRateLimitError("Sign in with Twitch to draw outside the starter area")
				c.resyncPixelOps(ops)
				return
			}
		}
	}

	if !c.enforceClaims(username, ops) {
		return
	}

	touched, err := c.hub.world.ApplyPixels(ctx, ops)
	if err != nil {
		c.sendError("failed to apply shape")
		return
	}
	c.hub.noteStarterOps(ops)

	frame, err := protocol.EncodeShapeBroadcast(msg)
	if err != nil {
		return
	}
	c.hub.broadcastToChunks(touched, frame, c)
}

func (c *Client) handleStroke(ctx context.Context, data []byte) {
	if !c.canGuestWrite() {
		c.sendRateLimitError("Sign in with Twitch to draw")
		c.resyncViewportDeferred()
		return
	}
	if !c.hub.rlCfg.Disabled {
		if ok, _ := c.drawFrameBucket.Allow(1); !ok {
			c.sendRateLimitError("drawing rate limit exceeded")
			c.resyncViewportDeferred()
			return
		}
	}

	msg, err := protocol.DecodeStroke(data)
	if err != nil {
		c.sendError("invalid stroke frame")
		return
	}

	ok, camX, camY, vw, vh, _, username := c.viewportCopy()
	if !ok {
		c.sendError("viewport required before drawing")
		return
	}

	if msg.Size < 1 {
		msg.Size = 1
	} else if msg.Size > raster.MaxBrushSize {
		msg.Size = raster.MaxBrushSize
	}

	pts := make([]raster.Point, len(msg.Points))
	for i, d := range msg.Points {
		px := msg.BaseX + int64(d.DX)
		py := msg.BaseY + int64(d.DY)
		if !pointNearViewport(px, py, camX, camY, vw, vh) {
			c.sendError("stroke outside active viewport")
			return
		}
		pts[i] = raster.Point{X: px, Y: py}
	}
	if sb, restricted := c.starterBounds(); restricted {
		for _, pt := range pts {
			if !sb.Contains(pt.X, pt.Y) {
				c.sendRateLimitError("Sign in with Twitch to draw outside the starter area")
				c.resyncPointsDeferred(pts, msg.Size)
				return
			}
		}
	}

	if est, ok := estimateStrokePixels(pts, msg.Size); ok {
		if !c.allowDrawPixels(est) {
			c.resyncPointsDeferred(pts, msg.Size)
			return
		}
	}

	rasterPts, err := raster.RasterizeStroke(pts, msg.Size)
	if err != nil {
		c.sendError(err.Error())
		return
	}

	ops := make([]world.PixelOp, len(rasterPts))
	for i, pt := range rasterPts {
		ops[i] = world.PixelOp{X: pt.X, Y: pt.Y, R: msg.R, G: msg.G, B: msg.B}
	}
	if sb, restricted := c.starterBounds(); restricted {
		for _, op := range ops {
			if !sb.Contains(op.X, op.Y) {
				c.sendRateLimitError("Sign in with Twitch to draw outside the starter area")
				c.resyncPixelOps(ops)
				return
			}
		}
	}

	if !c.enforceClaims(username, ops) {
		return
	}

	touched, err := c.hub.world.ApplyPixels(ctx, ops)
	if err != nil {
		c.sendError("failed to apply stroke")
		return
	}
	c.hub.noteStarterOps(ops)

	frame, err := protocol.EncodeStrokeBroadcast(msg)
	if err != nil {
		return
	}
	c.hub.broadcastToChunks(touched, frame, c)
}

func (c *Client) handleChatSend(ctx context.Context, data []byte) {
	if !c.canGuestWrite() {
		c.sendRateLimitError("Sign in with Twitch to chat")
		return
	}
	if !c.hub.rlCfg.Disabled {
		if ok, _ := c.chatBucket.Allow(1); !ok {
			c.sendRateLimitError("chat rate limit exceeded")
			return
		}
		if c.hub.ipChatLimiter != nil {
			if ok, _ := c.hub.ipChatLimiter.Allow(c.ip); !ok {
				c.chatBucket.Refund(1)
				c.sendRateLimitError("chat rate limit exceeded")
				return
			}
		}
	}

	rawMsg, err := protocol.DecodeChatSend(data)
	if err != nil {
		c.sendError("invalid chat message")
		return
	}
	cleanMsg := sanitizeChatMessage(rawMsg)
	if cleanMsg == "" {
		return
	}

	ok, camX, camY, vw, vh, rk, username := c.viewportCopy()
	if !ok {
		c.sendError("viewport required before chatting")
		return
	}

	centerX := camX + int64(vw)/2
	centerY := camY + int64(vh)/2
	if sb, restricted := c.starterBounds(); restricted && !sb.Contains(centerX, centerY) {
		c.sendRateLimitError("Sign in with Twitch to chat outside the starter area")
		return
	}
	now := time.Now().Unix()

	var msgID int64
	if c.hub.store != nil {
		msgID, err = c.hub.store.InsertChat(ctx, store.ChatMessage{
			RX:        rk.RX,
			RY:        rk.RY,
			X:         centerX,
			Y:         centerY,
			Username:  username,
			Message:   cleanMsg,
			CreatedAt: now,
		})
		if err != nil {
			c.sendError("failed to save chat message")
			return
		}
	}

	frame, err := protocol.EncodeChatMsg(protocol.ChatEntry{
		ID:        msgID,
		CreatedAt: now,
		X:         centerX,
		Y:         centerY,
		Username:  username,
		Message:   cleanMsg,
	})
	if err != nil {
		return
	}

	c.hub.mu.RLock()
	targets := c.hub.collectNeighborhoodLocked(rk, nil)
	c.hub.mu.RUnlock()

	for _, t := range targets {
		if t.readOnly {
			continue
		}
		t.enqueue(frame, nil)
	}
}

func (c *Client) handleCursor(data []byte) {
	now := time.Now()
	if now.Sub(c.lastCursorSent) < 60*time.Millisecond {
		return
	}
	c.lastCursorSent = now

	msg, err := protocol.DecodeCursor(data)
	if err != nil {
		return
	}

	ok, camX, camY, _, _, rk, username := c.viewportCopy()
	if !ok {
		return
	}

	wx := camX + int64(msg.DX)
	wy := camY + int64(msg.DY)
	if !coord.InWorldBounds(wx) || !coord.InWorldBounds(wy) {
		return
	}

	frame, err := protocol.EncodeCursorBroadcast(protocol.CursorBroadcastMsg{
		ClientID: c.id,
		X:        wx,
		Y:        wy,
		R:        msg.R,
		G:        msg.G,
		B:        msg.B,
		Username: username,
	})
	if err != nil {
		return
	}

	c.hub.mu.RLock()
	targets := c.hub.collectNeighborhoodLocked(rk, c)
	c.hub.mu.RUnlock()

	for _, t := range targets {
		t.enqueue(frame, nil)
	}
}

func (h *Hub) broadcastToChunks(chunks []coord.ChunkKey, frame []byte, exclude *Client) {
	if len(chunks) == 0 {
		return
	}
	h.mu.RLock()
	targets := make(map[*Client]struct{})
	for _, ck := range chunks {
		for cl := range h.chunkSubs[ck] {
			if cl == exclude {
				continue
			}
			targets[cl] = struct{}{}
		}
	}
	h.mu.RUnlock()

	for cl := range targets {
		cl.enqueue(frame, chunks)
	}
}

func regionsAdjacent(a, b coord.RegionKey) bool {
	dx := a.RX - b.RX
	dy := a.RY - b.RY
	return dx >= -1 && dx <= 1 && dy >= -1 && dy <= 1
}

func neighborOffsets(r int64) []int64 {
	vals := []int64{r}
	if r > math.MinInt64 {
		vals = append(vals, r-1)
	}
	if r < math.MaxInt64 {
		vals = append(vals, r+1)
	}
	return vals
}

func (h *Hub) collectNeighborhoodLocked(center coord.RegionKey, exclude *Client) []*Client {
	var out []*Client
	for _, rx := range neighborOffsets(center.RX) {
		for _, ry := range neighborOffsets(center.RY) {
			rk := coord.RegionKey{RX: rx, RY: ry}
			for cl := range h.regionSubs[rk] {
				if cl == exclude {
					continue
				}
				out = append(out, cl)
			}
		}
	}
	return out
}

func (h *Hub) countNearbyArtistsLocked(center coord.RegionKey) uint32 {
	var count uint32
	for _, rx := range neighborOffsets(center.RX) {
		for _, ry := range neighborOffsets(center.RY) {
			rk := coord.RegionKey{RX: rx, RY: ry}
			for cl := range h.regionSubs[rk] {
				if !cl.readOnly {
					count++
				}
			}
		}
	}
	return count
}

func (h *Hub) broadcastPresence() {
	h.mu.RLock()
	var total uint32
	targets := make(map[*Client]coord.RegionKey, len(h.clients))
	counts := make(map[coord.RegionKey]uint32)
	for cl := range h.clients {
		if cl.readOnly {
			continue
		}
		total++
		if !cl.hasViewport {
			continue
		}
		rk := cl.region
		targets[cl] = rk
		if _, ok := counts[rk]; !ok {
			counts[rk] = h.countNearbyArtistsLocked(rk)
		}
	}
	h.mu.RUnlock()

	for cl, rk := range targets {
		frame := protocol.EncodePresence(protocol.PresenceMsg{
			NearbyCount: counts[rk],
			TotalOnline: total,
		})
		cl.enqueue(frame, nil)
	}
}
