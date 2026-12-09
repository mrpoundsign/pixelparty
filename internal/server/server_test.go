package server

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"image/color"
	"image/png"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/mrpoundsign/pixelparty/internal/auth"
	"github.com/mrpoundsign/pixelparty/internal/claims"
	"github.com/mrpoundsign/pixelparty/internal/coord"
	"github.com/mrpoundsign/pixelparty/internal/hub"
	"github.com/mrpoundsign/pixelparty/internal/ratelimit"
	"github.com/mrpoundsign/pixelparty/internal/store"
	"github.com/mrpoundsign/pixelparty/internal/world"
	"github.com/mrpoundsign/pixelparty/web"
)

func setupTestServerWithOpts(t *testing.T, opts ...Option) (http.Handler, *world.World) {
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
	return New(w, h, st, cm, staticFS, opts...), w
}

func setupTestServer(t *testing.T) (http.Handler, *world.World) {
	return setupTestServerWithOpts(t)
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

	// Public lookup by owner (?owner=...) returns case-insensitive claimDTO or null.
	type ownerResp struct {
		Claim *claimDTO `json:"claim"`
	}
	rOwnerEmpty := doJSON(http.MethodGet, "/api/claims?owner=Nobody", "", "")
	if rOwnerEmpty.Code != http.StatusOK {
		t.Fatalf("owner=Nobody status=%d body=%s", rOwnerEmpty.Code, rOwnerEmpty.Body.String())
	}
	var nobody ownerResp
	if err := json.Unmarshal(rOwnerEmpty.Body.Bytes(), &nobody); err != nil || nobody.Claim != nil {
		t.Fatalf("expected claim=null for Nobody, got %+v err=%v", nobody, err)
	}

	rOwnerAlice := doJSON(http.MethodGet, "/api/claims?owner=alice", "", "")
	if rOwnerAlice.Code != http.StatusOK {
		t.Fatalf("owner=alice status=%d body=%s", rOwnerAlice.Code, rOwnerAlice.Body.String())
	}
	var aliceRes ownerResp
	if err := json.Unmarshal(rOwnerAlice.Body.Bytes(), &aliceRes); err != nil || aliceRes.Claim == nil {
		t.Fatalf("expected Alice claim, got %+v err=%v", aliceRes, err)
	}
	if aliceRes.Claim.OwnerKey != "alice" || aliceRes.Claim.MinX != "510" || aliceRes.Claim.MaxX != "1021" {
		t.Fatalf("unexpected owner=alice claim DTO: %+v", aliceRes.Claim)
	}

	// Replace Alice's claim again and verify ?owner=Alice reflects updated bounds.
	if rRep2 := doJSON(http.MethodPost, "/api/claims", "Alice", `{"minX":"1000","minY":"1000","maxX":"1199","maxY":"1149","replace":true}`); rRep2.Code != http.StatusCreated {
		t.Fatalf("second replace status=%d body=%s", rRep2.Code, rRep2.Body.String())
	}
	rOwnerAlice2 := doJSON(http.MethodGet, "/api/claims?owner=Alice", "", "")
	if rOwnerAlice2.Code != http.StatusOK {
		t.Fatalf("owner=Alice after replace status=%d", rOwnerAlice2.Code)
	}
	var aliceRes2 ownerResp
	if err := json.Unmarshal(rOwnerAlice2.Body.Bytes(), &aliceRes2); err != nil || aliceRes2.Claim == nil {
		t.Fatalf("expected updated Alice claim, got %+v err=%v", aliceRes2, err)
	}
	if aliceRes2.Claim.MinX != "1000" || aliceRes2.Claim.Width != 200 || aliceRes2.Claim.Height != 150 {
		t.Fatalf("unexpected updated owner=Alice claim: %+v", aliceRes2.Claim)
	}

	// Delete Alice's claim and verify ?owner=Alice returns {"claim": null}.
	if rDel := doJSON(http.MethodDelete, fmt.Sprintf("/api/claims/%d", aliceRes2.Claim.ID), "Alice", ""); rDel.Code != http.StatusOK {
		t.Fatalf("delete Alice claim status=%d body=%s", rDel.Code, rDel.Body.String())
	}
	rOwnerGone := doJSON(http.MethodGet, "/api/claims?owner=Alice", "", "")
	if rOwnerGone.Code != http.StatusOK {
		t.Fatalf("owner=Alice after delete status=%d", rOwnerGone.Code)
	}
	var aliceGone ownerResp
	if err := json.Unmarshal(rOwnerGone.Body.Bytes(), &aliceGone); err != nil || aliceGone.Claim != nil {
		t.Fatalf("expected claim=null after delete, got %+v err=%v", aliceGone, err)
	}
}

