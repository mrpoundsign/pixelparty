package world

import (
	"bytes"
	"container/list"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"maps"
	"slices"
	"sync"
	"time"

	"github.com/mrpoundsign/pixelparty/internal/coord"
	"github.com/mrpoundsign/pixelparty/internal/protocol"
	"github.com/mrpoundsign/pixelparty/internal/store"
)

const (
	SparseBlobThreshold = 200
	SparseRAMThreshold  = 1024
	denseRGBBytes       = coord.ChunkSize * coord.ChunkSize * 3
	defaultMaxCached    = 2048
	defaultMaxMissing   = 8192
	defaultTickInterval  = 1 * time.Second
	defaultMaxDirtyAge   = 15 * time.Second
	checkpointInterval   = 60 * time.Second
	visitedFlushInterval = 30 * time.Second
)

var (
	SparseMagic = [4]byte{'P', 'P', 'S', '1'}

	ErrInvalidExportBounds = errors.New("export area out of bounds or exceeds 1920x1080")
	ErrOutOfWorldBounds    = errors.New("coordinates outside world bounds")
	ErrInvalidChunkBlob    = errors.New("corrupt chunk blob")
)

type PixelOp struct {
	X int64
	Y int64
	R uint8
	G uint8
	B uint8
}

type ChunkSnapshot struct {
	Key     coord.ChunkKey
	Version uint64
	PNG     []byte
}

type ChunkWireKind uint8

const (
	WirePNG    ChunkWireKind = 1
	WireSparse ChunkWireKind = 2
)

type ChunkWireSnapshot struct {
	Key     coord.ChunkKey
	Version uint64
	Kind    ChunkWireKind
	PNG     []byte
	Sparse  []protocol.SparsePixel
}

type chunkPixelCopy struct {
	key      coord.ChunkKey
	version  uint64
	nonWhite int
	sparse   map[uint16][3]uint8
	rgb      []byte
}

type chunkEntry struct {
	key          coord.ChunkKey
	version      uint64
	dirty        bool
	firstDirtyAt time.Time
	lastDirtyAt  time.Time
	nonWhite     int
	sparse       map[uint16][3]uint8
	rgb          []byte

	cachedVer    uint64
	cachedKind   ChunkWireKind
	cachedPNG    []byte
	cachedSparse []protocol.SparsePixel

	elem *list.Element
}

func (e *chunkEntry) snapshotCopy() *chunkPixelCopy {
	cp := &chunkPixelCopy{
		key:      e.key,
		version:  e.version,
		nonWhite: e.nonWhite,
	}
	if e.sparse != nil {
		cp.sparse = make(map[uint16][3]uint8, len(e.sparse))
		maps.Copy(cp.sparse, e.sparse)
	} else if e.rgb != nil {
		cp.rgb = make([]byte, len(e.rgb))
		copy(cp.rgb, e.rgb)
	}
	return cp
}

func (e *chunkEntry) promoteToDenseLocked() {
	if e.rgb != nil {
		return
	}
	rgb := newWhiteRGB()
	for pos, c := range e.sparse {
		lx := int(pos & 0xff)
		ly := int(pos >> 8)
		off := (ly*coord.ChunkSize + lx) * 3
		rgb[off] = c[0]
		rgb[off+1] = c[1]
		rgb[off+2] = c[2]
	}
	e.rgb = rgb
	e.sparse = nil
}

// World manages the 64-bit chunked pixel canvas in RAM with a sparse-aware LRU cache,
// lock-free PNG/sparse encoding, idle-debounced write-behind SQLite persistence, and PNG export stitching.
type World struct {
	store          *store.Store
	maxCached      int
	maxMissing     int
	idleFlushDelay time.Duration
	maxDirtyAge    time.Duration
	tickInterval   time.Duration
	encoder        png.Encoder
	blankPNG       []byte

	mu             sync.Mutex
	cache          map[coord.ChunkKey]*chunkEntry
	lru            *list.List
	missing        map[coord.ChunkKey]*list.Element
	missingLRU     *list.List
	flushing       map[coord.ChunkKey]*chunkPixelCopy
	pendingVisited map[coord.ChunkKey]int64

	persistMu sync.Mutex
	stopCh    chan struct{}
	doneCh    chan struct{}
	closeOnce sync.Once
}

func New(st *store.Store, maxCached int, flushInterval time.Duration) *World {
	if maxCached <= 0 {
		maxCached = defaultMaxCached
	}
	idleDelay := 3 * time.Second
	tick := defaultTickInterval
	maxAge := defaultMaxDirtyAge
	if flushInterval > 0 {
		idleDelay = flushInterval
		if flushInterval >= 10*time.Minute {
			tick = flushInterval
			maxAge = flushInterval
		} else {
			if flushInterval < tick {
				tick = flushInterval
			}
			if flushInterval*5 > maxAge {
				maxAge = flushInterval * 5
			}
		}
	}

	w := &World{
		store:          st,
		maxCached:      maxCached,
		maxMissing:     defaultMaxMissing,
		idleFlushDelay: idleDelay,
		maxDirtyAge:    maxAge,
		tickInterval:   tick,
		encoder:        png.Encoder{CompressionLevel: png.BestCompression},
		cache:          make(map[coord.ChunkKey]*chunkEntry, min(maxCached, 256)),
		lru:            list.New(),
		missing:        make(map[coord.ChunkKey]*list.Element, 1024),
		missingLRU:     list.New(),
		flushing:       make(map[coord.ChunkKey]*chunkPixelCopy),
		pendingVisited: make(map[coord.ChunkKey]int64),
		stopCh:         make(chan struct{}),
		doneCh:         make(chan struct{}),
	}

	blank := image.NewPaletted(image.Rect(0, 0, coord.ChunkSize, coord.ChunkSize), color.Palette{color.RGBA{255, 255, 255, 255}})
	w.blankPNG, _ = w.encodeImage(blank)

	go w.flushLoop()
	return w
}

func (w *World) flushLoop() {
	defer close(w.doneCh)
	ticker := time.NewTicker(w.tickInterval)
	defer ticker.Stop()

	lastCheckpoint := time.Now()
	lastVisitedFlush := time.Now()
	for {
		select {
		case now := <-ticker.C:
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			_ = w.flushDue(ctx, now)
			if now.Sub(lastVisitedFlush) >= visitedFlushInterval {
				_ = w.FlushVisited(ctx)
				lastVisitedFlush = now
			}
			if now.Sub(lastCheckpoint) >= checkpointInterval && w.store != nil {
				_ = w.store.Checkpoint(ctx, false)
				lastCheckpoint = now
			}
			cancel()
		case <-w.stopCh:
			return
		}
	}
}

func newWhiteRGB() []byte {
	buf := make([]byte, denseRGBBytes)
	buf[0] = 255
	for i := 1; i < len(buf); i *= 2 {
		copy(buf[i:], buf[:i])
	}
	return buf
}

