package coord

import (
	"crypto/sha256"
	"encoding/binary"
	"math"
	"strconv"
	"strings"
	"unicode"
)

const (
	ChunkShift   = 8
	ChunkSize    = 1 << ChunkShift // 256
	ChunkMask    = ChunkSize - 1   // 255
	RegionShift  = 11
	RegionSize   = 1 << RegionShift // 2048 (8x8 chunks)
	MaxViewportW = 800
	MaxViewportH = 600
	MaxExportW   = 1920
	MaxExportH   = 1080
	MaxClaimW    = 512
	MaxClaimH    = 512
	GuardMargin  = int64(1 << 20) // 1,048,576 guard margin against int64 overflow
	MinWorld     = math.MinInt64 + GuardMargin
	MaxWorld     = math.MaxInt64 - GuardMargin
)

// ChunkKey identifies a 256x256 chunk in 64-bit world space.
type ChunkKey struct {
	CX int64
	CY int64
}

// RegionKey identifies a 2048x2048 regional chat cell in 64-bit world space.
type RegionKey struct {
	RX int64
	RY int64
}

// Bounds represents an inclusive 2D rectangular region in 64-bit world coordinates.
type Bounds struct {
	MinX int64
	MinY int64
	MaxX int64
	MaxY int64
}

// Contains reports whether (x, y) lies inside b (inclusive).
func (b Bounds) Contains(x, y int64) bool {
	return x >= b.MinX && x <= b.MaxX && y >= b.MinY && y <= b.MaxY
}

// Overlaps reports whether b and other share at least one pixel.
func (b Bounds) Overlaps(other Bounds) bool {
	return b.MinX <= other.MaxX && b.MaxX >= other.MinX && b.MinY <= other.MaxY && b.MaxY >= other.MinY
}

// Width returns the horizontal pixel span of b.
func (b Bounds) Width() int64 {
	if b.MaxX < b.MinX {
		return 0
	}
	diff := uint64(b.MaxX-b.MinX) + 1
	if diff > math.MaxInt64 {
		return math.MaxInt64
	}
	return int64(diff)
}

// Height returns the vertical pixel span of b.
func (b Bounds) Height() int64 {
	if b.MaxY < b.MinY {
		return 0
	}
	diff := uint64(b.MaxY-b.MinY) + 1
	if diff > math.MaxInt64 {
		return math.MaxInt64
	}
	return int64(diff)
}

// ClampViewport clamps viewport dimensions and camera origin to fit completely inside b.
func (b Bounds) ClampViewport(camX, camY int64, vw, vh uint16) (int64, int64, uint16, uint16) {
	if vw < 1 {
		vw = 1
	}
	if vh < 1 {
		vh = 1
	}
	if w := b.Width(); w > 0 && int64(vw) > w {
		vw = uint16(w)
	}
	if h := b.Height(); h > 0 && int64(vh) > h {
		vh = uint16(h)
	}
	if camX < b.MinX {
		camX = b.MinX
	}
	if maxCamX := b.MaxX - int64(vw) + 1; camX > maxCamX {
		camX = maxCamX
	}
	if camY < b.MinY {
		camY = b.MinY
	}
	if maxCamY := b.MaxY - int64(vh) + 1; camY > maxCamY {
		camY = maxCamY
	}
	return camX, camY, vw, vh
}

func axisStarterBounds(center, size, half int64) (int64, int64) {
	center = ClampWorld(center)
	var minV int64
	if center < MinWorld+half {
		minV = MinWorld
	} else {
		minV = center - half
	}
	var maxV int64
	if minV >= 0 {
		if size-1 > MaxWorld-minV {
			maxV = MaxWorld
		} else {
			maxV = minV + size - 1
		}
	} else {
		distToMax := uint64(MaxWorld) - uint64(minV)
		if uint64(size-1) > distToMax {
			maxV = MaxWorld
		} else {
			maxV = minV + size - 1
		}
	}
	return minV, maxV
}

// StarterBoundsAt returns a square starter bounding box centered on (centerX, centerY).
// When size <= 0, starter bounds are disabled and the second return value is false.
func StarterBoundsAt(centerX, centerY, size int64) (Bounds, bool) {
	if size <= 0 {
		return Bounds{}, false
	}
	half := size / 2
	minX, maxX := axisStarterBounds(centerX, size, half)
	minY, maxY := axisStarterBounds(centerY, size, half)
	return Bounds{
		MinX: minX,
		MinY: minY,
		MaxX: maxX,
		MaxY: maxY,
	}, true
}

