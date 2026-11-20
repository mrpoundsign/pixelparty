package raster

import (
	"testing"

	"github.com/mrpoundsign/pixelparty/internal/coord"
)

func TestRasterizeLines(t *testing.T) {
	// Horizontal, vertical, diagonal, reverse diagonal
	pts, err := RasterizeShape(ToolLine, 10, 20, 15, 20, 1)
	if err != nil || len(pts) != 6 {
		t.Fatalf("horizontal line got len=%d err=%v", len(pts), err)
	}
	pts, err = RasterizeShape(ToolLine, 10, 20, 10, 15, 1)
	if err != nil || len(pts) != 6 {
		t.Fatalf("vertical line got len=%d err=%v", len(pts), err)
	}
	pts, err = RasterizeShape(ToolLine, 5, 5, 0, 0, 1)
	if err != nil || len(pts) != 6 {
		t.Fatalf("reverse diagonal got len=%d err=%v", len(pts), err)
	}
	if pts[0] != (Point{5, 5}) || pts[5] != (Point{0, 0}) {
		t.Fatalf("unexpected reverse diagonal endpoints: %+v", pts)
	}
}

func TestRasterizeRects(t *testing.T) {
	pts, err := RasterizeShape(ToolRect, 10, 10, 12, 12, 1) // 3x3 outline = 8 pixels
	if err != nil || len(pts) != 8 {
		t.Fatalf("3x3 outline rect got len=%d err=%v", len(pts), err)
	}
	pts, err = RasterizeShape(ToolRectFilled, 12, 12, 10, 10, 1) // 3x3 filled = 9 pixels
	if err != nil || len(pts) != 9 {
		t.Fatalf("3x3 filled rect got len=%d err=%v", len(pts), err)
	}
}

func TestRasterizeEllipseBoundingBoxes(t *testing.T) {
	sizes := [][2]int{
		{0, 0}, {1, 1}, {2, 2}, {3, 3}, {9, 9}, {10, 10}, {19, 3}, {3, 19}, {800, 600},
	}
	for _, sz := range sizes {
		w, h := sz[0], sz[1]
		for _, tool := range []Tool{ToolCircle, ToolCircleFilled} {
			pts, err := RasterizeShape(tool, 100, 200, int64(100+w), int64(200+h), 1)
			if err != nil {
				t.Fatalf("tool=%d %dx%d failed: %v", tool, w+1, h+1, err)
			}
			if len(pts) == 0 {
				t.Fatalf("tool=%d %dx%d returned 0 points", tool, w+1, h+1)
			}
			minX, maxX := pts[0].X, pts[0].X
			minY, maxY := pts[0].Y, pts[0].Y
			seen := make(map[Point]struct{}, len(pts))
			for _, p := range pts {
				if _, dup := seen[p]; dup {
					t.Fatalf("tool=%d %dx%d produced duplicate pixel %+v", tool, w+1, h+1, p)
				}
				seen[p] = struct{}{}
				if p.X < 100 || p.X > int64(100+w) || p.Y < 200 || p.Y > int64(200+h) {
					t.Fatalf("tool=%d %dx%d pixel out of bounds: %+v", tool, w+1, h+1, p)
				}
				if p.X < minX {
					minX = p.X
				}
				if p.X > maxX {
					maxX = p.X
				}
				if p.Y < minY {
					minY = p.Y
				}
				if p.Y > maxY {
					maxY = p.Y
				}
			}
			if minX != 100 || maxX != int64(100+w) || minY != 200 || maxY != int64(200+h) {
				t.Fatalf("tool=%d %dx%d did not touch all 4 bbox edges: got [%d..%d] x [%d..%d]", tool, w+1, h+1, minX, maxX, minY, maxY)
			}
		}
	}
}