func (w *World) encodeImage(img image.Image) ([]byte, error) {
	var buf bytes.Buffer
	if err := w.encoder.Encode(&buf, img); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func packRGB(r, g, b uint8) uint32 {
	return uint32(r)<<16 | uint32(g)<<8 | uint32(b)
}

func encodeSnapshotSparsePixels(snap *chunkPixelCopy) []protocol.SparsePixel {
	if snap.nonWhite == 0 {
		return nil
	}
	if snap.sparse != nil {
		keys := make([]uint16, 0, len(snap.sparse))
		for pos := range snap.sparse {
			keys = append(keys, pos)
		}
		slices.Sort(keys)
		out := make([]protocol.SparsePixel, len(keys))
		for i, pos := range keys {
			c := snap.sparse[pos]
			out[i] = protocol.SparsePixel{
				LX: uint8(pos & 0xff),
				LY: uint8(pos >> 8),
				R:  c[0],
				G:  c[1],
				B:  c[2],
			}
		}
		return out
	}

	out := make([]protocol.SparsePixel, 0, snap.nonWhite)
	off := 0
	for y := range coord.ChunkSize {
		for x := range coord.ChunkSize {
			r, g, b := snap.rgb[off], snap.rgb[off+1], snap.rgb[off+2]
			if r != 255 || g != 255 || b != 255 {
				out = append(out, protocol.SparsePixel{
					LX: uint8(x),
					LY: uint8(y),
					R:  r,
					G:  g,
					B:  b,
				})
			}
			off += 3
		}
	}
	return out
}

func encodeSparseBlob(pixels []protocol.SparsePixel) []byte {
	buf := make([]byte, 6+len(pixels)*5)
	copy(buf[0:4], SparseMagic[:])
	binary.BigEndian.PutUint16(buf[4:6], uint16(len(pixels)))
	off := 6
	for _, px := range pixels {
		buf[off] = px.LX
		buf[off+1] = px.LY
		buf[off+2] = px.R
		buf[off+3] = px.G
		buf[off+4] = px.B
		off += 5
	}
	return buf
}

// encodeSnapshotAdaptivePNG encodes a 256x256 chunk as a 1/2/4/8-bit Paletted PNG
// when <= 256 unique colors are present, falling back to 24-bit opaque RGB PNG otherwise.
func (w *World) encodeSnapshotAdaptivePNG(snap *chunkPixelCopy) ([]byte, error) {
	if snap.nonWhite == 0 {
		return w.blankPNG, nil
	}

	colorIdx := make(map[uint32]uint8, 32)
	palette := make(color.Palette, 0, 32)
	tooMany := false

	addColor := func(r, g, b uint8) (uint8, bool) {
		k := packRGB(r, g, b)
		if idx, ok := colorIdx[k]; ok {
			return idx, true
		}
		if len(palette) >= 256 {
			tooMany = true
			return 0, false
		}
		idx := uint8(len(palette))
		colorIdx[k] = idx
		palette = append(palette, color.RGBA{R: r, G: g, B: b, A: 255})
		return idx, true
	}

	if snap.sparse != nil {
		if len(snap.sparse) < coord.ChunkSize*coord.ChunkSize {
			_, _ = addColor(255, 255, 255)
		}
		for _, c := range snap.sparse {
			if _, ok := addColor(c[0], c[1], c[2]); !ok {
				break
			}
		}
		if !tooMany {
			palImg := image.NewPaletted(image.Rect(0, 0, coord.ChunkSize, coord.ChunkSize), palette)
			for pos, c := range snap.sparse {
				lx := int(pos & 0xff)
				ly := int(pos >> 8)
				palImg.Pix[ly*palImg.Stride+lx] = colorIdx[packRGB(c[0], c[1], c[2])]
			}
			return w.encodeImage(palImg)
		}
		rgba := image.NewRGBA(image.Rect(0, 0, coord.ChunkSize, coord.ChunkSize))
		for i := range rgba.Pix {
			rgba.Pix[i] = 255
		}
		for pos, c := range snap.sparse {
			lx := int(pos & 0xff)
			ly := int(pos >> 8)
			off := rgba.PixOffset(lx, ly)
			rgba.Pix[off] = c[0]
			rgba.Pix[off+1] = c[1]
			rgba.Pix[off+2] = c[2]
		}
		return w.encodeImage(rgba)
	}

	// Dense RGB scan
	if snap.nonWhite < coord.ChunkSize*coord.ChunkSize {
		_, _ = addColor(255, 255, 255)
	}
	for off := 0; off < len(snap.rgb); off += 3 {
		if _, ok := addColor(snap.rgb[off], snap.rgb[off+1], snap.rgb[off+2]); !ok {
			break
		}
	}
	if !tooMany {
		palImg := image.NewPaletted(image.Rect(0, 0, coord.ChunkSize, coord.ChunkSize), palette)
		off := 0
		for i := range palImg.Pix {
			palImg.Pix[i] = colorIdx[packRGB(snap.rgb[off], snap.rgb[off+1], snap.rgb[off+2])]
			off += 3
		}
		return w.encodeImage(palImg)
	}
	rgba := image.NewRGBA(image.Rect(0, 0, coord.ChunkSize, coord.ChunkSize))
	srcOff := 0
	for dstOff := 0; dstOff < len(rgba.Pix); dstOff += 4 {
		rgba.Pix[dstOff] = snap.rgb[srcOff]
		rgba.Pix[dstOff+1] = snap.rgb[srcOff+1]
		rgba.Pix[dstOff+2] = snap.rgb[srcOff+2]
		rgba.Pix[dstOff+3] = 255
		srcOff += 3
	}
	return w.encodeImage(rgba)
}

func (w *World) encodeRGBAAdaptivePNG(rgba *image.RGBA) ([]byte, error) {
	colorIdx := make(map[uint32]uint8, 64)
	palette := make(color.Palette, 0, 64)
	tooMany := false

	bounds := rgba.Bounds()
	width := bounds.Dx()
	height := bounds.Dy()
	for y := 0; y < height && !tooMany; y++ {
		off := y * rgba.Stride
		for range width {
			k := packRGB(rgba.Pix[off], rgba.Pix[off+1], rgba.Pix[off+2])
			if _, ok := colorIdx[k]; !ok {
				if len(palette) >= 256 {
					tooMany = true
					break
				}
				colorIdx[k] = uint8(len(palette))
				palette = append(palette, color.RGBA{
					R: rgba.Pix[off],
					G: rgba.Pix[off+1],
					B: rgba.Pix[off+2],
					A: 255,
				})
			}
			off += 4
		}
	}
	if !tooMany {
		palImg := image.NewPaletted(image.Rect(0, 0, width, height), palette)
		for y := range height {
			srcOff := y * rgba.Stride
			dstOff := y * palImg.Stride
			for range width {
				palImg.Pix[dstOff] = colorIdx[packRGB(rgba.Pix[srcOff], rgba.Pix[srcOff+1], rgba.Pix[srcOff+2])]
				srcOff += 4
				dstOff++
			}
		}
		return w.encodeImage(palImg)
	}
	return w.encodeImage(rgba)
}

func decodeChunkBlob(data []byte) (sparse map[uint16][3]uint8, rgb []byte, nonWhite int, err error) {
	if len(data) >= 6 && bytes.Equal(data[:4], SparseMagic[:]) {
		count := int(binary.BigEndian.Uint16(data[4:6]))
		if len(data) != 6+count*5 {
			return nil, nil, 0, fmt.Errorf("%w: sparse len=%d count=%d", ErrInvalidChunkBlob, len(data), count)
		}
		if count <= SparseRAMThreshold {
			sp := make(map[uint16][3]uint8, count)
			off := 6
			for range count {
				lx, ly := data[off], data[off+1]
				r, g, b := data[off+2], data[off+3], data[off+4]
				off += 5
				if r == 255 && g == 255 && b == 255 {
					continue
				}
				pos := uint16(ly)<<8 | uint16(lx)
				if _, exists := sp[pos]; !exists {
					nonWhite++
				}
				sp[pos] = [3]uint8{r, g, b}
			}
			return sp, nil, nonWhite, nil
		}

		dense := newWhiteRGB()
		off := 6
		for range count {
			lx, ly := int(data[off]), int(data[off+1])
			r, g, b := data[off+2], data[off+3], data[off+4]
			off += 5
			pOff := (ly*coord.ChunkSize + lx) * 3
			wasWhite := dense[pOff] == 255 && dense[pOff+1] == 255 && dense[pOff+2] == 255
			isWhite := r == 255 && g == 255 && b == 255
			if wasWhite && !isWhite {
				nonWhite++
			} else if !wasWhite && isWhite {
				nonWhite--
			}
			dense[pOff] = r
			dense[pOff+1] = g
			dense[pOff+2] = b
		}
		return nil, dense, nonWhite, nil
	}

	// Backward-compatible standard PNG decode (32-bit RGBA, 24-bit RGB, or paletted).
	src, decErr := png.Decode(bytes.NewReader(data))
	if decErr != nil {
		return nil, nil, 0, decErr
	}
	rgba, ok := src.(*image.RGBA)
	if !ok || rgba.Bounds().Dx() != coord.ChunkSize || rgba.Bounds().Dy() != coord.ChunkSize {
		rgba = image.NewRGBA(image.Rect(0, 0, coord.ChunkSize, coord.ChunkSize))
		for i := range rgba.Pix {
			rgba.Pix[i] = 255
		}
		draw.Draw(rgba, rgba.Bounds(), src, src.Bounds().Min, draw.Over)
	}

	sp := make(map[uint16][3]uint8, 128)
	var dense []byte
	for y := range coord.ChunkSize {
		off := y * rgba.Stride
		for x := range coord.ChunkSize {
			r, g, b, a := rgba.Pix[off], rgba.Pix[off+1], rgba.Pix[off+2], rgba.Pix[off+3]
			off += 4
			if a < 255 {
				// Composite onto opaque white just in case a legacy chunk has non-opaque alpha.
				inv := uint16(255 - a)
				r = uint8((uint16(r)*uint16(a) + 255*inv) / 255)
				g = uint8((uint16(g)*uint16(a) + 255*inv) / 255)
				b = uint8((uint16(b)*uint16(a) + 255*inv) / 255)
			}
			if r == 255 && g == 255 && b == 255 {
				continue
			}
			nonWhite++
			if dense == nil {
				if nonWhite <= SparseRAMThreshold {
					sp[uint16(y)<<8|uint16(x)] = [3]uint8{r, g, b}
					continue
				}
				dense = newWhiteRGB()
				for pos, col := range sp {
					px := int(pos & 0xff)
					py := int(pos >> 8)
					pOff := (py*coord.ChunkSize + px) * 3
					dense[pOff] = col[0]
					dense[pOff+1] = col[1]
					dense[pOff+2] = col[2]
				}
				sp = nil
			}
			pOff := (y*coord.ChunkSize + x) * 3
			dense[pOff] = r
			dense[pOff+1] = g
			dense[pOff+2] = b
		}
	}
	if dense != nil {
		return nil, dense, nonWhite, nil
	}
	return sp, nil, nonWhite, nil
}

func snapshotToRGBA(snap *chunkPixelCopy) *image.RGBA {
	rgba := image.NewRGBA(image.Rect(0, 0, coord.ChunkSize, coord.ChunkSize))
	for i := range rgba.Pix {
		rgba.Pix[i] = 255
	}
	if snap.sparse != nil {
		for pos, c := range snap.sparse {
			lx := int(pos & 0xff)
			ly := int(pos >> 8)
			off := rgba.PixOffset(lx, ly)
			rgba.Pix[off] = c[0]
			rgba.Pix[off+1] = c[1]
			rgba.Pix[off+2] = c[2]
		}
		return rgba
	}
	srcOff := 0
	for dstOff := 0; dstOff < len(rgba.Pix); dstOff += 4 {
		rgba.Pix[dstOff] = snap.rgb[srcOff]
		rgba.Pix[dstOff+1] = snap.rgb[srcOff+1]
		rgba.Pix[dstOff+2] = snap.rgb[srcOff+2]
		srcOff += 3
	}
	return rgba
}

// GetBlankChunkPNG returns a pre-encoded 256x256 opaque white PNG.
func (w *World) GetBlankChunkPNG() []byte {
	return w.blankPNG
}

// CachedChunkCount returns the number of chunk entries currently held in the LRU cache.
func (w *World) CachedChunkCount() int {
	w.mu.Lock()
	defer w.mu.Unlock()
	return len(w.cache)
}

func (w *World) markMissingLocked(key coord.ChunkKey) {
	if elem, ok := w.missing[key]; ok {
		w.missingLRU.MoveToFront(elem)
		return
	}
	elem := w.missingLRU.PushFront(key)
	w.missing[key] = elem
	for len(w.missing) > w.maxMissing {
		tail := w.missingLRU.Back()
		if tail == nil {
			break
		}
		k := tail.Value.(coord.ChunkKey)
		w.missingLRU.Remove(tail)
		delete(w.missing, k)
	}
}

func (w *World) clearMissingLocked(key coord.ChunkKey) {
	if elem, ok := w.missing[key]; ok {
		w.missingLRU.Remove(elem)
		delete(w.missing, key)
	}
}

func (w *World) putCacheLocked(entry *chunkEntry) (*chunkEntry, []*chunkPixelCopy) {
	w.clearMissingLocked(entry.key)
	if existing, ok := w.cache[entry.key]; ok {
		existing.version = entry.version
		existing.dirty = entry.dirty
		existing.firstDirtyAt = entry.firstDirtyAt
		existing.lastDirtyAt = entry.lastDirtyAt
		existing.nonWhite = entry.nonWhite
		existing.sparse = entry.sparse
		existing.rgb = entry.rgb
		existing.cachedVer = entry.cachedVer
		existing.cachedKind = entry.cachedKind
		existing.cachedPNG = entry.cachedPNG
		existing.cachedSparse = entry.cachedSparse
		w.lru.MoveToFront(existing.elem)
		return existing, nil
	}

	entry.elem = w.lru.PushFront(entry)
	w.cache[entry.key] = entry

	var evicted []*chunkPixelCopy
	for len(w.cache) > w.maxCached {
		tail := w.lru.Back()
		if tail == nil {
			break
		}
		vic := tail.Value.(*chunkEntry)
		w.lru.Remove(tail)
		delete(w.cache, vic.key)
		if vic.dirty {
			snap := vic.snapshotCopy()
			w.flushing[vic.key] = snap
			evicted = append(evicted, snap)
		}
	}
	return entry, evicted
}

func (w *World) persistSnapshots(ctx context.Context, snaps []*chunkPixelCopy) error {
	return w.persistSnapshotsAt(ctx, snaps, time.Now().Unix())
}

func (w *World) persistSnapshotsAt(ctx context.Context, snaps []*chunkPixelCopy, nowUnix int64) error {
	if len(snaps) == 0 {
		return nil
	}

	var upserts []store.ChunkRecord
	var deletes []store.ChunkDelete

	for _, snap := range snaps {
		if snap.nonWhite == 0 {
			deletes = append(deletes, store.ChunkDelete{
				CX:         snap.key.CX,
				CY:         snap.key.CY,
				MaxVersion: snap.version,
			})
			continue
		}
		var blob []byte
		if snap.nonWhite <= SparseBlobThreshold {
			blob = encodeSparseBlob(encodeSnapshotSparsePixels(snap))
		} else {
			var err error
			blob, err = w.encodeSnapshotAdaptivePNG(snap)
			if err != nil {
				return err
			}
		}
		upserts = append(upserts, store.ChunkRecord{
			CX:          snap.key.CX,
			CY:          snap.key.CY,
			Version:     snap.version,
			UpdatedAt:   nowUnix,
			LastVisited: nowUnix,
			PNG:         blob,
		})
	}

	w.persistMu.Lock()
	var err error
	if w.store != nil {
		err = w.store.CommitChunks(ctx, upserts, deletes)
	}
	w.persistMu.Unlock()

	w.mu.Lock()
	defer w.mu.Unlock()
	for _, snap := range snaps {
		if cur, ok := w.flushing[snap.key]; ok && cur.version == snap.version {
			delete(w.flushing, snap.key)
		}
		if err == nil {
			if e, ok := w.cache[snap.key]; ok && e.version == snap.version {
				e.dirty = false
				e.firstDirtyAt = time.Time{}
				e.lastDirtyAt = time.Time{}
				if snap.nonWhite == 0 {
					w.lru.Remove(e.elem)
					delete(w.cache, snap.key)
					w.markMissingLocked(snap.key)
				}
			}
		}
	}
	return err
}

func entryFromSnapshot(snap *chunkPixelCopy) *chunkEntry {
	e := &chunkEntry{
		key:      snap.key,
		version:  snap.version,
		nonWhite: snap.nonWhite,
	}
	if snap.sparse != nil {
		e.sparse = make(map[uint16][3]uint8, len(snap.sparse))
		maps.Copy(e.sparse, snap.sparse)
	} else if snap.rgb != nil {
		e.rgb = make([]byte, len(snap.rgb))
		copy(e.rgb, snap.rgb)
	}
	return e
}

func (w *World) loadChunksForKeys(ctx context.Context, keys []coord.ChunkKey) (map[coord.ChunkKey]struct{}, error) {
	present := make(map[coord.ChunkKey]struct{}, len(keys))
	var needDB []coord.ChunkKey
	var minCX, maxCX, minCY, maxCY int64

	w.mu.Lock()
	for _, key := range keys {
		if e, ok := w.cache[key]; ok {
			w.lru.MoveToFront(e.elem)
			present[key] = struct{}{}
			continue
		}
		if snap, ok := w.flushing[key]; ok {
			_, evicted := w.putCacheLocked(entryFromSnapshot(snap))
			present[key] = struct{}{}
			if len(evicted) > 0 {
				w.mu.Unlock()
				if err := w.persistSnapshots(ctx, evicted); err != nil {
					return nil, err
				}
				w.mu.Lock()
			}
			continue
		}
		if _, isMissing := w.missing[key]; isMissing {
			continue
		}
		if len(needDB) == 0 {
			minCX, maxCX = key.CX, key.CX
			minCY, maxCY = key.CY, key.CY
		} else {
			if key.CX < minCX {
				minCX = key.CX
			}
			if key.CX > maxCX {
				maxCX = key.CX
			}
			if key.CY < minCY {
				minCY = key.CY
			}
			if key.CY > maxCY {
				maxCY = key.CY
			}
		}
		needDB = append(needDB, key)
	}
	w.mu.Unlock()

	if len(needDB) == 0 || w.store == nil {
		return present, nil
	}

	var recs []store.ChunkRecord
	var err error
	if len(needDB) == 1 {
		rec, ok, getErr := w.store.GetChunk(ctx, needDB[0].CX, needDB[0].CY)
		if getErr != nil {
			return nil, getErr
		}
		if ok {
			recs = []store.ChunkRecord{rec}
		}
	} else {
		recs, err = w.store.GetChunksInRange(ctx, minCX, minCY, maxCX, maxCY)
		if err != nil {
			return nil, err
		}
	}

	foundMap := make(map[coord.ChunkKey]store.ChunkRecord, len(recs))
	for _, r := range recs {
		foundMap[coord.ChunkKey{CX: r.CX, CY: r.CY}] = r
	}

	type decodedChunk struct {
		sparse   map[uint16][3]uint8
		rgb      []byte
		nonWhite int
		version  uint64
	}
	decoded := make(map[coord.ChunkKey]decodedChunk, len(recs))
	for k, r := range foundMap {
		sp, rgb, nonWhite, decErr := decodeChunkBlob(r.PNG)
		if decErr != nil {
			return nil, fmt.Errorf("decode chunk (%d,%d): %w", k.CX, k.CY, decErr)
		}
		decoded[k] = decodedChunk{sparse: sp, rgb: rgb, nonWhite: nonWhite, version: r.Version}
	}

	var allEvicted []*chunkPixelCopy
	w.mu.Lock()
	for _, key := range needDB {
		if e, ok := w.cache[key]; ok {
			w.lru.MoveToFront(e.elem)
			present[key] = struct{}{}
			continue
		}
		if snap, ok := w.flushing[key]; ok {
			_, evicted := w.putCacheLocked(entryFromSnapshot(snap))
			present[key] = struct{}{}
			allEvicted = append(allEvicted, evicted...)
			continue
		}
		dc, ok := decoded[key]
		if !ok || dc.nonWhite == 0 {
			w.markMissingLocked(key)
			continue
		}
		entry := &chunkEntry{
			key:      key,
			version:  dc.version,
			nonWhite: dc.nonWhite,
			sparse:   dc.sparse,
			rgb:      dc.rgb,
		}
		_, evicted := w.putCacheLocked(entry)
		present[key] = struct{}{}
		allEvicted = append(allEvicted, evicted...)
	}
	w.mu.Unlock()

	if err := w.persistSnapshots(ctx, allEvicted); err != nil {
		return nil, err
	}
	return present, nil
}

// ApplyPixels mutates one or more world pixels in RAM and marks affected chunks dirty.
// Returns the deduplicated list of touched ChunkKeys.
func (w *World) ApplyPixels(ctx context.Context, ops []PixelOp) ([]coord.ChunkKey, error) {
	if len(ops) == 0 {
		return nil, nil
	}

	byChunk := make(map[coord.ChunkKey][]PixelOp, 8)
	order := make([]coord.ChunkKey, 0, 8)
	for _, op := range ops {
		if !coord.InWorldBounds(op.X) || !coord.InWorldBounds(op.Y) {
			return nil, ErrOutOfWorldBounds
		}
		key := coord.ChunkKey{CX: coord.ChunkOf(op.X), CY: coord.ChunkOf(op.Y)}
		if _, seen := byChunk[key]; !seen {
			order = append(order, key)
		}
		byChunk[key] = append(byChunk[key], op)
	}

	if _, err := w.loadChunksForKeys(ctx, order); err != nil {
		return nil, err
	}

	now := time.Now()
	var allEvicted []*chunkPixelCopy

	w.mu.Lock()
	for _, key := range order {
		entry, ok := w.cache[key]
		if !ok {
			if snap, inFlush := w.flushing[key]; inFlush {
				entry = entryFromSnapshot(snap)
				entry.dirty = true
				entry.firstDirtyAt = now
				entry.lastDirtyAt = now
			} else {
				entry = &chunkEntry{
					key:          key,
					sparse:       make(map[uint16][3]uint8, len(byChunk[key])),
					dirty:        true,
					firstDirtyAt: now,
					lastDirtyAt:  now,
				}
			}
			var evicted []*chunkPixelCopy
			entry, evicted = w.putCacheLocked(entry)
			allEvicted = append(allEvicted, evicted...)
		} else {
			w.lru.MoveToFront(entry.elem)
		}

		for _, op := range byChunk[key] {
			lx := coord.LocalOf(op.X)
			ly := coord.LocalOf(op.Y)
			isWhite := op.R == 255 && op.G == 255 && op.B == 255

			if entry.sparse != nil {
				pos := uint16(ly)<<8 | uint16(lx)
				_, existed := entry.sparse[pos]
				if isWhite {
					if existed {
						delete(entry.sparse, pos)
						entry.nonWhite--
					}
					continue
				}
				if !existed {
					entry.nonWhite++
				}
				entry.sparse[pos] = [3]uint8{op.R, op.G, op.B}
				if entry.nonWhite > SparseRAMThreshold {
					entry.promoteToDenseLocked()
				}
				continue
			}

			off := (ly*coord.ChunkSize + lx) * 3
			wasWhite := entry.rgb[off] == 255 && entry.rgb[off+1] == 255 && entry.rgb[off+2] == 255
			if isWhite {
				if !wasWhite {
					entry.rgb[off] = 255
					entry.rgb[off+1] = 255
					entry.rgb[off+2] = 255
					entry.nonWhite--
				}
				continue
			}
			if wasWhite {
				entry.nonWhite++
			}
			entry.rgb[off] = op.R
			entry.rgb[off+1] = op.G
			entry.rgb[off+2] = op.B
		}

		entry.version++
		entry.dirty = true
		if entry.firstDirtyAt.IsZero() {
			entry.firstDirtyAt = now
		}
		entry.lastDirtyAt = now
		entry.cachedPNG = nil
		entry.cachedSparse = nil
	}
	w.mu.Unlock()

	if err := w.persistSnapshots(ctx, allEvicted); err != nil {
		return nil, err
	}
	return order, nil
}

func boundsToChunkKeys(b coord.Bounds) []coord.ChunkKey {
	minCX := coord.ChunkOf(b.MinX)
	maxCX := coord.ChunkOf(b.MaxX)
	minCY := coord.ChunkOf(b.MinY)
	maxCY := coord.ChunkOf(b.MaxY)
	keys := make([]coord.ChunkKey, 0, (maxCX-minCX+1)*(maxCY-minCY+1))
	for cy := minCY; cy <= maxCY; cy++ {
		for cx := minCX; cx <= maxCX; cx++ {
			keys = append(keys, coord.ChunkKey{CX: cx, CY: cy})
		}
	}
	return keys
}

func chunkIntersection(key coord.ChunkKey, b coord.Bounds) (lx0, ly0, lx1, ly1 int, ok bool) {
	cMinX := coord.ChunkOrigin(key.CX)
	cMaxX := cMinX + coord.ChunkSize - 1
	cMinY := coord.ChunkOrigin(key.CY)
	cMaxY := cMinY + coord.ChunkSize - 1

	ix0 := max(b.MinX, cMinX)
	ix1 := min(b.MaxX, cMaxX)
	iy0 := max(b.MinY, cMinY)
	iy1 := min(b.MaxY, cMaxY)
	if ix0 > ix1 || iy0 > iy1 {
		return 0, 0, 0, 0, false
	}
	return int(ix0 - cMinX), int(iy0 - cMinY), int(ix1 - cMinX), int(iy1 - cMinY), true
}

func (e *chunkEntry) applyNonWhiteLocked(pos uint16, col [3]uint8) {
	if e.sparse != nil {
		if _, existed := e.sparse[pos]; !existed {
			e.nonWhite++
		}
		e.sparse[pos] = col
		if e.nonWhite > SparseRAMThreshold {
			e.promoteToDenseLocked()
		}
		return
	}
	lx := int(pos & 0xff)
	ly := int(pos >> 8)
	off := (ly*coord.ChunkSize + lx) * 3
	if e.rgb[off] == 255 && e.rgb[off+1] == 255 && e.rgb[off+2] == 255 {
		e.nonWhite++
	}
	e.rgb[off] = col[0]
	e.rgb[off+1] = col[1]
	e.rgb[off+2] = col[2]
}

func chunkRegionMatches(sparse map[uint16][3]uint8, rgb []byte, lx0, ly0, lx1, ly1 int, desired map[uint16][3]uint8) bool {
	if sparse == nil && rgb == nil {
		return len(desired) == 0
	}
	if sparse != nil {
		inRegion := 0
		for pos := range sparse {
			lx := int(pos & 0xff)
			ly := int(pos >> 8)
			if lx >= lx0 && lx <= lx1 && ly >= ly0 && ly <= ly1 {
				inRegion++
			}
		}
		if inRegion != len(desired) {
			return false
		}
		for pos, want := range desired {
			got, ok := sparse[pos]
			if !ok || got != want {
				return false
			}
		}
		return true
	}
	for ly := ly0; ly <= ly1; ly++ {
		for lx := lx0; lx <= lx1; lx++ {
			off := (ly*coord.ChunkSize + lx) * 3
			r, g, b := rgb[off], rgb[off+1], rgb[off+2]
			isWhite := r == 255 && g == 255 && b == 255
			want, hasWant := desired[uint16(ly)<<8|uint16(lx)]
			if !hasWant {
				if !isWhite {
					return false
				}
				continue
			}
			if isWhite || r != want[0] || g != want[1] || b != want[2] {
				return false
			}
		}
	}
	return true
}

func countNonWhiteInRegion(sparse map[uint16][3]uint8, rgb []byte, lx0, ly0, lx1, ly1 int) int {
	if sparse != nil {
		n := 0
		for pos := range sparse {
			lx := int(pos & 0xff)
			ly := int(pos >> 8)
			if lx >= lx0 && lx <= lx1 && ly >= ly0 && ly <= ly1 {
				n++
			}
		}
		return n
	}
	if rgb == nil {
		return 0
	}
	n := 0
	for ly := ly0; ly <= ly1; ly++ {
		for lx := lx0; lx <= lx1; lx++ {
			off := (ly*coord.ChunkSize + lx) * 3
			if rgb[off] != 255 || rgb[off+1] != 255 || rgb[off+2] != 255 {
				n++
			}
		}
	}
	return n
}

// RegionStats counts non-white pixels strictly inside b and returns the latest modification Unix timestamp
// across persisted and live cached chunks intersecting b.
func (w *World) RegionStats(ctx context.Context, b coord.Bounds) (nonWhite int, latestUpdatedAt int64, err error) {
	if b.MinX > b.MaxX || b.MinY > b.MaxY || !coord.InWorldBounds(b.MinX) || !coord.InWorldBounds(b.MaxX) || !coord.InWorldBounds(b.MinY) || !coord.InWorldBounds(b.MaxY) {
		return 0, 0, ErrOutOfWorldBounds
	}

	keys := boundsToChunkKeys(b)
	if w.store != nil {
		minCX, maxCX := coord.ChunkOf(b.MinX), coord.ChunkOf(b.MaxX)
		minCY, maxCY := coord.ChunkOf(b.MinY), coord.ChunkOf(b.MaxY)
		recs, dbErr := w.store.GetChunksInRange(ctx, minCX, minCY, maxCX, maxCY)
		if dbErr != nil {
			return 0, 0, dbErr
		}
		for _, rec := range recs {
			if rec.UpdatedAt > latestUpdatedAt {
				latestUpdatedAt = rec.UpdatedAt
			}
		}
	}

	if _, loadErr := w.loadChunksForKeys(ctx, keys); loadErr != nil {
		return 0, 0, loadErr
	}

	w.mu.Lock()
	for _, key := range keys {
		lx0, ly0, lx1, ly1, ok := chunkIntersection(key, b)
		if !ok {
			continue
		}
		if e, exists := w.cache[key]; exists {
			nonWhite += countNonWhiteInRegion(e.sparse, e.rgb, lx0, ly0, lx1, ly1)
			if !e.lastDirtyAt.IsZero() && e.lastDirtyAt.Unix() > latestUpdatedAt {
				latestUpdatedAt = e.lastDirtyAt.Unix()
			}
		} else if snap, inFlush := w.flushing[key]; inFlush {
			nonWhite += countNonWhiteInRegion(snap.sparse, snap.rgb, lx0, ly0, lx1, ly1)
		}
	}
	w.mu.Unlock()
	return nonWhite, latestUpdatedAt, nil
}

// ResetRegion clears all pixels strictly inside b to white and paints ops, preserving any pixels outside b
// in overlapping boundary chunks. Returns the modified chunk keys and whether any chunk changed.
func (w *World) ResetRegion(ctx context.Context, b coord.Bounds, ops []PixelOp) ([]coord.ChunkKey, bool, error) {
	if b.MinX > b.MaxX || b.MinY > b.MaxY || !coord.InWorldBounds(b.MinX) || !coord.InWorldBounds(b.MaxX) || !coord.InWorldBounds(b.MinY) || !coord.InWorldBounds(b.MaxY) {
		return nil, false, ErrOutOfWorldBounds
	}

	desiredByChunk := make(map[coord.ChunkKey]map[uint16][3]uint8, 4)
	for _, op := range ops {
		if !coord.InWorldBounds(op.X) || !coord.InWorldBounds(op.Y) {
			return nil, false, ErrOutOfWorldBounds
		}
		if !b.Contains(op.X, op.Y) {
			return nil, false, ErrOutOfWorldBounds
		}
		if op.R == 255 && op.G == 255 && op.B == 255 {
			continue
		}
		key := coord.ChunkKey{CX: coord.ChunkOf(op.X), CY: coord.ChunkOf(op.Y)}
		m := desiredByChunk[key]
		if m == nil {
			m = make(map[uint16][3]uint8)
			desiredByChunk[key] = m
		}
		pos := uint16(coord.LocalOf(op.Y))<<8 | uint16(coord.LocalOf(op.X))
		m[pos] = [3]uint8{op.R, op.G, op.B}
	}

	keys := boundsToChunkKeys(b)
	if _, err := w.loadChunksForKeys(ctx, keys); err != nil {
		return nil, false, err
	}

	now := time.Now()
	var touched []coord.ChunkKey
	var allEvicted []*chunkPixelCopy

	w.mu.Lock()
	for _, key := range keys {
		lx0, ly0, lx1, ly1, ok := chunkIntersection(key, b)
		if !ok {
			continue
		}
		desired := desiredByChunk[key]
		entry, inCache := w.cache[key]
		if !inCache {
			if snap, inFlush := w.flushing[key]; inFlush {
				var evicted []*chunkPixelCopy
				entry, evicted = w.putCacheLocked(entryFromSnapshot(snap))
				allEvicted = append(allEvicted, evicted...)
			}
		}
		if entry == nil && len(desired) == 0 {
			continue
		}
		if entry != nil && chunkRegionMatches(entry.sparse, entry.rgb, lx0, ly0, lx1, ly1, desired) {
			continue
		}

		if entry == nil {
			entry = &chunkEntry{
				key:          key,
				sparse:       make(map[uint16][3]uint8, len(desired)),
				dirty:        true,
				firstDirtyAt: now,
				lastDirtyAt:  now,
			}
			var evicted []*chunkPixelCopy
			entry, evicted = w.putCacheLocked(entry)
			allEvicted = append(allEvicted, evicted...)
		} else {
			w.lru.MoveToFront(entry.elem)
		}

		// Clear only pixels strictly inside b so perimeter pixels outside b remain intact.
		if entry.sparse != nil {
			for pos := range entry.sparse {
				lx := int(pos & 0xff)
				ly := int(pos >> 8)
				if lx >= lx0 && lx <= lx1 && ly >= ly0 && ly <= ly1 {
					delete(entry.sparse, pos)
					entry.nonWhite--
				}
			}
		} else {
			for ly := ly0; ly <= ly1; ly++ {
				for lx := lx0; lx <= lx1; lx++ {
					off := (ly*coord.ChunkSize + lx) * 3
					if entry.rgb[off] != 255 || entry.rgb[off+1] != 255 || entry.rgb[off+2] != 255 {
						entry.rgb[off] = 255
						entry.rgb[off+1] = 255
						entry.rgb[off+2] = 255
						entry.nonWhite--
					}
				}
			}
		}

		for pos, col := range desired {
			entry.applyNonWhiteLocked(pos, col)
		}

		entry.version++
		entry.dirty = true
		if entry.firstDirtyAt.IsZero() {
			entry.firstDirtyAt = now
		}
		entry.lastDirtyAt = now
		entry.cachedPNG = nil
		entry.cachedSparse = nil
		touched = append(touched, key)
	}
	w.mu.Unlock()

	if err := w.persistSnapshots(ctx, allEvicted); err != nil {
		return nil, false, err
	}
	return touched, len(touched) > 0, nil
}

func (w *World) buildWireSnapshot(snap *chunkPixelCopy) (ChunkWireSnapshot, error) {
	if snap.nonWhite <= SparseBlobThreshold {
		return ChunkWireSnapshot{
			Key:     snap.key,
			Version: snap.version,
			Kind:    WireSparse,
			Sparse:  encodeSnapshotSparsePixels(snap),
		}, nil
	}
	pngBytes, err := w.encodeSnapshotAdaptivePNG(snap)
	if err != nil {
		return ChunkWireSnapshot{}, err
	}
	return ChunkWireSnapshot{
		Key:     snap.key,
		Version: snap.version,
		Kind:    WirePNG,
		PNG:     pngBytes,
	}, nil
}

func cloneWireSnapshot(e *chunkEntry) (ChunkWireSnapshot, bool) {
	if e.cachedVer != e.version {
		return ChunkWireSnapshot{}, false
	}
	if e.cachedKind == WireSparse && e.cachedSparse != nil {
		sp := make([]protocol.SparsePixel, len(e.cachedSparse))
		copy(sp, e.cachedSparse)
		return ChunkWireSnapshot{
			Key:     e.key,
			Version: e.version,
			Kind:    WireSparse,
			Sparse:  sp,
		}, true
	}
	if e.cachedKind == WirePNG && e.cachedPNG != nil {
		out := make([]byte, len(e.cachedPNG))
		copy(out, e.cachedPNG)
		return ChunkWireSnapshot{
			Key:     e.key,
			Version: e.version,
			Kind:    WirePNG,
			PNG:     out,
		}, true
	}
	return ChunkWireSnapshot{}, false
}

func cacheWireSnapshotLocked(e *chunkEntry, ws ChunkWireSnapshot) {
	if e.version != ws.Version {
		return
	}
	e.cachedVer = ws.Version
	e.cachedKind = ws.Kind
	if ws.Kind == WireSparse {
		sp := make([]protocol.SparsePixel, len(ws.Sparse))
		copy(sp, ws.Sparse)
		e.cachedSparse = sp
		e.cachedPNG = nil
	} else {
		p := make([]byte, len(ws.PNG))
		copy(p, ws.PNG)
		e.cachedPNG = p
		e.cachedSparse = nil
	}
}

// GetChunkWire returns the compact wire snapshot (sparse pixel list or adaptive PNG)
// for a non-empty chunk. Empty chunks return (zero, false, nil).
func (w *World) GetChunkWire(ctx context.Context, key coord.ChunkKey) (ChunkWireSnapshot, bool, error) {
	present, err := w.loadChunksForKeys(ctx, []coord.ChunkKey{key})
	if err != nil {
		return ChunkWireSnapshot{}, false, err
	}
	if _, ok := present[key]; !ok {
		return ChunkWireSnapshot{}, false, nil
	}

	var snapCopy *chunkPixelCopy
	w.mu.Lock()
	if e, ok := w.cache[key]; ok {
		if e.nonWhite == 0 {
			w.mu.Unlock()
			return ChunkWireSnapshot{}, false, nil
		}
		if cached, hit := cloneWireSnapshot(e); hit {
			w.mu.Unlock()
			return cached, true, nil
		}
		snapCopy = e.snapshotCopy()
	} else if f, ok := w.flushing[key]; ok {
		if f.nonWhite == 0 {
			w.mu.Unlock()
			return ChunkWireSnapshot{}, false, nil
		}
		snapCopy = f
	}
	w.mu.Unlock()

	if snapCopy == nil {
		return ChunkWireSnapshot{}, false, nil
	}

	ws, err := w.buildWireSnapshot(snapCopy)
	if err != nil {
		return ChunkWireSnapshot{}, false, err
	}

	w.mu.Lock()
	if e, ok := w.cache[key]; ok {
		cacheWireSnapshotLocked(e, ws)
	}
	w.mu.Unlock()
	return ws, true, nil
}

// GetChunkPNG always returns an encoded PNG snapshot for an existing chunk (for HTTP /api/chunk).
// Empty chunks return (zero, false, nil).
func (w *World) GetChunkPNG(ctx context.Context, key coord.ChunkKey) (ChunkSnapshot, bool, error) {
	present, err := w.loadChunksForKeys(ctx, []coord.ChunkKey{key})
	if err != nil {
		return ChunkSnapshot{}, false, err
	}
	if _, ok := present[key]; !ok {
		return ChunkSnapshot{}, false, nil
	}

	var snapCopy *chunkPixelCopy
	w.mu.Lock()
	if e, ok := w.cache[key]; ok {
		if e.nonWhite == 0 {
			w.mu.Unlock()
			return ChunkSnapshot{}, false, nil
		}
		if e.cachedVer == e.version && e.cachedPNG != nil {
			out := make([]byte, len(e.cachedPNG))
			copy(out, e.cachedPNG)
			ver := e.version
			w.mu.Unlock()
			return ChunkSnapshot{Key: key, Version: ver, PNG: out}, true, nil
		}
		snapCopy = e.snapshotCopy()
	} else if f, ok := w.flushing[key]; ok {
		if f.nonWhite == 0 {
			w.mu.Unlock()
			return ChunkSnapshot{}, false, nil
		}
		snapCopy = f
	}
	w.mu.Unlock()

	if snapCopy == nil {
		return ChunkSnapshot{}, false, nil
	}

	pngBytes, err := w.encodeSnapshotAdaptivePNG(snapCopy)
	if err != nil {
		return ChunkSnapshot{}, false, err
	}

	w.mu.Lock()
	if e, ok := w.cache[key]; ok && e.version == snapCopy.version && e.cachedPNG == nil {
		p := make([]byte, len(pngBytes))
		copy(p, pngBytes)
		e.cachedPNG = p
		if e.cachedVer != e.version {
			e.cachedVer = e.version
			e.cachedKind = WirePNG
		}
	}
	w.mu.Unlock()

	return ChunkSnapshot{Key: key, Version: snapCopy.version, PNG: pngBytes}, true, nil
}

// GetExistingChunksInRect returns wire snapshots (sparse or adaptive PNG) for all non-empty chunks
// within [minCX..maxCX] x [minCY..maxCY], performing zero encoding while holding w.mu.
func (w *World) GetExistingChunksInRect(ctx context.Context, minCX, minCY, maxCX, maxCY int64) ([]ChunkWireSnapshot, error) {
	if minCX > maxCX || minCY > maxCY {
		return nil, nil
	}
	keys := make([]coord.ChunkKey, 0, (maxCX-minCX+1)*(maxCY-minCY+1))
	for cy := minCY; cy <= maxCY; cy++ {
		for cx := minCX; cx <= maxCX; cx++ {
			keys = append(keys, coord.ChunkKey{CX: cx, CY: cy})
		}
	}

	present, err := w.loadChunksForKeys(ctx, keys)
	if err != nil {
		return nil, err
	}
	if len(present) == 0 {
		return nil, nil
	}

	results := make([]ChunkWireSnapshot, 0, len(present))
	var needEncode []*chunkPixelCopy

	w.mu.Lock()
	for _, key := range keys {
		if e, ok := w.cache[key]; ok {
			if e.nonWhite == 0 {
				continue
			}
			if cached, hit := cloneWireSnapshot(e); hit {
				results = append(results, cached)
			} else {
				needEncode = append(needEncode, e.snapshotCopy())
			}
			continue
		}
		if f, ok := w.flushing[key]; ok && f.nonWhite > 0 {
			needEncode = append(needEncode, f)
		}
	}
	w.mu.Unlock()

	if len(needEncode) == 0 {
		return results, nil
	}

	encoded := make([]ChunkWireSnapshot, 0, len(needEncode))
	for _, snap := range needEncode {
		ws, err := w.buildWireSnapshot(snap)
		if err != nil {
			return nil, err
		}
		encoded = append(encoded, ws)
		results = append(results, ws)
	}

	w.mu.Lock()
	for _, ws := range encoded {
		if e, ok := w.cache[ws.Key]; ok {
			cacheWireSnapshotLocked(e, ws)
		}
	}
	w.mu.Unlock()

	return results, nil
}

// ExportPNG stitches all overlapping chunks (including live un-flushed in-memory edits)
// into a PNG for [x, x+width-1] x [y, y+height-1], up to 1920x1080.
func (w *World) ExportPNG(ctx context.Context, x, y int64, width, height int) ([]byte, error) {
	if width < 1 || width > coord.MaxExportW || height < 1 || height > coord.MaxExportH {
		return nil, fmt.Errorf("%w: %dx%d", ErrInvalidExportBounds, width, height)
	}
	if !coord.InWorldBounds(x) || !coord.InWorldBounds(y) {
		return nil, ErrInvalidExportBounds
	}
	maxX := x + int64(width) - 1
	maxY := y + int64(height) - 1
	if !coord.InWorldBounds(maxX) || !coord.InWorldBounds(maxY) {
		return nil, ErrInvalidExportBounds
	}

	minCX := coord.ChunkOf(x)
	maxCX := coord.ChunkOf(maxX)
	minCY := coord.ChunkOf(y)
	maxCY := coord.ChunkOf(maxY)

	keys := make([]coord.ChunkKey, 0, (maxCX-minCX+1)*(maxCY-minCY+1))
	for cy := minCY; cy <= maxCY; cy++ {
		for cx := minCX; cx <= maxCX; cx++ {
			keys = append(keys, coord.ChunkKey{CX: cx, CY: cy})
		}
	}

	if _, err := w.loadChunksForKeys(ctx, keys); err != nil {
		return nil, err
	}

	snaps := make(map[coord.ChunkKey]*chunkPixelCopy, len(keys))
	w.mu.Lock()
	for _, key := range keys {
		if e, ok := w.cache[key]; ok {
			if e.nonWhite > 0 {
				snaps[key] = e.snapshotCopy()
			}
		} else if f, ok := w.flushing[key]; ok && f.nonWhite > 0 {
			snaps[key] = f
		}
	}
	w.mu.Unlock()

	dst := image.NewRGBA(image.Rect(0, 0, width, height))
	for i := range dst.Pix {
		dst.Pix[i] = 255
	}

	for key, snap := range snaps {
		cMinX := coord.ChunkOrigin(key.CX)
		cMaxX := cMinX + coord.ChunkSize - 1
		cMinY := coord.ChunkOrigin(key.CY)
		cMaxY := cMinY + coord.ChunkSize - 1

		ix0 := max(x, cMinX)
		ix1 := min(maxX, cMaxX)
		iy0 := max(y, cMinY)
		iy1 := min(maxY, cMaxY)
		if ix0 > ix1 || iy0 > iy1 {
			continue
		}

		chunkImg := snapshotToRGBA(snap)
		dstRect := image.Rect(int(ix0-x), int(iy0-y), int(ix1-x+1), int(iy1-y+1))
		srcPt := image.Pt(int(ix0-cMinX), int(iy0-cMinY))
		draw.Draw(dst, dstRect, chunkImg, srcPt, draw.Src)
	}

	return w.encodeRGBAAdaptivePNG(dst)
}

func (w *World) flushDue(ctx context.Context, now time.Time) error {
	w.mu.Lock()
	var snaps []*chunkPixelCopy
	for _, entry := range w.cache {
		if !entry.dirty {
			continue
		}
		if now.Sub(entry.lastDirtyAt) < w.idleFlushDelay && now.Sub(entry.firstDirtyAt) < w.maxDirtyAge {
			continue
		}
		snap := entry.snapshotCopy()
		w.flushing[entry.key] = snap
		snaps = append(snaps, snap)
	}
	w.mu.Unlock()

	return w.persistSnapshots(ctx, snaps)
}

// FlushDirty encodes and persists all modified chunks in RAM to SQLite immediately.
func (w *World) FlushDirty(ctx context.Context) error {
	w.mu.Lock()
	var snaps []*chunkPixelCopy
	for _, entry := range w.cache {
		if !entry.dirty {
			continue
		}
		snap := entry.snapshotCopy()
		w.flushing[entry.key] = snap
		snaps = append(snaps, snap)
	}
	w.mu.Unlock()

	return w.persistSnapshots(ctx, snaps)
}

// Close stops the background flusher, persists all remaining dirty chunks, and truncates the SQLite WAL.
func (w *World) Close(ctx context.Context) error {
	w.closeOnce.Do(func() {
		close(w.stopCh)
	})
	<-w.doneCh
	err := w.FlushVisited(ctx)
	if flushErr := w.FlushDirty(ctx); err == nil {
		err = flushErr
	}
	if w.store != nil {
		if cpErr := w.store.Checkpoint(ctx, true); err == nil {
			err = cpErr
		}
	}
	return err
}

// MarkVisited records that existing chunks were viewed at t; timestamps are flushed periodically to SQLite.
func (w *World) MarkVisited(at time.Time, keys ...coord.ChunkKey) {
	if w.store == nil || len(keys) == 0 {
		return
	}
	ts := at.Unix()
	w.mu.Lock()
	for _, k := range keys {
		if ts > w.pendingVisited[k] {
			w.pendingVisited[k] = ts
		}
	}
	w.mu.Unlock()
}

// FlushVisited persists queued chunk view timestamps to SQLite.
func (w *World) FlushVisited(ctx context.Context) error {
	if w.store == nil {
		return nil
	}
	w.mu.Lock()
	if len(w.pendingVisited) == 0 {
		w.mu.Unlock()
		return nil
	}
	batch := w.pendingVisited
	w.pendingVisited = make(map[coord.ChunkKey]int64)
	w.mu.Unlock()

	w.persistMu.Lock()
	err := w.store.TouchChunksVisited(ctx, batch)
	w.persistMu.Unlock()
	if err != nil {
		w.mu.Lock()
		for k, ts := range batch {
			if ts > w.pendingVisited[k] {
				w.pendingVisited[k] = ts
			}
		}
		w.mu.Unlock()
	}
	return err
}

type localRect struct {
	lx0, ly0, lx1, ly1 int
}

func isLocalProtected(lx, ly int, rects []localRect) bool {
	for _, r := range rects {
		if lx >= r.lx0 && lx <= r.lx1 && ly >= r.ly0 && ly <= r.ly1 {
			return true
		}
	}
	return false
}

// ExpireResult summarizes one sweep of unvisited, unclaimed chunk expiration.
type ExpireResult struct {
	CheckedChunks   int
	DeletedChunks   int
	TrimmedChunks   int
	ProtectedChunks int
	ClearedPixels   int
	ChangedChunks   []coord.ChunkKey
}

// ExpireStaleChunks clears stored chunks not visited or modified since cutoff, while preserving
// active viewer chunks and all pixels covered by bounds returned from protectedFn (such as claims and starter area).
func (w *World) ExpireStaleChunks(
	ctx context.Context,
	now time.Time,
	cutoff time.Time,
	activeKeys map[coord.ChunkKey]struct{},
	protectedFn func(chunkBounds coord.Bounds) []coord.Bounds,
	maxChunks int,
) (ExpireResult, error) {
	var res ExpireResult
	if w.store == nil {
		return res, nil
	}
	if maxChunks <= 0 {
		maxChunks = 256
	}
	if err := w.FlushVisited(ctx); err != nil {
		return res, err
	}

	stale, err := w.store.ListStaleChunks(ctx, cutoff.Unix(), maxChunks)
	if err != nil {
		return res, err
	}
	if len(stale) == 0 {
		return res, nil
	}

	nowUnix := now.Unix()
	var (
		deletes    []store.ChunkDelete
		deletedKeys []coord.ChunkKey
		toPersist  []*chunkPixelCopy
		toTouch    = make(map[coord.ChunkKey]int64)
	)

	for _, sc := range stale {
		res.CheckedChunks++
		key := coord.ChunkKey{CX: sc.CX, CY: sc.CY}
		if _, active := activeKeys[key]; active {
			toTouch[key] = nowUnix
			res.ProtectedChunks++
			continue
		}

		cMinX := coord.ChunkOrigin(key.CX)
		cMinY := coord.ChunkOrigin(key.CY)
		chunkBounds := coord.Bounds{
			MinX: cMinX,
			MinY: cMinY,
			MaxX: cMinX + coord.ChunkSize - 1,
			MaxY: cMinY + coord.ChunkSize - 1,
		}

		var localRects []localRect
		fullChunkProtected := false
		if protectedFn != nil {
			for _, pb := range protectedFn(chunkBounds) {
				lx0, ly0, lx1, ly1, ok := chunkIntersection(key, pb)
				if !ok {
					continue
				}
				if lx0 == 0 && ly0 == 0 && lx1 == coord.ChunkMask && ly1 == coord.ChunkMask {
					fullChunkProtected = true
					break
				}
				localRects = append(localRects, localRect{lx0: lx0, ly0: ly0, lx1: lx1, ly1: ly1})
			}
		}

		if fullChunkProtected {
			toTouch[key] = nowUnix
			res.ProtectedChunks++
			continue
		}

		if len(localRects) == 0 {
			skip := false
			w.mu.Lock()
			if _, flushing := w.flushing[key]; flushing {
				skip = true
			} else if e, inCache := w.cache[key]; inCache {
				if e.dirty || e.version > sc.Version {
					skip = true
				} else {
					w.lru.Remove(e.elem)
					delete(w.cache, key)
				}
			}
			w.mu.Unlock()
			if skip {
				continue
			}
			deletes = append(deletes, store.ChunkDelete{CX: sc.CX, CY: sc.CY, MaxVersion: sc.Version})
			deletedKeys = append(deletedKeys, key)
			res.DeletedChunks++
			res.ChangedChunks = append(res.ChangedChunks, key)
			continue
		}

		// Partial protection: load chunk and erase only pixels outside protected bounds.
		present, loadErr := w.loadChunksForKeys(ctx, []coord.ChunkKey{key})
		if loadErr != nil {
			return res, loadErr
		}
		if _, ok := present[key]; !ok {
			toTouch[key] = nowUnix
			res.ProtectedChunks++
			continue
		}

		w.mu.Lock()
		entry, inCache := w.cache[key]
		if !inCache || entry.dirty || entry.version > sc.Version {
			w.mu.Unlock()
			continue
		}
		w.lru.MoveToFront(entry.elem)

		cleared := 0
		if entry.sparse != nil {
			for pos := range entry.sparse {
				lx := int(pos & 0xff)
				ly := int(pos >> 8)
				if !isLocalProtected(lx, ly, localRects) {
					delete(entry.sparse, pos)
					entry.nonWhite--
					cleared++
				}
			}
		} else if entry.rgb != nil {
			for ly := range coord.ChunkSize {
				for lx := range coord.ChunkSize {
					if isLocalProtected(lx, ly, localRects) {
						continue
					}
					off := (ly*coord.ChunkSize + lx) * 3
					if entry.rgb[off] != 255 || entry.rgb[off+1] != 255 || entry.rgb[off+2] != 255 {
						entry.rgb[off] = 255
						entry.rgb[off+1] = 255
						entry.rgb[off+2] = 255
						entry.nonWhite--
						cleared++
					}
				}
			}
		}

		if cleared == 0 {
			w.mu.Unlock()
			toTouch[key] = nowUnix
			res.ProtectedChunks++
			continue
		}

		entry.version++
		entry.dirty = true
		if entry.firstDirtyAt.IsZero() {
			entry.firstDirtyAt = now
		}
		entry.lastDirtyAt = now
		entry.cachedPNG = nil
		entry.cachedSparse = nil
		snap := entry.snapshotCopy()
		w.flushing[key] = snap
		toPersist = append(toPersist, snap)
		w.mu.Unlock()

		res.ClearedPixels += cleared
		res.ChangedChunks = append(res.ChangedChunks, key)
		if snap.nonWhite == 0 {
			res.DeletedChunks++
		} else {
			res.TrimmedChunks++
		}
	}

	if len(deletes) > 0 {
		w.persistMu.Lock()
		delErr := w.store.CommitChunks(ctx, nil, deletes)
		w.persistMu.Unlock()
		if delErr != nil {
			return res, delErr
		}
		w.mu.Lock()
		for _, k := range deletedKeys {
			if _, readded := w.cache[k]; !readded {
				w.markMissingLocked(k)
			}
		}
		w.mu.Unlock()
	}

	if len(toPersist) > 0 {
		if persistErr := w.persistSnapshotsAt(ctx, toPersist, nowUnix); persistErr != nil {
			return res, persistErr
		}
	}

	if len(toTouch) > 0 {
		w.persistMu.Lock()
		touchErr := w.store.TouchChunksVisited(ctx, toTouch)
		w.persistMu.Unlock()
		if touchErr != nil {
			return res, touchErr
		}
	}

	return res, nil
}
