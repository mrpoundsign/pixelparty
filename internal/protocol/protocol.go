package protocol

import (
	"encoding/binary"
	"errors"
	"fmt"
	"math"
)

const (
	// Client -> Server opcodes
	OpHello      uint8 = 0x01
	OpViewport   uint8 = 0x02
	OpPixelBatch uint8 = 0x03
	OpShape      uint8 = 0x04
	OpChatSend   uint8 = 0x05
	OpCursor     uint8 = 0x06
	OpStroke     uint8 = 0x07

	// Server -> Client opcodes
	OpWelcome             uint8 = 0x81
	OpChunkPNG            uint8 = 0x82
	OpPixelBatchBroadcast uint8 = 0x83
	OpShapeBroadcast      uint8 = 0x84
	OpChatMsg             uint8 = 0x85
	OpChatHistory         uint8 = 0x86
	OpPresence            uint8 = 0x87
	OpCursorBroadcast     uint8 = 0x88
	OpCursorLeave         uint8 = 0x89
	OpStrokeBroadcast     uint8 = 0x8A
	OpChunkSparse         uint8 = 0x8B
	OpClaimsChanged       uint8 = 0x8C
	OpError               uint8 = 0x8F

	MaxPixelBatch        = 4096
	MaxStrokePoints      = 512
	MaxSparseChunkPixels = 4096
)

var (
	ErrFrameTooShort = errors.New("binary frame too short")
	ErrFrameTooLong  = errors.New("binary frame has trailing bytes")
	ErrUnknownOpcode = errors.New("unknown opcode")
	ErrInvalidCount  = errors.New("invalid element count")
)

type PixelDelta struct {
	DX int16
	DY int16
	R  uint8
	G  uint8
	B  uint8
}

type PixelBatchMsg struct {
	BaseX  int64
	BaseY  int64
	Pixels []PixelDelta
}

type ViewportMsg struct {
	CamX  int64
	CamY  int64
	ViewW uint16
	ViewH uint16
}

type ShapeMsg struct {
	Tool uint8
	X0   int64
	Y0   int64
	X1   int64
	Y1   int64
	R    uint8
	G    uint8
	B    uint8
	Size uint8
}

type CursorMsg struct {
	DX int16
	DY int16
	R  uint8
	G  uint8
	B  uint8
}

type StrokeDelta struct {
	DX int16
	DY int16
}

type StrokeMsg struct {
	Size   uint8
	R      uint8
	G      uint8
	B      uint8
	BaseX  int64
	BaseY  int64
	Points []StrokeDelta
}

type SparsePixel struct {
	LX uint8
	LY uint8
	R  uint8
	G  uint8
	B  uint8
}

type ChunkSparseMsg struct {
	CX      int64
	CY      int64
	Version uint64
	Pixels  []SparsePixel
}

type WelcomeMsg struct {
	ClientID   uint32
	MaxViewW   uint16
	MaxViewH   uint16
	ChunkSize  uint16
	RegionSize uint16
	Username   string
}

type ChunkPNGMsg struct {
	CX      int64
	CY      int64
	Version uint64
	PNG     []byte
}

type ChatEntry struct {
	ID        int64
	CreatedAt int64
	X         int64
	Y         int64
	Username  string
	Message   string
}

type ChatHistoryMsg struct {
	RX      int64
	RY      int64
	Entries []ChatEntry
}

type PresenceMsg struct {
	NearbyCount uint32
	TotalOnline uint32
}

type CursorBroadcastMsg struct {
	ClientID uint32
	X        int64
	Y        int64
	R        uint8
	G        uint8
	B        uint8
	Username string
}

type CursorLeaveMsg struct {
	ClientID uint32
}

func appendU16String(buf []byte, s string) ([]byte, error) {
	if len(s) > math.MaxUint16 {
		return nil, fmt.Errorf("string exceeds uint16 length: %d", len(s))
	}
	var lenBuf [2]byte
	binary.BigEndian.PutUint16(lenBuf[:], uint16(len(s)))
	buf = append(buf, lenBuf[:]...)
	return append(buf, s...), nil
}

