package world

import (
	"bytes"
	"context"
	"image"
	"image/color"
	"image/png"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/mrpoundsign/pixelparty/internal/coord"
	"github.com/mrpoundsign/pixelparty/internal/protocol"
	"github.com/mrpoundsign/pixelparty/internal/store"
)

func openTestWorld(t *testing.T, maxCached int) (*World, *store.Store) {
	t.Helper()
	ctx := context.Background()
	st, err := store.Open(ctx, filepath.Join(t.TempDir(), "world.db"))
	if err != nil {
		t.Fatal(err)
	}
	w := New(st, maxCached, time.Hour)
	t.Cleanup(func() {
		_ = w.Close(context.Background())
		_ = st.Close()
	})
	return w, st
}

func TestNegativeBoundaryExtremeCoordsAndLRUEviction(t *testing.T) {
	ctx := context.Background()
	// Small LRU cache of 2 chunks to force eviction + DB roundtrip.
	w, _ := openTestWorld(t, 2)

	ext := int64(-9000000000000000000)
	ops := []PixelOp{
		{X: -1, Y: -1, R: 255, G: 0, B: 0},       // chunk (-1, -1)
		{X: 0, Y: 0, R: 0, G: 255, B: 0},         // chunk (0, 0)
		{X: ext, Y: ext + 5, R: 0, G: 0, B: 255}, // forces eviction of chunk (-1, -1)
	}
	touched, err := w.ApplyPixels(ctx, ops)
	if err != nil {
		t.Fatal(err)
	}
	if len(touched) != 3 {
		t.Fatalf("expected 3 touched chunks, got %d", len(touched))
	}
	if got := w.CachedChunkCount(); got != 2 {
		t.Fatalf("expected LRU cache size 2, got %d", got)
	}

	// Reload chunk (-1, -1) from SQLite and verify (-1, -1) local (255, 255) is red.
	snap, ok, err := w.GetChunkPNG(ctx, coord.ChunkKey{CX: -1, CY: -1})
	if err != nil || !ok {
		t.Fatalf("GetChunkPNG(-1,-1) got ok=%v err=%v", ok, err)
	}
	img, err := png.Decode(bytes.NewReader(snap.PNG))
	if err != nil {
		t.Fatal(err)
	}
	if c := color.RGBAModel.Convert(img.At(255, 255)).(color.RGBA); c != (color.RGBA{255, 0, 0, 255}) {
		t.Fatalf("pixel (255,255) in chunk (-1,-1) = %+v, want red", c)
	}
	if c := color.RGBAModel.Convert(img.At(0, 0)).(color.RGBA); c != (color.RGBA{255, 255, 255, 255}) {
		t.Fatalf("blank pixel in chunk (-1,-1) = %+v, want white", c)
	}

	// Non-existent chunk returns ok=false.
	_, ok, err = w.GetChunkPNG(ctx, coord.ChunkKey{CX: 999, CY: 999})
	if err != nil || ok {
		t.Fatalf("expected empty chunk to return ok=false, got ok=%v err=%v", ok, err)
	}
}

