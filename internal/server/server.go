package server

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"mime"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/mrpoundsign/pixelparty/internal/auth"
	"github.com/mrpoundsign/pixelparty/internal/claims"
	"github.com/mrpoundsign/pixelparty/internal/coord"
	"github.com/mrpoundsign/pixelparty/internal/hub"
	"github.com/mrpoundsign/pixelparty/internal/ratelimit"
	"github.com/mrpoundsign/pixelparty/internal/store"
	"github.com/mrpoundsign/pixelparty/internal/world"
)

// Option configures Server behavior.
type Option func(*Server)

func init() {
	_ = mime.AddExtensionType(".cur", "image/x-icon")
}

// WithRateLimits overrides the default HTTP rate limiting configuration.
func WithRateLimits(cfg ratelimit.Config) Option {
	return func(s *Server) {
		s.rlCfg = cfg
	}
}

// WithAuth enables Twitch OAuth session endpoints and server-verified identity on Server.
func WithAuth(am *auth.Manager) Option {
	return func(s *Server) {
		s.auth = am
	}
}

// WithStarterBounds configures the starter bounds reported by /api/me when auth is enabled.
func WithStarterBounds(b coord.Bounds) Option {
	return func(s *Server) {
		s.hasStarterBounds = true
		s.starterBounds = b
	}
}

// WithStarterMeta configures the starter area bookmark tag and center coordinates reported by /api/me.
func WithStarterMeta(tag string, centerX, centerY int64) Option {
	return func(s *Server) {
		s.hasStarterMeta = true
		s.starterTag = tag
		s.starterCenterX = centerX
		s.starterCenterY = centerY
	}
}

// WithAllowGuestDraw configures whether unauthenticated guests can draw and chat when auth is enabled.
func WithAllowGuestDraw(allow bool) Option {
	return func(s *Server) {
		s.allowGuestDraw = allow
	}
}

type Server struct {
	world  *world.World
	hub    *hub.Hub
	store  *store.Store
	claims *claims.Manager
	auth      *auth.Manager
	static    fs.FS
	indexHTML []byte
	mux       *http.ServeMux

	hasStarterBounds bool
	starterBounds    coord.Bounds
	hasStarterMeta   bool
	starterTag       string
	starterCenterX   int64
	starterCenterY   int64
	allowGuestDraw   bool

	rlCfg         ratelimit.Config
	exportLimiter *ratelimit.KeyedLimiter
	writeLimiter  *ratelimit.KeyedLimiter
	readLimiter   *ratelimit.KeyedLimiter
	staticLimiter *ratelimit.KeyedLimiter
	exportSem     chan struct{}
}

func New(w *world.World, h *hub.Hub, st *store.Store, cm *claims.Manager, staticFS fs.FS, opts ...Option) http.Handler {
	s := &Server{
		world:          w,
		hub:            h,
		store:          st,
		claims:         cm,
		static:         staticFS,
		mux:            http.NewServeMux(),
		allowGuestDraw: true,
		rlCfg:          ratelimit.DefaultConfig(),
	}
	for _, opt := range opts {
		if opt != nil {
			opt(s)
		}
	}
	if !s.rlCfg.Disabled {
		s.exportLimiter = ratelimit.NewKeyedLimiter(s.rlCfg.HTTPExport, s.rlCfg.IdleTTL, s.rlCfg.MaxTrackedIPs, nil)
		s.writeLimiter = ratelimit.NewKeyedLimiter(s.rlCfg.HTTPWrite, s.rlCfg.IdleTTL, s.rlCfg.MaxTrackedIPs, nil)
		s.readLimiter = ratelimit.NewKeyedLimiter(s.rlCfg.HTTPRead, s.rlCfg.IdleTTL, s.rlCfg.MaxTrackedIPs, nil)
		s.staticLimiter = ratelimit.NewKeyedLimiter(s.rlCfg.HTTPStatic, s.rlCfg.IdleTTL, s.rlCfg.MaxTrackedIPs, nil)
		if s.rlCfg.MaxConcurrentExports > 0 {
			s.exportSem = make(chan struct{}, s.rlCfg.MaxConcurrentExports)
		}
	}
	s.indexHTML = buildVersionedIndex(staticFS)
	s.routes()
	return withSecurityHeaders(s.mux)
}