func readU16String(b []byte) (string, []byte, error) {
	if len(b) < 2 {
		return "", nil, ErrFrameTooShort
	}
	n := int(binary.BigEndian.Uint16(b[:2]))
	b = b[2:]
	if len(b) < n {
		return "", nil, ErrFrameTooShort
	}
	return string(b[:n]), b[n:], nil
}

func putI64(dst []byte, v int64) {
	binary.BigEndian.PutUint64(dst, uint64(v))
}

func getI64(src []byte) int64 {
	return int64(binary.BigEndian.Uint64(src))
}

// --- Client -> Server encoders & decoders ---

func EncodeHello(username string) ([]byte, error) {
	buf := make([]byte, 1, 3+len(username))
	buf[0] = OpHello
	return appendU16String(buf, username)
}

func DecodeHello(frame []byte) (string, error) {
	if len(frame) < 1 {
		return "", ErrFrameTooShort
	}
	if frame[0] != OpHello {
		return "", fmt.Errorf("%w: 0x%02x", ErrUnknownOpcode, frame[0])
	}
	name, rest, err := readU16String(frame[1:])
	if err != nil {
		return "", err
	}
	if len(rest) != 0 {
		return "", ErrFrameTooLong
	}
	return name, nil
}

func EncodeViewport(v ViewportMsg) []byte {
	buf := make([]byte, 21)
	buf[0] = OpViewport
	putI64(buf[1:9], v.CamX)
	putI64(buf[9:17], v.CamY)
	binary.BigEndian.PutUint16(buf[17:19], v.ViewW)
	binary.BigEndian.PutUint16(buf[19:21], v.ViewH)
	return buf
}

func DecodeViewport(frame []byte) (ViewportMsg, error) {
	if len(frame) < 21 {
		return ViewportMsg{}, ErrFrameTooShort
	}
	if len(frame) > 21 {
		return ViewportMsg{}, ErrFrameTooLong
	}
	if frame[0] != OpViewport {
		return ViewportMsg{}, fmt.Errorf("%w: 0x%02x", ErrUnknownOpcode, frame[0])
	}
	return ViewportMsg{
		CamX:  getI64(frame[1:9]),
		CamY:  getI64(frame[9:17]),
		ViewW: binary.BigEndian.Uint16(frame[17:19]),
		ViewH: binary.BigEndian.Uint16(frame[19:21]),
	}, nil
}

func encodePixelBatchWithOp(op uint8, m PixelBatchMsg) ([]byte, error) {
	if len(m.Pixels) == 0 || len(m.Pixels) > MaxPixelBatch {
		return nil, fmt.Errorf("%w: pixel batch size %d", ErrInvalidCount, len(m.Pixels))
	}
	buf := make([]byte, 19+len(m.Pixels)*7)
	buf[0] = op
	putI64(buf[1:9], m.BaseX)
	putI64(buf[9:17], m.BaseY)
	binary.BigEndian.PutUint16(buf[17:19], uint16(len(m.Pixels)))
	off := 19
	for _, p := range m.Pixels {
		binary.BigEndian.PutUint16(buf[off:off+2], uint16(p.DX))
		binary.BigEndian.PutUint16(buf[off+2:off+4], uint16(p.DY))
		buf[off+4] = p.R
		buf[off+5] = p.G
		buf[off+6] = p.B
		off += 7
	}
	return buf, nil
}

func EncodePixelBatch(m PixelBatchMsg) ([]byte, error) {
	return encodePixelBatchWithOp(OpPixelBatch, m)
}

func EncodePixelBatchBroadcast(m PixelBatchMsg) ([]byte, error) {
	return encodePixelBatchWithOp(OpPixelBatchBroadcast, m)
}

