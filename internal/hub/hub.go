package hub

import (
	"context"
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

	"github.com/mrpoundsign/pixelparty/internal/claims"
	"github.com/mrpoundsign/pixelparty/internal/coord"
	"github.com/mrpoundsign/pixelparty/internal/protocol"
	"github.com/mrpoundsign/pixelparty/internal/raster"
	"github.com/mrpoundsign/pixelparty/internal/store"
	"github.com/mrpoundsign/pixelparty/internal/world"
)

const (
	sendQueueSize       = 128
	maxReadBytes        = 64 * 1024
	writeTimeout        = 10 * time.Second
	viewportEditMargin  = int64(256)
	chatHistoryLimit    = 50
	maxSentChunkTracked = 512
)

type rateBucket struct {
	tokens   float64
	max      float64
	rate     float64 // tokens per second
	lastTime time.Time
}

func newRateBucket(maxTokens, refillPerSec float64) rateBucket {
	return rateBucket{
		tokens:   maxTokens,
		max:      maxTokens,
		rate:     refillPerSec,
		lastTime: time.Now(),
	}
}

func (b *rateBucket) allow(cost float64) bool {
	now := time.Now()
	elapsed := now.Sub(b.lastTime).Seconds()
	b.lastTime = now
	if elapsed > 0 {
		b.tokens = min(b.max, b.tokens+elapsed*b.rate)
	}
	if b.tokens < cost {
		return false
	}
	b.tokens -= cost
	return true
}