func TestExportPNGStitchingAndValidation(t *testing.T) {
	ctx := context.Background()
	w, _ := openTestWorld(t, 64)

	// Draw into chunk (-1, -1) at (-2, -2) and flush to DB, then draw live dirty pixel at (1, 1) in chunk (0, 0),
	// leaving chunks (-1, 0) and (0, -1) blank.
	if _, err := w.ApplyPixels(ctx, []PixelOp{{X: -2, Y: -2, R: 12, G: 34, B: 56}}); err != nil {
		t.Fatal(err)
	}
	if err := w.FlushDirty(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := w.ApplyPixels(ctx, []PixelOp{{X: 1, Y: 1, R: 200, G: 100, B: 50}}); err != nil {
		t.Fatal(err)
	}

	pngData, err := w.ExportPNG(ctx, -4, -4, 8, 8)
	if err != nil {
		t.Fatal(err)
	}
	img, err := png.Decode(bytes.NewReader(pngData))
	if err != nil {
		t.Fatal(err)
	}
	if img.Bounds().Dx() != 8 || img.Bounds().Dy() != 8 {
		t.Fatalf("export size = %v, want 8x8", img.Bounds())
	}

	// (-2, -2) relative to (-4, -4) is (2, 2)
	if c := color.RGBAModel.Convert(img.At(2, 2)).(color.RGBA); c != (color.RGBA{12, 34, 56, 255}) {
		t.Fatalf("export pixel at (2,2) = %+v, want (12,34,56,255)", c)
	}
	// (1, 1) relative to (-4, -4) is (5, 5)
	if c := color.RGBAModel.Convert(img.At(5, 5)).(color.RGBA); c != (color.RGBA{200, 100, 50, 255}) {
		t.Fatalf("export pixel at (5,5) = %+v, want (200,100,50,255)", c)
	}
	// Unpainted pixel (0, 0) -> white
	if c := color.RGBAModel.Convert(img.At(0, 0)).(color.RGBA); c != (color.RGBA{255, 255, 255, 255}) {
		t.Fatalf("export pixel at (0,0) = %+v, want white", c)
	}

	// Validation checks
	for _, bad := range [][2]int{{0, 10}, {10, 0}, {1921, 100}, {100, 1081}} {
		if _, err := w.ExportPNG(ctx, 0, 0, bad[0], bad[1]); err == nil {
			t.Fatalf("expected ExportPNG(%dx%d) to fail", bad[0], bad[1])
		}
	}
	if _, err := w.ExportPNG(ctx, 0, 0, 1920, 1080); err != nil {
		t.Fatalf("max 1920x1080 export failed: %v", err)
	}
}

func TestSparseStoragePalettedPNGAndBlankPruning(t *testing.T) {
	ctx := context.Background()
	w, st := openTestWorld(t, 64)

	// 1. Lightly touched chunk (<= 200 pixels) stores as compact "PPS1" sparse blob.
	if _, err := w.ApplyPixels(ctx, []PixelOp{
		{X: 5, Y: 6, R: 220, G: 30, B: 40},
		{X: 7, Y: 8, R: 10, G: 20, B: 30},
	}); err != nil {
		t.Fatal(err)
	}
	if err := w.FlushDirty(ctx); err != nil {
		t.Fatal(err)
	}
	rec, ok, err := st.GetChunk(ctx, 0, 0)
	if err != nil || !ok {
		t.Fatalf("GetChunk(0,0) got ok=%v err=%v", ok, err)
	}
	if !bytes.HasPrefix(rec.PNG, SparseMagic[:]) || len(rec.PNG) != 6+2*5 {
		t.Fatalf("expected 16-byte PPS1 sparse blob, got len=%d prefix=%q", len(rec.PNG), rec.PNG[:min(4, len(rec.PNG))])
	}

	// Wire snapshot should use WireSparse.
	ws, ok, err := w.GetChunkWire(ctx, coord.ChunkKey{CX: 0, CY: 0})
	if err != nil || !ok || ws.Kind != WireSparse || len(ws.Sparse) != 2 {
		t.Fatalf("expected WireSparse with 2 pixels, got ok=%v kind=%d len=%d err=%v", ok, ws.Kind, len(ws.Sparse), err)
	}

	// 2. Erase both pixels back to white -> flush deletes row from SQLite.
	if _, err := w.ApplyPixels(ctx, []PixelOp{
		{X: 5, Y: 6, R: 255, G: 255, B: 255},
		{X: 7, Y: 8, R: 255, G: 255, B: 255},
	}); err != nil {
		t.Fatal(err)
	}
	if err := w.FlushDirty(ctx); err != nil {
		t.Fatal(err)
	}
	if _, ok, err := st.GetChunk(ctx, 0, 0); err != nil || ok {
		t.Fatalf("expected erased blank chunk row to be pruned from SQLite, got ok=%v err=%v", ok, err)
	}

	// 3. Dense chunk (> 1024 pixels, 2 colors) promotes to dense RAM and encodes as paletted PNG.
	var ops []PixelOp
	for y := range int64(40) {
		for x := range int64(40) {
			ops = append(ops, PixelOp{X: 256 + x, Y: y, R: 12, G: 34, B: 56})
		}
	}
	if _, err := w.ApplyPixels(ctx, ops); err != nil {
		t.Fatal(err)
	}
	if err := w.FlushDirty(ctx); err != nil {
		t.Fatal(err)
	}
	rec1, ok, err := st.GetChunk(ctx, 1, 0)
	if err != nil || !ok {
		t.Fatalf("GetChunk(1,0) got ok=%v err=%v", ok, err)
	}
	if bytes.HasPrefix(rec1.PNG, SparseMagic[:]) {
		t.Fatalf("expected PNG for 1600-pixel chunk")
	}
	decImg, err := png.Decode(bytes.NewReader(rec1.PNG))
	if err != nil {
		t.Fatal(err)
	}
	if _, isPaletted := decImg.(*image.Paletted); !isPaletted {
		t.Fatalf("expected adaptive encoder to produce *image.Paletted PNG, got %T", decImg)
	}
	if c := color.RGBAModel.Convert(decImg.At(10, 10)).(color.RGBA); c != (color.RGBA{12, 34, 56, 255}) {
		t.Fatalf("decoded paletted pixel = %+v, want (12,34,56,255)", c)
	}
}

func TestLegacyRGBAPNGBackwardCompatibilityAndConcurrentStress(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "legacy.db")
	st, err := store.Open(ctx, dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = st.Close() }()

	// Seed a legacy 32-bit RGBA PNG directly into SQLite before opening World.
	legacy := image.NewRGBA(image.Rect(0, 0, coord.ChunkSize, coord.ChunkSize))
	for i := range legacy.Pix {
		legacy.Pix[i] = 255
	}
	off := legacy.PixOffset(42, 99)
	legacy.Pix[off], legacy.Pix[off+1], legacy.Pix[off+2] = 9, 80, 200
	var buf bytes.Buffer
	if err := png.Encode(&buf, legacy); err != nil {
		t.Fatal(err)
	}
	if err := st.UpsertChunks(ctx, []store.ChunkRecord{
		{CX: -3, CY: 4, Version: 7, UpdatedAt: 123, PNG: buf.Bytes()},
	}); err != nil {
		t.Fatal(err)
	}

	w := New(st, 64, time.Hour)
	defer func() { _ = w.Close(context.Background()) }()

	// Verify World reads legacy PNG seamlessly in ExportPNG and GetExistingChunksInRect.
	exp, err := w.ExportPNG(ctx, coord.ChunkOrigin(-3)+40, coord.ChunkOrigin(4)+95, 8, 8)
	if err != nil {
		t.Fatal(err)
	}
	img, err := png.Decode(bytes.NewReader(exp))
	if err != nil {
		t.Fatal(err)
	}
	if c := color.RGBAModel.Convert(img.At(2, 4)).(color.RGBA); c != (color.RGBA{9, 80, 200, 255}) {
		t.Fatalf("legacy chunk export pixel = %+v, want (9,80,200,255)", c)
	}

	// Concurrent ApplyPixels + FlushDirty + GetExistingChunksInRect stress (verified with -race).
	var wg sync.WaitGroup
	for g := range 6 {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			for step := range 30 {
				x := int64(worker*20 + step%15)
				y := int64(step)
				if _, err := w.ApplyPixels(ctx, []PixelOp{{X: x, Y: y, R: uint8(worker * 30), G: uint8(step), B: 99}}); err != nil {
					t.Errorf("ApplyPixels error: %v", err)
					return
				}
				if step%5 == 0 {
					if _, err := w.GetExistingChunksInRect(ctx, -1, -1, 2, 2); err != nil {
						t.Errorf("GetExistingChunksInRect error: %v", err)
						return
					}
				}
				if step%10 == 0 {
					if err := w.FlushDirty(ctx); err != nil {
						t.Errorf("FlushDirty error: %v", err)
						return
					}
				}
			}
		}(g)
	}
	wg.Wait()
}