func DecodePixelBatch(frame []byte) (PixelBatchMsg, error) {
	if len(frame) < 19 {
		return PixelBatchMsg{}, ErrFrameTooShort
	}
	if frame[0] != OpPixelBatch && frame[0] != OpPixelBatchBroadcast {
		return PixelBatchMsg{}, fmt.Errorf("%w: 0x%02x", ErrUnknownOpcode, frame[0])
	}
	count := int(binary.BigEndian.Uint16(frame[17:19]))
	if count == 0 || count > MaxPixelBatch {
		return PixelBatchMsg{}, fmt.Errorf("%w: pixel batch size %d", ErrInvalidCount, count)
	}
	wantLen := 19 + count*7
	if len(frame) < wantLen {
		return PixelBatchMsg{}, ErrFrameTooShort
	}
	if len(frame) > wantLen {
		return PixelBatchMsg{}, ErrFrameTooLong
	}
	pixels := make([]PixelDelta, count)
	off := 19
	for i := 0; i < count; i++ {
		pixels[i] = PixelDelta{
			DX: int16(binary.BigEndian.Uint16(frame[off : off+2])),
			DY: int16(binary.BigEndian.Uint16(frame[off+2 : off+4])),
			R:  frame[off+4],
			G:  frame[off+5],
			B:  frame[off+6],
		}
		off += 7
	}
	return PixelBatchMsg{
		BaseX:  getI64(frame[1:9]),
		BaseY:  getI64(frame[9:17]),
		Pixels: pixels,
	}, nil
}

func signedDiffI16(a, b int64) (int16, bool) {
	if b >= a {
		d := uint64(b) - uint64(a)
		if d > math.MaxInt16 {
			return 0, false
		}
		return int16(d), true
	}
	d := uint64(a) - uint64(b)
	if d > -math.MinInt16 {
		return 0, false
	}
	return -int16(d), true
}

func encodeShapeWithOp(op uint8, s ShapeMsg) ([]byte, error) {
	dx, okX := signedDiffI16(s.X0, s.X1)
	dy, okY := signedDiffI16(s.Y0, s.Y1)
	if !okX || !okY {
		return nil, fmt.Errorf("%w: shape delta exceeds int16", ErrInvalidCount)
	}
	buf := make([]byte, 26)
	buf[0] = op
	buf[1] = s.Tool
	putI64(buf[2:10], s.X0)
	putI64(buf[10:18], s.Y0)
	binary.BigEndian.PutUint16(buf[18:20], uint16(dx))
	binary.BigEndian.PutUint16(buf[20:22], uint16(dy))
	buf[22] = s.R
	buf[23] = s.G
	buf[24] = s.B
	buf[25] = s.Size
	return buf, nil
}

func EncodeShape(s ShapeMsg) ([]byte, error) {
	return encodeShapeWithOp(OpShape, s)
}

func EncodeShapeBroadcast(s ShapeMsg) ([]byte, error) {
	return encodeShapeWithOp(OpShapeBroadcast, s)
}

func DecodeShape(frame []byte) (ShapeMsg, error) {
	if len(frame) < 26 {
		return ShapeMsg{}, ErrFrameTooShort
	}
	if len(frame) > 26 {
		return ShapeMsg{}, ErrFrameTooLong
	}
	if frame[0] != OpShape && frame[0] != OpShapeBroadcast {
		return ShapeMsg{}, fmt.Errorf("%w: 0x%02x", ErrUnknownOpcode, frame[0])
	}
	x0 := getI64(frame[2:10])
	y0 := getI64(frame[10:18])
	dx := int16(binary.BigEndian.Uint16(frame[18:20]))
	dy := int16(binary.BigEndian.Uint16(frame[20:22]))
	return ShapeMsg{
		Tool: frame[1],
		X0:   x0,
		Y0:   y0,
		X1:   x0 + int64(dx),
		Y1:   y0 + int64(dy),
		R:    frame[22],
		G:    frame[23],
		B:    frame[24],
		Size: frame[25],
	}, nil
}

func encodeStrokeWithOp(op uint8, m StrokeMsg) ([]byte, error) {
	if len(m.Points) == 0 || len(m.Points) > MaxStrokePoints {
		return nil, fmt.Errorf("%w: stroke point count %d", ErrInvalidCount, len(m.Points))
	}
	buf := make([]byte, 23+len(m.Points)*4)
	buf[0] = op
	buf[1] = m.Size
	buf[2] = m.R
	buf[3] = m.G
	buf[4] = m.B
	putI64(buf[5:13], m.BaseX)
	putI64(buf[13:21], m.BaseY)
	binary.BigEndian.PutUint16(buf[21:23], uint16(len(m.Points)))
	off := 23
	for _, pt := range m.Points {
		binary.BigEndian.PutUint16(buf[off:off+2], uint16(pt.DX))
		binary.BigEndian.PutUint16(buf[off+2:off+4], uint16(pt.DY))
		off += 4
	}
	return buf, nil
}

