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
	if strings.HasPrefix(s, "@") {
		parts := strings.Split(strings.TrimPrefix(s, "@"), ",")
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
