package auth

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/mrpoundsign/pixelparty/internal/store"
)

func setupMockTwitchServer(t *testing.T, wantRedirectURI string) *httptest.Server {
	t.Helper()
	var mu sync.Mutex
	var lastChallenge string

	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/oauth2/token":
			if err := r.ParseForm(); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			if r.Form.Get("grant_type") != "authorization_code" ||
				r.Form.Get("client_id") != "test-client" ||
				r.Form.Get("redirect_uri") != wantRedirectURI ||
				r.Form.Get("code") != "good-code" {
				http.Error(w, "invalid token params", http.StatusBadRequest)
				return
			}
			verifier := r.Form.Get("code_verifier")
			sum := sha256.Sum256([]byte(verifier))
			gotChallenge := base64.RawURLEncoding.EncodeToString(sum[:])

			mu.Lock()
			expectedChallenge := lastChallenge
			mu.Unlock()
			if expectedChallenge != "" && gotChallenge != expectedChallenge {
				http.Error(w, "pkce mismatch", http.StatusBadRequest)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"access_token": "tok-123",
				"token_type":   "bearer",
				"expires_in":   3600,
			})
		case "/helix/users":
			if r.Header.Get("Authorization") != "Bearer tok-123" || r.Header.Get("Client-Id") != "test-client" {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": []map[string]string{{
					"id":                "998877",
					"login":             "mrpoundsign",
					"display_name":      "MrPoundSign",
					"profile_image_url": "https://static-cdn.jtvnw.net/user.png",
				}},
			})
		case "/record-challenge":
			mu.Lock()
			lastChallenge = r.URL.Query().Get("c")
			mu.Unlock()
			w.WriteHeader(http.StatusOK)
		default:
			http.NotFound(w, r)
		}
	}))
}