func EncodeStroke(m StrokeMsg) ([]byte, error) {
	return encodeStrokeWithOp(OpStroke, m)
}

func EncodeStrokeBroadcast(m StrokeMsg) ([]byte, error) {
	return encodeStrokeWithOp(OpStrokeBroadcast, m)
}

func DecodeStroke(frame []byte) (StrokeMsg, error) {
	if len(frame) < 23 {
		return StrokeMsg{}, ErrFrameTooShort
	}
	if frame[0] != OpStroke && frame[0] != OpStrokeBroadcast {
		return StrokeMsg{}, fmt.Errorf("%w: 0x%02x", ErrUnknownOpcode, frame[0])
	}
	count := int(binary.BigEndian.Uint16(frame[21:23]))
	if count == 0 || count > MaxStrokePoints {
		return StrokeMsg{}, fmt.Errorf("%w: stroke point count %d", ErrInvalidCount, count)
	}
	wantLen := 23 + count*4
	if len(frame) < wantLen {
		return StrokeMsg{}, ErrFrameTooShort
	}
	if len(frame) > wantLen {
		return StrokeMsg{}, ErrFrameTooLong
	}
	pts := make([]StrokeDelta, count)
	off := 23
	for i := 0; i < count; i++ {
		pts[i] = StrokeDelta{
			DX: int16(binary.BigEndian.Uint16(frame[off : off+2])),
			DY: int16(binary.BigEndian.Uint16(frame[off+2 : off+4])),
		}
		off += 4
	}
	return StrokeMsg{
		Size:   frame[1],
		R:      frame[2],
		G:      frame[3],
		B:      frame[4],
		BaseX:  getI64(frame[5:13]),
		BaseY:  getI64(frame[13:21]),
		Points: pts,
	}, nil
}

func EncodeChatSend(msg string) ([]byte, error) {
	buf := make([]byte, 1, 3+len(msg))
	buf[0] = OpChatSend
	return appendU16String(buf, msg)
}

func DecodeChatSend(frame []byte) (string, error) {
	if len(frame) < 1 {
		return "", ErrFrameTooShort
	}
	if frame[0] != OpChatSend {
		return "", fmt.Errorf("%w: 0x%02x", ErrUnknownOpcode, frame[0])
	}
	msg, rest, err := readU16String(frame[1:])
	if err != nil {
		return "", err
	}
	if len(rest) != 0 {
		return "", ErrFrameTooLong
	}
	return msg, nil
}

func EncodeCursor(c CursorMsg) []byte {
	buf := make([]byte, 8)
	buf[0] = OpCursor
	binary.BigEndian.PutUint16(buf[1:3], uint16(c.DX))
	binary.BigEndian.PutUint16(buf[3:5], uint16(c.DY))
	buf[5] = c.R
	buf[6] = c.G
	buf[7] = c.B
	return buf
}

func DecodeCursor(frame []byte) (CursorMsg, error) {
	if len(frame) < 8 {
		return CursorMsg{}, ErrFrameTooShort
	}
	if len(frame) > 8 {
		return CursorMsg{}, ErrFrameTooLong
	}
	if frame[0] != OpCursor {
		return CursorMsg{}, fmt.Errorf("%w: 0x%02x", ErrUnknownOpcode, frame[0])
	}
	return CursorMsg{
		DX: int16(binary.BigEndian.Uint16(frame[1:3])),
		DY: int16(binary.BigEndian.Uint16(frame[3:5])),
		R:  frame[5],
		G:  frame[6],
		B:  frame[7],
	}, nil
}

// --- Server -> Client encoders & decoders ---

