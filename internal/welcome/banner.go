package welcome

import (
	"github.com/mrpoundsign/pixelparty/internal/coord"
	"github.com/mrpoundsign/pixelparty/internal/world"
)

type colorRGB struct {
	r, g, b uint8
}

var (
	logoBG        = colorRGB{0x0e, 0x11, 0x16}
	subtitleColor = colorRGB{0x33, 0x41, 0x55}

	logoGrid = [4][4]colorRGB{
		{{0xef, 0x44, 0x44}, {0xf9, 0x73, 0x16}, {0xf5, 0x9e, 0x0b}, {0xea, 0xb3, 0x08}},
		{{0xec, 0x48, 0x99}, {0xff, 0xff, 0xff}, {0xfe, 0xf0, 0x8a}, {0x10, 0xb9, 0x81}},
		{{0xa8, 0x55, 0xf7}, {0xc4, 0xb5, 0xfd}, {0x38, 0xbd, 0xf8}, {0x06, 0xb6, 0xd4}},
		{{0x8b, 0x5c, 0xf6}, {0x63, 0x66, 0xf1}, {0x3b, 0x82, 0xf6}, {0x25, 0x63, 0xeb}},
	}

	titlePalette = []colorRGB{
		{0xef, 0x44, 0x44}, // P
		{0xf9, 0x73, 0x16}, // I
		{0xf5, 0x9e, 0x0b}, // X
		{0x10, 0xb9, 0x81}, // E
		{0x06, 0xb6, 0xd4}, // L
		{0x3b, 0x82, 0xf6}, // P
		{0x63, 0x66, 0xf1}, // A
		{0x8b, 0x5c, 0xf6}, // R
		{0xa8, 0x55, 0xf7}, // T
		{0xec, 0x48, 0x99}, // Y
		{0xef, 0x44, 0x44}, // !
	}

	underlineColors = [5]colorRGB{
		{0xef, 0x44, 0x44},
		{0xf5, 0x9e, 0x0b},
		{0x10, 0xb9, 0x81},
		{0x3b, 0x82, 0xf6},
		{0xa8, 0x55, 0xf7},
	}
)

type glyph struct {
	width int
	rows  [7]string
}

var font5x7 = map[rune]glyph{
	' ': {width: 3, rows: [7]string{"...", "...", "...", "...", "...", "...", "..."}},
	'!': {width: 2, rows: [7]string{"##", "##", "##", "##", "##", "..", "##"}},
	'A': {width: 5, rows: [7]string{".###.", "#...#", "#...#", "#####", "#...#", "#...#", "#...#"}},
	'B': {width: 4, rows: [7]string{"###.", "#..#", "#..#", "###.", "#..#", "#..#", "###."}},
	'C': {width: 4, rows: [7]string{".###", "#...", "#...", "#...", "#...", "#...", ".###"}},
	'D': {width: 4, rows: [7]string{"###.", "#..#", "#..#", "#..#", "#..#", "#..#", "###."}},
	'E': {width: 4, rows: [7]string{"####", "#...", "#...", "###.", "#...", "#...", "####"}},
	'F': {width: 4, rows: [7]string{"####", "#...", "#...", "###.", "#...", "#...", "#..."}},
	'G': {width: 5, rows: [7]string{".####", "#....", "#....", "#..##", "#...#", "#...#", ".###."}},
	'H': {width: 4, rows: [7]string{"#..#", "#..#", "#..#", "####", "#..#", "#..#", "#..#"}},
	'I': {width: 3, rows: [7]string{"###", ".#.", ".#.", ".#.", ".#.", ".#.", "###"}},
	'J': {width: 4, rows: [7]string{"...#", "...#", "...#", "...#", "#..#", "#..#", ".##."}},
	'K': {width: 4, rows: [7]string{"#..#", "#.#.", "##..", "#...", "##..", "#.#.", "#..#"}},
	'L': {width: 4, rows: [7]string{"#...", "#...", "#...", "#...", "#...", "#...", "####"}},
	'M': {width: 5, rows: [7]string{"#...#", "##.##", "#.#.#", "#...#", "#...#", "#...#", "#...#"}},
	'N': {width: 5, rows: [7]string{"#...#", "##..#", "#.#.#", "#..##", "#...#", "#...#", "#...#"}},
	'O': {width: 5, rows: [7]string{".###.", "#...#", "#...#", "#...#", "#...#", "#...#", ".###."}},
	'P': {width: 4, rows: [7]string{"###.", "#..#", "#..#", "###.", "#...", "#...", "#..."}},
	'Q': {width: 5, rows: [7]string{".###.", "#...#", "#...#", "#...#", "#.#.#", "#..#.", ".##.#"}},
	'R': {width: 4, rows: [7]string{"###.", "#..#", "#..#", "###.", "#.#.", "#..#", "#..#"}},
	'S': {width: 4, rows: [7]string{".###", "#...", "#...", ".##.", "...#", "...#", "###."}},
	'T': {width: 5, rows: [7]string{"#####", "..#..", "..#..", "..#..", "..#..", "..#..", "..#.."}},
	'U': {width: 4, rows: [7]string{"#..#", "#..#", "#..#", "#..#", "#..#", "#..#", ".##."}},
	'V': {width: 5, rows: [7]string{"#...#", "#...#", "#...#", "#...#", ".#.#.", ".#.#.", "..#.."}},
	'W': {width: 5, rows: [7]string{"#...#", "#...#", "#...#", "#.#.#", "#.#.#", "##.##", "#...#"}},
	'X': {width: 5, rows: [7]string{"#...#", "#...#", ".#.#.", "..#..", ".#.#.", "#...#", "#...#"}},
	'Y': {width: 5, rows: [7]string{"#...#", "#...#", ".#.#.", "..#..", "..#..", "..#..", "..#.."}},
	'Z': {width: 5, rows: [7]string{"#####", "....#", "...#.", "..#..", ".#...", "#....", "#####"}},
	'0': {width: 4, rows: [7]string{".##.", "#..#", "#..#", "#..#", "#..#", "#..#", ".##."}},
	'1': {width: 3, rows: [7]string{".#.", "##.", ".#.", ".#.", ".#.", ".#.", "###"}},
	'2': {width: 4, rows: [7]string{".##.", "#..#", "...#", "..#.", ".#..", "#...", "####"}},
	'3': {width: 4, rows: [7]string{"###.", "...#", "...#", ".##.", "...#", "...#", "###."}},
	'4': {width: 4, rows: [7]string{"#..#", "#..#", "#..#", "####", "...#", "...#", "...#"}},
	'5': {width: 4, rows: [7]string{"####", "#...", "###.", "...#", "...#", "#..#", ".##."}},
	'6': {width: 4, rows: [7]string{".##.", "#...", "###.", "#..#", "#..#", "#..#", ".##."}},
	'7': {width: 4, rows: [7]string{"####", "...#", "..#.", ".#..", ".#..", ".#..", ".#.."}},
	'8': {width: 4, rows: [7]string{".##.", "#..#", "#..#", ".##.", "#..#", "#..#", ".##."}},
	'9': {width: 4, rows: [7]string{".##.", "#..#", "#..#", ".###", "...#", "...#", ".##."}},
}

