package auth

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"net/url"
	"strings"
	"time"
	"unicode"

	"github.com/mrpoundsign/pixelparty/internal/store"
)

const (
	defaultAuthorizeURL = "https://id.twitch.tv/oauth2/authorize"
	defaultTokenURL     = "https://id.twitch.tv/oauth2/token"
	defaultUsersAPIURL  = "https://api.twitch.tv/helix/users"
	defaultSessionTTL   = 30 * 24 * time.Hour
	oauthStateTTL       = 10 * time.Minute

	sessionCookiePlain = "pixelparty_session"
	sessionCookieHost  = "__Host-pixelparty_session"
	oauthCookiePlain   = "pixelparty_oauth"
	oauthCookieHost    = "__Host-pixelparty_oauth"
)

// User represents an authenticated Twitch user resolved from a session cookie.
type User struct {
	ID          string `json:"id"`
	Login       string `json:"login"`
	DisplayName string `json:"displayName"`
	AvatarURL   string `json:"avatarUrl"`
}

// Handle returns the user's canonical handle for claims and overlays.
// When DisplayName differs only in case from Login, DisplayName is used;
// otherwise Login is returned so strings.ToLower(Handle()) always equals Login.
func (u User) Handle() string {
	if strings.EqualFold(u.DisplayName, u.Login) && strings.TrimSpace(u.DisplayName) != "" {
		return u.DisplayName
	}
	return u.Login
}

// Config configures Twitch OAuth 2.0 Authorization Code + PKCE authentication.
type Config struct {
	ClientID     string
	ClientSecret string
	BaseURL      string
	RedirectURI  string
	Scopes       string
	SessionTTL   time.Duration

	AuthorizeURL string
	TokenURL     string
	UsersAPIURL  string
	HTTPClient   *http.Client
	Now          func() time.Time
}

// Manager handles Twitch OAuth 2.0 login, callbacks, logout, and SQLite session lookup.
type Manager struct {
	store *store.Store
	cfg   Config
}

type oauthCookiePayload struct {
	State      string `json:"s"`
	Verifier   string `json:"v"`
	ReturnHash string `json:"h,omitempty"`
}

type tokenResponse struct {
	AccessToken string `json:"access_token"`
	TokenType   string `json:"token_type"`
	ExpiresIn   int    `json:"expires_in"`
}

type helixUsersResponse struct {
	Data []struct {
		ID              string `json:"id"`
		Login           string `json:"login"`
		DisplayName     string `json:"display_name"`
		ProfileImageURL string `json:"profile_image_url"`
	} `json:"data"`
}

