package server

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"strconv"

	"github.com/mrpoundsign/pixelparty/internal/coord"
	"github.com/mrpoundsign/pixelparty/internal/hub"
	"github.com/mrpoundsign/pixelparty/internal/store"
	"github.com/mrpoundsign/pixelparty/internal/world"
)

type Server struct {
	world  *world.World
	hub    *hub.Hub
	store  *store.Store
	static fs.FS
	mux    *http.ServeMux
}

func New(w *world.World, h *hub.Hub, st *store.Store, staticFS fs.FS) http.Handler {
	s := &Server{
		world:  w,
		hub:    h,
		store:  st,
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
