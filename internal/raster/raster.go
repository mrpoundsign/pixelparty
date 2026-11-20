package raster

import (
	"errors"
	"fmt"

	"github.com/mrpoundsign/pixelparty/internal/coord"
)

// Tool identifies a server-validated geometric drawing primitive.
type Tool uint8

const (
	ToolLine         Tool = 1
	ToolRect         Tool = 2
	ToolRectFilled   Tool = 3
	ToolCircle       Tool = 4
	ToolCircleFilled Tool = 5

	MaxBrushSize    uint8 = 8
	MaxStrokePoints       = 512
)

// RGB represents an opaque 24-bit sRGB pixel color.
type RGB struct {
	R uint8
	G uint8
	B uint8
}

// Point represents a 64-bit world pixel coordinate.
type Point struct {
	X int64
	Y int64
}

var (
	ErrInvalidTool      = errors.New("invalid drawing tool")
	ErrInvalidStroke    = errors.New("invalid stroke points")
	ErrOutOfWorldBounds = errors.New("coordinates outside world bounds")
	ErrShapeTooLarge    = errors.New("shape exceeds maximum viewport bounds")
)

// ValidTool reports whether t is a supported geometric shape tool.
func ValidTool(t Tool) bool {
	return t >= ToolLine && t <= ToolCircleFilled
}

// BrushOffsets returns the relative integer disk offsets for a brush diameter clamped to [1, MaxBrushSize].
func BrushOffsets(size uint8) [][2]int {
	if size <= 1 {
		return [][2]int{{0, 0}}
	}
	if size > MaxBrushSize {
		size = MaxBrushSize
	}
	s := int(size)
	rLo := -(s - 1) / 2
	rHi := s / 2
	sum := rLo + rHi
	s2 := s * s
	offsets := make([][2]int, 0, s*s)
	for dy := rLo; dy <= rHi; dy++ {
		cy2 := 2*dy - sum
		for dx := rLo; dx <= rHi; dx++ {
			cx2 := 2*dx - sum
			if cx2*cx2+cy2*cy2 <= s2 {
				offsets = append(offsets, [2]int{dx, dy})
			}
		}
	}
	return offsets
}

func expandWithBrush(base []Point, size uint8) []Point {
	if size <= 1 || len(base) == 0 {
		return base
	}
	offsets := BrushOffsets(size)
	seen := make(map[Point]struct{}, len(base)*len(offsets))
	out := make([]Point, 0, len(base)*len(offsets))
	for _, p := range base {
		for _, off := range offsets {
			px := p.X + int64(off[0])
			py := p.Y + int64(off[1])
			if !coord.InWorldBounds(px) || !coord.InWorldBounds(py) {
				continue
			}
			np := Point{X: px, Y: py}
			if _, ok := seen[np]; ok {
				continue
			}
			seen[np] = struct{}{}
			out = append(out, np)
		}
	}
	return out
}

// RasterizeShape deterministically converts a shape primitive into exact integer world pixels.
// All rasterization arithmetic runs in local offsets relative to the shape's origin/bounds
// so extreme 64-bit coordinates never overflow and JS/Go produce identical pixels.
// Outline shapes (Line, Rect, Circle) expand by brush diameter size [1, MaxBrushSize].
func RasterizeShape(tool Tool, x0, y0, x1, y1 int64, size uint8) ([]Point, error) {
	if !ValidTool(tool) {
		return nil, fmt.Errorf("%w: %d", ErrInvalidTool, tool)
	}
	if !coord.InWorldBounds(x0) || !coord.InWorldBounds(y0) || !coord.InWorldBounds(x1) || !coord.InWorldBounds(y1) {
		return nil, ErrOutOfWorldBounds
	}

	minX, maxX := x0, x1
	if minX > maxX {
		minX, maxX = maxX, minX
	}
	minY, maxY := y0, y1
	if minY > maxY {
		minY, maxY = maxY, minY
	}

	spanX := maxX - minX
	spanY := maxY - minY
	if spanX > coord.MaxViewportW || spanY > coord.MaxViewportH {
		return nil, fmt.Errorf("%w: %dx%d", ErrShapeTooLarge, spanX+1, spanY+1)
	}

	switch tool {
	case ToolLine:
		return expandWithBrush(rasterizeLine(x0, y0, int(x1-x0), int(y1-y0)), size), nil
	case ToolRect:
		return expandWithBrush(rasterizeRect(minX, minY, int(spanX), int(spanY), false), size), nil
	case ToolRectFilled:
		return rasterizeRect(minX, minY, int(spanX), int(spanY), true), nil
	case ToolCircle:
		return expandWithBrush(rasterizeEllipse(minX, minY, int(spanX), int(spanY), false), size), nil
	case ToolCircleFilled:
		return rasterizeEllipse(minX, minY, int(spanX), int(spanY), true), nil
	default:
		return nil, ErrInvalidTool
	}
}