// New constructs a Manager using st and cfg with safe defaults applied.
func New(st *store.Store, cfg Config) *Manager {
	cfg.ClientID = strings.TrimSpace(cfg.ClientID)
	cfg.ClientSecret = strings.TrimSpace(cfg.ClientSecret)
	cfg.BaseURL = strings.TrimRight(strings.TrimSpace(cfg.BaseURL), "/")
	cfg.RedirectURI = strings.TrimSpace(cfg.RedirectURI)
	cfg.Scopes = strings.TrimSpace(cfg.Scopes)
	if cfg.SessionTTL <= 0 {
		cfg.SessionTTL = defaultSessionTTL
	}
	if cfg.AuthorizeURL == "" {
		cfg.AuthorizeURL = defaultAuthorizeURL
	}
	if cfg.TokenURL == "" {
		cfg.TokenURL = defaultTokenURL
	}
	if cfg.UsersAPIURL == "" {
		cfg.UsersAPIURL = defaultUsersAPIURL
	}
	if cfg.HTTPClient == nil {
		cfg.HTTPClient = &http.Client{Timeout: 10 * time.Second}
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	return &Manager{store: st, cfg: cfg}
}

// Enabled reports whether Twitch OAuth is configured and active.
func (m *Manager) Enabled() bool {
	return m != nil && m.cfg.ClientID != "" && m.cfg.BaseURL != ""
}

// SecureCookies reports whether cookies must carry the Secure flag and __Host- prefix.
func (m *Manager) SecureCookies() bool {
	return m != nil && strings.HasPrefix(strings.ToLower(m.cfg.BaseURL), "https://")
}

// SessionCookieName returns the active session cookie name based on scheme.
func (m *Manager) SessionCookieName() string {
	if m.SecureCookies() {
		return sessionCookieHost
	}
	return sessionCookiePlain
}

func (m *Manager) oauthCookieName() string {
	if m.SecureCookies() {
		return oauthCookieHost
	}
	return oauthCookiePlain
}

// RedirectURI returns the exact redirect_uri sent to Twitch OAuth endpoints.
func (m *Manager) RedirectURI() string {
	if m.cfg.RedirectURI != "" {
		return m.cfg.RedirectURI
	}
	if m.cfg.BaseURL == "" {
		return ""
	}
	return m.cfg.BaseURL + "/auth/twitch/callback"
}

// CallbackIsRoot reports whether the configured redirect URI points to the root path "/".
func (m *Manager) CallbackIsRoot() bool {
	raw := m.RedirectURI()
	if raw == "" {
		return false
	}
	u, err := url.Parse(raw)
	if err != nil {
		return false
	}
	return u.Path == "" || u.Path == "/"
}

func (m *Manager) setCookie(w http.ResponseWriter, name, value string, maxAge int) {
	http.SetCookie(w, &http.Cookie{
		Name:     name,
		Value:    value,
		Path:     "/",
		MaxAge:   maxAge,
		HttpOnly: true,
		Secure:   m.SecureCookies(),
		SameSite: http.SameSiteLaxMode,
	})
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeJSONError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}

func randomBase64URL(numBytes int) (string, error) {
	buf := make([]byte, numBytes)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(buf), nil
}

func pkceChallengeS256(verifier string) string {
	sum := sha256.Sum256([]byte(verifier))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

func hashTokenHex(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

func sanitizeReturnHash(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" || !strings.HasPrefix(s, "#") {
		return ""
	}
	if len(s) > 128 {
		s = s[:128]
	}
	for _, r := range s {
		if unicode.IsControl(r) || unicode.IsSpace(r) || r == '\\' {
			return ""
		}
	}
	return s
}

// HandleLogin starts the Twitch OAuth 2.0 Authorization Code + PKCE flow.
func (m *Manager) HandleLogin(w http.ResponseWriter, r *http.Request) {
	if !m.Enabled() {
		writeJSONError(w, http.StatusNotFound, "twitch auth not enabled")
		return
	}

	state, err := randomBase64URL(32)
	if err != nil {
		writeJSONError(w, http.StatusInternalServerError, "failed to initialize login")
		return
	}
	verifier, err := randomBase64URL(32)
	if err != nil {
		writeJSONError(w, http.StatusInternalServerError, "failed to initialize login")
		return
	}

	payload := oauthCookiePayload{
		State:      state,
		Verifier:   verifier,
		ReturnHash: sanitizeReturnHash(r.URL.Query().Get("hash")),
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		writeJSONError(w, http.StatusInternalServerError, "failed to encode OAuth state")
		return
	}
	m.setCookie(w, m.oauthCookieName(), base64.RawURLEncoding.EncodeToString(encoded), int(oauthStateTTL.Seconds()))

	authURL, err := url.Parse(m.cfg.AuthorizeURL)
	if err != nil {
		writeJSONError(w, http.StatusInternalServerError, "invalid authorize URL")
		return
	}
	q := authURL.Query()
	q.Set("client_id", m.cfg.ClientID)
	q.Set("redirect_uri", m.RedirectURI())
	q.Set("response_type", "code")
	q.Set("state", state)
	q.Set("code_challenge", pkceChallengeS256(verifier))
	q.Set("code_challenge_method", "S256")
	if m.cfg.Scopes != "" {
		q.Set("scope", m.cfg.Scopes)
	}
	authURL.RawQuery = q.Encode()

	w.Header().Set("Cache-Control", "no-store")
	http.Redirect(w, r, authURL.String(), http.StatusFound)
}

// HandleCallback validates the CSRF state, exchanges the code, fetches the Twitch user, and issues a session cookie.
func (m *Manager) HandleCallback(w http.ResponseWriter, r *http.Request) {
	if !m.Enabled() {
		writeJSONError(w, http.StatusNotFound, "twitch auth not enabled")
		return
	}

	// Always clear the single-use OAuth state cookie immediately.
	oauthCookie, cookieErr := r.Cookie(m.oauthCookieName())
	m.setCookie(w, m.oauthCookieName(), "", -1)

	q := r.URL.Query()
	if q.Get("error") != "" {
		w.Header().Set("Cache-Control", "no-store")
		http.Redirect(w, r, "/?auth_error=denied", http.StatusFound)
		return
	}

	if cookieErr != nil || oauthCookie.Value == "" {
		writeJSONError(w, http.StatusBadRequest, "invalid or expired OAuth state")
		return
	}
	rawPayload, err := base64.RawURLEncoding.DecodeString(oauthCookie.Value)
	if err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid or expired OAuth state")
		return
	}
	var payload oauthCookiePayload
	if err := json.Unmarshal(rawPayload, &payload); err != nil || payload.State == "" || payload.Verifier == "" {
		writeJSONError(w, http.StatusBadRequest, "invalid or expired OAuth state")
		return
	}

	gotState := q.Get("state")
	if len(gotState) != len(payload.State) || subtle.ConstantTimeCompare([]byte(gotState), []byte(payload.State)) != 1 {
		writeJSONError(w, http.StatusBadRequest, "invalid or expired OAuth state")
		return
	}

	code := strings.TrimSpace(q.Get("code"))
	if code == "" {
		writeJSONError(w, http.StatusBadRequest, "missing authorization code")
		return
	}

	tok, err := m.exchangeCode(r.Context(), code, payload.Verifier)
	if err != nil {
		log.Printf("twitch oauth token exchange failed: %v", err)
		writeJSONError(w, http.StatusBadGateway, "failed to exchange Twitch authorization code")
		return
	}

	user, err := m.fetchTwitchUser(r.Context(), tok.AccessToken)
	if err != nil {
		log.Printf("twitch helix user lookup failed: %v", err)
		writeJSONError(w, http.StatusBadGateway, "failed to fetch Twitch user profile")
		return
	}

	now := m.cfg.Now().Unix()
	if m.store != nil {
		if _, err := m.store.UpsertUser(r.Context(), store.UserRecord{
			TwitchID:    user.ID,
			Login:       user.Login,
			DisplayName: user.DisplayName,
			AvatarURL:   user.AvatarURL,
			CreatedAt:   now,
			UpdatedAt:   now,
		}); err != nil {
			writeJSONError(w, http.StatusInternalServerError, "failed to persist user")
			return
		}
	}

	sessionToken, err := randomBase64URL(32)
	if err != nil {
		writeJSONError(w, http.StatusInternalServerError, "failed to create session")
		return
	}
	expiresAt := now + int64(m.cfg.SessionTTL.Seconds())
	if m.store != nil {
		if err := m.store.CreateSession(r.Context(), store.SessionRecord{
			TokenHash: hashTokenHex(sessionToken),
			TwitchID:  user.ID,
			ExpiresAt: expiresAt,
			CreatedAt: now,
		}); err != nil {
			writeJSONError(w, http.StatusInternalServerError, "failed to persist session")
			return
		}
	}

	m.setCookie(w, m.SessionCookieName(), sessionToken, int(m.cfg.SessionTTL.Seconds()))
	target := "/" + sanitizeReturnHash(payload.ReturnHash)
	w.Header().Set("Cache-Control", "no-store")
	http.Redirect(w, r, target, http.StatusFound)
}

func (m *Manager) exchangeCode(ctx context.Context, code, verifier string) (tokenResponse, error) {
	form := url.Values{}
	form.Set("client_id", m.cfg.ClientID)
	if m.cfg.ClientSecret != "" {
		form.Set("client_secret", m.cfg.ClientSecret)
	}
	form.Set("code", code)
	form.Set("code_verifier", verifier)
	form.Set("grant_type", "authorization_code")
	form.Set("redirect_uri", m.RedirectURI())

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, m.cfg.TokenURL, strings.NewReader(form.Encode()))
	if err != nil {
		return tokenResponse{}, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Accept", "application/json")

	resp, err := m.cfg.HTTPClient.Do(req)
	if err != nil {
		return tokenResponse{}, err
	}
	defer func() { _ = resp.Body.Close() }()

	body, err := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
	if err != nil {
		return tokenResponse{}, err
	}
	if resp.StatusCode != http.StatusOK {
		return tokenResponse{}, errors.New("twitch token endpoint returned " + resp.Status)
	}

	var tok tokenResponse
	if err := json.Unmarshal(body, &tok); err != nil {
		return tokenResponse{}, err
	}
	if tok.AccessToken == "" {
		return tokenResponse{}, errors.New("empty access token from twitch")
	}
	return tok, nil
}

func (m *Manager) fetchTwitchUser(ctx context.Context, accessToken string) (User, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, m.cfg.UsersAPIURL, nil)
	if err != nil {
		return User{}, err
	}
	req.Header.Set("Authorization", "Bearer "+accessToken)
	req.Header.Set("Client-Id", m.cfg.ClientID)
	req.Header.Set("Accept", "application/json")

	resp, err := m.cfg.HTTPClient.Do(req)
	if err != nil {
		return User{}, err
	}
	defer func() { _ = resp.Body.Close() }()

	body, err := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
	if err != nil {
		return User{}, err
	}
	if resp.StatusCode != http.StatusOK {
		return User{}, errors.New("twitch users endpoint returned " + resp.Status)
	}

	var parsed helixUsersResponse
	if err := json.Unmarshal(body, &parsed); err != nil {
		return User{}, err
	}
	if len(parsed.Data) == 0 {
		return User{}, errors.New("no user returned by twitch")
	}
	d := parsed.Data[0]
	login := strings.TrimSpace(d.Login)
	if d.ID == "" || login == "" {
		return User{}, errors.New("incomplete user profile from twitch")
	}
	display := strings.TrimSpace(d.DisplayName)
	if display == "" {
		display = login
	}
	return User{
		ID:          d.ID,
		Login:       login,
		DisplayName: display,
		AvatarURL:   strings.TrimSpace(d.ProfileImageURL),
	}, nil
}

