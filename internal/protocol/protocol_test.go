package protocol

import (
	"bytes"
	"reflect"
	"testing"

	"github.com/mrpoundsign/pixelparty/internal/coord"
)

func TestRoundTripsExtremeInt64(t *testing.T) {
	extX := coord.MinWorld
	extY := coord.MaxWorld

	helloFrame, err := EncodeHello("pixel-artist-🚀")
	if err != nil {
		t.Fatal(err)
	}
	if got, err := DecodeHello(helloFrame); err != nil || got != "pixel-artist-🚀" {
		t.Fatalf("DecodeHello got (%q, %v)", got, err)
	}

	vpWant := ViewportMsg{CamX: extX, CamY: extY, ViewW: 800, ViewH: 600}
	if got, err := DecodeViewport(EncodeViewport(vpWant)); err != nil || got != vpWant {
		t.Fatalf("DecodeViewport got (%+v, %v), want %+v", got, err, vpWant)
	}

	pbWant := PixelBatchMsg{
		BaseX: extX,
		BaseY: extY,
		Pixels: []PixelDelta{
			{DX: -120, DY: 340, R: 1, G: 2, B: 3},
			{DX: 799, DY: -599, R: 255, G: 0, B: 128},
		},
	}
	pbFrame, err := EncodePixelBatch(pbWant)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := DecodePixelBatch(pbFrame); err != nil || !reflect.DeepEqual(got, pbWant) {
		t.Fatalf("DecodePixelBatch got (%+v, %v)", got, err)
	}
	pbCast, err := EncodePixelBatchBroadcast(pbWant)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := DecodePixelBatch(pbCast); err != nil || !reflect.DeepEqual(got, pbWant) {
		t.Fatalf("DecodePixelBatch broadcast got (%+v, %v)", got, err)
	}

	shWant := ShapeMsg{Tool: 5, X0: extX, Y0: extY, X1: extX + 50, Y1: extY - 50, R: 9, G: 8, B: 7, Size: 4}
	shFrame, err := EncodeShape(shWant)
	if err != nil || len(shFrame) != 26 {
		t.Fatalf("EncodeShape got len=%d err=%v", len(shFrame), err)
	}
	if got, err := DecodeShape(shFrame); err != nil || got != shWant {
		t.Fatalf("DecodeShape got (%+v, %v)", got, err)
	}
	shCast, err := EncodeShapeBroadcast(shWant)
	if err != nil || len(shCast) != 26 {
		t.Fatalf("EncodeShapeBroadcast got len=%d err=%v", len(shCast), err)
	}
	if got, err := DecodeShape(shCast); err != nil || got != shWant {
		t.Fatalf("DecodeShape broadcast got (%+v, %v)", got, err)
	}

	stWant := StrokeMsg{
		Size:   6,
		R:      200,
		G:      100,
		B:      50,
		BaseX:  extX,
		BaseY:  extY,
		Points: []StrokeDelta{{DX: 0, DY: 0}, {DX: 120, DY: -340}, {DX: -500, DY: 200}},
	}
	stFrame, err := EncodeStroke(stWant)
	if err != nil || len(stFrame) != 23+3*4 {
		t.Fatalf("EncodeStroke got len=%d err=%v", len(stFrame), err)
	}
	if got, err := DecodeStroke(stFrame); err != nil || !reflect.DeepEqual(got, stWant) {
		t.Fatalf("DecodeStroke got (%+v, %v)", got, err)
	}
	stCast, err := EncodeStrokeBroadcast(stWant)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := DecodeStroke(stCast); err != nil || !reflect.DeepEqual(got, stWant) {
		t.Fatalf("DecodeStroke broadcast got (%+v, %v)", got, err)
	}

	chatSendFrame, err := EncodeChatSend("hello from -9e18!")
	if err != nil {
		t.Fatal(err)
	}
	if got, err := DecodeChatSend(chatSendFrame); err != nil || got != "hello from -9e18!" {
		t.Fatalf("DecodeChatSend got (%q, %v)", got, err)
	}

	curWant := CursorMsg{DX: 120, DY: -45, R: 12, G: 34, B: 56}
	curFrame := EncodeCursor(curWant)
	if len(curFrame) != 8 {
		t.Fatalf("EncodeCursor len=%d, want 8", len(curFrame))
	}
	if got, err := DecodeCursor(curFrame); err != nil || got != curWant {
		t.Fatalf("DecodeCursor got (%+v, %v)", got, err)
	}

	spWant := ChunkSparseMsg{
		CX:      -36028797018963968,
		CY:      36028797018963967,
		Version: 12,
		Pixels:  []SparsePixel{{LX: 0, LY: 255, R: 10, G: 20, B: 30}},
	}
	spFrame, err := EncodeChunkSparse(spWant)
	if err != nil || len(spFrame) != 32 {
		t.Fatalf("EncodeChunkSparse got len=%d err=%v", len(spFrame), err)
	}
	if got, err := DecodeChunkSparse(spFrame); err != nil || !reflect.DeepEqual(got, spWant) {
		t.Fatalf("DecodeChunkSparse got (%+v, %v)", got, err)
	}

	// Empty sparse frame (count=0) for clearing chunks
	spEmptyWant := ChunkSparseMsg{CX: 1, CY: -2, Version: 5, Pixels: []SparsePixel{}}
	spEmptyFrame, err := EncodeChunkSparse(spEmptyWant)
	if err != nil || len(spEmptyFrame) != 27 {
		t.Fatalf("EncodeChunkSparse empty got len=%d err=%v", len(spEmptyFrame), err)
	}
	if got, err := DecodeChunkSparse(spEmptyFrame); err != nil || !reflect.DeepEqual(got, spEmptyWant) {
		t.Fatalf("DecodeChunkSparse empty got (%+v, %v)", got, err)
	}

	wWant := WelcomeMsg{ClientID: 42, MaxViewW: 800, MaxViewH: 600, ChunkSize: 256, RegionSize: 2048, Username: "alice"}
	wFrame, err := EncodeWelcome(wWant)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := DecodeWelcome(wFrame); err != nil || got != wWant {
		t.Fatalf("DecodeWelcome got (%+v, %v)", got, err)
	}

	chWant := ChunkPNGMsg{CX: -36028797018963968, CY: 36028797018963967, Version: 99, PNG: []byte{0x89, 'P', 'N', 'G'}}
	if got, err := DecodeChunkPNG(EncodeChunkPNG(chWant)); err != nil || got.CX != chWant.CX || got.CY != chWant.CY || got.Version != chWant.Version || !bytes.Equal(got.PNG, chWant.PNG) {
		t.Fatalf("DecodeChunkPNG got (%+v, %v)", got, err)
	}

	cmWant := ChatEntry{ID: 77, CreatedAt: 1700000000, X: extX, Y: extY, Username: "alice", Message: "hi"}
	cmFrame, err := EncodeChatMsg(cmWant)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := DecodeChatMsg(cmFrame); err != nil || got != cmWant {
		t.Fatalf("DecodeChatMsg got (%+v, %v)", got, err)
	}

	histWant := ChatHistoryMsg{RX: -12345678901234, RY: 9876543210987, Entries: []ChatEntry{cmWant}}
	histFrame, err := EncodeChatHistory(histWant)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := DecodeChatHistory(histFrame); err != nil || !reflect.DeepEqual(got, histWant) {
		t.Fatalf("DecodeChatHistory got (%+v, %v)", got, err)
	}

	presWant := PresenceMsg{NearbyCount: 3, TotalOnline: 19}
	if got, err := DecodePresence(EncodePresence(presWant)); err != nil || got != presWant {
		t.Fatalf("DecodePresence got (%+v, %v)", got, err)
	}

	cbWant := CursorBroadcastMsg{ClientID: 9, X: extX, Y: extY, R: 1, G: 2, B: 3, Username: "bob"}
	cbFrame, err := EncodeCursorBroadcast(cbWant)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := DecodeCursorBroadcast(cbFrame); err != nil || got != cbWant {
		t.Fatalf("DecodeCursorBroadcast got (%+v, %v)", got, err)
	}

	if got, err := DecodeCursorLeave(EncodeCursorLeave(9)); err != nil || got.ClientID != 9 {
		t.Fatalf("DecodeCursorLeave got (%+v, %v)", got, err)
	}

	errFrame, err := EncodeError("boom")
	if err != nil {
		t.Fatal(err)
	}
	if got, err := DecodeError(errFrame); err != nil || got != "boom" {
		t.Fatalf("DecodeError got (%q, %v)", got, err)
	}
}