func TestResetRegionAndRegionStats(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(ctx, filepath.Join(t.TempDir(), "reset.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = st.Close() }()

	w := New(st, 64, time.Hour)
	defer func() { _ = w.Close(context.Background()) }()

	// Span chunk boundary (-1..256) x (200..300) non-aligned.
	bounds := coord.Bounds{MinX: 250, MinY: 250, MaxX: 265, MaxY: 265}

	nonWhite, _, err := w.RegionStats(ctx, bounds)
	if err != nil || nonWhite != 0 {
		t.Fatalf("empty RegionStats = (%d, %v), want 0", nonWhite, err)
	}

	// Paint both inside and immediately outside the region.
	if _, err := w.ApplyPixels(ctx, []PixelOp{
		{X: 249, Y: 255, R: 1, G: 2, B: 3},     // outside left
		{X: 266, Y: 255, R: 4, G: 5, B: 6},     // outside right
		{X: 255, Y: 249, R: 7, G: 8, B: 9},     // outside top
		{X: 255, Y: 266, R: 10, G: 11, B: 12},  // outside bottom
		{X: 252, Y: 252, R: 200, G: 10, B: 10}, // inside chunk (0,0) -> should be cleared
		{X: 260, Y: 260, R: 210, G: 20, B: 20}, // inside chunk (1,1) -> should be cleared
	}); err != nil {
		t.Fatal(err)
	}

	nonWhite, updatedAt, err := w.RegionStats(ctx, bounds)
	if err != nil || nonWhite != 2 || updatedAt == 0 {
		t.Fatalf("dirty RegionStats = (%d, %d, %v), want nonWhite=2", nonWhite, updatedAt, err)
	}

	bannerOps := []PixelOp{
		{X: 254, Y: 254, R: 25, G: 150, B: 220},
		{X: 258, Y: 258, R: 230, G: 60, B: 90},
	}
	touched, changed, err := w.ResetRegion(ctx, bounds, bannerOps)
	if err != nil || !changed || len(touched) == 0 {
		t.Fatalf("ResetRegion = (%v, %v, %v), want changed=true", touched, changed, err)
	}

	// Idempotent second reset returns changed=false.
	touched2, changed2, err := w.ResetRegion(ctx, bounds, bannerOps)
	if err != nil || changed2 || len(touched2) != 0 {
		t.Fatalf("second ResetRegion = (%v, %v, %v), want changed=false", touched2, changed2, err)
	}

	// Verify inside old scribbles are white, banner pixels are present, and outside pixels survived.
	exp, err := w.ExportPNG(ctx, 249, 249, 18, 18)
	if err != nil {
		t.Fatal(err)
	}
	img, err := png.Decode(bytes.NewReader(exp))
	if err != nil {
		t.Fatal(err)
	}
	checkPx := func(wx, wy int, want color.RGBA, label string) {
		got := color.RGBAModel.Convert(img.At(wx-249, wy-249)).(color.RGBA)
		if got != want {
			t.Fatalf("%s at (%d,%d) = %+v, want %+v", label, wx, wy, got, want)
		}
	}
	checkPx(249, 255, color.RGBA{1, 2, 3, 255}, "outside left")
	checkPx(266, 255, color.RGBA{4, 5, 6, 255}, "outside right")
	checkPx(255, 249, color.RGBA{7, 8, 9, 255}, "outside top")
	checkPx(255, 266, color.RGBA{10, 11, 12, 255}, "outside bottom")
	checkPx(252, 252, color.RGBA{255, 255, 255, 255}, "cleared inside 1")
	checkPx(260, 260, color.RGBA{255, 255, 255, 255}, "cleared inside 2")
	checkPx(254, 254, color.RGBA{25, 150, 220, 255}, "banner 1")
	checkPx(258, 258, color.RGBA{230, 60, 90, 255}, "banner 2")
}

func TestExpireStaleChunksProtectsClaimsActiveAndVisited(t *testing.T) {
	ctx := t.Context()
	w, st := openTestWorld(t, 64)

	now := time.Unix(2_000_000, 0)
	oldTs := now.Add(-10 * 24 * time.Hour).Unix()
	recentTs := now.Add(-2 * time.Hour)
	cutoff := now.Add(-7 * 24 * time.Hour)

	blob := func(pts ...protocol.SparsePixel) []byte {
		return encodeSparseBlob(pts)
	}

	// Seed 6 chunks all edited oldTs ago:
	// (0,0): partial claim covering [0..99]x[0..99]; pixel (10,10) inside, (150,150) outside
	// (1,0): unclaimed, unvisited -> should be deleted completely
	// (2,0): unclaimed, but visited recently -> preserved
	// (3,0): unclaimed, unvisited, but actively viewed -> preserved & touched
	// (4,0): full chunk claim covering chunk -> preserved & touched
	// (5,0): partial claim covering [0..49]x[0..49], pixel only at (100,100) outside claim -> trimmed to white & deleted
	recs := []store.ChunkRecord{
		{CX: 0, CY: 0, Version: 1, UpdatedAt: oldTs, LastVisited: oldTs, PNG: blob(
			protocol.SparsePixel{LX: 10, LY: 10, R: 20, G: 30, B: 40},
			protocol.SparsePixel{LX: 150, LY: 150, R: 200, G: 10, B: 10},
		)},
		{CX: 1, CY: 0, Version: 1, UpdatedAt: oldTs, LastVisited: oldTs, PNG: blob(
			protocol.SparsePixel{LX: 5, LY: 5, R: 9, G: 8, B: 7},
		)},
		{CX: 2, CY: 0, Version: 1, UpdatedAt: oldTs, LastVisited: oldTs, PNG: blob(
			protocol.SparsePixel{LX: 5, LY: 5, R: 11, G: 22, B: 33},
		)},
		{CX: 3, CY: 0, Version: 1, UpdatedAt: oldTs, LastVisited: oldTs, PNG: blob(
			protocol.SparsePixel{LX: 5, LY: 5, R: 44, G: 55, B: 66},
		)},
		{CX: 4, CY: 0, Version: 1, UpdatedAt: oldTs, LastVisited: oldTs, PNG: blob(
			protocol.SparsePixel{LX: 5, LY: 5, R: 77, G: 88, B: 99},
		)},
		{CX: 5, CY: 0, Version: 1, UpdatedAt: oldTs, LastVisited: oldTs, PNG: blob(
			protocol.SparsePixel{LX: 100, LY: 100, R: 120, G: 130, B: 140},
		)},
	}
	if err := st.CommitChunks(ctx, recs, nil); err != nil {
		t.Fatal(err)
	}

	w.MarkVisited(recentTs, coord.ChunkKey{CX: 2, CY: 0})
	active := map[coord.ChunkKey]struct{}{
		{CX: 3, CY: 0}: {},
	}
	partialClaim0 := coord.Bounds{MinX: 0, MinY: 0, MaxX: 99, MaxY: 99}
	fullClaim4 := coord.Bounds{
		MinX: coord.ChunkOrigin(4),
		MinY: 0,
		MaxX: coord.ChunkOrigin(4) + coord.ChunkMask,
		MaxY: coord.ChunkMask,
	}
	partialClaim5 := coord.Bounds{
		MinX: coord.ChunkOrigin(5),
		MinY: 0,
		MaxX: coord.ChunkOrigin(5) + 49,
		MaxY: 49,
	}
	protectedFn := func(cb coord.Bounds) []coord.Bounds {
		var out []coord.Bounds
		for _, pb := range []coord.Bounds{partialClaim0, fullClaim4, partialClaim5} {
			if cb.Overlaps(pb) {
				out = append(out, pb)
			}
		}
		return out
	}

	res, err := w.ExpireStaleChunks(ctx, now, cutoff, active, protectedFn, 64)
	if err != nil {
		t.Fatal(err)
	}
	if res.DeletedChunks != 2 || res.TrimmedChunks != 1 || res.ProtectedChunks != 2 {
		t.Fatalf("unexpected expire summary: %+v", res)
	}

	// (1,0) and (5,0) should be completely absent from SQLite.
	for _, cx := range []int64{1, 5} {
		if _, ok, err := st.GetChunk(ctx, cx, 0); err != nil || ok {
			t.Fatalf("expected chunk (%d,0) deleted, got ok=%v err=%v", cx, ok, err)
		}
	}

	// (2,0), (3,0), (4,0) should remain untouched in SQLite; (3,0) and (4,0) touched to now.
	for _, cx := range []int64{2, 3, 4} {
		rec, ok, err := st.GetChunk(ctx, cx, 0)
		if err != nil || !ok {
			t.Fatalf("expected chunk (%d,0) preserved, got ok=%v err=%v", cx, ok, err)
		}
		if (cx == 3 || cx == 4) && rec.LastVisited != now.Unix() {
			t.Fatalf("expected chunk (%d,0) touched to %d, got %d", cx, now.Unix(), rec.LastVisited)
		}
	}

	// (0,0) must keep claimed pixel (10,10) and clear unclaimed pixel (150,150) to white.
	exp0, err := w.ExportPNG(ctx, 0, 0, 160, 160)
	if err != nil {
		t.Fatal(err)
	}
	img0, err := png.Decode(bytes.NewReader(exp0))
	if err != nil {
		t.Fatal(err)
	}
	if got := color.RGBAModel.Convert(img0.At(10, 10)).(color.RGBA); got != (color.RGBA{20, 30, 40, 255}) {
		t.Fatalf("claimed pixel (10,10) = %+v, want (20,30,40)", got)
	}
	if got := color.RGBAModel.Convert(img0.At(150, 150)).(color.RGBA); got != (color.RGBA{255, 255, 255, 255}) {
		t.Fatalf("unclaimed pixel (150,150) not cleared: %+v", got)
	}
}