// RasterizeStroke deterministically rasterizes a connected polyline of world vertices
// expanded by brush diameter size [1, MaxBrushSize].
func RasterizeStroke(points []Point, size uint8) ([]Point, error) {
	if len(points) == 0 || len(points) > MaxStrokePoints {
		return nil, fmt.Errorf("%w: count %d", ErrInvalidStroke, len(points))
	}
	for _, p := range points {
		if !coord.InWorldBounds(p.X) || !coord.InWorldBounds(p.Y) {
			return nil, ErrOutOfWorldBounds
		}
	}
	if len(points) == 1 {
		return expandWithBrush(points, size), nil
	}

	center := make([]Point, 0, len(points)*4)
	seen := make(map[Point]struct{}, len(points)*4)
	for i := 0; i < len(points)-1; i++ {
		p0, p1 := points[i], points[i+1]
		var spanX, spanY uint64
		if p1.X >= p0.X {
			spanX = uint64(p1.X - p0.X)
		} else {
			spanX = uint64(p0.X - p1.X)
		}
		if p1.Y >= p0.Y {
			spanY = uint64(p1.Y - p0.Y)
		} else {
			spanY = uint64(p0.Y - p1.Y)
		}
		if spanX > uint64(coord.MaxViewportW) || spanY > uint64(coord.MaxViewportH) {
			return nil, fmt.Errorf("%w: segment %dx%d", ErrShapeTooLarge, spanX+1, spanY+1)
		}
		seg := rasterizeLine(p0.X, p0.Y, int(p1.X-p0.X), int(p1.Y-p0.Y))
		for _, pt := range seg {
			if _, ok := seen[pt]; ok {
				continue
			}
			seen[pt] = struct{}{}
			center = append(center, pt)
		}
	}
	return expandWithBrush(center, size), nil
}

func rasterizeLine(ox, oy int64, dx, dy int) []Point {
	ax := dx
	if ax < 0 {
		ax = -ax
	}
	ay := dy
	if ay < 0 {
		ay = -ay
	}
	sx := 1
	if dx < 0 {
		sx = -1
	}
	sy := 1
	if dy < 0 {
		sy = -1
	}

	steps := ax
	if ay > steps {
		steps = ay
	}
	pts := make([]Point, 0, steps+1)

	x, y := 0, 0
	err := ax - ay
	for {
		pts = append(pts, Point{X: ox + int64(x), Y: oy + int64(y)})
		if x == dx && y == dy {
			break
		}
		e2 := 2 * err
		if e2 > -ay {
			err -= ay
			x += sx
		}
		if e2 < ax {
			err += ax
			y += sy
		}
	}
	return pts
}

func rasterizeRect(minX, minY int64, w, h int, filled bool) []Point {
	if filled || w <= 1 || h <= 1 {
		pts := make([]Point, 0, (w+1)*(h+1))
		for y := 0; y <= h; y++ {
			wy := minY + int64(y)
			for x := 0; x <= w; x++ {
				pts = append(pts, Point{X: minX + int64(x), Y: wy})
			}
		}
		return pts
	}

	pts := make([]Point, 0, 2*(w+h))
	topY := minY
	botY := minY + int64(h)
	for x := 0; x <= w; x++ {
		pts = append(pts, Point{X: minX + int64(x), Y: topY})
	}
	for y := 1; y < h; y++ {
		wy := minY + int64(y)
		pts = append(pts, Point{X: minX, Y: wy})
		pts = append(pts, Point{X: minX + int64(w), Y: wy})
	}
	for x := 0; x <= w; x++ {
		pts = append(pts, Point{X: minX + int64(x), Y: botY})
	}
	return pts
}