func EncodeWelcome(w WelcomeMsg) ([]byte, error) {
	buf := make([]byte, 13, 15+len(w.Username))
	buf[0] = OpWelcome
	binary.BigEndian.PutUint32(buf[1:5], w.ClientID)
	binary.BigEndian.PutUint16(buf[5:7], w.MaxViewW)
	binary.BigEndian.PutUint16(buf[7:9], w.MaxViewH)
	binary.BigEndian.PutUint16(buf[9:11], w.ChunkSize)
	binary.BigEndian.PutUint16(buf[11:13], w.RegionSize)
	return appendU16String(buf, w.Username)
}

func DecodeWelcome(frame []byte) (WelcomeMsg, error) {
	if len(frame) < 15 {
		return WelcomeMsg{}, ErrFrameTooShort
	}
	if frame[0] != OpWelcome {
		return WelcomeMsg{}, fmt.Errorf("%w: 0x%02x", ErrUnknownOpcode, frame[0])
	}
	name, rest, err := readU16String(frame[13:])
	if err != nil {
		return WelcomeMsg{}, err
	}
	if len(rest) != 0 {
		return WelcomeMsg{}, ErrFrameTooLong
	}
	return WelcomeMsg{
		ClientID:   binary.BigEndian.Uint32(frame[1:5]),
		MaxViewW:   binary.BigEndian.Uint16(frame[5:7]),
		MaxViewH:   binary.BigEndian.Uint16(frame[7:9]),
		ChunkSize:  binary.BigEndian.Uint16(frame[9:11]),
		RegionSize: binary.BigEndian.Uint16(frame[11:13]),
		Username:   name,
	}, nil
}

func EncodeChunkPNG(m ChunkPNGMsg) []byte {
	buf := make([]byte, 25+len(m.PNG))
	buf[0] = OpChunkPNG
	putI64(buf[1:9], m.CX)
	putI64(buf[9:17], m.CY)
	binary.BigEndian.PutUint64(buf[17:25], m.Version)
	copy(buf[25:], m.PNG)
	return buf
}

func DecodeChunkPNG(frame []byte) (ChunkPNGMsg, error) {
	if len(frame) < 25 {
		return ChunkPNGMsg{}, ErrFrameTooShort
	}
	if frame[0] != OpChunkPNG {
		return ChunkPNGMsg{}, fmt.Errorf("%w: 0x%02x", ErrUnknownOpcode, frame[0])
	}
	pngCopy := make([]byte, len(frame)-25)
	copy(pngCopy, frame[25:])
	return ChunkPNGMsg{
		CX:      getI64(frame[1:9]),
		CY:      getI64(frame[9:17]),
		Version: binary.BigEndian.Uint64(frame[17:25]),
		PNG:     pngCopy,
	}, nil
}

func EncodeChunkSparse(m ChunkSparseMsg) ([]byte, error) {
	if len(m.Pixels) > MaxSparseChunkPixels {
		return nil, fmt.Errorf("%w: sparse pixel count %d", ErrInvalidCount, len(m.Pixels))
	}
	buf := make([]byte, 27+len(m.Pixels)*5)
	buf[0] = OpChunkSparse
	putI64(buf[1:9], m.CX)
	putI64(buf[9:17], m.CY)
	binary.BigEndian.PutUint64(buf[17:25], m.Version)
	binary.BigEndian.PutUint16(buf[25:27], uint16(len(m.Pixels)))
	off := 27
	for _, px := range m.Pixels {
		buf[off] = px.LX
		buf[off+1] = px.LY
		buf[off+2] = px.R
		buf[off+3] = px.G
		buf[off+4] = px.B
		off += 5
	}
	return buf, nil
}

func DecodeChunkSparse(frame []byte) (ChunkSparseMsg, error) {
	if len(frame) < 27 {
		return ChunkSparseMsg{}, ErrFrameTooShort
	}
	if frame[0] != OpChunkSparse {
		return ChunkSparseMsg{}, fmt.Errorf("%w: 0x%02x", ErrUnknownOpcode, frame[0])
	}
	count := int(binary.BigEndian.Uint16(frame[25:27]))
	if count > MaxSparseChunkPixels {
		return ChunkSparseMsg{}, fmt.Errorf("%w: sparse pixel count %d", ErrInvalidCount, count)
	}
	wantLen := 27 + count*5
	if len(frame) < wantLen {
		return ChunkSparseMsg{}, ErrFrameTooShort
	}
	if len(frame) > wantLen {
		return ChunkSparseMsg{}, ErrFrameTooLong
	}
	pixels := make([]SparsePixel, count)
	off := 27
	for i := 0; i < count; i++ {
		pixels[i] = SparsePixel{
			LX: frame[off],
			LY: frame[off+1],
			R:  frame[off+2],
			G:  frame[off+3],
			B:  frame[off+4],
		}
		off += 5
	}
	return ChunkSparseMsg{
		CX:      getI64(frame[1:9]),
		CY:      getI64(frame[9:17]),
		Version: binary.BigEndian.Uint64(frame[17:25]),
		Pixels:  pixels,
	}, nil
}