// HandleLogout revokes the current session cookie and clears client site data.
func (m *Manager) HandleLogout(w http.ResponseWriter, r *http.Request) {
	if !m.Enabled() {
		writeJSONError(w, http.StatusNotFound, "twitch auth not enabled")
		return
	}
	if site := r.Header.Get("Sec-Fetch-Site"); site != "" && site != "same-origin" && site != "none" {
		writeJSONError(w, http.StatusForbidden, "cross-site logout rejected")
		return
	}

	if c, err := r.Cookie(m.SessionCookieName()); err == nil && c.Value != "" && m.store != nil {
		if err := m.store.DeleteSession(r.Context(), hashTokenHex(c.Value)); err != nil {
			log.Printf("delete session error: %v", err)
		}
	}
	m.setCookie(w, m.SessionCookieName(), "", -1)
	w.Header().Set("Clear-Site-Data", `"cookies", "storage", "cache"`)
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// AuthenticateRequest resolves the active Twitch user from the request's session cookie.
func (m *Manager) AuthenticateRequest(r *http.Request) (*User, bool) {
	if !m.Enabled() || m.store == nil || r == nil {
		return nil, false
	}
	c, err := r.Cookie(m.SessionCookieName())
	if err != nil || c.Value == "" {
		return nil, false
	}
	rec, ok, err := m.store.GetSessionUser(r.Context(), hashTokenHex(c.Value), m.cfg.Now().Unix())
	if err != nil || !ok {
		return nil, false
	}
	return &User{
		ID:          rec.TwitchID,
		Login:       rec.Login,
		DisplayName: rec.DisplayName,
		AvatarURL:   rec.AvatarURL,
	}, true
}

// StartPruner removes expired sessions immediately and hourly until ctx is canceled.
func (m *Manager) StartPruner(ctx context.Context) {
	if !m.Enabled() || m.store == nil {
		return
	}
	prune := func() {
		pctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		if _, err := m.store.PruneExpiredSessions(pctx, m.cfg.Now().Unix()); err != nil && ctx.Err() == nil {
			log.Printf("prune expired sessions error: %v", err)
		}
	}
	prune()
	go func() {
		ticker := time.NewTicker(time.Hour)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				prune()
			}
		}
	}()
}
