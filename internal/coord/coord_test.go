package coord

import (
	"crypto/sha256"
	"encoding/binary"
	"math"
	"testing"
)

func TestChunkMathAndRoundTrip(t *testing.T) {
	cases := []struct {
		v     int64
		chunk int64
		local int
	}{
		{0, 0, 0},
		{255, 0, 255},
		{256, 1, 0},
		{-1, -1, 255},
		{-256, -1, 0},
		{-257, -2, 255},
		{MinWorld, MinWorld >> ChunkShift, int(MinWorld & ChunkMask)},
		{MaxWorld, MaxWorld >> ChunkShift, int(MaxWorld & ChunkMask)},
	}
	for _, tc := range cases {
		cx := ChunkOf(tc.v)
		lx := LocalOf(tc.v)
		if cx != tc.chunk || lx != tc.local {
			t.Fatalf("v=%d: got chunk=%d local=%d, want chunk=%d local=%d", tc.v, cx, lx, tc.chunk, tc.local)
		}
		if got := ChunkOrigin(cx) + int64(lx); got != tc.v {
			t.Fatalf("round-trip failed for v=%d: got %d", tc.v, got)
		}
	}
}

func TestClampAndBounds(t *testing.T) {
	if ClampWorld(math.MinInt64) != MinWorld {
		t.Fatalf("ClampWorld(MinInt64) = %d, want %d", ClampWorld(math.MinInt64), MinWorld)
	}
	if ClampWorld(math.MaxInt64) != MaxWorld {
		t.Fatalf("ClampWorld(MaxInt64) = %d, want %d", ClampWorld(math.MaxInt64), MaxWorld)
	}
	if InWorldBounds(math.MinInt64) || InWorldBounds(math.MaxInt64) {
		t.Fatalf("extreme int64 should be outside safe world bounds")
	}
	if !InWorldBounds(MinWorld) || !InWorldBounds(MaxWorld) {
		t.Fatalf("MinWorld and MaxWorld should be inside world bounds")
	}
}

func TestRegionOf(t *testing.T) {
	if RegionOf(0) != 0 || RegionOf(2047) != 0 || RegionOf(2048) != 1 {
		t.Fatalf("unexpected positive RegionOf values")
	}
	if RegionOf(-1) != -1 || RegionOf(-2048) != -1 || RegionOf(-2049) != -2 {
		t.Fatalf("unexpected negative RegionOf values")
	}
}

func TestNormalizeAndHashBookmark(t *testing.T) {
	if got := NormalizeTag("  ##PixelParty  "); got != "pixelparty" {
		t.Fatalf("NormalizeTag got %q, want %q", got, "pixelparty")
	}
	if got := NormalizeTag("bad\ntag"); got != "" {
		t.Fatalf("NormalizeTag should reject control chars, got %q", got)
	}
	long := "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaBBBB"
	if got := NormalizeTag(long); len([]rune(got)) != 64 {
		t.Fatalf("NormalizeTag truncation failed: len=%d", len([]rune(got)))
	}

	for _, name := range []string{"cats", "welcome", "pixelparty"} {
		tag, x, y, ok := HashBookmark("#" + name)
		if !ok || tag != name {
			t.Fatalf("HashBookmark(%q) failed: ok=%v tag=%q", name, ok, tag)
		}
		sum := sha256.Sum256([]byte(name))
		wantX := ClampWorld(int64(binary.BigEndian.Uint64(sum[0:8])))
		wantY := ClampWorld(int64(binary.BigEndian.Uint64(sum[8:16])))
		if x != wantX || y != wantY {
			t.Fatalf("HashBookmark(%q) = (%d, %d), want (%d, %d)", name, x, y, wantX, wantY)
		}
		t.Logf("vector %q -> (%d, %d)", name, x, y)
	}
}