func appendChatEntry(buf []byte, e ChatEntry) ([]byte, error) {
	var hdr [32]byte
	putI64(hdr[0:8], e.ID)
	putI64(hdr[8:16], e.CreatedAt)
	putI64(hdr[16:24], e.X)
	putI64(hdr[24:32], e.Y)
	buf = append(buf, hdr[:]...)
	var err error
	if buf, err = appendU16String(buf, e.Username); err != nil {
		return nil, err
	}
	return appendU16String(buf, e.Message)
}

func readChatEntry(b []byte) (ChatEntry, []byte, error) {
	if len(b) < 32 {
		return ChatEntry{}, nil, ErrFrameTooShort
	}
	e := ChatEntry{
		ID:        getI64(b[0:8]),
		CreatedAt: getI64(b[8:16]),
		X:         getI64(b[16:24]),
		Y:         getI64(b[24:32]),
	}
	var err error
	rest := b[32:]
	if e.Username, rest, err = readU16String(rest); err != nil {
		return ChatEntry{}, nil, err
	}
	if e.Message, rest, err = readU16String(rest); err != nil {
		return ChatEntry{}, nil, err
	}
	return e, rest, nil
}

func EncodeChatMsg(e ChatEntry) ([]byte, error) {
	buf := make([]byte, 1, 37+len(e.Username)+len(e.Message))
	buf[0] = OpChatMsg
	return appendChatEntry(buf, e)
}

func DecodeChatMsg(frame []byte) (ChatEntry, error) {
	if len(frame) < 1 {
		return ChatEntry{}, ErrFrameTooShort
	}
	if frame[0] != OpChatMsg {
		return ChatEntry{}, fmt.Errorf("%w: 0x%02x", ErrUnknownOpcode, frame[0])
	}
	e, rest, err := readChatEntry(frame[1:])
	if err != nil {
		return ChatEntry{}, err
	}
	if len(rest) != 0 {
		return ChatEntry{}, ErrFrameTooLong
	}
	return e, nil
}

func EncodeChatHistory(m ChatHistoryMsg) ([]byte, error) {
	if len(m.Entries) > math.MaxUint16 {
		return nil, fmt.Errorf("%w: history length %d", ErrInvalidCount, len(m.Entries))
	}
	buf := make([]byte, 19, 19+len(m.Entries)*48)
	buf[0] = OpChatHistory
	putI64(buf[1:9], m.RX)
	putI64(buf[9:17], m.RY)
	binary.BigEndian.PutUint16(buf[17:19], uint16(len(m.Entries)))
	var err error
	for _, e := range m.Entries {
		if buf, err = appendChatEntry(buf, e); err != nil {
			return nil, err
		}
	}
	return buf, nil
}

func DecodeChatHistory(frame []byte) (ChatHistoryMsg, error) {
	if len(frame) < 19 {
		return ChatHistoryMsg{}, ErrFrameTooShort
	}
	if frame[0] != OpChatHistory {
		return ChatHistoryMsg{}, fmt.Errorf("%w: 0x%02x", ErrUnknownOpcode, frame[0])
	}
	count := int(binary.BigEndian.Uint16(frame[17:19]))
	entries := make([]ChatEntry, count)
	rest := frame[19:]
	var err error
	for i := 0; i < count; i++ {
		entries[i], rest, err = readChatEntry(rest)
		if err != nil {
			return ChatHistoryMsg{}, err
		}
	}
	if len(rest) != 0 {
		return ChatHistoryMsg{}, ErrFrameTooLong
	}
	return ChatHistoryMsg{
		RX:      getI64(frame[1:9]),
		RY:      getI64(frame[9:17]),
		Entries: entries,
	}, nil
}