type Client struct {
	hub  *Hub
	conn *websocket.Conn
	id   uint32

	send         chan []byte
	resyncNotify chan struct{}
	done         chan struct{}
	closeOnce    sync.Once

	resyncMu     sync.Mutex
	resyncChunks map[coord.ChunkKey]struct{}

	// Protected by hub.mu
	readOnly    bool
	username    string
	hasViewport bool
	camX        int64
	camY        int64
	viewW       uint16
	viewH       uint16
	minCX       int64
	maxCX       int64
	minCY       int64
	maxCY       int64
	region      coord.RegionKey

	// Only accessed by the single readLoop goroutine of this client
	sentChunks     map[coord.ChunkKey]uint64
	drawBucket     rateBucket
	chatBucket     rateBucket
	lastCursorSent time.Time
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

// Hub coordinates WebSocket clients, spatial chunk subscriptions, regional chat, and presence.
type Hub struct {
	world  *world.World
	store  *store.Store
	claims atomic.Pointer[claims.Manager]
	nextID atomic.Uint32

	mu         sync.RWMutex
	clients    map[*Client]struct{}
	chunkSubs  map[coord.ChunkKey]map[*Client]struct{}
	regionSubs map[coord.RegionKey]map[*Client]struct{}
}

func New(w *world.World, st *store.Store) *Hub {
	return &Hub{
		world:      w,
		store:      st,
		clients:    make(map[*Client]struct{}),
		chunkSubs:  make(map[coord.ChunkKey]map[*Client]struct{}),
		regionSubs: make(map[coord.RegionKey]map[*Client]struct{}),
	}
}

func (h *Hub) SetClaims(cm *claims.Manager) {
	h.claims.Store(cm)
}

func (h *Hub) BroadcastClaimsChanged() {
	frame := protocol.EncodeClaimsChanged()
	h.mu.RLock()
	targets := make([]*Client, 0, len(h.clients))
	for cl := range h.clients {
		if cl.readOnly {
			continue
		}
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

func (h *Hub) HandleWS(w http.ResponseWriter, r *http.Request) {
	conn, err := websocket.Accept(w, r, nil)
	if err != nil {
		return
	}
	conn.SetReadLimit(maxReadBytes)

	readOnly := r.URL.Query().Get("mode") == "overlay"
	id := h.nextID.Add(1)
	client := &Client{
		hub:          h,
		conn:         conn,
		id:           id,
		readOnly:     readOnly,
		username:     defaultUsername(id),
		send:         make(chan []byte, sendQueueSize),
		resyncNotify: make(chan struct{}, 1),
		done:         make(chan struct{}),
		resyncChunks: make(map[coord.ChunkKey]struct{}),
		sentChunks:   make(map[coord.ChunkKey]uint64),
		drawBucket:   newRateBucket(200, 200),
		chatBucket:   newRateBucket(5, 1),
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
	for {
		select {
		case <-c.done:
			return
		case <-ctx.Done():
			return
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
		if count >= 24 {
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
	rawName, err := protocol.DecodeHello(data)
	if err != nil {
		c.sendError("invalid hello frame")
		return
	}
	clean := sanitizeUsername(rawName, c.id)

	c.hub.mu.Lock()
	c.username = clean
	c.hub.mu.Unlock()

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

	camX := coord.ClampWorld(msg.CamX)
	if camX > coord.MaxWorld-int64(vw)+1 {
		camX = coord.MaxWorld - int64(vw) + 1
	}
	camY := coord.ClampWorld(msg.CamY)
	if camY > coord.MaxWorld-int64(vh)+1 {
		camY = coord.MaxWorld - int64(vh) + 1
	}

	minCX := coord.ChunkOf(camX)
	maxCX := coord.ChunkOf(camX + int64(vw) - 1)
	minCY := coord.ChunkOf(camY)
	maxCY := coord.ChunkOf(camY + int64(vh) - 1)

	centerX := camX + int64(vw)/2
	centerY := camY + int64(vh)/2
	newRegion := coord.RegionOfPoint(centerX, centerY)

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
	maxX := camX + int64(vw) - 1 + viewportEditMargin
	if maxX > coord.MaxWorld {
		maxX = coord.MaxWorld
	}
	minY := camY - viewportEditMargin
	if camY < coord.MinWorld+viewportEditMargin {
		minY = coord.MinWorld
	}
	maxY := camY + int64(vh) - 1 + viewportEditMargin
	if maxY > coord.MaxWorld {
		maxY = coord.MaxWorld
	}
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

func (c *Client) enforceClaims(username string, ops []world.PixelOp) bool {
	cm := c.hub.claims.Load()
	if cm == nil {
		return true
	}
	if owner, blocked := cm.CheckBlocked(username, ops); blocked {
		c.sendError("Area is protected by " + owner + "'s claim")
		c.resyncPixelOps(ops)
		return false
	}
	return true
}

func (c *Client) handlePixelBatch(ctx context.Context, data []byte) {
	if !c.drawBucket.allow(1) {
		c.sendError("drawing rate limit exceeded")
		return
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

	if !c.enforceClaims(username, ops) {
		return
	}

	touched, err := c.hub.world.ApplyPixels(ctx, ops)
	if err != nil {
		c.sendError("failed to apply pixels")
		return
	}

	frame, err := protocol.EncodePixelBatchBroadcast(msg)
	if err != nil {
		return
	}
	c.hub.broadcastToChunks(touched, frame, c)
}

func (c *Client) handleShape(ctx context.Context, data []byte) {
	if !c.drawBucket.allow(2) {
		c.sendError("drawing rate limit exceeded")
		return
	}

	msg, err := protocol.DecodeShape(data)
	if err != nil {
		c.sendError("invalid shape frame")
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

	if msg.Size < 1 {
		msg.Size = 1
	} else if msg.Size > raster.MaxBrushSize {
		msg.Size = raster.MaxBrushSize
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

	if !c.enforceClaims(username, ops) {
		return
	}

	touched, err := c.hub.world.ApplyPixels(ctx, ops)
	if err != nil {
		c.sendError("failed to apply shape")
		return
	}

	frame, err := protocol.EncodeShapeBroadcast(msg)
	if err != nil {
		return
	}
	c.hub.broadcastToChunks(touched, frame, c)
}

func (c *Client) handleStroke(ctx context.Context, data []byte) {
	if !c.drawBucket.allow(1) {
		c.sendError("drawing rate limit exceeded")
		return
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

	rasterPts, err := raster.RasterizeStroke(pts, msg.Size)
	if err != nil {
		c.sendError(err.Error())
		return
	}

	ops := make([]world.PixelOp, len(rasterPts))
	for i, pt := range rasterPts {
		ops[i] = world.PixelOp{X: pt.X, Y: pt.Y, R: msg.R, G: msg.G, B: msg.B}
	}

	if !c.enforceClaims(username, ops) {
		return
	}

	touched, err := c.hub.world.ApplyPixels(ctx, ops)
	if err != nil {
		c.sendError("failed to apply stroke")
		return
	}

	frame, err := protocol.EncodeStrokeBroadcast(msg)
	if err != nil {
		return
	}
	c.hub.broadcastToChunks(touched, frame, c)
}

func (c *Client) handleChatSend(ctx context.Context, data []byte) {
	if !c.chatBucket.allow(1) {
		c.sendError("chat rate limit exceeded")
		return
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