// rasterizeEllipse uses Alois Zingl's integer bounding-box Bresenham ellipse algorithm,
// tracking per-row horizontal extents so outline and filled shapes are crisp,
// duplicate-free, and strictly contained within [0..w] x [0..h].
func rasterizeEllipse(minX, minY int64, w, h int, filled bool) []Point {
	if w <= 1 || h <= 1 {
		return rasterizeRect(minX, minY, w, h, true)
	}

	left := make([]int, h+1)
	right := make([]int, h+1)
	seen := make([]bool, h+1)

	recordSpan := func(x0, x1, y int) {
		if y < 0 || y > h {
			return
		}
		if x0 < 0 {
			x0 = 0
		}
		if x1 > w {
			x1 = w
		}
		if x0 > x1 {
			return
		}
		if !seen[y] {
			left[y] = x0
			right[y] = x1
			seen[y] = true
			return
		}
		if x0 < left[y] {
			left[y] = x0
		}
		if x1 > right[y] {
			right[y] = x1
		}
	}

	// Track per-row outline points via row buckets when !filled so overlapping
	// quadrant pixels on center axes or flat tips never duplicate.
	type spanPair struct{ l, r int }
	var rows []spanPair
	if !filled {
		rows = make([]spanPair, (h+1)*2)
		for i := range rows {
			rows[i] = spanPair{-1, -1}
		}
	}

	a := int64(w)
	b := int64(h)
	b1 := b & 1

	lx0 := int64(0)
	lx1 := a
	ly0 := (b + 1) / 2
	ly1 := ly0 - b1

	dx := 4 * (1 - a) * b * b
	dy := 4 * (b1 + 1) * a * a
	err := dx + dy + b1*a*a

	a8 := 8 * a * a
	b8 := 8 * b * b

	pts := make([]Point, 0, (w+h)*4)
	outlineSeen := map[int]struct{}{}
	if !filled {
		outlineSeen = make(map[int]struct{}, 2*(w+h))
	}
	_ = rows

	addOutline := func(px, py int64) {
		if px < 0 || px > a || py < 0 || py > b {
			return
		}
		key := int(py)*(w+1) + int(px)
		if _, exists := outlineSeen[key]; exists {
			return
		}
		outlineSeen[key] = struct{}{}
		pts = append(pts, Point{X: minX + px, Y: minY + py})
	}

	for {
		if filled {
			recordSpan(int(lx0), int(lx1), int(ly0))
			recordSpan(int(lx0), int(lx1), int(ly1))
		} else {
			addOutline(lx1, ly0)
			addOutline(lx0, ly0)
			addOutline(lx0, ly1)
			addOutline(lx1, ly1)
		}

		e2 := 2 * err
		if e2 <= dy {
			ly0++
			ly1--
			dy += a8
			err += dy
		}
		if e2 >= dx || 2*err > dy {
			lx0++
			lx1--
			dx += b8
			err += dx
		}
		if lx0 > lx1 {
			break
		}
	}

	// Finish flat-ellipse vertical tips if x crossed before y reached top/bottom.
	for ly0-ly1 <= b {
		if filled {
			recordSpan(int(lx0-1), int(lx1+1), int(ly0))
			recordSpan(int(lx0-1), int(lx1+1), int(ly1))
		} else {
			addOutline(lx0-1, ly0)
			addOutline(lx1+1, ly0)
			addOutline(lx0-1, ly1)
			addOutline(lx1+1, ly1)
		}
		ly0++
		ly1--
	}

	if !filled {
		return pts
	}

	total := 0
	for y := 0; y <= h; y++ {
		if seen[y] {
			total += right[y] - left[y] + 1
		}
	}
	filledPts := make([]Point, 0, total)
	for y := 0; y <= h; y++ {
		if !seen[y] {
			continue
		}
		wy := minY + int64(y)
		for x := left[y]; x <= right[y]; x++ {
			filledPts = append(filledPts, Point{X: minX + int64(x), Y: wy})
		}
	}
	return filledPts
}