func TestClaimsPublicEditHTTP(t *testing.T) {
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

	rCreate := doJSON(http.MethodPost, "/api/claims", "Alice", `{"minX":"0","minY":"0","maxX":"50","maxY":"50"}`)
	if rCreate.Code != http.StatusCreated {
		t.Fatalf("create status=%d body=%s", rCreate.Code, rCreate.Body.String())
	}
	if rM := doJSON(http.MethodPut, "/api/claims/1/members", "Alice", `{"username":"Admin1","role":"admin"}`); rM.Code != http.StatusOK {
		t.Fatalf("add admin status=%d", rM.Code)
	}
	if rM := doJSON(http.MethodPut, "/api/claims/1/members", "Alice", `{"username":"Ed1","role":"editor"}`); rM.Code != http.StatusOK {
		t.Fatalf("add editor status=%d", rM.Code)
	}

	// Editor & outsider get 403.
	if r := doJSON(http.MethodPatch, "/api/claims/1", "Ed1", `{"publicEdit":true}`); r.Code != http.StatusForbidden {
		t.Fatalf("editor PATCH status=%d, want 403", r.Code)
	}
	if r := doJSON(http.MethodPatch, "/api/claims/1", "Stranger", `{"publicEdit":true}`); r.Code != http.StatusForbidden {
		t.Fatalf("stranger PATCH status=%d, want 403", r.Code)
	}

	// Owner enables publicEdit -> 200 with publicEdit: true.
	rOpen := doJSON(http.MethodPatch, "/api/claims/1", "Alice", `{"publicEdit":true}`)
	if rOpen.Code != http.StatusOK {
		t.Fatalf("owner PATCH status=%d body=%s", rOpen.Code, rOpen.Body.String())
	}
	var dto claimDTO
	if err := json.Unmarshal(rOpen.Body.Bytes(), &dto); err != nil || !dto.PublicEdit {
		t.Fatalf("expected publicEdit=true DTO, got %+v err=%v", dto, err)
	}

	// Admin disables publicEdit -> 200 with publicEdit: false.
	rLock := doJSON(http.MethodPatch, "/api/claims/1", "admin1", `{"publicEdit":false}`)
	if rLock.Code != http.StatusOK {
		t.Fatalf("admin PATCH status=%d body=%s", rLock.Code, rLock.Body.String())
	}
	if err := json.Unmarshal(rLock.Body.Bytes(), &dto); err != nil || dto.PublicEdit {
		t.Fatalf("expected publicEdit=false DTO, got %+v err=%v", dto, err)
	}
}