func TestTwitchOAuthFlowAndSecurity(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(ctx, filepath.Join(t.TempDir(), "auth.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = st.Close() }()

	now := time.Unix(1_700_000_000, 0)
	baseURL := "https://pixelparty.mrpoundsign.com"
	wantRedirect := baseURL + "/auth/twitch/callback"
	mockTwitch := setupMockTwitchServer(t, wantRedirect)
	defer mockTwitch.Close()

	mgr := New(st, Config{
		ClientID:     "test-client",
		ClientSecret: "test-secret",
		BaseURL:      baseURL,
		SessionTTL:   time.Hour,
		AuthorizeURL: mockTwitch.URL + "/oauth2/authorize",
		TokenURL:     mockTwitch.URL + "/oauth2/token",
		UsersAPIURL:  mockTwitch.URL + "/helix/users",
		Now:          func() time.Time { return now },
	})

	if !mgr.Enabled() || !mgr.SecureCookies() || mgr.SessionCookieName() != "__Host-pixelparty_session" {
		t.Fatalf("unexpected manager config: enabled=%v secure=%v cookie=%s", mgr.Enabled(), mgr.SecureCookies(), mgr.SessionCookieName())
	}
	if mgr.CallbackIsRoot() {
		t.Fatalf("expected CallbackIsRoot=false for /auth/twitch/callback")
	}

	// 1. Login redirects to Twitch with PKCE challenge and sets HttpOnly SameSite=Lax Secure OAuth cookie.
	loginReq := httptest.NewRequest(http.MethodGet, "/auth/twitch/login?hash=%23pixelparty", nil)
	loginRec := httptest.NewRecorder()
	mgr.HandleLogin(loginRec, loginReq)
	if loginRec.Code != http.StatusFound {
		t.Fatalf("login status = %d, want 302", loginRec.Code)
	}
	loc, err := url.Parse(loginRec.Header().Get("Location"))
	if err != nil {
		t.Fatal(err)
	}
	lq := loc.Query()
	if lq.Get("client_id") != "test-client" ||
		lq.Get("redirect_uri") != wantRedirect ||
		lq.Get("response_type") != "code" ||
		lq.Get("code_challenge_method") != "S256" ||
		lq.Get("code_challenge") == "" ||
		lq.Get("state") == "" {
		t.Fatalf("unexpected authorize query: %v", lq)
	}

	// Record challenge on mock server so token exchange verifies SHA-256(verifier).
	if _, err := http.Get(mockTwitch.URL + "/record-challenge?c=" + url.QueryEscape(lq.Get("code_challenge"))); err != nil {
		t.Fatal(err)
	}

	var oauthCookie *http.Cookie
	for _, c := range loginRec.Result().Cookies() {
		if c.Name == "__Host-pixelparty_oauth" {
			oauthCookie = c
		}
	}
	if oauthCookie == nil || !oauthCookie.HttpOnly || !oauthCookie.Secure || oauthCookie.SameSite != http.SameSiteLaxMode {
		t.Fatalf("unexpected oauth cookie: %+v", oauthCookie)
	}

	// 2. State mismatch is rejected with 400.
	badStateReq := httptest.NewRequest(http.MethodGet, "/auth/twitch/callback?code=good-code&state=wrong", nil)
	badStateReq.AddCookie(oauthCookie)
	badStateRec := httptest.NewRecorder()
	mgr.HandleCallback(badStateRec, badStateReq)
	if badStateRec.Code != http.StatusBadRequest {
		t.Fatalf("state mismatch status = %d, want 400", badStateRec.Code)
	}

	// 3. Denied callback redirects safely to /?auth_error=denied.
	deniedReq := httptest.NewRequest(http.MethodGet, "/auth/twitch/callback?error=access_denied", nil)
	deniedReq.AddCookie(oauthCookie)
	deniedRec := httptest.NewRecorder()
	mgr.HandleCallback(deniedRec, deniedReq)
	if deniedRec.Code != http.StatusFound || deniedRec.Header().Get("Location") != "/?auth_error=denied" {
		t.Fatalf("denied callback got status=%d loc=%q", deniedRec.Code, deniedRec.Header().Get("Location"))
	}

	// 4. Valid callback exchanges code, creates session cookie, and preserves #pixelparty hash.
	cbReq := httptest.NewRequest(http.MethodGet, "/auth/twitch/callback?code=good-code&state="+url.QueryEscape(lq.Get("state")), nil)
	cbReq.AddCookie(oauthCookie)
	cbRec := httptest.NewRecorder()
	mgr.HandleCallback(cbRec, cbReq)
	if cbRec.Code != http.StatusFound || cbRec.Header().Get("Location") != "/#pixelparty" {
		t.Fatalf("callback got status=%d loc=%q body=%s", cbRec.Code, cbRec.Header().Get("Location"), cbRec.Body.String())
	}

	var sessCookie *http.Cookie
	for _, c := range cbRec.Result().Cookies() {
		if c.Name == "__Host-pixelparty_session" {
			sessCookie = c
		}
	}
	if sessCookie == nil || !sessCookie.HttpOnly || !sessCookie.Secure || sessCookie.SameSite != http.SameSiteLaxMode || sessCookie.Value == "" {
		t.Fatalf("unexpected session cookie: %+v", sessCookie)
	}

	// 5. AuthenticateRequest resolves user while active and rejects when expired.
	authReq := httptest.NewRequest(http.MethodGet, "/api/me", nil)
	authReq.AddCookie(sessCookie)
	u, ok := mgr.AuthenticateRequest(authReq)
	if !ok || u == nil || u.ID != "998877" || u.Handle() != "MrPoundSign" {
		t.Fatalf("AuthenticateRequest got (%+v, %v)", u, ok)
	}

	now = now.Add(2 * time.Hour)
	if _, ok := mgr.AuthenticateRequest(authReq); ok {
		t.Fatalf("expected expired session to be rejected")
	}
	now = now.Add(-2 * time.Hour)

	// 6. Cross-site Sec-Fetch-Site rejected on logout; same-origin succeeds with Clear-Site-Data.
	crossLogout := httptest.NewRequest(http.MethodPost, "/auth/logout", nil)
	crossLogout.Header.Set("Sec-Fetch-Site", "cross-site")
	crossLogout.AddCookie(sessCookie)
	crossRec := httptest.NewRecorder()
	mgr.HandleLogout(crossRec, crossLogout)
	if crossRec.Code != http.StatusForbidden {
		t.Fatalf("cross-site logout status = %d, want 403", crossRec.Code)
	}

	logoutReq := httptest.NewRequest(http.MethodPost, "/auth/logout", nil)
	logoutReq.Header.Set("Sec-Fetch-Site", "same-origin")
	logoutReq.AddCookie(sessCookie)
	logoutRec := httptest.NewRecorder()
	mgr.HandleLogout(logoutRec, logoutReq)
	if logoutRec.Code != http.StatusOK {
		t.Fatalf("logout status = %d", logoutRec.Code)
	}
	if csd := logoutRec.Header().Get("Clear-Site-Data"); !strings.Contains(csd, `"cookies"`) {
		t.Fatalf("expected Clear-Site-Data header, got %q", csd)
	}
	if _, ok := mgr.AuthenticateRequest(authReq); ok {
		t.Fatalf("expected logged-out session to be rejected")
	}
}

func TestLocalhostCookieAndRootRedirectURI(t *testing.T) {
	mgr := New(nil, Config{
		ClientID:    "cid",
		BaseURL:     "http://localhost:8080",
		RedirectURI: "http://localhost",
	})
	if mgr.SecureCookies() {
		t.Fatalf("expected SecureCookies=false on http://localhost")
	}
	if mgr.SessionCookieName() != "pixelparty_session" {
		t.Fatalf("expected plain cookie name on http://localhost, got %s", mgr.SessionCookieName())
	}
	if !mgr.CallbackIsRoot() {
		t.Fatalf("expected CallbackIsRoot=true for http://localhost")
	}
	if mgr.RedirectURI() != "http://localhost" {
		t.Fatalf("unexpected RedirectURI: %q", mgr.RedirectURI())
	}
}

func TestUserHandleLocalizationFallback(t *testing.T) {
	u := User{Login: "proartist", DisplayName: "プロアーティスト"}
	if u.Handle() != "proartist" {
		t.Fatalf("localized DisplayName should fall back to Login, got %q", u.Handle())
	}
	u2 := User{Login: "proartist", DisplayName: "ProArtist"}
	if u2.Handle() != "ProArtist" {
		t.Fatalf("case-matched DisplayName should be preserved, got %q", u2.Handle())
	}
}