func buildVersionedIndex(staticFS fs.FS) []byte {
	if staticFS == nil {
		return nil
	}
	raw, err := fs.ReadFile(staticFS, "index.html")
	if err != nil {
		return nil
	}
	shortHash := func(name string) string {
		data, err := fs.ReadFile(staticFS, name)
		if err != nil {
			return ""
		}
		sum := sha256.Sum256(data)
		return hex.EncodeToString(sum[:4])
	}
	html := string(raw)
	if h := shortHash("favicon.svg"); h != "" {
		html = strings.ReplaceAll(html, `href="/favicon.svg"`, `href="/favicon.svg?v=`+h+`"`)
	}
	if h := shortHash("styles.css"); h != "" {
		html = strings.ReplaceAll(html, `href="/styles.css"`, `href="/styles.css?v=`+h+`"`)
	}
	if h := shortHash("app.js"); h != "" {
		html = strings.ReplaceAll(html, `src="/app.js"`, `src="/app.js?v=`+h+`"`)
	}
	return []byte(html)
}

func (s *Server) checkLimit(w http.ResponseWriter, r *http.Request, lim *ratelimit.KeyedLimiter) bool {
	if s.rlCfg.Disabled || lim == nil {
		return true
	}
	ip := ratelimit.ClientIP(r, s.rlCfg.TrustProxy)
	if ok, retry := lim.Allow(ip); !ok {
		w.Header().Set("Retry-After", ratelimit.RetryAfterSeconds(retry))
		writeJSONError(w, http.StatusTooManyRequests, "rate limit exceeded; please retry shortly")
		return false
	}
	return true
}

func (s *Server) limit(lim *ratelimit.KeyedLimiter, next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !s.checkLimit(w, r, lim) {
			return
		}
		next(w, r)
	}
}

func (s *Server) authEnabled() bool {
	return s != nil && s.auth != nil && s.auth.Enabled()
}

func (s *Server) routes() {
	s.mux.HandleFunc("GET /ws", s.hub.HandleWS)
	s.mux.HandleFunc("GET /api/me", s.limit(s.readLimiter, s.handleMe))
	s.mux.HandleFunc("GET /auth/twitch/login", s.limit(s.writeLimiter, s.handleTwitchLogin))
	s.mux.HandleFunc("GET /auth/twitch/callback", s.limit(s.writeLimiter, s.handleTwitchCallback))
	s.mux.HandleFunc("POST /auth/logout", s.limit(s.writeLimiter, s.handleLogout))
	s.mux.HandleFunc("GET /api/chunk", s.limit(s.readLimiter, s.handleChunk))
	s.mux.HandleFunc("GET /api/export", s.limit(s.exportLimiter, s.handleExport))
	s.mux.HandleFunc("GET /api/bookmark", s.handleBookmark)
	s.mux.HandleFunc("GET /api/bookmarks", s.limit(s.readLimiter, s.handleBookmarks))
	s.mux.HandleFunc("GET /api/claims", s.limit(s.readLimiter, s.handleClaimsGet))
	s.mux.HandleFunc("GET /api/claims/search", s.limit(s.readLimiter, s.handleClaimsSearch))
	s.mux.HandleFunc("POST /api/claims", s.limit(s.writeLimiter, s.handleClaimsCreate))
	s.mux.HandleFunc("PATCH /api/claims/{id}", s.limit(s.writeLimiter, s.handleClaimsUpdate))
	s.mux.HandleFunc("DELETE /api/claims/{id}", s.limit(s.writeLimiter, s.handleClaimsDelete))
	s.mux.HandleFunc("PUT /api/claims/{id}/members", s.limit(s.writeLimiter, s.handleClaimMemberSet))
	s.mux.HandleFunc("DELETE /api/claims/{id}/members/{username}", s.limit(s.writeLimiter, s.handleClaimMemberDelete))
	s.mux.HandleFunc("GET /api/health", s.handleHealth)
	s.mux.HandleFunc("GET /overlay", s.limit(s.staticLimiter, s.handleOverlayPage))
	s.mux.HandleFunc("GET /overlay/{rest...}", s.limit(s.staticLimiter, s.handleOverlayPage))

	var fileSrv http.Handler
	if s.static != nil {
		fileSrv = http.FileServerFS(s.static)
	}
	s.mux.Handle("GET /", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if s.authEnabled() && s.auth.CallbackIsRoot() && r.URL.Path == "/" {
			q := r.URL.Query()
			if (q.Has("code") && q.Has("state")) || q.Has("error") {
				s.limit(s.writeLimiter, s.handleTwitchCallback)(w, r)
				return
			}
		}
		if fileSrv == nil {
			http.NotFound(w, r)
			return
		}
		s.limit(s.staticLimiter, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Cache-Control", "no-cache")
			if (r.URL.Path == "/" || r.URL.Path == "/index.html") && len(s.indexHTML) > 0 {
				w.Header().Set("Content-Type", "text/html; charset=utf-8")
				w.Header().Set("Content-Length", strconv.Itoa(len(s.indexHTML)))
				w.WriteHeader(http.StatusOK)
				if r.Method != http.MethodHead {
					_, _ = w.Write(s.indexHTML)
				}
				return
			}
			fileSrv.ServeHTTP(w, r)
		})(w, r)
	}))
}

func withSecurityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Do not alter WebSocket upgrade response headers unnecessarily, though harmless.
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Cross-Origin-Opener-Policy", "same-origin-allow-popups")
		if r.URL.Path == "/overlay" || strings.HasPrefix(r.URL.Path, "/overlay/") {
			w.Header().Set("Content-Security-Policy", "default-src 'self'; img-src 'self' blob: data: https://static-cdn.jtvnw.net; connect-src 'self' ws: wss:; style-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'")
		} else {
			w.Header().Set("Content-Security-Policy", "default-src 'self'; img-src 'self' blob: data: https://static-cdn.jtvnw.net; connect-src 'self' ws: wss:; style-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
			w.Header().Set("X-Frame-Options", "DENY")
		}
		next.ServeHTTP(w, r)
	})
}

type starterBoundsDTO struct {
	MinX    string `json:"minX"`
	MinY    string `json:"minY"`
	MaxX    string `json:"maxX"`
	MaxY    string `json:"maxY"`
	CenterX string `json:"centerX"`
	CenterY string `json:"centerY"`
	Tag     string `json:"tag,omitempty"`
}

type meResponseDTO struct {
	AuthEnabled    bool              `json:"authEnabled"`
	Authenticated  bool              `json:"authenticated"`
	AllowGuestDraw bool              `json:"allowGuestDraw"`
	User           *auth.User        `json:"user"`
	StarterBounds  *starterBoundsDTO `json:"starterBounds"`
}

func (s *Server) handleMe(w http.ResponseWriter, r *http.Request) {
	if !s.authEnabled() {
		writeJSON(w, http.StatusOK, meResponseDTO{
			AuthEnabled:    false,
			Authenticated:  false,
			AllowGuestDraw: true,
			User:           nil,
			StarterBounds:  nil,
		})
		return
	}
	user, ok := s.auth.AuthenticateRequest(r)
	var sb *starterBoundsDTO
	if s.hasStarterBounds {
		cx := s.starterBounds.MinX + s.starterBounds.Width()/2
		cy := s.starterBounds.MinY + s.starterBounds.Height()/2
		if s.hasStarterMeta {
			cx = s.starterCenterX
			cy = s.starterCenterY
		}
		sb = &starterBoundsDTO{
			MinX:    strconv.FormatInt(s.starterBounds.MinX, 10),
			MinY:    strconv.FormatInt(s.starterBounds.MinY, 10),
			MaxX:    strconv.FormatInt(s.starterBounds.MaxX, 10),
			MaxY:    strconv.FormatInt(s.starterBounds.MaxY, 10),
			CenterX: strconv.FormatInt(cx, 10),
			CenterY: strconv.FormatInt(cy, 10),
			Tag:     s.starterTag,
		}
	}
	writeJSON(w, http.StatusOK, meResponseDTO{
		AuthEnabled:    true,
		Authenticated:  ok,
		AllowGuestDraw: s.allowGuestDraw,
		User:           user,
		StarterBounds:  sb,
	})
}

func (s *Server) handleTwitchLogin(w http.ResponseWriter, r *http.Request) {
	if !s.authEnabled() {
		writeJSONError(w, http.StatusNotFound, "twitch auth not enabled")
		return
	}
	s.auth.HandleLogin(w, r)
}