func TestHTTPRateLimiting(t *testing.T) {
	cfg := ratelimit.DefaultConfig()
	cfg.HTTPExport = ratelimit.Limit{Burst: 2, Rate: 0.01}
	cfg.HTTPWrite = ratelimit.Limit{Burst: 2, Rate: 0.01}
	cfg.HTTPRead = ratelimit.Limit{Burst: 3, Rate: 0.01}
	cfg.TrustProxy = false

	handler, _ := setupTestServerWithOpts(t, WithRateLimits(cfg))

	doReq := func(method, url, remoteAddr, xff string) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(method, url, nil)
		req.RemoteAddr = remoteAddr
		if xff != "" {
			req.Header.Set("X-Forwarded-For", xff)
		}
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		return rec
	}

	// /api/export: Burst 2, 3rd returns 429 with Retry-After + JSON error.
	for i := range 2 {
		if r := doReq(http.MethodGet, "/api/export?x=0&y=0&w=4&h=4", "198.51.100.10:1111", ""); r.Code != http.StatusOK {
			t.Fatalf("export #%d status = %d", i+1, r.Code)
		}
	}
	rExp3 := doReq(http.MethodGet, "/api/export?x=0&y=0&w=4&h=4", "198.51.100.10:1111", "203.0.113.99")
	if rExp3.Code != http.StatusTooManyRequests {
		t.Fatalf("export #3 status = %d, want 429 (and XFF spoof must be ignored when TrustProxy=false)", rExp3.Code)
	}
	if rExp3.Header().Get("Retry-After") == "" {
		t.Fatalf("missing Retry-After header on 429 export")
	}
	var errBody map[string]string
	if err := json.Unmarshal(rExp3.Body.Bytes(), &errBody); err != nil || errBody["error"] == "" {
		t.Fatalf("expected JSON error body on 429, got %q (err=%v)", rExp3.Body.String(), err)
	}

	// Different RemoteAddr still gets 200.
	if rOther := doReq(http.MethodGet, "/api/export?x=0&y=0&w=4&h=4", "198.51.100.11:2222", ""); rOther.Code != http.StatusOK {
		t.Fatalf("export from second IP status = %d, want 200", rOther.Code)
	}

	// /api/health remains unlimited.
	for i := range 10 {
		if rH := doReq(http.MethodGet, "/api/health", "198.51.100.10:1111", ""); rH.Code != http.StatusOK {
			t.Fatalf("/api/health #%d status = %d, want 200", i+1, rH.Code)
		}
	}

	// /api/bookmark?tag=x&visit=1 uses HTTPWrite (Burst 2), while /api/bookmark?tag=x uses HTTPRead (Burst 3).
	for i := range 2 {
		if r := doReq(http.MethodGet, "/api/bookmark?tag=cats&visit=1", "198.51.100.12:3333", ""); r.Code != http.StatusOK {
			t.Fatalf("bookmark visit #%d status = %d", i+1, r.Code)
		}
	}
	if r := doReq(http.MethodGet, "/api/bookmark?tag=cats&visit=1", "198.51.100.12:3333", ""); r.Code != http.StatusTooManyRequests {
		t.Fatalf("bookmark visit #3 status = %d, want 429", r.Code)
	}
	for i := range 3 {
		if r := doReq(http.MethodGet, "/api/bookmark?tag=cats", "198.51.100.12:3333", ""); r.Code != http.StatusOK {
			t.Fatalf("bookmark read #%d status = %d, want 200", i+1, r.Code)
		}
	}
	if r := doReq(http.MethodGet, "/api/bookmark?tag=cats", "198.51.100.12:3333", ""); r.Code != http.StatusTooManyRequests {
		t.Fatalf("bookmark read #4 status = %d, want 429", r.Code)
	}

	// TrustProxy=true honors rightmost X-Forwarded-For IP.
	cfgProxy := cfg
	cfgProxy.TrustProxy = true
	proxyHandler, _ := setupTestServerWithOpts(t, WithRateLimits(cfgProxy))
	for i := range 2 {
		req := httptest.NewRequest(http.MethodGet, "/api/export?x=0&y=0&w=4&h=4", nil)
		req.RemoteAddr = "10.0.0.1:9999"
		req.Header.Set("X-Forwarded-For", "198.51.100.1, 203.0.113.50")
		rec := httptest.NewRecorder()
		proxyHandler.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("proxy export #%d status = %d", i+1, rec.Code)
		}
	}
	reqBlocked := httptest.NewRequest(http.MethodGet, "/api/export?x=0&y=0&w=4&h=4", nil)
	reqBlocked.RemoteAddr = "10.0.0.1:9999"
	reqBlocked.Header.Set("X-Forwarded-For", "198.51.100.99, 203.0.113.50") // rightmost still .50 -> blocked
	recBlocked := httptest.NewRecorder()
	proxyHandler.ServeHTTP(recBlocked, reqBlocked)
	if recBlocked.Code != http.StatusTooManyRequests {
		t.Fatalf("proxy export #3 with same rightmost XFF status = %d, want 429", recBlocked.Code)
	}
	reqOtherClient := httptest.NewRequest(http.MethodGet, "/api/export?x=0&y=0&w=4&h=4", nil)
	reqOtherClient.RemoteAddr = "10.0.0.1:9999"
	reqOtherClient.Header.Set("X-Forwarded-For", "198.51.100.99, 203.0.113.51") // different rightmost -> allowed
	recOther := httptest.NewRecorder()
	proxyHandler.ServeHTTP(recOther, reqOtherClient)
	if recOther.Code != http.StatusOK {
		t.Fatalf("proxy export different rightmost XFF status = %d, want 200", recOther.Code)
	}

	// DisabledConfig bypasses all HTTP limits.
	disabledHandler, _ := setupTestServerWithOpts(t, WithRateLimits(ratelimit.DisabledConfig()))
	for i := range 20 {
		req := httptest.NewRequest(http.MethodGet, "/api/export?x=0&y=0&w=4&h=4", nil)
		req.RemoteAddr = "198.51.100.10:1111"
		rec := httptest.NewRecorder()
		disabledHandler.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("disabled rate limit export #%d status = %d, want 200", i+1, rec.Code)
		}
	}
}