func TestParseHashTarget(t *testing.T) {
	x, y, tag, ok := ParseHashTarget("")
	if !ok || x != 0 || y != 0 || tag != "" {
		t.Fatalf("empty hash got (%d, %d, %q, %v)", x, y, tag, ok)
	}
	x, y, tag, ok = ParseHashTarget("#")
	if !ok || x != 0 || y != 0 || tag != "" {
		t.Fatalf("'#' hash got (%d, %d, %q, %v)", x, y, tag, ok)
	}
	x, y, tag, ok = ParseHashTarget("#@-9000000000000000000,42")
	if !ok || x != -9000000000000000000 || y != 42 || tag != "" {
		t.Fatalf("explicit coord hash got (%d, %d, %q, %v)", x, y, tag, ok)
	}
	if _, _, _, ok := ParseHashTarget("#@123"); ok {
		t.Fatalf("malformed @ coord should fail")
	}
	_, _, tag, ok = ParseHashTarget("#CATS")
	if !ok || tag != "cats" {
		t.Fatalf("#CATS got tag=%q ok=%v", tag, ok)
	}
}

func TestStarterBoundsAndClampViewport(t *testing.T) {
	if _, ok := StarterBounds(0); ok {
		t.Fatalf("StarterBounds(0) should be disabled")
	}
	if _, ok := StarterBounds(-100); ok {
		t.Fatalf("StarterBounds(-100) should be disabled")
	}

	b, ok := StarterBounds(1024)
	if !ok {
		t.Fatalf("StarterBounds(1024) should be enabled")
	}
	if b.MinX != -512 || b.MinY != -512 || b.MaxX != 511 || b.MaxY != 511 {
		t.Fatalf("unexpected StarterBounds(1024): %+v", b)
	}
	if b.Width() != 1024 || b.Height() != 1024 {
		t.Fatalf("unexpected starter dims: %dx%d", b.Width(), b.Height())
	}
	if !b.Contains(-512, -512) || !b.Contains(0, 0) || !b.Contains(511, 511) {
		t.Fatalf("expected corners and origin inside starter bounds")
	}
	if b.Contains(-513, 0) || b.Contains(512, 0) || b.Contains(0, -513) || b.Contains(0, 512) {
		t.Fatalf("expected out-of-bounds points outside starter bounds")
	}

	// Out-of-bounds camera clamped to starter edges.
	cx, cy, vw, vh := b.ClampViewport(-9000, 9000, 800, 600)
	if cx != -512 || cy != 511-600+1 || vw != 800 || vh != 600 {
		t.Fatalf("unexpected clamped viewport: (%d,%d) %dx%d", cx, cy, vw, vh)
	}

	// Small starter box clamps viewport width/height as well.
	small, ok := StarterBounds(128)
	if !ok || small.MinX != -64 || small.MaxX != 63 {
		t.Fatalf("unexpected small starter bounds: %+v", small)
	}
	cx, cy, vw, vh = small.ClampViewport(0, 0, 800, 600)
	if cx != -64 || cy != -64 || vw != 128 || vh != 128 {
		t.Fatalf("unexpected small clamped viewport: (%d,%d) %dx%d", cx, cy, vw, vh)
	}

	// Tag-centered starter bounds for #welcome.
	wb, wcx, wcy, wtag, wok := StarterBoundsForTag("welcome", 1024)
	if !wok || wtag != "welcome" || wcx != 2886038437958220213 || wcy != -3683138212370973039 {
		t.Fatalf("unexpected StarterBoundsForTag(welcome): ok=%v tag=%q center=(%d,%d)", wok, wtag, wcx, wcy)
	}
	if wb.Width() != 1024 || wb.Height() != 1024 || wb.MinX != wcx-512 || wb.MaxX != wcx+511 || wb.MinY != wcy-512 || wb.MaxY != wcy+511 {
		t.Fatalf("unexpected welcome bounds: %+v", wb)
	}

	// Empty tag falls back to (0, 0).
	eb, ecx, ecy, etag, eok := StarterBoundsForTag("", 1024)
	if !eok || etag != "" || ecx != 0 || ecy != 0 || eb.MinX != -512 || eb.MaxX != 511 {
		t.Fatalf("unexpected StarterBoundsForTag(''): ok=%v tag=%q center=(%d,%d) bounds=%+v", eok, etag, ecx, ecy, eb)
	}
}
