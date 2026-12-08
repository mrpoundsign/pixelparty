package welcome

import (
	"bytes"
	"image"
	"image/color"
	"image/png"
	"os"
	"testing"

	"github.com/mrpoundsign/pixelparty/internal/coord"
)

func TestBuildBannerBoundsAndPalette(t *testing.T) {
	cx, cy, _, ok := coord.ParseHashTarget("#welcome")
	if !ok {
		t.Fatal("failed to resolve #welcome coordinates")
	}
	sb, ok := coord.StarterBoundsAt(cx, cy, 1024)
	if !ok {
		t.Fatal("failed to compute starter bounds")
	}

	ops := BuildBanner(cx, cy)
	if len(ops) < 300 {
		t.Fatalf("expected substantial banner pixels, got %d", len(ops))
	}

	seen := make(map[[2]int64]bool, len(ops))
	hasLogoCornerBG := false
	hasTitleRed := false

	for _, op := range ops {
		if !sb.Contains(op.X, op.Y) {
			t.Fatalf("op (%d, %d) fell outside starter bounds %+v", op.X, op.Y, sb)
		}
		dx := op.X - cx
		dy := op.Y - cy
		if dx < -40 || dx > 40 || dy < -25 || dy > 25 {
			t.Fatalf("op offset (%d, %d) exceeds compact 80x50 banner box", dx, dy)
		}
		key := [2]int64{dx, dy}
		if seen[key] {
			t.Fatalf("duplicate pixel op at offset (%d, %d)", dx, dy)
		}
		seen[key] = true

		if op.R == logoBG.r && op.G == logoBG.g && op.B == logoBG.b {
			hasLogoCornerBG = true
		}
		if op.R == 0xef && op.G == 0x44 && op.B == 0x44 {
			hasTitleRed = true
		}
	}

	if !hasLogoCornerBG || !hasTitleRed {
		t.Fatalf("missing expected brand colors (logoBG=%v, red=%v)", hasLogoCornerBG, hasTitleRed)
	}

	const w, h, scale = 80, 52, 6
	const pcx, pcy = int64(w / 2), int64(h / 2)
	img := image.NewRGBA(image.Rect(0, 0, w*scale, h*scale))
	white := color.RGBA{255, 255, 255, 255}
	for py := range h * scale {
		for px := range w * scale {
			img.SetRGBA(px, py, white)
		}
	}
	for _, op := range BuildBanner(pcx, pcy) {
		c := color.RGBA{op.R, op.G, op.B, 255}
		bx := int(op.X) * scale
		by := int(op.Y) * scale
		for sy := range scale {
			for sx := range scale {
				img.SetRGBA(bx+sx, by+sy, c)
			}
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	if outPath := os.Getenv("PIXELPARTY_PREVIEW_OUT"); outPath != "" {
		if err := os.WriteFile(outPath, buf.Bytes(), 0o600); err != nil {
			t.Fatal(err)
		}
	}
}