// StarterBounds returns a square starter bounding box centered near (0, 0).
// When size <= 0, starter bounds are disabled and the second return value is false.
func StarterBounds(size int64) (Bounds, bool) {
	return StarterBoundsAt(0, 0, size)
}

// StarterBoundsForTag returns a square starter bounding box centered on the hashed coordinates
// of rawTag (or (0, 0) when rawTag is empty or invalid).
func StarterBoundsForTag(rawTag string, size int64) (bounds Bounds, centerX, centerY int64, tag string, ok bool) {
	if size <= 0 {
		return Bounds{}, 0, 0, "", false
	}
	if strings.TrimSpace(rawTag) == "" {
		b, bOK := StarterBoundsAt(0, 0, size)
		return b, 0, 0, "", bOK
	}
	normTag, cx, cy, hOK := HashBookmark(rawTag)
	if !hOK {
		b, bOK := StarterBoundsAt(0, 0, size)
		return b, 0, 0, "", bOK
	}
	b, bOK := StarterBoundsAt(cx, cy, size)
	return b, cx, cy, normTag, bOK
}

// ClampWorld clamps v into the safe 64-bit world bounds [MinWorld, MaxWorld].
func ClampWorld(v int64) int64 {
	if v < MinWorld {
		return MinWorld
	}
	if v > MaxWorld {
		return MaxWorld
	}
	return v
}

// InWorldBounds reports whether v lies within [MinWorld, MaxWorld].
func InWorldBounds(v int64) bool {
	return v >= MinWorld && v <= MaxWorld
}

// ChunkOf returns the floor-divided chunk coordinate for world coordinate v.
// Arithmetic right shift handles both positive and negative coordinates cleanly.
func ChunkOf(v int64) int64 {
	return v >> ChunkShift
}

// LocalOf returns the non-negative in-chunk pixel offset [0, 255] for world coordinate v.
func LocalOf(v int64) int {
	return int(v & ChunkMask)
}

// ChunkOrigin returns the top-left world coordinate of chunk coordinate c.
func ChunkOrigin(c int64) int64 {
	return c << ChunkShift
}

// RegionOf returns the floor-divided regional chat cell coordinate for world coordinate v.
func RegionOf(v int64) int64 {
	return v >> RegionShift
}

// RegionOfPoint returns the RegionKey containing world coordinates (x, y).
func RegionOfPoint(x, y int64) RegionKey {
	return RegionKey{RX: RegionOf(x), RY: RegionOf(y)}
}

// NormalizeTag cleans a hashtag bookmark string by trimming whitespace,
// stripping leading '#' prefixes, rejecting control characters, lowercasing,
// and truncating to 64 runes. Returns "" if empty or invalid.
func NormalizeTag(raw string) string {
	s := strings.TrimSpace(raw)
	s = strings.TrimLeft(s, "#")
	s = strings.TrimSpace(s)
	if s == "" {
		return ""
	}
	for _, r := range s {
		if unicode.IsControl(r) {
			return ""
		}
	}
	s = strings.ToLower(s)
	runes := []rune(s)
	if len(runes) > 64 {
		s = string(runes[:64])
	}
	return s
}

// HashBookmark deterministically maps a hashtag to a 64-bit (x, y) world coordinate
// using SHA-256 over the normalized UTF-8 tag.
func HashBookmark(raw string) (tag string, x, y int64, ok bool) {
	tag = NormalizeTag(raw)
	if tag == "" {
		return "", 0, 0, false
	}
	sum := sha256.Sum256([]byte(tag))
	x = ClampWorld(int64(binary.BigEndian.Uint64(sum[0:8])))
	y = ClampWorld(int64(binary.BigEndian.Uint64(sum[8:16])))
	return tag, x, y, true
}

// ParseHashTarget parses a URL hash target such as "", "#", "#@123,-456", or "#cats".
func ParseHashTarget(raw string) (x, y int64, tag string, ok bool) {
	s := strings.TrimSpace(raw)
	s = strings.TrimLeft(s, "#")
	s = strings.TrimSpace(s)
	if s == "" {
		return 0, 0, "", true
	}
	if after, ok0 := strings.CutPrefix(s, "@"); ok0 {
		parts := strings.Split(after, ",")
		if len(parts) != 2 {
			return 0, 0, "", false
		}
		px, errX := strconv.ParseInt(strings.TrimSpace(parts[0]), 10, 64)
		py, errY := strconv.ParseInt(strings.TrimSpace(parts[1]), 10, 64)
		if errX != nil || errY != nil {
			return 0, 0, "", false
		}
		return ClampWorld(px), ClampWorld(py), "", true
	}
	var hOK bool
	tag, x, y, hOK = HashBookmark(s)
	return x, y, tag, hOK
}