func TestZeroAuthMeAndDisabledAuthRoutes(t *testing.T) {
	handler, _ := setupTestServer(t)

	req := httptest.NewRequest(http.MethodGet, "/api/me", nil)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("/api/me status = %d", rec.Code)
	}
	var me meResponseDTO
	if err := json.Unmarshal(rec.Body.Bytes(), &me); err != nil {
		t.Fatal(err)
	}
	if me.AuthEnabled || me.Authenticated || !me.AllowGuestDraw || me.StarterBounds != nil || me.User != nil {
		t.Fatalf("unexpected zero-auth /api/me: %+v", me)
	}
	if rec.Header().Get("X-Frame-Options") != "DENY" {
		t.Fatalf("expected X-Frame-Options=DENY on /api/me")
	}

	rLogin := httptest.NewRequest(http.MethodGet, "/auth/twitch/login", nil)
	recLogin := httptest.NewRecorder()
	handler.ServeHTTP(recLogin, rLogin)
	if recLogin.Code != http.StatusNotFound {
		t.Fatalf("/auth/twitch/login when disabled got %d, want 404", recLogin.Code)
	}
}

func TestAuthEnabledHTTPAndClaimsProtection(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(ctx, filepath.Join(t.TempDir(), "srv-auth.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = st.Close() }()

	cm, err := claims.New(ctx, st)
	if err != nil {
		t.Fatal(err)
	}
	w := world.New(st, 64, time.Hour)
	defer func() { _ = w.Close(context.Background()) }()

	// Mock Twitch token + users server.
	mockTwitch := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/oauth2/token":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"access_token": "tok-abc",
				"token_type":   "bearer",
				"expires_in":   3600,
			})
		case "/helix/users":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": []map[string]string{{
					"id":                "555",
					"login":             "alice_tv",
					"display_name":      "Alice_TV",
					"profile_image_url": "https://static-cdn.jtvnw.net/alice.png",
				}},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer mockTwitch.Close()

	am := auth.New(st, auth.Config{
		ClientID:     "cid",
		ClientSecret: "csec",
		BaseURL:      "https://pixelparty.mrpoundsign.com",
		RedirectURI:  "https://pixelparty.mrpoundsign.com", // root-path callback
		AuthorizeURL: mockTwitch.URL + "/oauth2/authorize",
		TokenURL:     mockTwitch.URL + "/oauth2/token",
		UsersAPIURL:  mockTwitch.URL + "/helix/users",
	})

	sb, scx, scy, stag, _ := coord.StarterBoundsForTag("welcome", 1024)
	cm.SetNoClaimBounds(sb)
	cfg := ratelimit.DefaultConfig()
	cfg.HTTPWrite = ratelimit.Limit{Burst: 5, Rate: 0.01}

	h := hub.New(w, st, hub.WithAuth(am), hub.WithStarterBounds(sb), hub.WithRateLimits(cfg))
	h.SetClaims(cm)
	defer h.Shutdown()

	staticFS := fstest.MapFS{
		"index.html":   {Data: []byte("<!doctype html><html><body>home</body></html>")},
		"overlay.html": {Data: []byte("<!doctype html><html><body>overlay</body></html>")},
	}
	handler := New(w, h, st, cm, staticFS, WithAuth(am), WithStarterBounds(sb), WithStarterMeta(stag, scx, scy), WithAllowGuestDraw(true), WithRateLimits(cfg))

	// 1. /api/me while signed out reports authEnabled=true and starterBounds centered on #welcome.
	recMe := httptest.NewRecorder()
	handler.ServeHTTP(recMe, httptest.NewRequest(http.MethodGet, "/api/me", nil))
	var me meResponseDTO
	if err := json.Unmarshal(recMe.Body.Bytes(), &me); err != nil {
		t.Fatal(err)
	}
	if !me.AuthEnabled || me.Authenticated || me.StarterBounds == nil ||
		me.StarterBounds.Tag != "welcome" ||
		me.StarterBounds.CenterX != "2886038437958220213" ||
		me.StarterBounds.CenterY != "-3683138212370973039" {
		t.Fatalf("unexpected /api/me: %+v", me)
	}

	// 2. Spoofed X-PixelParty-User without session cookie is rejected 401 on claims mutations & mine=1.
	for _, tc := range []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodGet, "/api/claims?mine=1", ""},
		{http.MethodPost, "/api/claims", `{"minX":"0","minY":"0","maxX":"10","maxY":"10"}`},
		{http.MethodPatch, "/api/claims/1", `{"publicEdit":true}`},
		{http.MethodDelete, "/api/claims/1", ""},
		{http.MethodPut, "/api/claims/1/members", `{"username":"bob","role":"editor"}`},
		{http.MethodDelete, "/api/claims/1/members/bob", ""},
	} {
		req := httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body))
		req.Header.Set("X-PixelParty-User", "Alice_TV")
		req.RemoteAddr = "198.51.100.1:1000"
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("%s %s unauthenticated status = %d, want 401", tc.method, tc.path, rec.Code)
		}
	}

	// 3. Complete Twitch login + root-path callback flow.
	loginReq := httptest.NewRequest(http.MethodGet, "/auth/twitch/login", nil)
	loginReq.RemoteAddr = "198.51.100.2:1000"
	loginRec := httptest.NewRecorder()
	handler.ServeHTTP(loginRec, loginReq)
	if loginRec.Code != http.StatusFound {
		t.Fatalf("login status = %d", loginRec.Code)
	}
	authLoc, _ := url.Parse(loginRec.Header().Get("Location"))
	stateVal := authLoc.Query().Get("state")

	var oauthCookie *http.Cookie
	for _, c := range loginRec.Result().Cookies() {
		if strings.Contains(c.Name, "oauth") {
			oauthCookie = c
		}
	}

	// Root "/" with code+state dispatches to callback when RedirectURI is root.
	cbReq := httptest.NewRequest(http.MethodGet, "/?code=abc&state="+url.QueryEscape(stateVal), nil)
	cbReq.RemoteAddr = "198.51.100.2:1000"
	cbReq.AddCookie(oauthCookie)
	cbRec := httptest.NewRecorder()
	handler.ServeHTTP(cbRec, cbReq)
	if cbRec.Code != http.StatusFound || cbRec.Header().Get("Location") != "/" {
		t.Fatalf("root callback got status=%d loc=%q body=%s", cbRec.Code, cbRec.Header().Get("Location"), cbRec.Body.String())
	}
	var sessCookie *http.Cookie
	for _, c := range cbRec.Result().Cookies() {
		if strings.Contains(c.Name, "session") {
			sessCookie = c
		}
	}
	if sessCookie == nil || sessCookie.Value == "" {
		t.Fatalf("missing session cookie after root callback")
	}

	// Normal "/" without code/state still serves index.html.
	homeRec := httptest.NewRecorder()
	handler.ServeHTTP(homeRec, httptest.NewRequest(http.MethodGet, "/", nil))
	if homeRec.Code != http.StatusOK || !bytes.Contains(homeRec.Body.Bytes(), []byte("home")) {
		t.Fatalf("GET / got status=%d body=%s", homeRec.Code, homeRec.Body.String())
	}

	// /overlay omits X-Frame-Options so embeds work, while / sets X-Frame-Options: DENY.
	ovRec := httptest.NewRecorder()
	handler.ServeHTTP(ovRec, httptest.NewRequest(http.MethodGet, "/overlay/0,0/400x300", nil))
	if ovRec.Header().Get("X-Frame-Options") != "" {
		t.Fatalf("overlay should not set X-Frame-Options, got %q", ovRec.Header().Get("X-Frame-Options"))
	}

	// 4. Cross-site Sec-Fetch-Site rejected 403 even with valid session cookie.
	crossPost := httptest.NewRequest(http.MethodPost, "/api/claims", strings.NewReader(`{"minX":"0","minY":"0","maxX":"10","maxY":"10"}`))
	crossPost.AddCookie(sessCookie)
	crossPost.Header.Set("Sec-Fetch-Site", "cross-site")
	crossPost.RemoteAddr = "198.51.100.2:1000"
	crossRec := httptest.NewRecorder()
	handler.ServeHTTP(crossRec, crossPost)
	if crossRec.Code != http.StatusForbidden {
		t.Fatalf("cross-site POST /api/claims status = %d, want 403", crossRec.Code)
	}

	// 5. Claim overlapping starter area is rejected 409 Conflict even when authenticated.
	starterClaimReq := httptest.NewRequest(http.MethodPost, "/api/claims", strings.NewReader(fmt.Sprintf(`{"minX":"%d","minY":"%d","maxX":"%d","maxY":"%d"}`, sb.MinX, sb.MinY, sb.MinX+10, sb.MinY+10)))
	starterClaimReq.AddCookie(sessCookie)
	starterClaimReq.Header.Set("Sec-Fetch-Site", "same-origin")
	starterClaimReq.RemoteAddr = "198.51.100.3:1000"
	starterClaimRec := httptest.NewRecorder()
	handler.ServeHTTP(starterClaimRec, starterClaimReq)
	if starterClaimRec.Code != http.StatusConflict || !strings.Contains(starterClaimRec.Body.String(), "starter area") {
		t.Fatalf("starter overlap claim got status=%d body=%s, want 409 starter area", starterClaimRec.Code, starterClaimRec.Body.String())
	}

	// 6. Authenticated session creates claim outside starter area owned by Twitch handle (ignoring spoofed header).
	createReq := httptest.NewRequest(http.MethodPost, "/api/claims", strings.NewReader(`{"minX":"0","minY":"0","maxX":"10","maxY":"10"}`))
	createReq.AddCookie(sessCookie)
	createReq.Header.Set("X-PixelParty-User", "EvilSpoofer")
	createReq.Header.Set("Sec-Fetch-Site", "same-origin")
	createReq.RemoteAddr = "198.51.100.3:1000"
	createRec := httptest.NewRecorder()
	handler.ServeHTTP(createRec, createReq)
	if createRec.Code != http.StatusCreated {
		t.Fatalf("authenticated POST /api/claims status = %d body=%s", createRec.Code, createRec.Body.String())
	}
	var created claimDTO
	if err := json.Unmarshal(createRec.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	if created.Owner != "Alice_TV" {
		t.Fatalf("claim owner = %q, want Alice_TV (never EvilSpoofer)", created.Owner)
	}

	mineReq := httptest.NewRequest(http.MethodGet, "/api/claims?mine=1", nil)
	mineReq.AddCookie(sessCookie)
	mineRec := httptest.NewRecorder()
	handler.ServeHTTP(mineRec, mineReq)
	if mineRec.Code != http.StatusOK || !bytes.Contains(mineRec.Body.Bytes(), []byte(`"Alice_TV"`)) {
		t.Fatalf("authenticated mine=1 got %d: %s", mineRec.Code, mineRec.Body.String())
	}

	// 6. Rate limiting applies to /auth/twitch/login (burst 5 on same IP).
	for i := range 5 {
		r := httptest.NewRequest(http.MethodGet, "/auth/twitch/login", nil)
		r.RemoteAddr = "198.51.100.99:5555"
		rr := httptest.NewRecorder()
		handler.ServeHTTP(rr, r)
		if rr.Code != http.StatusFound {
			t.Fatalf("auth login #%d status = %d", i+1, rr.Code)
		}
	}
	rBlocked := httptest.NewRequest(http.MethodGet, "/auth/twitch/login", nil)
	rBlocked.RemoteAddr = "198.51.100.99:5555"
	rrBlocked := httptest.NewRecorder()
	handler.ServeHTTP(rrBlocked, rBlocked)
	if rrBlocked.Code != http.StatusTooManyRequests {
		t.Fatalf("auth login #6 status = %d, want 429", rrBlocked.Code)
	}
}

