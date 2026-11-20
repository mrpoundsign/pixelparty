package server

import (
	"bytes"
	"context"
	"encoding/json"
	"image/color"
	"image/png"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"testing/fstest"
	"time"

	"github.com/mrpoundsign/pixelparty/internal/hub"
	"github.com/mrpoundsign/pixelparty/internal/store"
	"github.com/mrpoundsign/pixelparty/internal/world"
)

func setupTestServer(t *testing.T) (http.Handler, *world.World) {
	t.Helper()
	ctx := context.Background()
	st, err := store.Open(ctx, filepath.Join(t.TempDir(), "srv.db"))
	if err != nil {
		t.Fatal(err)
	}
	w := world.New(st, 64, time.Hour)
	h := hub.New(w, st)
	staticFS := fstest.MapFS{
		"index.html":   {Data: []byte("<!doctype html><html><body>ok</body></html>")},
		"overlay.html": {Data: []byte("<!doctype html><html><body>overlay-ok</body></html>")},
	}
	t.Cleanup(func() {
		h.Shutdown()
		_ = w.Close(context.Background())
		_ = st.Close()
	})
	return New(w, h, st, staticFS), w
}

func TestHTTPEndpoints(t *testing.T) {
	handler, w := setupTestServer(t)

	// Draw a red pixel at (5, 7)
	if _, err := w.ApplyPixels(context.Background(), []world.PixelOp{{X: 5, Y: 7, R: 255, G: 0, B: 0}}); err != nil {
		t.Fatal(err)
	}

	// /api/health
	req := httptest.NewRequest(http.MethodGet, "/api/health", nil)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("/api/health status = %d", rec.Code)
	}
	if rec.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("missing security header")
	}

	// /api/bookmark?tag=cats&visit=1
	req = httptest.NewRequest(http.MethodGet, "/api/bookmark?tag=cats&visit=1", nil)
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("/api/bookmark status = %d: %s", rec.Code, rec.Body.String())
	}
	var bm map[string]string
	if err := json.Unmarshal(rec.Body.Bytes(), &bm); err != nil {
		t.Fatal(err)
	}
	if bm["tag"] != "cats" || bm["x"] != "-2794940365756643657" || bm["y"] != "7116051402029278971" {
		t.Fatalf("unexpected bookmark JSON: %+v", bm)
	}

	// /api/bookmarks
	req = httptest.NewRequest(http.MethodGet, "/api/bookmarks", nil)
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !bytes.Contains(rec.Body.Bytes(), []byte(`"cats"`)) {
		t.Fatalf("/api/bookmarks got %d: %s", rec.Code, rec.Body.String())
	}

	// /api/chunk
	req = httptest.NewRequest(http.MethodGet, "/api/chunk?cx=0&cy=0", nil)
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || rec.Header().Get("Content-Type") != "image/png" {
		t.Fatalf("/api/chunk got %d %s", rec.Code, rec.Header().Get("Content-Type"))
	}

	// /api/export valid and invalid
	req = httptest.NewRequest(http.MethodGet, "/api/export?x=0&y=0&w=16&h=16", nil)
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("/api/export got %d: %s", rec.Code, rec.Body.String())
	}
	img, err := png.Decode(bytes.NewReader(rec.Body.Bytes()))
	if err != nil {
		t.Fatal(err)
	}
	if px := color.RGBAModel.Convert(img.At(5, 7)).(color.RGBA); px != (color.RGBA{255, 0, 0, 255}) {
		t.Fatalf("exported pixel (5,7) = %+v, want red", px)
	}

	req = httptest.NewRequest(http.MethodGet, "/api/export?x=0&y=0&w=1921&h=1080", nil)
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("oversized export got %d, want 400", rec.Code)
	}

	// /
	req = httptest.NewRequest(http.MethodGet, "/", nil)
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !bytes.Contains(rec.Body.Bytes(), []byte("ok")) {
		t.Fatalf("static root got %d", rec.Code)
	}

	// /overlay and subpaths
	for _, p := range []string{"/overlay", "/overlay/welcome/400.300", "/overlay/@0,0/1920x1080"} {
		req = httptest.NewRequest(http.MethodGet, p, nil)
		rec = httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK || !bytes.Contains(rec.Body.Bytes(), []byte("overlay-ok")) {
			t.Fatalf("%s got status=%d body=%q", p, rec.Code, rec.Body.String())
		}
		if ct := rec.Header().Get("Content-Type"); ct != "text/html; charset=utf-8" {
			t.Fatalf("%s Content-Type = %q", p, ct)
		}
	}
}