func TestRasterizeBrushSizeOutlinesAndFilled(t *testing.T) {
	for _, tool := range []Tool{ToolLine, ToolRect, ToolCircle} {
		thin, err := RasterizeShape(tool, 0, 0, 10, 10, 1)
		if err != nil {
			t.Fatal(err)
		}
		for _, sz := range []uint8{4, 6} {
			thick, err := RasterizeShape(tool, 0, 0, 10, 10, sz)
			if err != nil {
				t.Fatal(err)
			}
			if len(thick) <= len(thin) {
				t.Fatalf("tool=%d size=%d len=%d was not thicker than size=1 len=%d", tool, sz, len(thick), len(thin))
			}
			seen := make(map[Point]struct{}, len(thick))
			for _, p := range thick {
				if _, dup := seen[p]; dup {
					t.Fatalf("tool=%d size=%d produced duplicate pixel %+v", tool, sz, p)
				}
				seen[p] = struct{}{}
				if !coord.InWorldBounds(p.X) || !coord.InWorldBounds(p.Y) {
					t.Fatalf("pixel out of world bounds: %+v", p)
				}
			}
		}
	}

	// Cross-language parity check with JS rasterizeShape(TOOL.LINE, 0n, 0n, 10n, 5n, size)
	wantLineCounts := map[uint8]int{1: 11, 2: 29, 4: 57, 6: 107}
	for sz, want := range wantLineCounts {
		pts, err := RasterizeShape(ToolLine, 0, 0, 10, 5, sz)
		if err != nil || len(pts) != want {
			t.Fatalf("line (0,0)->(10,5) size=%d got len=%d err=%v, want %d", sz, len(pts), err, want)
		}
	}

	// Filled shapes must ignore brush size.
	for _, tool := range []Tool{ToolRectFilled, ToolCircleFilled} {
		p1, err := RasterizeShape(tool, 0, 0, 10, 10, 1)
		if err != nil {
			t.Fatal(err)
		}
		p6, err := RasterizeShape(tool, 0, 0, 10, 10, 6)
		if err != nil {
			t.Fatal(err)
		}
		if len(p1) != len(p6) {
			t.Fatalf("filled tool=%d changed pixel count with size=6: %d vs %d", tool, len(p1), len(p6))
		}
	}
}

func TestRasterizeExtremeInt64AndErrors(t *testing.T) {
	base := int64(-9000000000000000000)
	pts, err := RasterizeShape(ToolCircleFilled, base, base, base+10, base+10, 1)
	if err != nil || len(pts) == 0 {
		t.Fatalf("extreme int64 ellipse failed: len=%d err=%v", len(pts), err)
	}
	for _, p := range pts {
		if p.X < base || p.X > base+10 || p.Y < base || p.Y > base+10 {
			t.Fatalf("extreme int64 point out of bounds: %+v", p)
		}
	}

	if _, err := RasterizeShape(ToolLine, 0, 0, coord.MaxViewportW+1, 10, 1); err == nil {
		t.Fatalf("expected oversized shape to fail")
	}
	if _, err := RasterizeShape(Tool(99), 0, 0, 1, 1, 1); err == nil {
		t.Fatalf("expected invalid tool to fail")
	}
	if _, err := RasterizeShape(ToolLine, coord.MinWorld-1, 0, coord.MinWorld, 0, 1); err == nil {
		t.Fatalf("expected out-of-world-bounds coordinate to fail")
	}
}

func TestRasterizeStroke(t *testing.T) {
	// Single dot size 1 and size 6
	dot1, err := RasterizeStroke([]Point{{X: 10, Y: 20}}, 1)
	if err != nil || len(dot1) != 1 || dot1[0] != (Point{10, 20}) {
		t.Fatalf("single dot size 1 got (%+v, %v)", dot1, err)
	}
	dot6, err := RasterizeStroke([]Point{{X: 10, Y: 20}}, 6)
	if err != nil || len(dot6) != len(BrushOffsets(6)) {
		t.Fatalf("single dot size 6 got len=%d err=%v", len(dot6), err)
	}

	// Polyline with extreme negative int64 coords
	base := int64(-9000000000000000000)
	poly, err := RasterizeStroke([]Point{
		{X: base, Y: base},
		{X: base + 10, Y: base},
		{X: base + 10, Y: base + 5},
	}, 4)
	if err != nil || len(poly) == 0 {
		t.Fatalf("polyline failed: len=%d err=%v", len(poly), err)
	}
	seen := make(map[Point]struct{}, len(poly))
	for _, p := range poly {
		if _, dup := seen[p]; dup {
			t.Fatalf("duplicate pixel in stroke: %+v", p)
		}
		seen[p] = struct{}{}
	}

	// Error cases: empty, too many vertices, oversized segment
	if _, err := RasterizeStroke(nil, 1); err == nil {
		t.Fatalf("expected empty stroke error")
	}
	tooMany := make([]Point, MaxStrokePoints+1)
	if _, err := RasterizeStroke(tooMany, 1); err == nil {
		t.Fatalf("expected >MaxStrokePoints error")
	}
	if _, err := RasterizeStroke([]Point{{X: 0, Y: 0}, {X: coord.MaxViewportW + 1, Y: 0}}, 1); err == nil {
		t.Fatalf("expected oversized segment error")
	}
}