func TestIndexHTMLAssetVersioning(t *testing.T) {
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
	t.Cleanup(func() {
		h.Shutdown()
		_ = w.Close(context.Background())
		_ = st.Close()
	})

	cssV1 := []byte("body { color: red; }\n")
	cssV2 := []byte("body { color: blue; }\n")
	jsV1 := []byte("console.log('v1');\n")
	svgV1 := []byte("<svg></svg>\n")
	indexBytes := []byte(`<!doctype html><html><head><link rel="icon" href="/favicon.svg" type="image/svg+xml"><link rel="stylesheet" href="/styles.css"></head><body><script type="module" src="/app.js"></script></body></html>`)

	hash8 := func(b []byte) string {
		s := sha256.Sum256(b)
		return hex.EncodeToString(s[:4])
	}

	fs1 := fstest.MapFS{
		"index.html":  {Data: indexBytes},
		"favicon.svg": {Data: svgV1},
		"styles.css":  {Data: cssV1},
		"app.js":      {Data: jsV1},
	}
	srv1 := New(w, h, st, cm, fs1)
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	rec := httptest.NewRecorder()
	srv1.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET / status = %d, want 200", rec.Code)
	}
	if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "text/html") {
		t.Fatalf("Content-Type = %q, want text/html", ct)
	}
	wantSVG1 := fmt.Sprintf(`href="/favicon.svg?v=%s"`, hash8(svgV1))
	wantCSS1 := fmt.Sprintf(`href="/styles.css?v=%s"`, hash8(cssV1))
	wantJS1 := fmt.Sprintf(`src="/app.js?v=%s"`, hash8(jsV1))
	body1 := rec.Body.String()
	if !strings.Contains(body1, wantSVG1) {
		t.Fatalf("GET / body missing %q: %s", wantSVG1, body1)
	}
	if !strings.Contains(body1, wantCSS1) {
		t.Fatalf("GET / body missing %q: %s", wantCSS1, body1)
	}
	if !strings.Contains(body1, wantJS1) {
		t.Fatalf("GET / body missing %q: %s", wantJS1, body1)
	}

	fs2 := fstest.MapFS{
		"index.html":  {Data: indexBytes},
		"favicon.svg": {Data: svgV1},
		"styles.css":  {Data: cssV2},
		"app.js":      {Data: jsV1},
	}
	srv2 := New(w, h, st, cm, fs2)
	rec2 := httptest.NewRecorder()
	srv2.ServeHTTP(rec2, httptest.NewRequest(http.MethodGet, "/", nil))
	if rec2.Code != http.StatusOK {
		t.Fatalf("GET / (v2) status = %d, want 200", rec2.Code)
	}
	wantCSS2 := fmt.Sprintf(`href="/styles.css?v=%s"`, hash8(cssV2))
	if wantCSS2 == wantCSS1 {
		t.Fatalf("expected distinct styles.css hashes")
	}
	if !strings.Contains(rec2.Body.String(), wantCSS2) {
		t.Fatalf("GET / (v2) body missing %q: %s", wantCSS2, rec2.Body.String())
	}
}