func TestMalformedFramesDoNotPanic(t *testing.T) {
	badFrames := [][]byte{
		nil,
		{},
		{OpHello},
		{OpHello, 0x00, 0x10, 'a'},
		{OpViewport, 1, 2, 3},
		{OpPixelBatch, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xFF, 0xFF},
		{OpPixelBatch, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x00, 0x01, 0x00},
		{OpShape, 1, 2, 3},
		{OpChatSend, 0x00, 0x05, 'x'},
		{OpCursor, 1, 2},
		{OpChatHistory, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x00, 0x05},
	}
	for i, f := range badFrames {
		if _, err := DecodeHello(f); err == nil {
			t.Fatalf("case %d: DecodeHello expected error", i)
		}
		if _, err := DecodeViewport(f); err == nil {
			t.Fatalf("case %d: DecodeViewport expected error", i)
		}
		if _, err := DecodePixelBatch(f); err == nil {
			t.Fatalf("case %d: DecodePixelBatch expected error", i)
		}
		if _, err := DecodeShape(f); err == nil {
			t.Fatalf("case %d: DecodeShape expected error", i)
		}
		if _, err := DecodeChatSend(f); err == nil {
			t.Fatalf("case %d: DecodeChatSend expected error", i)
		}
		if _, err := DecodeCursor(f); err == nil {
			t.Fatalf("case %d: DecodeCursor expected error", i)
		}
		if _, err := DecodeChatHistory(f); err == nil {
			t.Fatalf("case %d: DecodeChatHistory expected error", i)
		}
		if _, err := DecodeStroke(f); err == nil {
			t.Fatalf("case %d: DecodeStroke expected error", i)
		}
		if _, err := DecodeChunkSparse(f); err == nil {
			t.Fatalf("case %d: DecodeChunkSparse expected error", i)
		}
	}
}
