package hub

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"image/color"
	"image/png"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/mrpoundsign/pixelparty/internal/auth"
	"github.com/mrpoundsign/pixelparty/internal/claims"
	"github.com/mrpoundsign/pixelparty/internal/coord"
	"github.com/mrpoundsign/pixelparty/internal/protocol"
	"github.com/mrpoundsign/pixelparty/internal/raster"
	"github.com/mrpoundsign/pixelparty/internal/ratelimit"
	"github.com/mrpoundsign/pixelparty/internal/store"
	"github.com/mrpoundsign/pixelparty/internal/world"
)

func setupHubServerWithOpts(t *testing.T, opts ...Option) (*Hub, *world.World, *httptest.Server) {
	t.Helper()
	ctx := context.Background()
	st, err := store.Open(ctx, filepath.Join(t.TempDir(), "hub.db"))
	if err != nil {
		t.Fatal(err)
	}
	w := world.New(st, 64, time.Hour)
	h := New(w, st, opts...)
	srv := httptest.NewServer(http.HandlerFunc(h.HandleWS))
	t.Cleanup(func() {
		srv.Close()
		h.Shutdown()
		_ = w.Close(context.Background())
		_ = st.Close()
	})
	return h, w, srv
}

func setupHubServer(t *testing.T) (*Hub, *world.World, *httptest.Server) {
	return setupHubServerWithOpts(t)
}

func dialTestClient(t *testing.T, srv *httptest.Server, name string) *websocket.Conn {
	t.Helper()
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	conn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.CloseNow() })

	// Consume initial OpWelcome.
	if op, _ := readFrameTimeout(t, conn, 2*time.Second); op != protocol.OpWelcome {
		t.Fatalf("expected initial OpWelcome, got 0x%02x", op)
	}
	hello, err := protocol.EncodeHello(name)
	if err != nil {
		t.Fatal(err)
	}
	sendFrame(t, conn, hello)
	if op, frame := readFrameTimeout(t, conn, 2*time.Second); op != protocol.OpWelcome {
		t.Fatalf("expected OpWelcome after OpHello, got 0x%02x", op)
	} else {
		wm, err := protocol.DecodeWelcome(frame)
		if err != nil || wm.Username != name {
			t.Fatalf("unexpected welcome: %+v err=%v", wm, err)
		}
	}
	return conn
}

func sendFrame(t *testing.T, conn *websocket.Conn, data []byte) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := conn.Write(ctx, websocket.MessageBinary, data); err != nil {
		t.Fatal(err)
	}
}

func readFrameTimeout(t *testing.T, conn *websocket.Conn, timeout time.Duration) (uint8, []byte) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	_, data, err := conn.Read(ctx)
	if err != nil {
		t.Fatalf("read failed: %v", err)
	}
	return data[0], data
}

func waitForOp(t *testing.T, conn *websocket.Conn, wantOp uint8, timeout time.Duration) []byte {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		ctx, cancel := context.WithTimeout(context.Background(), time.Until(deadline))
		_, data, err := conn.Read(ctx)
		cancel()
		if err != nil {
			t.Fatalf("waiting for op 0x%02x failed: %v", wantOp, err)
		}
		if data[0] == wantOp {
			return data
		}
	}
	t.Fatalf("timed out waiting for op 0x%02x", wantOp)
	return nil
}

func assertNoOp(t *testing.T, conn *websocket.Conn, forbidOp uint8, wait time.Duration) {
	t.Helper()
	deadline := time.Now().Add(wait)
	for time.Now().Before(deadline) {
		ctx, cancel := context.WithTimeout(context.Background(), time.Until(deadline))
		_, data, err := conn.Read(ctx)
		cancel()
		if err != nil {
			return
		}
		if data[0] == forbidOp {
			t.Fatalf("unexpectedly received forbidden op 0x%02x", forbidOp)
		}
	}
}

func TestSpatialBroadcastBulkLoadAndIsolation(t *testing.T) {
	_, _, srv := setupHubServer(t)

	cA := dialTestClient(t, srv, "alice")
	cB := dialTestClient(t, srv, "bob")
	cFar := dialTestClient(t, srv, "faraway")

	// Viewport clamping test: send 5000x5000 -> works safely clamped to 800x600.
	sendFrame(t, cA, protocol.EncodeViewport(protocol.ViewportMsg{CamX: 0, CamY: 0, ViewW: 5000, ViewH: 5000}))
	sendFrame(t, cB, protocol.EncodeViewport(protocol.ViewportMsg{CamX: 0, CamY: 0, ViewW: 800, ViewH: 600}))
	sendFrame(t, cFar, protocol.EncodeViewport(protocol.ViewportMsg{CamX: 100000, CamY: 100000, ViewW: 800, ViewH: 600}))

	waitForOp(t, cA, protocol.OpPresence, 2*time.Second)
	waitForOp(t, cB, protocol.OpPresence, 2*time.Second)
	waitForOp(t, cFar, protocol.OpPresence, 2*time.Second)

	// Client A draws pixels and a circle -> Client B receives both, Far does not.
	pb, err := protocol.EncodePixelBatch(protocol.PixelBatchMsg{
		BaseX:  10,
		BaseY:  10,
		Pixels: []protocol.PixelDelta{{DX: 0, DY: 0, R: 255, G: 0, B: 0}},
	})
	if err != nil {
		t.Fatal(err)
	}
	sendFrame(t, cA, pb)
	pbFrame := waitForOp(t, cB, protocol.OpPixelBatchBroadcast, 2*time.Second)
	if decoded, err := protocol.DecodePixelBatch(pbFrame); err != nil || decoded.BaseX != 10 {
		t.Fatalf("bad OpPixelBatchBroadcast: %+v err=%v", decoded, err)
	}

	shape, err := protocol.EncodeShape(protocol.ShapeMsg{
		Tool: uint8(raster.ToolCircle),
		X0:   20, Y0: 20, X1: 30, Y1: 30,
		R: 0, G: 128, B: 255, Size: 4,
	})
	if err != nil {
		t.Fatal(err)
	}
	sendFrame(t, cA, shape)
	shFrame := waitForOp(t, cB, protocol.OpShapeBroadcast, 2*time.Second)
	if decoded, err := protocol.DecodeShape(shFrame); err != nil || decoded.Tool != uint8(raster.ToolCircle) || decoded.Size != 4 {
		t.Fatalf("bad OpShapeBroadcast: %+v err=%v", decoded, err)
	}
	assertNoOp(t, cFar, protocol.OpShapeBroadcast, 150*time.Millisecond)

	// Client C joins later at (0,0) and receives compact OpChunkSparse with pixel (10,10) red.
	cC := dialTestClient(t, srv, "charlie")
	sendFrame(t, cC, protocol.EncodeViewport(protocol.ViewportMsg{CamX: 0, CamY: 0, ViewW: 800, ViewH: 600}))
	sparseFrame := waitForOp(t, cC, protocol.OpChunkSparse, 2*time.Second)
	sp, err := protocol.DecodeChunkSparse(sparseFrame)
	if err != nil || sp.CX != 0 || sp.CY != 0 {
		t.Fatalf("unexpected chunk sparse: cx=%d cy=%d err=%v", sp.CX, sp.CY, err)
	}
	foundRed := false
	for _, px := range sp.Pixels {
		if px.LX == 10 && px.LY == 10 && px.R == 255 && px.G == 0 && px.B == 0 {
			foundRed = true
			break
		}
	}
	if !foundRed {
		t.Fatalf("expected red pixel at (10,10) in OpChunkSparse, got %+v", sp.Pixels)
	}
}

