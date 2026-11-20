package server

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"strconv"
	"strings"

	"github.com/mrpoundsign/pixelparty/internal/claims"
	"github.com/mrpoundsign/pixelparty/internal/coord"
	"github.com/mrpoundsign/pixelparty/internal/hub"
	"github.com/mrpoundsign/pixelparty/internal/store"
	"github.com/mrpoundsign/pixelparty/internal/world"
)

type Server struct {
	world  *world.World
	hub    *hub.Hub
	store  *store.Store
	claims *claims.Manager
	static fs.FS
	mux    *http.ServeMux
}

func New(w *world.World, h *hub.Hub, st *store.Store, cm *claims.Manager, staticFS fs.FS) http.Handler {
	s := &Server{
		world:  w,
		hub:    h,
		store:  st,
		claims: cm,
		static: staticFS,
		mux:    http.NewServeMux(),
	}
	s.routes()
	return withSecurityHeaders(s.mux)
}

func (s *Server) routes() {
	s.mux.HandleFunc("GET /ws", s.hub.HandleWS)
	s.mux.HandleFunc("GET /api/chunk", s.handleChunk)
	s.mux.HandleFunc("GET /api/export", s.handleExport)
	s.mux.HandleFunc("GET /api/bookmark", s.handleBookmark)
	s.mux.HandleFunc("GET /api/bookmarks", s.handleBookmarks)
	s.mux.HandleFunc("GET /api/claims", s.handleClaimsGet)
	s.mux.HandleFunc("GET /api/claims/search", s.handleClaimsSearch)
	s.mux.HandleFunc("POST /api/claims", s.handleClaimsCreate)
	s.mux.HandleFunc("DELETE /api/claims/{id}", s.handleClaimsDelete)
	s.mux.HandleFunc("PUT /api/claims/{id}/members", s.handleClaimMemberSet)
	s.mux.HandleFunc("DELETE /api/claims/{id}/members/{username}", s.handleClaimMemberDelete)
	s.mux.HandleFunc("GET /api/health", s.handleHealth)
	s.mux.HandleFunc("GET /overlay", s.handleOverlayPage)
	s.mux.HandleFunc("GET /overlay/{rest...}", s.handleOverlayPage)
	if s.static != nil {
		fileSrv := http.FileServerFS(s.static)
		s.mux.Handle("GET /", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Cache-Control", "no-cache")
			fileSrv.ServeHTTP(w, r)
		}))
	}
}

func withSecurityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Do not alter WebSocket upgrade response headers unnecessarily, though harmless.
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Content-Security-Policy", "default-src 'self'; img-src 'self' blob: data:; connect-src 'self' ws: wss:; style-src 'self'; script-src 'self'")
		next.ServeHTTP(w, r)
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

func (s *Server) handleChunk(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	cx, errX := strconv.ParseInt(q.Get("cx"), 10, 64)
	cy, errY := strconv.ParseInt(q.Get("cy"), 10, 64)
	if errX != nil || errY != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid cx or cy parameter")
		return
	}

	snap, ok, err := s.world.GetChunkPNG(r.Context(), coord.ChunkKey{CX: cx, CY: cy})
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
	w.Header().Set("X-Chunk-Version", strconv.FormatUint(snap.Version, 10))
	_, _ = w.Write(snap.PNG)
}

func (s *Server) handleExport(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	x, errX := strconv.ParseInt(q.Get("x"), 10, 64)
	y, errY := strconv.ParseInt(q.Get("y"), 10, 64)
	width, errW := strconv.Atoi(q.Get("w"))
	height, errH := strconv.Atoi(q.Get("h"))
	if errX != nil || errY != nil || errW != nil || errH != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid export query parameters")
		return
	}
	if width < 1 || width > coord.MaxExportW || height < 1 || height > coord.MaxExportH {
		writeJSONError(w, http.StatusBadRequest, fmt.Sprintf("export dimensions must be 1x1 to %dx%d", coord.MaxExportW, coord.MaxExportH))
		return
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
	filename := fmt.Sprintf("pixelparty_%d_%d_%dx%d.png", x, y, width, height)
	w.Header().Set("Content-Type", "image/png")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`%s; filename="%s"`, disp, filename))
	_, _ = w.Write(pngBytes)
}

func (s *Server) handleBookmark(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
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
	ID        int64            `json:"id"`
	Owner     string           `json:"owner"`
	OwnerKey  string           `json:"ownerKey"`
	MinX      string           `json:"minX"`
	MinY      string           `json:"minY"`
	MaxX      string           `json:"maxX"`
	MaxY      string           `json:"maxY"`
	Width     int64            `json:"width"`
	Height    int64            `json:"height"`
	CreatedAt int64            `json:"createdAt"`
	Members   []claimMemberDTO `json:"members"`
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
		ID:        c.ID,
		Owner:     c.OwnerName,
		OwnerKey:  c.OwnerKey,
		MinX:      strconv.FormatInt(c.MinX, 10),
		MinY:      strconv.FormatInt(c.MinY, 10),
		MaxX:      strconv.FormatInt(c.MaxX, 10),
		MaxY:      strconv.FormatInt(c.MaxY, 10),
		Width:     int64(uint64(c.MaxX-c.MinX) + 1),
		Height:    int64(uint64(c.MaxY-c.MinY) + 1),
		CreatedAt: c.CreatedAt,
		Members:   members,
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
		errors.Is(err, claims.ErrTooManyMembers):
		writeJSONError(w, http.StatusConflict, err.Error())
	default:
		writeJSONError(w, http.StatusInternalServerError, "claim operation failed")
	}
}

func (s *Server) handleClaimsGet(w http.ResponseWriter, r *http.Request) {
	if s.claims == nil {
		writeJSON(w, http.StatusOK, []claimDTO{})
		return
	}
	q := r.URL.Query()
	if q.Get("mine") == "1" {
		user := callerUsername(r)
		owned, collab := s.claims.ForUser(user)
		writeJSON(w, http.StatusOK, map[string]any{
			"owned":         toClaimDTO(owned),
			"collaborating": toClaimDTOList(collab),
		})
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
	user := callerUsername(r)
	if _, key := claims.NormalizeUser(user); key == "" {
		writeJSONError(w, http.StatusBadRequest, "username header required")
		return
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

func (s *Server) handleClaimsDelete(w http.ResponseWriter, r *http.Request) {
	if s.claims == nil {
		writeJSONError(w, http.StatusServiceUnavailable, "claims unavailable")
		return
	}
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id <= 0 {
		writeJSONError(w, http.StatusBadRequest, "invalid claim id")
		return
	}
	if err := s.claims.Delete(r.Context(), id, callerUsername(r)); err != nil {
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
	cl, err := s.claims.SetMember(r.Context(), id, callerUsername(r), req.Username, req.Role)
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
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id <= 0 {
		writeJSONError(w, http.StatusBadRequest, "invalid claim id")
		return
	}
	target := r.PathValue("username")
	cl, err := s.claims.RemoveMember(r.Context(), id, callerUsername(r), target)
	if err != nil {
		writeClaimError(w, err)
		return
	}
	if s.hub != nil {
		s.hub.BroadcastClaimsChanged()
	}
	writeJSON(w, http.StatusOK, toClaimDTO(cl))
}