func (s *Server) handleTwitchCallback(w http.ResponseWriter, r *http.Request) {
	if !s.authEnabled() {
		writeJSONError(w, http.StatusNotFound, "twitch auth not enabled")
		return
	}
	s.auth.HandleCallback(w, r)
}

func (s *Server) handleLogout(w http.ResponseWriter, r *http.Request) {
	if !s.authEnabled() {
		writeJSONError(w, http.StatusNotFound, "twitch auth not enabled")
		return
	}
	s.auth.HandleLogout(w, r)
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

func (s *Server) handleChunk(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	cx, errX := strconv.ParseInt(q.Get("cx"), 10, 64)
	cy, errY := strconv.ParseInt(q.Get("cy"), 10, 64)
	if errX != nil || errY != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid cx or cy parameter")
		return
	}

	ck := coord.ChunkKey{CX: cx, CY: cy}
	snap, ok, err := s.world.GetChunkPNG(r.Context(), ck)
	if err != nil {
		writeJSONError(w, http.StatusInternalServerError, "failed to load chunk")
		return
	}

	w.Header().Set("Content-Type", "image/png")
	w.Header().Set("Cache-Control", "no-store")
	if !ok {
		w.Header().Set("X-Chunk-Version", "0")
		_, _ = w.Write(s.world.GetBlankChunkPNG())
		return
	}
	s.world.MarkVisited(time.Now(), ck)
	w.Header().Set("X-Chunk-Version", strconv.FormatUint(snap.Version, 10))
	_, _ = w.Write(snap.PNG)
}

func sanitizeFilenamePart(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	lastUnderscore := false
	for _, r := range strings.ToLower(strings.TrimSpace(s)) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
			lastUnderscore = false
			continue
		}
		if !lastUnderscore {
			b.WriteByte('_')
			lastUnderscore = true
		}
	}
	out := strings.Trim(b.String(), "_")
	if out == "" {
		return "claim"
	}
	return out
}

func (s *Server) handleExport(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	var (
		x        int64
		y        int64
		width    int
		height   int
		filename string
	)
	if q.Has("claim") {
		if s.claims == nil {
			writeJSONError(w, http.StatusNotFound, "claims unavailable")
			return
		}
		claimParam := strings.TrimSpace(q.Get("claim"))
		var targetUser string
		if claimParam == "" || strings.EqualFold(claimParam, "mine") {
			if s.authEnabled() {
				user, ok := s.resolveCaller(r)
				if !ok {
					writeJSONError(w, http.StatusUnauthorized, "authentication required")
					return
				}
				targetUser = user
			} else {
				targetUser = callerUsername(r)
				if _, key := claims.NormalizeUser(targetUser); key == "" {
					writeJSONError(w, http.StatusBadRequest, "username required for personal claim export")
					return
				}
			}
		} else {
			targetUser = claimParam
		}
		owned, _ := s.claims.ForUser(targetUser)
		if owned == nil {
			writeJSONError(w, http.StatusNotFound, "claim not found")
			return
		}
		if owned.MaxX < owned.MinX || owned.MaxY < owned.MinY {
			writeJSONError(w, http.StatusBadRequest, "invalid claim bounds")
			return
		}
		w64 := uint64(owned.MaxX-owned.MinX) + 1
		h64 := uint64(owned.MaxY-owned.MinY) + 1
		if w64 < 1 || w64 > coord.MaxExportW || h64 < 1 || h64 > coord.MaxExportH {
			writeJSONError(w, http.StatusBadRequest, fmt.Sprintf("export dimensions must be 1x1 to %dx%d", coord.MaxExportW, coord.MaxExportH))
			return
		}
		x = owned.MinX
		y = owned.MinY
		width = int(w64)
		height = int(h64)
		filename = fmt.Sprintf("pixelparty_claim_%s.png", sanitizeFilenamePart(owned.OwnerKey))
	} else {
		var errX, errY, errW, errH error
		x, errX = strconv.ParseInt(q.Get("x"), 10, 64)
		y, errY = strconv.ParseInt(q.Get("y"), 10, 64)
		width, errW = strconv.Atoi(q.Get("w"))
		height, errH = strconv.Atoi(q.Get("h"))
		if errX != nil || errY != nil || errW != nil || errH != nil {
			writeJSONError(w, http.StatusBadRequest, "invalid export query parameters")
			return
		}
		if width < 1 || width > coord.MaxExportW || height < 1 || height > coord.MaxExportH {
			writeJSONError(w, http.StatusBadRequest, fmt.Sprintf("export dimensions must be 1x1 to %dx%d", coord.MaxExportW, coord.MaxExportH))
			return
		}
		filename = fmt.Sprintf("pixelparty_%d_%d_%dx%d.png", x, y, width, height)
	}

	if s.exportSem != nil {
		select {
		case s.exportSem <- struct{}{}:
			defer func() { <-s.exportSem }()
		default:
			w.Header().Set("Retry-After", "2")
			writeJSONError(w, http.StatusTooManyRequests, "too many concurrent exports; please retry shortly")
			return
		}
	}

	pngBytes, err := s.world.ExportPNG(r.Context(), x, y, width, height)
	if err != nil {
		if errors.Is(err, world.ErrInvalidExportBounds) {
			writeJSONError(w, http.StatusBadRequest, err.Error())
			return
		}
		writeJSONError(w, http.StatusInternalServerError, "failed to export region")
		return
	}

	disp := "attachment"
	if q.Get("inline") == "1" {
		disp = "inline"
	}
	w.Header().Set("Content-Type", "image/png")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`%s; filename="%s"`, disp, filename))
	_, _ = w.Write(pngBytes)
}