func TestExportByClaim(t *testing.T) {
	handler, w := setupTestServer(t)

	// Create Alice's claim (10, 20) -> (25, 39) (16x20).
	createReq := httptest.NewRequest(http.MethodPost, "/api/claims", strings.NewReader(`{"minX":"10","minY":"20","maxX":"25","maxY":"39"}`))
	createReq.Header.Set("X-PixelParty-User", "Alice")
	createRec := httptest.NewRecorder()
	handler.ServeHTTP(createRec, createReq)
	if createRec.Code != http.StatusCreated {
		t.Fatalf("POST /api/claims status = %d: %s", createRec.Code, createRec.Body.String())
	}

	// Paint inside claim at (12, 22) and immediately outside claim at (9, 20).
	if _, err := w.ApplyPixels(t.Context(), []world.PixelOp{
		{X: 12, Y: 22, R: 255, G: 0, B: 0},
		{X: 9, Y: 20, R: 0, G: 0, B: 255},
	}); err != nil {
		t.Fatal(err)
	}

	// 1. Export by explicit owner name returns strictly claim bounds & sanitized filename.
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/export?claim=Alice", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/export?claim=Alice status = %d: %s", rec.Code, rec.Body.String())
	}
	if got := rec.Header().Get("Content-Type"); got != "image/png" {
		t.Fatalf("Content-Type = %q, want image/png", got)
	}
	if got := rec.Header().Get("Content-Disposition"); got != `attachment; filename="pixelparty_claim_alice.png"` {
		t.Fatalf("Content-Disposition = %q, want attachment filename pixelparty_claim_alice.png", got)
	}
	img, err := png.Decode(bytes.NewReader(rec.Body.Bytes()))
	if err != nil {
		t.Fatal(err)
	}
	if img.Bounds().Dx() != 16 || img.Bounds().Dy() != 20 {
		t.Fatalf("exported PNG dimensions = %dx%d, want 16x20", img.Bounds().Dx(), img.Bounds().Dy())
	}
	cInside := color.NRGBAModel.Convert(img.At(2, 2)).(color.NRGBA)
	if cInside.R != 255 || cInside.G != 0 || cInside.B != 0 || cInside.A != 255 {
		t.Fatalf("claim pixel (2,2) = %+v, want red", cInside)
	}
	cOrigin := color.NRGBAModel.Convert(img.At(0, 0)).(color.NRGBA)
	if cOrigin.R != 255 || cOrigin.G != 255 || cOrigin.B != 255 || cOrigin.A != 255 {
		t.Fatalf("claim origin (0,0) = %+v, want white (outside blue pixel excluded)", cOrigin)
	}

	// 2. inline=1 switches Content-Disposition to inline.
	recInline := httptest.NewRecorder()
	handler.ServeHTTP(recInline, httptest.NewRequest(http.MethodGet, "/api/export?claim=alice&inline=1", nil))
	if recInline.Code != http.StatusOK {
		t.Fatalf("GET /api/export?claim=alice&inline=1 status = %d", recInline.Code)
	}
	if got := recInline.Header().Get("Content-Disposition"); got != `inline; filename="pixelparty_claim_alice.png"` {
		t.Fatalf("inline Content-Disposition = %q", got)
	}

	// 3. ?claim=mine uses caller identity when not auth-gated.
	mineReq := httptest.NewRequest(http.MethodGet, "/api/export?claim=mine", nil)
	mineReq.Header.Set("X-PixelParty-User", "Alice")
	mineRec := httptest.NewRecorder()
	handler.ServeHTTP(mineRec, mineReq)
	if mineRec.Code != http.StatusOK {
		t.Fatalf("GET /api/export?claim=mine status = %d: %s", mineRec.Code, mineRec.Body.String())
	}
	if got := mineRec.Header().Get("Content-Disposition"); got != `attachment; filename="pixelparty_claim_alice.png"` {
		t.Fatalf("mine Content-Disposition = %q", got)
	}

	// 4. Unknown owner returns 404.
	missingRec := httptest.NewRecorder()
	handler.ServeHTTP(missingRec, httptest.NewRequest(http.MethodGet, "/api/export?claim=nobody", nil))
	if missingRec.Code != http.StatusNotFound {
		t.Fatalf("GET /api/export?claim=nobody status = %d, want 404", missingRec.Code)
	}

	// 5. With auth enabled, ?claim=mine without session cookie returns 401.
	ctx := t.Context()
	stAuth, err := store.Open(ctx, filepath.Join(t.TempDir(), "srv_auth.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = stAuth.Close() }()
	cmAuth, err := claims.New(ctx, stAuth)
	if err != nil {
		t.Fatal(err)
	}
	wAuth := world.New(stAuth, 64, time.Hour)
	defer func() { _ = wAuth.Close(context.Background()) }()
	am := auth.New(stAuth, auth.Config{
		ClientID: "cid",
		BaseURL:  "https://pixelparty.mrpoundsign.com",
	})
	hAuth := hub.New(wAuth, stAuth, hub.WithAuth(am))
	hAuth.SetClaims(cmAuth)
	defer hAuth.Shutdown()
	authSrv := New(wAuth, hAuth, stAuth, cmAuth, fstest.MapFS{"index.html": {Data: []byte("ok")}}, WithAuth(am))

	unauthReq := httptest.NewRequest(http.MethodGet, "/api/export?claim=mine", nil)
	unauthReq.Header.Set("X-PixelParty-User", "Alice")
	unauthRec := httptest.NewRecorder()
	authSrv.ServeHTTP(unauthRec, unauthReq)
	if unauthRec.Code != http.StatusUnauthorized {
		t.Fatalf("auth-enabled GET /api/export?claim=mine without session status = %d, want 401", unauthRec.Code)
	}
}

func TestEmbeddedCursorFilesServedWithIconMime(t *testing.T) {
	ctx := t.Context()
	st, err := store.Open(ctx, filepath.Join(t.TempDir(), "srv_cur.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = st.Close() }()
	cm, err := claims.New(ctx, st)
	if err != nil {
		t.Fatal(err)
	}
	w := world.New(st, 64, time.Hour)
	defer func() { _ = w.Close(t.Context()) }()
	h := hub.New(w, st)
	defer h.Shutdown()

	srv := New(w, h, st, cm, web.StaticFS())
	for _, name := range []string{"shade.cur", "line.cur", "rect.cur", "circle.cur", "select.cur", "paste.cur"} {
		rec := httptest.NewRecorder()
		srv.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/cursors/"+name+"?v=1", nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("GET /cursors/%s status = %d, want 200", name, rec.Code)
		}
		if ct := rec.Header().Get("Content-Type"); !strings.Contains(ct, "image/x-icon") {
			t.Fatalf("GET /cursors/%s Content-Type = %q, want image/x-icon", name, ct)
		}
		body := rec.Body.Bytes()
		if len(body) < 6 || body[0] != 0 || body[1] != 0 || body[2] != 2 || body[3] != 0 {
			t.Fatalf("GET /cursors/%s invalid CUR header", name)
		}
	}
}
