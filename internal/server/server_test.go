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

	"github.com/mrpoundsign/pixelparty/internal/claims"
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
	cm, err := claims.New(ctx, st)
	if err != nil {
		t.Fatal(err)
	}
	w := world.New(st, 64, time.Hour)
	h := hub.New(w, st)
	h.SetClaims(cm)
	staticFS := fstest.MapFS{
		"index.html":   {Data: []byte("<!doctype html><html><body>ok</body></html>")},
		"overlay.html": {Data: []byte("<!doctype html><html><body>overlay-ok</body></html>")},
	}
	t.Cleanup(func() {
		h.Shutdown()
		_ = w.Close(context.Background())
		_ = st.Close()
	})
	return New(w, h, st, cm, staticFS), w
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

func TestClaimsHTTPAndRBAC(t *testing.T) {
	handler, _ := setupTestServer(t)

	doJSON := func(method, url, user, body string) *httptest.ResponseRecorder {
		t.Helper()
		var buf bytes.Buffer
		if body != "" {
			buf.WriteString(body)
		}
		req := httptest.NewRequest(method, url, &buf)
		if user != "" {
			req.Header.Set("X-PixelParty-User", user)
		}
		if body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		return rec
	}

	// Create claim for Alice.
	rec := doJSON(http.MethodPost, "/api/claims", "Alice", `{"minX":"0","minY":"0","maxX":"99","maxY":"99"}`)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create claim status=%d body=%s", rec.Code, rec.Body.String())
	}
	var created claimDTO
	if err := json.Unmarshal(rec.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	if created.Width != 100 || created.Height != 100 || created.Owner != "Alice" {
		t.Fatalf("unexpected created claim: %+v", created)
	}

	// Second claim by Alice rejected 409 Conflict.
	if r2 := doJSON(http.MethodPost, "/api/claims", "alice", `{"minX":"500","minY":"500","maxX":"520","maxY":"520"}`); r2.Code != http.StatusConflict {
		t.Fatalf("duplicate claim status=%d, want 409", r2.Code)
	}

	// Overlap by Bob rejected 409 Conflict; adjacent succeeds.
	if rOv := doJSON(http.MethodPost, "/api/claims", "Bob", `{"minX":"99","minY":"99","maxX":"150","maxY":"150"}`); rOv.Code != http.StatusConflict {
		t.Fatalf("overlap claim status=%d, want 409", rOv.Code)
	}
	if rAdj := doJSON(http.MethodPost, "/api/claims", "Bob", `{"minX":"100","minY":"0","maxX":"149","maxY":"49"}`); rAdj.Code != http.StatusCreated {
		t.Fatalf("adjacent claim status=%d body=%s", rAdj.Code, rAdj.Body.String())
	}

	// Owner Alice grants Carol admin; Carol grants Dave editor; Dave cannot grant Eve (403).
	if rM := doJSON(http.MethodPut, "/api/claims/1/members", "Alice", `{"username":"Carol","role":"admin"}`); rM.Code != http.StatusOK {
		t.Fatalf("owner add admin status=%d body=%s", rM.Code, rM.Body.String())
	}
	if rM := doJSON(http.MethodPut, "/api/claims/1/members", "Carol", `{"username":"Dave","role":"editor"}`); rM.Code != http.StatusOK {
		t.Fatalf("admin add editor status=%d body=%s", rM.Code, rM.Body.String())
	}
	if rM := doJSON(http.MethodPut, "/api/claims/1/members", "Dave", `{"username":"Eve","role":"editor"}`); rM.Code != http.StatusForbidden {
		t.Fatalf("editor add member status=%d, want 403", rM.Code)
	}
	if rM := doJSON(http.MethodPut, "/api/claims/1/members", "Carol", `{"username":"Eve","role":"admin"}`); rM.Code != http.StatusForbidden {
		t.Fatalf("admin promote admin status=%d, want 403", rM.Code)
	}

	// Search by owner type-ahead finds Bob.
	rSearch := doJSON(http.MethodGet, "/api/claims/search?q=bo", "", "")
	if rSearch.Code != http.StatusOK || !bytes.Contains(rSearch.Body.Bytes(), []byte(`"Bob"`)) {
		t.Fatalf("search status=%d body=%s", rSearch.Code, rSearch.Body.String())
	}

	// mine=1 for Dave returns collaborating claim.
	rMine := doJSON(http.MethodGet, "/api/claims?mine=1", "dave", "")
	if rMine.Code != http.StatusOK || !bytes.Contains(rMine.Body.Bytes(), []byte(`"Alice"`)) {
		t.Fatalf("mine=1 dave status=%d body=%s", rMine.Code, rMine.Body.String())
	}

	// Carol removes Dave, then unauthorized Bob tries to delete Alice's claim (403).
	if rDelM := doJSON(http.MethodDelete, "/api/claims/1/members/Dave", "Carol", ""); rDelM.Code != http.StatusOK {
		t.Fatalf("admin remove editor status=%d body=%s", rDelM.Code, rDelM.Body.String())
	}
	if rDelBad := doJSON(http.MethodDelete, "/api/claims/1", "Bob", ""); rDelBad.Code != http.StatusForbidden {
		t.Fatalf("non-owner delete status=%d, want 403", rDelBad.Code)
	}

	// Alice deletes her claim and can now create a new one.
	if rDelOk := doJSON(http.MethodDelete, "/api/claims/1", "alice", ""); rDelOk.Code != http.StatusOK {
		t.Fatalf("owner delete status=%d body=%s", rDelOk.Code, rDelOk.Body.String())
	}
	if rNew := doJSON(http.MethodPost, "/api/claims", "Alice", `{"minX":"500","minY":"500","maxX":"520","maxY":"520"}`); rNew.Code != http.StatusCreated {
		t.Fatalf("re-claim after delete status=%d body=%s", rNew.Code, rNew.Body.String())
	}

	// Replacing Alice's claim onto Bob's bounds fails 409 without losing Alice's existing claim.
	if rRepBad := doJSON(http.MethodPost, "/api/claims", "Alice", `{"minX":"120","minY":"0","maxX":"200","maxY":"100","replace":true}`); rRepBad.Code != http.StatusConflict {
		t.Fatalf("replace overlapping Bob status=%d body=%s, want 409", rRepBad.Code, rRepBad.Body.String())
	}
	if rCheckAlice := doJSON(http.MethodGet, "/api/claims?mine=1", "Alice", ""); rCheckAlice.Code != http.StatusOK || !bytes.Contains(rCheckAlice.Body.Bytes(), []byte(`"maxX":"520"`)) {
		t.Fatalf("Alice claim missing after rejected replace: status=%d body=%s", rCheckAlice.Code, rCheckAlice.Body.String())
	}

	// Replacing Alice's claim onto bounds overlapping her own previous claim succeeds (201) with updated bounds.
	if rRepOk := doJSON(http.MethodPost, "/api/claims", "alice", `{"minX":"510","minY":"510","maxX":"1021","maxY":"1021","replace":true}`); rRepOk.Code != http.StatusCreated {
		t.Fatalf("valid replace status=%d body=%s, want 201", rRepOk.Code, rRepOk.Body.String())
	} else {
		var rep claimDTO
		if err := json.Unmarshal(rRepOk.Body.Bytes(), &rep); err != nil {
			t.Fatal(err)
		}
		if rep.Width != 512 || rep.Height != 512 || rep.MinX != "510" || rep.MaxX != "1021" {
			t.Fatalf("unexpected replaced DTO: %+v", rep)
		}
	}
}