func (s *Server) handleBookmark(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	if q.Get("visit") == "1" {
		if !s.checkLimit(w, r, s.writeLimiter) {
			return
		}
	} else {
		if !s.checkLimit(w, r, s.readLimiter) {
			return
		}
	}
	tag, x, y, ok := coord.HashBookmark(q.Get("tag"))
	if !ok {
		writeJSONError(w, http.StatusBadRequest, "invalid bookmark tag")
		return
	}
	if q.Get("visit") == "1" && s.store != nil {
		if err := s.store.RecordBookmarkVisit(r.Context(), tag, x, y); err != nil {
			writeJSONError(w, http.StatusInternalServerError, "failed to record bookmark")
			return
		}
	}
	writeJSON(w, http.StatusOK, map[string]string{
		"tag": tag,
		"x":   strconv.FormatInt(x, 10),
		"y":   strconv.FormatInt(y, 10),
	})
}

type bookmarkDTO struct {
	Tag         string `json:"tag"`
	X           string `json:"x"`
	Y           string `json:"y"`
	Visits      int64  `json:"visits"`
	LastVisited int64  `json:"lastVisited"`
}

func (s *Server) handleBookmarks(w http.ResponseWriter, r *http.Request) {
	if s.store == nil {
		writeJSON(w, http.StatusOK, []bookmarkDTO{})
		return
	}
	list, err := s.store.ListBookmarks(r.Context(), 20)
	if err != nil {
		writeJSONError(w, http.StatusInternalServerError, "failed to list bookmarks")
		return
	}
	out := make([]bookmarkDTO, 0, len(list))
	for _, b := range list {
		out = append(out, bookmarkDTO{
			Tag:         b.Tag,
			X:           strconv.FormatInt(b.X, 10),
			Y:           strconv.FormatInt(b.Y, 10),
			Visits:      b.Visits,
			LastVisited: b.LastVisited,
		})
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) handleHealth(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"status":       "ok",
		"online":       s.hub.OnlineCount(),
		"cachedChunks": s.world.CachedChunkCount(),
	})
}