func TestStrokeCursorAndDenseBulkPNG(t *testing.T) {
	_, _, srv := setupHubServer(t)

	cA := dialTestClient(t, srv, "alice")
	cB := dialTestClient(t, srv, "bob")

	sendFrame(t, cA, protocol.EncodeViewport(protocol.ViewportMsg{CamX: 100, CamY: 200, ViewW: 800, ViewH: 600}))
	sendFrame(t, cB, protocol.EncodeViewport(protocol.ViewportMsg{CamX: 100, CamY: 200, ViewW: 800, ViewH: 600}))
	waitForOp(t, cA, protocol.OpPresence, 2*time.Second)
	waitForOp(t, cB, protocol.OpPresence, 2*time.Second)

	// Stroke polyline
	stFrame, err := protocol.EncodeStroke(protocol.StrokeMsg{
		Size:  4,
		R:     10,
		G:     200,
		B:     30,
		BaseX: 110,
		BaseY: 210,
		Points: []protocol.StrokeDelta{
			{DX: 0, DY: 0},
			{DX: 12, DY: 6},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	sendFrame(t, cA, stFrame)
	stCast := waitForOp(t, cB, protocol.OpStrokeBroadcast, 2*time.Second)
	decodedStroke, err := protocol.DecodeStroke(stCast)
	if err != nil || decodedStroke.Size != 4 || len(decodedStroke.Points) != 2 {
		t.Fatalf("bad OpStrokeBroadcast: %+v err=%v", decodedStroke, err)
	}

	// Viewport-relative cursor -> world coords in broadcast
	sendFrame(t, cA, protocol.EncodeCursor(protocol.CursorMsg{DX: 50, DY: 75, R: 1, G: 2, B: 3}))
	curCast := waitForOp(t, cB, protocol.OpCursorBroadcast, 2*time.Second)
	decodedCur, err := protocol.DecodeCursorBroadcast(curCast)
	if err != nil || decodedCur.X != 150 || decodedCur.Y != 275 {
		t.Fatalf("unexpected OpCursorBroadcast coords: %+v err=%v", decodedCur, err)
	}

	// Large filled rect (> 200 pixels) triggers bulk OpChunkPNG for late joiner.
	rectFrame, err := protocol.EncodeShape(protocol.ShapeMsg{
		Tool: uint8(raster.ToolRectFilled),
		X0:   120, Y0: 220, X1: 145, Y1: 245,
		R: 40, G: 50, B: 60, Size: 1,
	})
	if err != nil {
		t.Fatal(err)
	}
	sendFrame(t, cA, rectFrame)
	waitForOp(t, cB, protocol.OpShapeBroadcast, 2*time.Second)

	cC := dialTestClient(t, srv, "charlie")
	sendFrame(t, cC, protocol.EncodeViewport(protocol.ViewportMsg{CamX: 100, CamY: 200, ViewW: 800, ViewH: 600}))
	pngFrame := waitForOp(t, cC, protocol.OpChunkPNG, 2*time.Second)
	snap, err := protocol.DecodeChunkPNG(pngFrame)
	if err != nil || snap.CX != 0 || snap.CY != 0 {
		t.Fatalf("unexpected OpChunkPNG: %+v err=%v", snap, err)
	}
	img, err := png.Decode(bytes.NewReader(snap.PNG))
	if err != nil {
		t.Fatal(err)
	}
	if px := color.RGBAModel.Convert(img.At(125, 225)).(color.RGBA); px != (color.RGBA{40, 50, 60, 255}) {
		t.Fatalf("dense chunk PNG at (125,225) = %+v, want (40,50,60,255)", px)
	}
}

func TestRegionalChat3x3Boundary(t *testing.T) {
	_, _, srv := setupHubServer(t)

	c0 := dialTestClient(t, srv, "edgeLeft")
	c1 := dialTestClient(t, srv, "edgeRight")
	cFar := dialTestClient(t, srv, "distant")

	// Center at (2040, 0) -> region (0, 0)
	sendFrame(t, c0, protocol.EncodeViewport(protocol.ViewportMsg{CamX: 2040 - 400, CamY: -300, ViewW: 800, ViewH: 600}))
	// Center at (2060, 0) -> region (1, 0) (adjacent across seam!)
	sendFrame(t, c1, protocol.EncodeViewport(protocol.ViewportMsg{CamX: 2060 - 400, CamY: -300, ViewW: 800, ViewH: 600}))
	// Center at (10000, 0) -> region (4, 0) (outside 3x3 neighborhood)
	sendFrame(t, cFar, protocol.EncodeViewport(protocol.ViewportMsg{CamX: 10000 - 400, CamY: -300, ViewW: 800, ViewH: 600}))

	waitForOp(t, c0, protocol.OpChatHistory, 2*time.Second)
	waitForOp(t, c1, protocol.OpChatHistory, 2*time.Second)
	waitForOp(t, cFar, protocol.OpChatHistory, 2*time.Second)

	chatFrame, err := protocol.EncodeChatSend("hello across region boundary")
	if err != nil {
		t.Fatal(err)
	}
	sendFrame(t, c0, chatFrame)

	msg0 := waitForOp(t, c0, protocol.OpChatMsg, 2*time.Second)
	msg1 := waitForOp(t, c1, protocol.OpChatMsg, 2*time.Second)
	d0, err := protocol.DecodeChatMsg(msg0)
	if err != nil || d0.Message != "hello across region boundary" {
		t.Fatalf("unexpected c0 chat msg: %+v err=%v", d0, err)
	}
	d1, err := protocol.DecodeChatMsg(msg1)
	if err != nil || d1.Message != "hello across region boundary" || d1.Username != "edgeLeft" {
		t.Fatalf("unexpected c1 chat msg: %+v err=%v", d1, err)
	}
	assertNoOp(t, cFar, protocol.OpChatMsg, 150*time.Millisecond)
}

func TestPresenceGlobalAndBookmarkChat(t *testing.T) {
	_, _, srv := setupHubServer(t)

	_, wx, wy, _ := coord.HashBookmark("welcome")
	_, mx, my, _ := coord.HashBookmark("mrpoundsign")

	cW1 := dialTestClient(t, srv, "w1")
	sendFrame(t, cW1, protocol.EncodeViewport(protocol.ViewportMsg{CamX: wx - 50, CamY: wy - 37, ViewW: 100, ViewH: 75}))
	waitForOp(t, cW1, protocol.OpChatHistory, 2*time.Second)

	cW2 := dialTestClient(t, srv, "w2")
	sendFrame(t, cW2, protocol.EncodeViewport(protocol.ViewportMsg{CamX: wx - 50, CamY: wy - 37, ViewW: 100, ViewH: 75}))
	waitForOp(t, cW2, protocol.OpChatHistory, 2*time.Second)

	cM := dialTestClient(t, srv, "m1")
	sendFrame(t, cM, protocol.EncodeViewport(protocol.ViewportMsg{CamX: mx - 50, CamY: my - 37, ViewW: 100, ViewH: 75}))
	waitForOp(t, cM, protocol.OpChatHistory, 2*time.Second)

	// Distant client cW1 must receive updated TotalOnline=3 while NearbyCount stays 2.
	for {
		p := waitForOp(t, cW1, protocol.OpPresence, 2*time.Second)
		pm, err := protocol.DecodePresence(p)
		if err != nil {
			t.Fatal(err)
		}
		if pm.TotalOnline == 3 && pm.NearbyCount == 2 {
			break
		}
	}

	// Both clients on #welcome share chat; #mrpoundsign is isolated.
	chatW, _ := protocol.EncodeChatSend("on welcome")
	sendFrame(t, cW1, chatW)
	wGot, err := protocol.DecodeChatMsg(waitForOp(t, cW2, protocol.OpChatMsg, 2*time.Second))
	if err != nil || wGot.Message != "on welcome" {
		t.Fatalf("expected cW2 to receive #welcome chat, got (%+v, %v)", wGot, err)
	}
	assertNoOp(t, cM, protocol.OpChatMsg, 150*time.Millisecond)
}

func TestOverlayReadOnlyClient(t *testing.T) {
	h, w, srv := setupHubServer(t)

	cA := dialTestClient(t, srv, "alice")

	// Dial read-only overlay WebSocket client.
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "?mode=overlay"
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	ovConn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ovConn.CloseNow() })

	op, welcomeFrame := readFrameTimeout(t, ovConn, 2*time.Second)
	if op != protocol.OpWelcome {
		t.Fatalf("expected OpWelcome for overlay, got 0x%02x", op)
	}
	wm, err := protocol.DecodeWelcome(welcomeFrame)
	if err != nil {
		t.Fatal(err)
	}
	if wm.MaxViewW != coord.MaxExportW || wm.MaxViewH != coord.MaxExportH {
		t.Fatalf("overlay welcome caps = %dx%d, want %dx%d", wm.MaxViewW, wm.MaxViewH, coord.MaxExportW, coord.MaxExportH)
	}

	if h.OnlineCount() != 1 {
		t.Fatalf("OnlineCount = %d, want 1 (overlay excluded)", h.OnlineCount())
	}

	// Subscribe overlay to 1920x1080 and Alice inside the same region.
	sendFrame(t, ovConn, protocol.EncodeViewport(protocol.ViewportMsg{CamX: 0, CamY: 0, ViewW: 1920, ViewH: 1080}))
	sendFrame(t, cA, protocol.EncodeViewport(protocol.ViewportMsg{CamX: 1200, CamY: 700, ViewW: 800, ViewH: 600}))

	for {
		pm, err := protocol.DecodePresence(waitForOp(t, cA, protocol.OpPresence, 2*time.Second))
		if err != nil {
			t.Fatal(err)
		}
		if pm.TotalOnline == 1 && pm.NearbyCount == 1 {
			break
		}
	}

	// Alice draws beyond standard 800x600 but inside overlay's 1920x1080.
	pb, err := protocol.EncodePixelBatch(protocol.PixelBatchMsg{
		BaseX:  1500,
		BaseY:  900,
		Pixels: []protocol.PixelDelta{{DX: 0, DY: 0, R: 12, G: 34, B: 56}},
	})
	if err != nil {
		t.Fatal(err)
	}
	sendFrame(t, cA, pb)
	bcast, err := protocol.DecodePixelBatch(waitForOp(t, ovConn, protocol.OpPixelBatchBroadcast, 2*time.Second))
	if err != nil || bcast.BaseX != 1500 || bcast.BaseY != 900 {
		t.Fatalf("overlay missed broadcast: %+v err=%v", bcast, err)
	}

	// Overlay attempting to mutate must be rejected cleanly and not modify world pixels.
	roBatch, _ := protocol.EncodePixelBatch(protocol.PixelBatchMsg{
		BaseX:  10,
		BaseY:  10,
		Pixels: []protocol.PixelDelta{{DX: 0, DY: 0, R: 255, G: 0, B: 0}},
	})
	sendFrame(t, ovConn, roBatch)
	errMsg, err := protocol.DecodeError(waitForOp(t, ovConn, protocol.OpError, 2*time.Second))
	if err != nil || !strings.Contains(errMsg, "read-only") {
		t.Fatalf("expected read-only error, got (%q, %v)", errMsg, err)
	}

	pngBytes, err := w.ExportPNG(context.Background(), 10, 10, 1, 1)
	if err != nil {
		t.Fatal(err)
	}
	img, err := png.Decode(bytes.NewReader(pngBytes))
	if err != nil {
		t.Fatal(err)
	}
	if px := color.RGBAModel.Convert(img.At(0, 0)).(color.RGBA); px != (color.RGBA{255, 255, 255, 255}) {
		t.Fatalf("pixel (10,10) mutated by read-only overlay: got %+v", px)
	}

	// Read-only overlay clients also receive OpClaimsChanged so claim-mode overlays auto-refresh.
	h.BroadcastClaimsChanged()
	waitForOp(t, ovConn, protocol.OpClaimsChanged, 2*time.Second)
}

func TestClaimsRBACEnforcement(t *testing.T) {
	h, w, srv := setupHubServer(t)
	cm, err := claims.New(context.Background(), nil)
	if err != nil {
		t.Fatal(err)
	}
	h.SetClaims(cm)

	cl, err := cm.Create(context.Background(), "alice", 0, 0, 31, 31)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := cm.SetMember(context.Background(), cl.ID, "alice", "bob", claims.RoleEditor); err != nil {
		t.Fatal(err)
	}

	cAlice := dialTestClient(t, srv, "alice")
	cBob := dialTestClient(t, srv, "bob")
	cCharlie := dialTestClient(t, srv, "charlie")

	for _, c := range []*websocket.Conn{cAlice, cBob, cCharlie} {
		sendFrame(t, c, protocol.EncodeViewport(protocol.ViewportMsg{CamX: 0, CamY: 0, ViewW: 200, ViewH: 200}))
		waitForOp(t, c, protocol.OpChatHistory, 2*time.Second)
	}

	// Bob (editor) can draw inside Alice's claim.
	pbOk, _ := protocol.EncodePixelBatch(protocol.PixelBatchMsg{
		BaseX:  10,
		BaseY:  10,
		Pixels: []protocol.PixelDelta{{DX: 0, DY: 0, R: 0, G: 200, B: 0}},
	})
	sendFrame(t, cBob, pbOk)
	waitForOp(t, cAlice, protocol.OpPixelBatchBroadcast, 2*time.Second)

	// Charlie (unauthorized) is blocked on pixel batch, shape, and stroke.
	pbBad, _ := protocol.EncodePixelBatch(protocol.PixelBatchMsg{
		BaseX:  15,
		BaseY:  15,
		Pixels: []protocol.PixelDelta{{DX: 0, DY: 0, R: 255, G: 0, B: 0}},
	})
	sendFrame(t, cCharlie, pbBad)
	errMsg, err := protocol.DecodeError(waitForOp(t, cCharlie, protocol.OpError, 2*time.Second))
	if err != nil || !strings.Contains(errMsg, "alice") {
		t.Fatalf("expected claim block error for pixel batch, got (%q, %v)", errMsg, err)
	}
	waitForOp(t, cCharlie, protocol.OpChunkSparse, 2*time.Second)

	shBad, _ := protocol.EncodeShape(protocol.ShapeMsg{
		Tool: uint8(raster.ToolRectFilled),
		X0:   20, Y0: 20, X1: 25, Y1: 25, R: 255, G: 0, B: 0, Size: 1,
	})
	sendFrame(t, cCharlie, shBad)
	if _, err := protocol.DecodeError(waitForOp(t, cCharlie, protocol.OpError, 2*time.Second)); err != nil {
		t.Fatal(err)
	}

	stBad, _ := protocol.EncodeStroke(protocol.StrokeMsg{
		Size: 1, R: 255, G: 0, B: 0, BaseX: 25, BaseY: 25,
		Points: []protocol.StrokeDelta{{DX: 0, DY: 0}},
	})
	sendFrame(t, cCharlie, stBad)
	if _, err := protocol.DecodeError(waitForOp(t, cCharlie, protocol.OpError, 2*time.Second)); err != nil {
		t.Fatal(err)
	}

	// Verify (15,15) remained white while (10,10) remained green.
	pngBytes, err := w.ExportPNG(context.Background(), 10, 10, 6, 6)
	if err != nil {
		t.Fatal(err)
	}
	img, err := png.Decode(bytes.NewReader(pngBytes))
	if err != nil {
		t.Fatal(err)
	}
	if px := color.RGBAModel.Convert(img.At(0, 0)).(color.RGBA); px != (color.RGBA{0, 200, 0, 255}) {
		t.Fatalf("bob pixel at (10,10) = %+v, want green", px)
	}
	if px := color.RGBAModel.Convert(img.At(5, 5)).(color.RGBA); px != (color.RGBA{255, 255, 255, 255}) {
		t.Fatalf("blocked charlie pixel at (15,15) mutated: %+v", px)
	}

	// BroadcastClaimsChanged delivers OpClaimsChanged to regular clients.
	h.BroadcastClaimsChanged()
	waitForOp(t, cAlice, protocol.OpClaimsChanged, 2*time.Second)
	waitForOp(t, cBob, protocol.OpClaimsChanged, 2*time.Second)

	// Opening the claim to public editing allows Charlie to draw inside it; locking blocks Charlie again.
	if _, err := cm.SetPublicEdit(context.Background(), cl.ID, "alice", true); err != nil {
		t.Fatal(err)
	}
	pbPublic, _ := protocol.EncodePixelBatch(protocol.PixelBatchMsg{
		BaseX:  18,
		BaseY:  18,
		Pixels: []protocol.PixelDelta{{DX: 0, DY: 0, R: 12, G: 34, B: 56}},
	})
	sendFrame(t, cCharlie, pbPublic)
	waitForOp(t, cAlice, protocol.OpPixelBatchBroadcast, 2*time.Second)

	if _, err := cm.SetPublicEdit(context.Background(), cl.ID, "alice", false); err != nil {
		t.Fatal(err)
	}
	pbBlockedAgain, _ := protocol.EncodePixelBatch(protocol.PixelBatchMsg{
		BaseX:  19,
		BaseY:  19,
		Pixels: []protocol.PixelDelta{{DX: 0, DY: 0, R: 255, G: 0, B: 0}},
	})
	sendFrame(t, cCharlie, pbBlockedAgain)
	if _, err := protocol.DecodeError(waitForOp(t, cCharlie, protocol.OpError, 2*time.Second)); err != nil {
		t.Fatal(err)
	}
}

func TestRateLimitConnectionsAndUpgrades(t *testing.T) {
	cfg := ratelimit.DefaultConfig()
	cfg.MaxConnsPerIP = 2
	cfg.MaxConnsTotal = 3
	cfg.WSUpgrade = ratelimit.Limit{Burst: 4, Rate: 0.01}

	_, _, srv := setupHubServerWithOpts(t, WithRateLimits(cfg))
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")

	c1 := dialTestClient(t, srv, "u1")
	c2 := dialTestClient(t, srv, "u2")

	// 3rd concurrent connection from same IP must fail with 429.
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	_, resp3, err3 := websocket.Dial(ctx, wsURL, nil)
	cancel()
	if err3 == nil || resp3 == nil || resp3.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("expected 429 on 3rd per-IP conn, got err=%v resp=%+v", err3, resp3)
	}

	// Closing c1 frees the connection slot; 3rd upgrade succeeds (consume burst=4).
	_ = c1.Close(websocket.StatusNormalClosure, "bye")
	deadline := time.Now().Add(2 * time.Second)
	var c3 *websocket.Conn
	for time.Now().Before(deadline) {
		ctxDial, cancelDial := context.WithTimeout(context.Background(), time.Second)
		conn, _, err := websocket.Dial(ctxDial, wsURL, nil)
		cancelDial()
		if err == nil {
			c3 = conn
			t.Cleanup(func() { _ = c3.CloseNow() })
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if c3 == nil {
		t.Fatal("expected connection slot to reopen after c1 closed")
	}

	// Close c2 so concurrency is 1, then hit WSUpgrade burst=4 -> 5th upgrade rejected with 429 + Retry-After.
	_ = c2.Close(websocket.StatusNormalClosure, "bye")
	_ = c3.Close(websocket.StatusNormalClosure, "bye")
	ctx5, cancel5 := context.WithTimeout(context.Background(), 2*time.Second)
	_, resp5, err5 := websocket.Dial(ctx5, wsURL, nil)
	cancel5()
	if err5 == nil || resp5 == nil || resp5.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("expected 429 on WSUpgrade burst exhaustion, got err=%v resp=%+v", err5, resp5)
	}
	if resp5.Header.Get("Retry-After") == "" {
		t.Fatalf("expected Retry-After header on 429 upgrade rejection")
	}
}

func TestRateLimitDrawPixelBudgetAndPerIP(t *testing.T) {
	cfg := ratelimit.DefaultConfig()
	cfg.ClientDrawPixels = ratelimit.Limit{Burst: 500, Rate: 1}
	cfg.IPDrawPixels = ratelimit.Limit{Burst: 700, Rate: 1}
	cfg.ClientErrorNotice = ratelimit.Limit{Burst: 10, Rate: 10}

	_, w, srv := setupHubServerWithOpts(t, WithRateLimits(cfg))

	c1 := dialTestClient(t, srv, "drawer1")
	c2 := dialTestClient(t, srv, "drawer2")
	sendFrame(t, c1, protocol.EncodeViewport(protocol.ViewportMsg{CamX: 0, CamY: 0, ViewW: 200, ViewH: 200}))
	sendFrame(t, c2, protocol.EncodeViewport(protocol.ViewportMsg{CamX: 0, CamY: 0, ViewW: 200, ViewH: 200}))
	waitForOp(t, c1, protocol.OpChatHistory, 2*time.Second)
	waitForOp(t, c2, protocol.OpChatHistory, 2*time.Second)

	// 20x20 filled rect = 400 pixels -> succeeds on c1 (remaining client: 100, IP: 300).
	r1, _ := protocol.EncodeShape(protocol.ShapeMsg{
		Tool: uint8(raster.ToolRectFilled),
		X0:   0, Y0: 0, X1: 19, Y1: 19,
		R: 255, G: 0, B: 0, Size: 1,
	})
	sendFrame(t, c1, r1)
	waitForOp(t, c2, protocol.OpShapeBroadcast, 2*time.Second)

	// Second 20x20 filled rect on c1 exceeds ClientDrawPixels -> OpError, plus deferred resync of chunk (0,0) with only r1's red pixels.
	r2, _ := protocol.EncodeShape(protocol.ShapeMsg{
		Tool: uint8(raster.ToolRectFilled),
		X0:   25, Y0: 25, X1: 44, Y1: 44,
		R: 0, G: 255, B: 0, Size: 1,
	})
	sendFrame(t, c1, r2)
	errMsg, err := protocol.DecodeError(waitForOp(t, c1, protocol.OpError, 2*time.Second))
	if err != nil || !strings.Contains(errMsg, "rate limit") {
		t.Fatalf("expected drawing rate limit OpError on c1, got (%q, %v)", errMsg, err)
	}
	resync1 := waitForOp(t, c1, protocol.OpChunkPNG, 2*time.Second)
	snap1, err := protocol.DecodeChunkPNG(resync1)
	if err != nil || snap1.CX != 0 || snap1.CY != 0 {
		t.Fatalf("expected resync OpChunkPNG for (0,0) on c1, got (%+v, %v)", snap1, err)
	}
	resyncImg, err := png.Decode(bytes.NewReader(snap1.PNG))
	if err != nil {
		t.Fatal(err)
	}
	if px := color.RGBAModel.Convert(resyncImg.At(5, 5)).(color.RGBA); px != (color.RGBA{255, 0, 0, 255}) {
		t.Fatalf("resync chunk pixel (5,5) = %+v, want red", px)
	}
	if px := color.RGBAModel.Convert(resyncImg.At(30, 30)).(color.RGBA); px != (color.RGBA{255, 255, 255, 255}) {
		t.Fatalf("resync chunk pixel (30,30) = %+v, want white", px)
	}

	// Second socket c2 from same IP has fresh client budget (500) but IP budget only has ~300 left -> 400px rect rejected + resynced.
	r3, _ := protocol.EncodeShape(protocol.ShapeMsg{
		Tool: uint8(raster.ToolRectFilled),
		X0:   50, Y0: 50, X1: 69, Y1: 69,
		R: 0, G: 0, B: 255, Size: 1,
	})
	sendFrame(t, c2, r3)
	errMsg2, err := protocol.DecodeError(waitForOp(t, c2, protocol.OpError, 2*time.Second))
	if err != nil || !strings.Contains(errMsg2, "rate limit") {
		t.Fatalf("expected IP drawing rate limit OpError on c2, got (%q, %v)", errMsg2, err)
	}
	resync2 := waitForOp(t, c2, protocol.OpChunkPNG, 2*time.Second)
	snap2, err := protocol.DecodeChunkPNG(resync2)
	if err != nil || snap2.CX != 0 || snap2.CY != 0 {
		t.Fatalf("expected resync OpChunkPNG for (0,0) on c2, got (%+v, %v)", snap2, err)
	}

	// Verify (30,30) and (55,55) remained white.
	pngBytes, err := w.ExportPNG(context.Background(), 30, 30, 30, 30)
	if err != nil {
		t.Fatal(err)
	}
	img, err := png.Decode(bytes.NewReader(pngBytes))
	if err != nil {
		t.Fatal(err)
	}
	if px := color.RGBAModel.Convert(img.At(0, 0)).(color.RGBA); px != (color.RGBA{255, 255, 255, 255}) {
		t.Fatalf("rate-limited rect mutated pixel (30,30): %+v", px)
	}
	if px := color.RGBAModel.Convert(img.At(25, 25)).(color.RGBA); px != (color.RGBA{255, 255, 255, 255}) {
		t.Fatalf("IP rate-limited rect mutated pixel (55,55): %+v", px)
	}
}

func TestRateLimitChatViewportAndHello(t *testing.T) {
	cfg := ratelimit.DefaultConfig()
	cfg.ClientChat = ratelimit.Limit{Burst: 1, Rate: 0.01}
	cfg.ClientViewport = ratelimit.Limit{Burst: 2, Rate: 0.01}
	cfg.ClientHello = ratelimit.Limit{Burst: 2, Rate: 0.01} // dialTestClient sends 1 hello
	cfg.ClientErrorNotice = ratelimit.Limit{Burst: 10, Rate: 10}

	_, _, srv := setupHubServerWithOpts(t, WithRateLimits(cfg))

	c := dialTestClient(t, srv, "alice")
	cPeer := dialTestClient(t, srv, "bob")

	// Viewport burst=2: 1st and 2nd succeed; 3rd triggers OpError.
	sendFrame(t, cPeer, protocol.EncodeViewport(protocol.ViewportMsg{CamX: 0, CamY: 0, ViewW: 200, ViewH: 200}))
	waitForOp(t, cPeer, protocol.OpChatHistory, 2*time.Second)

	sendFrame(t, c, protocol.EncodeViewport(protocol.ViewportMsg{CamX: 0, CamY: 0, ViewW: 200, ViewH: 200}))
	waitForOp(t, c, protocol.OpChatHistory, 2*time.Second)
	sendFrame(t, c, protocol.EncodeViewport(protocol.ViewportMsg{CamX: 10, CamY: 0, ViewW: 200, ViewH: 200}))
	sendFrame(t, c, protocol.EncodeViewport(protocol.ViewportMsg{CamX: 20, CamY: 0, ViewW: 200, ViewH: 200}))
	vpErr, err := protocol.DecodeError(waitForOp(t, c, protocol.OpError, 2*time.Second))
	if err != nil || !strings.Contains(vpErr, "viewport") {
		t.Fatalf("expected viewport rate limit error, got (%q, %v)", vpErr, err)
	}

	// Chat burst=1: 1st succeeds, 2nd triggers OpError and is not broadcast to cPeer.
	ch1, _ := protocol.EncodeChatSend("first message")
	ch2, _ := protocol.EncodeChatSend("spam message")
	sendFrame(t, c, ch1)
	waitForOp(t, cPeer, protocol.OpChatMsg, 2*time.Second)
	sendFrame(t, c, ch2)
	chatErr, err := protocol.DecodeError(waitForOp(t, c, protocol.OpError, 2*time.Second))
	if err != nil || !strings.Contains(chatErr, "chat") {
		t.Fatalf("expected chat rate limit error, got (%q, %v)", chatErr, err)
	}
	assertNoOp(t, cPeer, protocol.OpChatMsg, 100*time.Millisecond)

	// Hello burst=2 (1 already used during dialTestClient): next succeeds, following triggers OpError.
	h1, _ := protocol.EncodeHello("alice2")
	h2, _ := protocol.EncodeHello("alice3")
	sendFrame(t, c, h1)
	waitForOp(t, c, protocol.OpWelcome, 2*time.Second)
	sendFrame(t, c, h2)
	helloErr, err := protocol.DecodeError(waitForOp(t, c, protocol.OpError, 2*time.Second))
	if err != nil || !strings.Contains(helloErr, "username") {
		t.Fatalf("expected hello rate limit error, got (%q, %v)", helloErr, err)
	}
}

func TestAuthAndStarterArea(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(ctx, filepath.Join(t.TempDir(), "hub-auth.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = st.Close() }()

	now := time.Unix(1_700_000_000, 0)
	am := auth.New(st, auth.Config{
		ClientID: "cid",
		BaseURL:  "http://localhost:8080",
		Now:      func() time.Time { return now },
	})

	// Seed an authenticated Twitch user + session.
	if _, err := st.UpsertUser(ctx, store.UserRecord{
		TwitchID:    "42",
		Login:       "twitchartist",
		DisplayName: "TwitchArtist",
		AvatarURL:   "https://static-cdn.jtvnw.net/a.png",
		CreatedAt:   now.Unix(),
		UpdatedAt:   now.Unix(),
	}); err != nil {
		t.Fatal(err)
	}
	rawTok := "secret-session-token"
	sum := sha256.Sum256([]byte(rawTok))
	if err := st.CreateSession(ctx, store.SessionRecord{
		TokenHash: hex.EncodeToString(sum[:]),
		TwitchID:  "42",
		ExpiresAt: now.Add(time.Hour).Unix(),
		CreatedAt: now.Unix(),
	}); err != nil {
		t.Fatal(err)
	}

	sb, ok := coord.StarterBounds(1024)
	if !ok {
		t.Fatal("StarterBounds(1024) failed")
	}

	w := world.New(st, 64, time.Hour)
	defer func() { _ = w.Close(context.Background()) }()
	h := New(w, st, WithAuth(am), WithStarterBounds(sb), WithAllowGuestDraw(true), WithRateLimits(ratelimit.DisabledConfig()))
	defer h.Shutdown()

	srv := httptest.NewServer(http.HandlerFunc(h.HandleWS))
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")

	// 1. Unauthenticated guest gets Guest-N, ignores OpHello override, clamps viewport, blocks outside-starter edits.
	dialCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	guestConn, _, err := websocket.Dial(dialCtx, wsURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = guestConn.CloseNow() }()

	_, wFrame := readFrameTimeout(t, guestConn, 2*time.Second)
	wm, err := protocol.DecodeWelcome(wFrame)
	if err != nil || !strings.HasPrefix(wm.Username, "Guest-") {
		t.Fatalf("expected Guest-N welcome, got %+v err=%v", wm, err)
	}
	guestName := wm.Username

	helloFrame, _ := protocol.EncodeHello("SpoofedOwner")
	sendFrame(t, guestConn, helloFrame)
	_, wFrame2 := readFrameTimeout(t, guestConn, 2*time.Second)
	wm2, err := protocol.DecodeWelcome(wFrame2)
	if err != nil || wm2.Username != guestName {
		t.Fatalf("expected OpHello to preserve %q, got %+v err=%v", guestName, wm2, err)
	}

	// Guest can open a viewport far outside starter bounds (view-only, no clamping or OpError).
	sendFrame(t, guestConn, protocol.EncodeViewport(protocol.ViewportMsg{CamX: 5000, CamY: 5000, ViewW: 400, ViewH: 300}))
	waitForOp(t, guestConn, protocol.OpChatHistory, 2*time.Second)

	okVP, camX, camY := func() (bool, int64, int64) {
		h.mu.RLock()
		defer h.mu.RUnlock()
		for cl := range h.clients {
			if cl.id == wm.ClientID {
				return cl.hasViewport, cl.camX, cl.camY
			}
		}
		return false, 0, 0
	}()
	if !okVP || camX != 5000 || camY != 5000 {
		t.Fatalf("expected guest viewport freely at (5000, 5000), got ok=%v (%d, %d)", okVP, camX, camY)
	}

	// Chat outside starter area is rejected for guest.
	outChat, _ := protocol.EncodeChatSend("hello from afar")
	sendFrame(t, guestConn, outChat)
	outChatErr, err := protocol.DecodeError(waitForOp(t, guestConn, protocol.OpError, 2*time.Second))
	if err != nil || !strings.Contains(outChatErr, "starter area") {
		t.Fatalf("expected starter area chat OpError, got (%q, %v)", outChatErr, err)
	}

	// Move guest viewport into starter area, then verify outside-edge writes are still blocked.
	sendFrame(t, guestConn, protocol.EncodeViewport(protocol.ViewportMsg{CamX: 112, CamY: 212, ViewW: 400, ViewH: 300}))
	waitForOp(t, guestConn, protocol.OpChatHistory, 2*time.Second)

	// Pixel batch outside starter area (even within viewportEditMargin of 256px) is rejected.
	badPB, _ := protocol.EncodePixelBatch(protocol.PixelBatchMsg{
		BaseX:  512,
		BaseY:  0,
		Pixels: []protocol.PixelDelta{{DX: 0, DY: 0, R: 255, G: 0, B: 0}},
	})
	sendFrame(t, guestConn, badPB)
	pbErr, err := protocol.DecodeError(waitForOp(t, guestConn, protocol.OpError, 2*time.Second))
	if err != nil || !strings.Contains(pbErr, "starter area") {
		t.Fatalf("expected starter area pixel OpError, got (%q, %v)", pbErr, err)
	}

	// Shape outside starter area is rejected.
	badShape, _ := protocol.EncodeShape(protocol.ShapeMsg{
		Tool: uint8(raster.ToolLine),
		X0:   500, Y0: 0, X1: 520, Y1: 0,
		R: 0, G: 255, B: 0, Size: 1,
	})
	sendFrame(t, guestConn, badShape)
	shErr, err := protocol.DecodeError(waitForOp(t, guestConn, protocol.OpError, 2*time.Second))
	if err != nil || !strings.Contains(shErr, "starter area") {
		t.Fatalf("expected starter area shape OpError, got (%q, %v)", shErr, err)
	}

	// Stroke outside starter area is rejected.
	badStroke, _ := protocol.EncodeStroke(protocol.StrokeMsg{
		Size: 1, R: 0, G: 0, B: 255, BaseX: 500, BaseY: 10,
		Points: []protocol.StrokeDelta{{DX: 0, DY: 0}, {DX: 20, DY: 0}},
	})
	sendFrame(t, guestConn, badStroke)
	stErr, err := protocol.DecodeError(waitForOp(t, guestConn, protocol.OpError, 2*time.Second))
	if err != nil || !strings.Contains(stErr, "starter area") {
		t.Fatalf("expected starter area stroke OpError, got (%q, %v)", stErr, err)
	}

	// Pixel inside starter area succeeds when allowGuestDraw=true.
	goodPB, _ := protocol.EncodePixelBatch(protocol.PixelBatchMsg{
		BaseX:  511,
		BaseY:  511,
		Pixels: []protocol.PixelDelta{{DX: 0, DY: 0, R: 12, G: 34, B: 56}},
	})
	sendFrame(t, guestConn, goodPB)

	// 2. Authenticated user via session cookie gets Twitch handle, ignores OpHello, can pan & draw outside starter area.
	headers := http.Header{}
	headers.Set("Cookie", am.SessionCookieName()+"="+rawTok)
	authConn, _, err := websocket.Dial(dialCtx, wsURL, &websocket.DialOptions{HTTPHeader: headers})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = authConn.CloseNow() }()

	_, awFrame := readFrameTimeout(t, authConn, 2*time.Second)
	awm, err := protocol.DecodeWelcome(awFrame)
	if err != nil || awm.Username != "TwitchArtist" {
		t.Fatalf("expected TwitchArtist welcome, got %+v err=%v", awm, err)
	}
	sendFrame(t, authConn, helloFrame)
	_, awFrame2 := readFrameTimeout(t, authConn, 2*time.Second)
	awm2, err := protocol.DecodeWelcome(awFrame2)
	if err != nil || awm2.Username != "TwitchArtist" {
		t.Fatalf("expected OpHello ignored for auth user, got %+v err=%v", awm2, err)
	}

	// Auth user draws far outside starter area at (10000, 10000).
	sendFrame(t, authConn, protocol.EncodeViewport(protocol.ViewportMsg{CamX: 10000, CamY: 10000, ViewW: 200, ViewH: 200}))
	waitForOp(t, authConn, protocol.OpChatHistory, 2*time.Second)

	farPB, _ := protocol.EncodePixelBatch(protocol.PixelBatchMsg{
		BaseX:  10005,
		BaseY:  10005,
		Pixels: []protocol.PixelDelta{{DX: 0, DY: 0, R: 200, G: 100, B: 50}},
	})
	sendFrame(t, authConn, farPB)

	// 3. Read-only overlay client remains exempt from starter bounds at (10000, 10000).
	ovConn, _, err := websocket.Dial(dialCtx, wsURL+"?mode=overlay", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ovConn.CloseNow() }()
	readFrameTimeout(t, ovConn, 2*time.Second) // OpWelcome
	sendFrame(t, ovConn, protocol.EncodeViewport(protocol.ViewportMsg{CamX: 10000, CamY: 10000, ViewW: 200, ViewH: 200}))
	ovChunk := waitForOp(t, ovConn, protocol.OpChunkSparse, 2*time.Second)
	sp, err := protocol.DecodeChunkSparse(ovChunk)
	if err != nil || sp.CX != coord.ChunkOf(10005) || len(sp.Pixels) != 1 {
		t.Fatalf("expected overlay to receive far chunk pixel, got (%+v, %v)", sp, err)
	}

	// Verify (512,0) stayed white and (511,511) has guest color.
	pngInside, err := w.ExportPNG(ctx, 511, 511, 2, 1)
	if err != nil {
		t.Fatal(err)
	}
	imgIn, err := png.Decode(bytes.NewReader(pngInside))
	if err != nil {
		t.Fatal(err)
	}
	if px := color.RGBAModel.Convert(imgIn.At(0, 0)).(color.RGBA); px != (color.RGBA{12, 34, 56, 255}) {
		t.Fatalf("guest inside pixel (511,511) = %+v, want (12,34,56)", px)
	}
	if px := color.RGBAModel.Convert(imgIn.At(1, 0)).(color.RGBA); px != (color.RGBA{255, 255, 255, 255}) {
		t.Fatalf("guest outside pixel (512,511) mutated: %+v", px)
	}

	// 4. Read-only guest mode (allowGuestDraw=false) rejects guest pixel and chat inside starter area.
	hNoGuest := New(w, st, WithAuth(am), WithStarterBounds(sb), WithAllowGuestDraw(false), WithRateLimits(ratelimit.DisabledConfig()))
	defer hNoGuest.Shutdown()
	srv2 := httptest.NewServer(http.HandlerFunc(hNoGuest.HandleWS))
	defer srv2.Close()

	guestRO, _, err := websocket.Dial(dialCtx, "ws"+strings.TrimPrefix(srv2.URL, "http"), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = guestRO.CloseNow() }()
	readFrameTimeout(t, guestRO, 2*time.Second) // OpWelcome
	sendFrame(t, guestRO, protocol.EncodeViewport(protocol.ViewportMsg{CamX: -100, CamY: -100, ViewW: 200, ViewH: 200}))
	waitForOp(t, guestRO, protocol.OpChatHistory, 2*time.Second)

	roPB, _ := protocol.EncodePixelBatch(protocol.PixelBatchMsg{
		BaseX:  0,
		BaseY:  0,
		Pixels: []protocol.PixelDelta{{DX: 0, DY: 0, R: 1, G: 2, B: 3}},
	})
	sendFrame(t, guestRO, roPB)
	roErr, err := protocol.DecodeError(waitForOp(t, guestRO, protocol.OpError, 2*time.Second))
	if err != nil || !strings.Contains(roErr, "Sign in with Twitch to draw") {
		t.Fatalf("expected view-only draw error, got (%q, %v)", roErr, err)
	}

	roChat, _ := protocol.EncodeChatSend("hello")
	sendFrame(t, guestRO, roChat)
	chatErr2, err := protocol.DecodeError(waitForOp(t, guestRO, protocol.OpError, 2*time.Second))
	if err != nil || !strings.Contains(chatErr2, "Sign in with Twitch to chat") {
		t.Fatalf("expected view-only chat error, got (%q, %v)", chatErr2, err)
	}
}

func TestPublicEditBlocksUnauthenticatedGuest(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(ctx, filepath.Join(t.TempDir(), "hub-public-edit.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = st.Close() }()

	now := time.Unix(1_700_000_000, 0)
	am := auth.New(st, auth.Config{
		ClientID: "cid",
		BaseURL:  "http://localhost:8080",
		Now:      func() time.Time { return now },
	})
	if _, err := st.UpsertUser(ctx, store.UserRecord{
		TwitchID:    "99",
		Login:       "twitchviewer",
		DisplayName: "TwitchViewer",
		AvatarURL:   "https://static-cdn.jtvnw.net/v.png",
		CreatedAt:   now.Unix(),
		UpdatedAt:   now.Unix(),
	}); err != nil {
		t.Fatal(err)
	}
	rawTok := "viewer-session-token"
	sum := sha256.Sum256([]byte(rawTok))
	if err := st.CreateSession(ctx, store.SessionRecord{
		TokenHash: hex.EncodeToString(sum[:]),
		TwitchID:  "99",
		ExpiresAt: now.Add(time.Hour).Unix(),
		CreatedAt: now.Unix(),
	}); err != nil {
		t.Fatal(err)
	}

	cm, err := claims.New(ctx, st)
	if err != nil {
		t.Fatal(err)
	}
	cl, err := cm.Create(ctx, "Alice", 0, 0, 100, 100)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := cm.SetPublicEdit(ctx, cl.ID, "alice", true); err != nil {
		t.Fatal(err)
	}

	w := world.New(st, 64, time.Hour)
	defer func() { _ = w.Close(context.Background()) }()
	// Intentionally omit WithStarterBounds to test claim RBAC enforcement directly.
	h := New(w, st, WithAuth(am), WithAllowGuestDraw(true), WithRateLimits(ratelimit.DisabledConfig()))
	h.SetClaims(cm)
	defer h.Shutdown()

	srv := httptest.NewServer(http.HandlerFunc(h.HandleWS))
	defer srv.Close()
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")

	dialCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()

	// Unauthenticated guest is blocked from drawing inside Alice's publicEdit claim.
	guestConn, _, err := websocket.Dial(dialCtx, wsURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = guestConn.CloseNow() }()
	readFrameTimeout(t, guestConn, 2*time.Second) // OpWelcome
	sendFrame(t, guestConn, protocol.EncodeViewport(protocol.ViewportMsg{CamX: 0, CamY: 0, ViewW: 200, ViewH: 200}))
	waitForOp(t, guestConn, protocol.OpChatHistory, 2*time.Second)

	pb, _ := protocol.EncodePixelBatch(protocol.PixelBatchMsg{
		BaseX:  10,
		BaseY:  10,
		Pixels: []protocol.PixelDelta{{DX: 0, DY: 0, R: 255, G: 0, B: 0}},
	})
	sendFrame(t, guestConn, pb)
	errMsg, err := protocol.DecodeError(waitForOp(t, guestConn, protocol.OpError, 2*time.Second))
	if err != nil || !strings.Contains(errMsg, "Alice's claim") {
		t.Fatalf("expected Alice's claim OpError for guest, got (%q, %v)", errMsg, err)
	}

	// Authenticated Twitch user can draw inside Alice's publicEdit claim.
	headers := http.Header{}
	headers.Set("Cookie", am.SessionCookieName()+"="+rawTok)
	authConn, _, err := websocket.Dial(dialCtx, wsURL, &websocket.DialOptions{HTTPHeader: headers})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = authConn.CloseNow() }()
	readFrameTimeout(t, authConn, 2*time.Second) // OpWelcome
	sendFrame(t, authConn, protocol.EncodeViewport(protocol.ViewportMsg{CamX: 0, CamY: 0, ViewW: 200, ViewH: 200}))
	waitForOp(t, authConn, protocol.OpChatHistory, 2*time.Second)

	authPB, _ := protocol.EncodePixelBatch(protocol.PixelBatchMsg{
		BaseX:  10,
		BaseY:  10,
		Pixels: []protocol.PixelDelta{{DX: 0, DY: 0, R: 12, G: 34, B: 56}},
	})
	sendFrame(t, authConn, authPB)
	waitForOp(t, guestConn, protocol.OpPixelBatchBroadcast, 2*time.Second)

	pngOut, err := w.ExportPNG(ctx, 10, 10, 1, 1)
	if err != nil {
		t.Fatal(err)
	}
	img, err := png.Decode(bytes.NewReader(pngOut))
	if err != nil {
		t.Fatal(err)
	}
	if px := color.RGBAModel.Convert(img.At(0, 0)).(color.RGBA); px != (color.RGBA{12, 34, 56, 255}) {
		t.Fatalf("pixel (10,10) = %+v, want (12,34,56)", px)
	}
}

func TestStarterIdleAutoRefresh(t *testing.T) {
	ctx := t.Context()

	st, err := store.Open(ctx, filepath.Join(t.TempDir(), "hub-refresh.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = st.Close() }()

	var fakeUnix atomic.Int64
	fakeUnix.Store(1_700_000_000)
	clock := func() time.Time { return time.Unix(fakeUnix.Load(), 0) }

	am := auth.New(st, auth.Config{
		ClientID: "cid",
		BaseURL:  "http://localhost:8080",
		Now:      clock,
	})
	sb, ok := coord.StarterBounds(32) // [-16..15] x [-16..15]
	if !ok {
		t.Fatal("StarterBounds(32) failed")
	}

	bannerOps := []world.PixelOp{
		{X: 0, Y: 0, R: 239, G: 68, B: 68},
		{X: 1, Y: 0, R: 59, G: 130, B: 246},
	}

	w := world.New(st, 64, time.Hour)
	defer func() { _ = w.Close(context.Background()) }()
	h := New(
		w, st,
		WithAuth(am),
		WithStarterBounds(sb),
		WithAllowGuestDraw(true),
		WithClock(clock),
		WithRateLimits(ratelimit.DisabledConfig()),
	)
	defer h.Shutdown()

	h.StartStarterRefresher(ctx, 30*time.Minute, 10*time.Millisecond, bannerOps)

	// Startup paints the welcome banner onto a blank starter area.
	exp0, err := w.ExportPNG(ctx, 0, 0, 2, 1)
	if err != nil {
		t.Fatal(err)
	}
	img0, err := png.Decode(bytes.NewReader(exp0))
	if err != nil {
		t.Fatal(err)
	}
	if got := color.RGBAModel.Convert(img0.At(0, 0)).(color.RGBA); got != (color.RGBA{239, 68, 68, 255}) {
		t.Fatalf("initial welcome pixel (0,0) = %+v, want red banner pixel", got)
	}

	srv := httptest.NewServer(http.HandlerFunc(h.HandleWS))
	defer srv.Close()
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")

	dialCtx, dialCancel := context.WithTimeout(ctx, 5*time.Second)
	defer dialCancel()

	guest, _, err := websocket.Dial(dialCtx, wsURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = guest.CloseNow() }()
	readFrameTimeout(t, guest, 2*time.Second) // OpWelcome
	sendFrame(t, guest, protocol.EncodeViewport(protocol.ViewportMsg{CamX: -16, CamY: -16, ViewW: 48, ViewH: 48}))
	waitForOp(t, guest, protocol.OpChatHistory, 2*time.Second)

	// Paint an outside-starter pixel directly so we verify it is never cleared by starter refresh.
	if _, err := w.ApplyPixels(ctx, []world.PixelOp{{X: 20, Y: 20, R: 9, G: 88, B: 77}}); err != nil {
		t.Fatal(err)
	}

	// Guest paints a scribble inside starter bounds at (5, 5).
	pb1, _ := protocol.EncodePixelBatch(protocol.PixelBatchMsg{
		BaseX:  5,
		BaseY:  5,
		Pixels: []protocol.PixelDelta{{DX: 0, DY: 0, R: 1, G: 2, B: 3}},
	})
	sendFrame(t, guest, pb1)

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		nw, _, _ := w.RegionStats(ctx, coord.Bounds{MinX: 5, MinY: 5, MaxX: 5, MaxY: 5})
		if nw == 1 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}

	// Advance 20 minutes -> still within 30m idle window; scribble must remain.
	fakeUnix.Add(20 * 60)
	time.Sleep(40 * time.Millisecond)
	nw20, _, err := w.RegionStats(ctx, coord.Bounds{MinX: 5, MinY: 5, MaxX: 5, MaxY: 5})
	if err != nil || nw20 != 1 {
		t.Fatalf("scribble refreshed too early at 20m: nonWhite=%d err=%v", nw20, err)
	}

	// Another edit resets the 30m idle timer.
	pb2, _ := protocol.EncodePixelBatch(protocol.PixelBatchMsg{
		BaseX:  6,
		BaseY:  6,
		Pixels: []protocol.PixelDelta{{DX: 0, DY: 0, R: 4, G: 5, B: 6}},
	})
	sendFrame(t, guest, pb2)
	deadline = time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		nw, _, _ := w.RegionStats(ctx, coord.Bounds{MinX: 6, MinY: 6, MaxX: 6, MaxY: 6})
		if nw == 1 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}

	// Advance 20 more minutes (only 20m since second edit) -> must still not refresh.
	fakeUnix.Add(20 * 60)
	time.Sleep(40 * time.Millisecond)
	nw40, _, err := w.RegionStats(ctx, coord.Bounds{MinX: 6, MinY: 6, MaxX: 6, MaxY: 6})
	if err != nil || nw40 != 1 {
		t.Fatalf("second scribble refreshed too early: nonWhite=%d err=%v", nw40, err)
	}

	// Advance 11 more minutes (31m idle since second edit) -> starter refresh clears scribbles, restores banner,
	// broadcasts chunk update to connected viewer, and preserves outside pixel (20, 20).
	fakeUnix.Add(11 * 60)
	waitForOp(t, guest, protocol.OpChunkSparse, 2*time.Second)

	expAfter, err := w.ExportPNG(ctx, 0, 0, 22, 22)
	if err != nil {
		t.Fatal(err)
	}
	imgAfter, err := png.Decode(bytes.NewReader(expAfter))
	if err != nil {
		t.Fatal(err)
	}
	if got := color.RGBAModel.Convert(imgAfter.At(0, 0)).(color.RGBA); got != (color.RGBA{239, 68, 68, 255}) {
		t.Fatalf("refreshed welcome pixel (0,0) = %+v, want red banner pixel", got)
	}
	if got := color.RGBAModel.Convert(imgAfter.At(5, 5)).(color.RGBA); got != (color.RGBA{255, 255, 255, 255}) {
		t.Fatalf("scribble pixel (5,5) not cleared: %+v", got)
	}
	if got := color.RGBAModel.Convert(imgAfter.At(20, 20)).(color.RGBA); got != (color.RGBA{9, 88, 77, 255}) {
		t.Fatalf("outside pixel (20,20) mutated: %+v", got)
	}
}

func TestChunkExpirationProtectsClaimsAndStarterArea(t *testing.T) {
	ctx := t.Context()
	st, err := store.Open(ctx, filepath.Join(t.TempDir(), "hub-expire.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = st.Close() }()

	w := world.New(st, 64, time.Hour)
	defer func() { _ = w.Close(t.Context()) }()

	var fakeUnix atomic.Int64
	fakeUnix.Store(time.Now().Unix())
	clock := func() time.Time { return time.Unix(fakeUnix.Load(), 0) }

	starter := coord.Bounds{MinX: -64, MinY: -64, MaxX: 63, MaxY: 63}
	cm, err := claims.New(ctx, st)
	if err != nil {
		t.Fatal(err)
	}
	// Claim overlaps chunk (1,0) partially at [256..300]x[0..40].
	if _, err := cm.Create(ctx, "Builder", 256, 0, 300, 40); err != nil {
		t.Fatal(err)
	}

	h := New(w, st,
		WithStarterBounds(starter),
		WithClock(clock),
		WithRateLimits(ratelimit.DisabledConfig()),
	)
	h.SetClaims(cm)
	defer h.Shutdown()

	// Seed pixels across 4 areas:
	// 1. Starter area (0,0) in chunk (0,0)
	// 2. Claimed pixel (260,10) AND unclaimed pixel (400,10) in same chunk (1,0)
	// 3. Unclaimed visited chunk (2,0) at (520,10)
	// 4. Unclaimed unvisited chunk (3,0) at (780,10)
	if _, err := w.ApplyPixels(ctx, []world.PixelOp{
		{X: 0, Y: 0, R: 10, G: 20, B: 30},
		{X: 260, Y: 10, R: 50, G: 60, B: 70},
		{X: 400, Y: 10, R: 90, G: 100, B: 110},
		{X: 520, Y: 10, R: 130, G: 140, B: 150},
		{X: 780, Y: 10, R: 170, G: 180, B: 190},
	}); err != nil {
		t.Fatal(err)
	}
	if err := w.FlushDirty(ctx); err != nil {
		t.Fatal(err)
	}

	// Simulate a viewer panning over chunk (2,0) 6 days later, then disconnect so it isn't just active-sub protected.
	fakeUnix.Add(6 * 24 * 3600)
	srv := httptest.NewServer(http.HandlerFunc(h.HandleWS))
	defer srv.Close()
	dialCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	conn, _, err := websocket.Dial(dialCtx, "ws"+strings.TrimPrefix(srv.URL, "http"), nil)
	if err != nil {
		t.Fatal(err)
	}
	readFrameTimeout(t, conn, 2*time.Second) // OpWelcome
	sendFrame(t, conn, protocol.EncodeViewport(protocol.ViewportMsg{CamX: 512, CamY: 0, ViewW: 64, ViewH: 64}))
	waitForOp(t, conn, protocol.OpChunkSparse, 2*time.Second)
	_ = conn.CloseNow()

	// Advance clock to 8 days after initial write (cutoff = now - 7d = +1d; chunk (2,0) was visited at +6d).
	fakeUnix.Add(2 * 24 * 3600)
	res, err := h.ExpireStaleChunksOnce(ctx, 7*24*time.Hour, 64)
	if err != nil {
		t.Fatal(err)
	}
	if res.DeletedChunks == 0 || res.TrimmedChunks == 0 {
		t.Fatalf("expected at least 1 deleted and 1 trimmed chunk, got %+v", res)
	}

	checkPx := func(x, y int64, want color.RGBA, label string) {
		t.Helper()
		exp, err := w.ExportPNG(ctx, x, y, 1, 1)
		if err != nil {
			t.Fatal(err)
		}
		img, err := png.Decode(bytes.NewReader(exp))
		if err != nil {
			t.Fatal(err)
		}
		got := color.RGBAModel.Convert(img.At(0, 0)).(color.RGBA)
		if got != want {
			t.Fatalf("%s at (%d,%d) = %+v, want %+v", label, x, y, got, want)
		}
	}

	checkPx(0, 0, color.RGBA{10, 20, 30, 255}, "starter area preserved")
	checkPx(260, 10, color.RGBA{50, 60, 70, 255}, "claimed pixel preserved")
	checkPx(400, 10, color.RGBA{255, 255, 255, 255}, "unclaimed pixel in claimed chunk cleared")
	checkPx(520, 10, color.RGBA{130, 140, 150, 255}, "recently visited unclaimed chunk preserved")
	checkPx(780, 10, color.RGBA{255, 255, 255, 255}, "stale unvisited unclaimed chunk cleared")
}