func EncodePresence(p PresenceMsg) []byte {
	buf := make([]byte, 9)
	buf[0] = OpPresence
	binary.BigEndian.PutUint32(buf[1:5], p.NearbyCount)
	binary.BigEndian.PutUint32(buf[5:9], p.TotalOnline)
	return buf
}

func DecodePresence(frame []byte) (PresenceMsg, error) {
	if len(frame) < 9 {
		return PresenceMsg{}, ErrFrameTooShort
	}
	if len(frame) > 9 {
		return PresenceMsg{}, ErrFrameTooLong
	}
	if frame[0] != OpPresence {
		return PresenceMsg{}, fmt.Errorf("%w: 0x%02x", ErrUnknownOpcode, frame[0])
	}
	return PresenceMsg{
		NearbyCount: binary.BigEndian.Uint32(frame[1:5]),
		TotalOnline: binary.BigEndian.Uint32(frame[5:9]),
	}, nil
}

func EncodeCursorBroadcast(c CursorBroadcastMsg) ([]byte, error) {
	buf := make([]byte, 24, 26+len(c.Username))
	buf[0] = OpCursorBroadcast
	binary.BigEndian.PutUint32(buf[1:5], c.ClientID)
	putI64(buf[5:13], c.X)
	putI64(buf[13:21], c.Y)
	buf[21] = c.R
	buf[22] = c.G
	buf[23] = c.B
	return appendU16String(buf, c.Username)
}

func DecodeCursorBroadcast(frame []byte) (CursorBroadcastMsg, error) {
	if len(frame) < 26 {
		return CursorBroadcastMsg{}, ErrFrameTooShort
	}
	if frame[0] != OpCursorBroadcast {
		return CursorBroadcastMsg{}, fmt.Errorf("%w: 0x%02x", ErrUnknownOpcode, frame[0])
	}
	name, rest, err := readU16String(frame[24:])
	if err != nil {
		return CursorBroadcastMsg{}, err
	}
	if len(rest) != 0 {
		return CursorBroadcastMsg{}, ErrFrameTooLong
	}
	return CursorBroadcastMsg{
		ClientID: binary.BigEndian.Uint32(frame[1:5]),
		X:        getI64(frame[5:13]),
		Y:        getI64(frame[13:21]),
		R:        frame[21],
		G:        frame[22],
		B:        frame[23],
		Username: name,
	}, nil
}

func EncodeCursorLeave(clientID uint32) []byte {
	buf := make([]byte, 5)
	buf[0] = OpCursorLeave
	binary.BigEndian.PutUint32(buf[1:5], clientID)
	return buf
}

func DecodeCursorLeave(frame []byte) (CursorLeaveMsg, error) {
	if len(frame) < 5 {
		return CursorLeaveMsg{}, ErrFrameTooShort
	}
	if len(frame) > 5 {
		return CursorLeaveMsg{}, ErrFrameTooLong
	}
	if frame[0] != OpCursorLeave {
		return CursorLeaveMsg{}, fmt.Errorf("%w: 0x%02x", ErrUnknownOpcode, frame[0])
	}
	return CursorLeaveMsg{ClientID: binary.BigEndian.Uint32(frame[1:5])}, nil
}

func EncodeClaimsChanged() []byte {
	return []byte{OpClaimsChanged}
}

func EncodeError(msg string) ([]byte, error) {
	buf := make([]byte, 1, 3+len(msg))
	buf[0] = OpError
	return appendU16String(buf, msg)
}

func DecodeError(frame []byte) (string, error) {
	if len(frame) < 1 {
		return "", ErrFrameTooShort
	}
	if frame[0] != OpError {
		return "", fmt.Errorf("%w: 0x%02x", ErrUnknownOpcode, frame[0])
	}
	msg, rest, err := readU16String(frame[1:])
	if err != nil {
		return "", err
	}
	if len(rest) != 0 {
		return "", ErrFrameTooLong
	}
	return msg, nil
}