func (s *Server) handleOverlayPage(w http.ResponseWriter, r *http.Request) {
	if s.static == nil {
		http.NotFound(w, r)
		return
	}
	data, err := fs.ReadFile(s.static, "overlay.html")
	if err != nil {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(data)
}

type claimMemberDTO struct {
	Username string `json:"username"`
	Role     string `json:"role"`
}

type claimDTO struct {
	ID         int64            `json:"id"`
	Owner      string           `json:"owner"`
	OwnerKey   string           `json:"ownerKey"`
	MinX       string           `json:"minX"`
	MinY       string           `json:"minY"`
	MaxX       string           `json:"maxX"`
	MaxY       string           `json:"maxY"`
	Width      int64            `json:"width"`
	Height     int64            `json:"height"`
	PublicEdit bool             `json:"publicEdit"`
	CreatedAt  int64            `json:"createdAt"`
	Members    []claimMemberDTO `json:"members"`
}

func toClaimDTO(c *claims.Claim) *claimDTO {
	if c == nil {
		return nil
	}
	members := make([]claimMemberDTO, len(c.Members))
	for i, m := range c.Members {
		members[i] = claimMemberDTO{
			Username: m.Username,
			Role:     m.Role,
		}
	}
	return &claimDTO{
		ID:         c.ID,
		Owner:      c.OwnerName,
		OwnerKey:   c.OwnerKey,
		MinX:       strconv.FormatInt(c.MinX, 10),
		MinY:       strconv.FormatInt(c.MinY, 10),
		MaxX:       strconv.FormatInt(c.MaxX, 10),
		MaxY:       strconv.FormatInt(c.MaxY, 10),
		Width:      int64(uint64(c.MaxX-c.MinX) + 1),
		Height:     int64(uint64(c.MaxY-c.MinY) + 1),
		PublicEdit: c.PublicEdit,
		CreatedAt:  c.CreatedAt,
		Members:    members,
	}
}

func toClaimDTOList(list []*claims.Claim) []claimDTO {
	out := make([]claimDTO, 0, len(list))
	for _, c := range list {
		out = append(out, *toClaimDTO(c))
	}
	return out
}

func callerUsername(r *http.Request) string {
	if u := strings.TrimSpace(r.Header.Get("X-PixelParty-User")); u != "" {
		return u
	}
	return strings.TrimSpace(r.URL.Query().Get("user"))
}

func (s *Server) checkSameOriginFetch(w http.ResponseWriter, r *http.Request) bool {
	w.Header().Add("Vary", "Sec-Fetch-Site")
	if site := r.Header.Get("Sec-Fetch-Site"); site != "" && site != "same-origin" && site != "none" {
		writeJSONError(w, http.StatusForbidden, "cross-site request rejected")
		return false
	}
	return true
}

func (s *Server) resolveCaller(r *http.Request) (string, bool) {
	if s.authEnabled() {
		u, ok := s.auth.AuthenticateRequest(r)
		if !ok || u == nil {
			return "", false
		}
		return u.Handle(), true
	}
	u := callerUsername(r)
	if _, key := claims.NormalizeUser(u); key == "" {
		return "", false
	}
	return u, true
}

func writeClaimError(w http.ResponseWriter, err error) {
	var overlapErr *store.OverlapError
	switch {
	case errors.Is(err, claims.ErrClaimTooLarge),
		errors.Is(err, claims.ErrInvalidBounds),
		errors.Is(err, claims.ErrInvalidUsername),
		errors.Is(err, claims.ErrInvalidRole),
		errors.Is(err, claims.ErrInvalidMember):
		writeJSONError(w, http.StatusBadRequest, err.Error())
	case errors.Is(err, claims.ErrForbidden):
		writeJSONError(w, http.StatusForbidden, err.Error())
	case errors.Is(err, store.ErrClaimNotFound),
		errors.Is(err, claims.ErrMemberNotFound):
		writeJSONError(w, http.StatusNotFound, err.Error())
	case errors.Is(err, store.ErrAlreadyHasClaim),
		errors.As(err, &overlapErr),
		errors.Is(err, claims.ErrTooManyMembers),
		errors.Is(err, claims.ErrProtectedArea):
		writeJSONError(w, http.StatusConflict, err.Error())
	default:
		writeJSONError(w, http.StatusInternalServerError, "claim operation failed")
	}
}

func (s *Server) handleClaimsGet(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	if s.claims == nil {
		switch {
		case q.Has("owner"):
			writeJSON(w, http.StatusOK, map[string]any{"claim": nil})
		case q.Get("mine") == "1":
			writeJSON(w, http.StatusOK, map[string]any{
				"owned":         nil,
				"collaborating": []claimDTO{},
			})
		default:
			writeJSON(w, http.StatusOK, []claimDTO{})
		}
		return
	}
	if q.Get("mine") == "1" {
		var user string
		if s.authEnabled() {
			var ok bool
			user, ok = s.resolveCaller(r)
			if !ok {
				writeJSONError(w, http.StatusUnauthorized, "authentication required")
				return
			}
		} else {
			user = callerUsername(r)
		}
		owned, collab := s.claims.ForUser(user)
		writeJSON(w, http.StatusOK, map[string]any{
			"owned":         toClaimDTO(owned),
			"collaborating": toClaimDTOList(collab),
		})
		return
	}
	if q.Has("owner") {
		owner := strings.TrimSpace(q.Get("owner"))
		if owner == "" {
			writeJSON(w, http.StatusOK, map[string]any{"claim": nil})
			return
		}
		owned, _ := s.claims.ForUser(owner)
		writeJSON(w, http.StatusOK, map[string]any{"claim": toClaimDTO(owned)})
		return
	}

	if q.Has("minX") && q.Has("minY") && q.Has("maxX") && q.Has("maxY") {
		minX, err1 := strconv.ParseInt(q.Get("minX"), 10, 64)
		minY, err2 := strconv.ParseInt(q.Get("minY"), 10, 64)
		maxX, err3 := strconv.ParseInt(q.Get("maxX"), 10, 64)
		maxY, err4 := strconv.ParseInt(q.Get("maxY"), 10, 64)
		if err1 != nil || err2 != nil || err3 != nil || err4 != nil {
			writeJSONError(w, http.StatusBadRequest, "invalid claim query bounds")
			return
		}
		writeJSON(w, http.StatusOK, toClaimDTOList(s.claims.QueryRect(minX, minY, maxX, maxY)))
		return
	}

	writeJSON(w, http.StatusOK, toClaimDTOList(s.claims.SearchByOwner("", 50)))
}

func (s *Server) handleClaimsSearch(w http.ResponseWriter, r *http.Request) {
	if s.claims == nil {
		writeJSON(w, http.StatusOK, []claimDTO{})
		return
	}
	q := r.URL.Query()
	limit := 10
	if rawLim := q.Get("limit"); rawLim != "" {
		if v, err := strconv.Atoi(rawLim); err == nil && v > 0 {
			limit = v
		}
	}
	writeJSON(w, http.StatusOK, toClaimDTOList(s.claims.SearchByOwner(q.Get("q"), limit)))
}

func (s *Server) handleClaimsCreate(w http.ResponseWriter, r *http.Request) {
	if s.claims == nil {
		writeJSONError(w, http.StatusServiceUnavailable, "claims unavailable")
		return
	}
	var user string
	if s.authEnabled() {
		if !s.checkSameOriginFetch(w, r) {
			return
		}
		var ok bool
		user, ok = s.resolveCaller(r)
		if !ok {
			writeJSONError(w, http.StatusUnauthorized, "authentication required")
			return
		}
	} else {
		user = callerUsername(r)
		if _, key := claims.NormalizeUser(user); key == "" {
			writeJSONError(w, http.StatusBadRequest, "username header required")
			return
		}
	}

	r.Body = http.MaxBytesReader(w, r.Body, 8192)
	var req struct {
		MinX    string `json:"minX"`
		MinY    string `json:"minY"`
		MaxX    string `json:"maxX"`
		MaxY    string `json:"maxY"`
		Replace bool   `json:"replace"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid JSON payload")
		return
	}
	minX, err1 := strconv.ParseInt(strings.TrimSpace(req.MinX), 10, 64)
	minY, err2 := strconv.ParseInt(strings.TrimSpace(req.MinY), 10, 64)
	maxX, err3 := strconv.ParseInt(strings.TrimSpace(req.MaxX), 10, 64)
	maxY, err4 := strconv.ParseInt(strings.TrimSpace(req.MaxY), 10, 64)
	if err1 != nil || err2 != nil || err3 != nil || err4 != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid 64-bit claim coordinates")
		return
	}

	var cl *claims.Claim
	var err error
	if req.Replace {
		cl, err = s.claims.Replace(r.Context(), user, minX, minY, maxX, maxY)
	} else {
		cl, err = s.claims.Create(r.Context(), user, minX, minY, maxX, maxY)
	}
	if err != nil {
		writeClaimError(w, err)
		return
	}
	if s.hub != nil {
		s.hub.BroadcastClaimsChanged()
	}
	writeJSON(w, http.StatusCreated, toClaimDTO(cl))
}

func (s *Server) handleClaimsUpdate(w http.ResponseWriter, r *http.Request) {
	if s.claims == nil {
		writeJSONError(w, http.StatusServiceUnavailable, "claims unavailable")
		return
	}
	var caller string
	if s.authEnabled() {
		if !s.checkSameOriginFetch(w, r) {
			return
		}
		var ok bool
		caller, ok = s.resolveCaller(r)
		if !ok {
			writeJSONError(w, http.StatusUnauthorized, "authentication required")
			return
		}
	} else {
		caller = callerUsername(r)
	}
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id <= 0 {
		writeJSONError(w, http.StatusBadRequest, "invalid claim id")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 4096)
	var req struct {
		PublicEdit *bool `json:"publicEdit"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.PublicEdit == nil {
		writeJSONError(w, http.StatusBadRequest, "invalid JSON payload")
		return
	}
	cl, err := s.claims.SetPublicEdit(r.Context(), id, caller, *req.PublicEdit)
	if err != nil {
		writeClaimError(w, err)
		return
	}
	if s.hub != nil {
		s.hub.BroadcastClaimsChanged()
	}
	writeJSON(w, http.StatusOK, toClaimDTO(cl))
}

func (s *Server) handleClaimsDelete(w http.ResponseWriter, r *http.Request) {
	if s.claims == nil {
		writeJSONError(w, http.StatusServiceUnavailable, "claims unavailable")
		return
	}
	var caller string
	if s.authEnabled() {
		if !s.checkSameOriginFetch(w, r) {
			return
		}
		var ok bool
		caller, ok = s.resolveCaller(r)
		if !ok {
			writeJSONError(w, http.StatusUnauthorized, "authentication required")
			return
		}
	} else {
		caller = callerUsername(r)
	}
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id <= 0 {
		writeJSONError(w, http.StatusBadRequest, "invalid claim id")
		return
	}
	if err := s.claims.Delete(r.Context(), id, caller); err != nil {
		writeClaimError(w, err)
		return
	}
	if s.hub != nil {
		s.hub.BroadcastClaimsChanged()
	}
	writeJSON(w, http.StatusOK, map[string]bool{"deleted": true})
}

func (s *Server) handleClaimMemberSet(w http.ResponseWriter, r *http.Request) {
	if s.claims == nil {
		writeJSONError(w, http.StatusServiceUnavailable, "claims unavailable")
		return
	}
	var caller string
	if s.authEnabled() {
		if !s.checkSameOriginFetch(w, r) {
			return
		}
		var ok bool
		caller, ok = s.resolveCaller(r)
		if !ok {
			writeJSONError(w, http.StatusUnauthorized, "authentication required")
			return
		}
	} else {
		caller = callerUsername(r)
	}
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id <= 0 {
		writeJSONError(w, http.StatusBadRequest, "invalid claim id")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 4096)
	var req struct {
		Username string `json:"username"`
		Role     string `json:"role"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid JSON payload")
		return
	}
	cl, err := s.claims.SetMember(r.Context(), id, caller, req.Username, req.Role)
	if err != nil {
		writeClaimError(w, err)
		return
	}
	if s.hub != nil {
		s.hub.BroadcastClaimsChanged()
	}
	writeJSON(w, http.StatusOK, toClaimDTO(cl))
}

func (s *Server) handleClaimMemberDelete(w http.ResponseWriter, r *http.Request) {
	if s.claims == nil {
		writeJSONError(w, http.StatusServiceUnavailable, "claims unavailable")
		return
	}
	var caller string
	if s.authEnabled() {
		if !s.checkSameOriginFetch(w, r) {
			return
		}
		var ok bool
		caller, ok = s.resolveCaller(r)
		if !ok {
			writeJSONError(w, http.StatusUnauthorized, "authentication required")
			return
		}
	} else {
		caller = callerUsername(r)
	}
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id <= 0 {
		writeJSONError(w, http.StatusBadRequest, "invalid claim id")
		return
	}
	target := r.PathValue("username")
	cl, err := s.claims.RemoveMember(r.Context(), id, caller, target)
	if err != nil {
		writeClaimError(w, err)
		return
	}
	if s.hub != nil {
		s.hub.BroadcastClaimsChanged()
	}
	writeJSON(w, http.StatusOK, toClaimDTO(cl))
}