func measureText(text string) int {
	w := 0
	for i, r := range text {
		g, ok := font5x7[r]
		if !ok {
			continue
		}
		if i > 0 {
			w++
		}
		w += g.width
	}
	return w
}

func emitOp(ops *[]world.PixelOp, x, y int64, c colorRGB) {
	if !coord.InWorldBounds(x) || !coord.InWorldBounds(y) {
		return
	}
	*ops = append(*ops, world.PixelOp{X: x, Y: y, R: c.r, G: c.g, B: c.b})
}

func drawTextCentered(ops *[]world.PixelOp, centerX, topY int64, text string, palette []colorRGB, fallback colorRGB) {
	width := measureText(text)
	cursorX := centerX - int64(width/2)
	for i, r := range text {
		g, ok := font5x7[r]
		if !ok {
			continue
		}
		c := fallback
		if len(palette) > 0 {
			c = palette[i%len(palette)]
		}
		for dy := range 7 {
			row := g.rows[dy]
			for dx := range g.width {
				if row[dx] == '#' {
					emitOp(ops, cursorX+int64(dx), topY+int64(dy), c)
				}
			}
		}
		cursorX += int64(g.width + 1)
	}
}

// BuildBanner renders the PixelParty logo and centered "WELCOME TO PIXELPARTY!" pixel-art banner around (centerX, centerY).
func BuildBanner(centerX, centerY int64) []world.PixelOp {
	ops := make([]world.PixelOp, 0, 768)

	// 16x16 PixelParty logo with rounded single-pixel corners matching favicon.svg.
	logoLeft := centerX - 8
	logoTop := centerY - 21
	for dy := range 16 {
		for dx := range 16 {
			if (dx == 0 || dx == 15) && (dy == 0 || dy == 15) {
				continue
			}
			c := logoBG
			if dx >= 2 && dx < 14 && dy >= 2 && dy < 14 {
				c = logoGrid[(dy-2)/3][(dx-2)/3]
			}
			emitOp(&ops, logoLeft+int64(dx), logoTop+int64(dy), c)
		}
	}

	// Subtitle and colorful title lines.
	drawTextCentered(&ops, centerX, centerY-1, "WELCOME TO", nil, subtitleColor)
	drawTextCentered(&ops, centerX, centerY+8, "PIXELPARTY!", titlePalette, subtitleColor)

	// 55px colorful accent rule below title.
	barStartX := centerX - 27
	barY := centerY + 17
	for seg := range len(underlineColors) {
		c := underlineColors[seg]
		for dx := range 11 {
			emitOp(&ops, barStartX+int64(seg*11+dx), barY, c)
		}
	}

	return ops
}
