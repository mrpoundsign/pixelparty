package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io/fs"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/mrpoundsign/pixelparty/internal/claims"
	"github.com/mrpoundsign/pixelparty/internal/hub"
	"github.com/mrpoundsign/pixelparty/internal/ratelimit"
	"github.com/mrpoundsign/pixelparty/internal/server"
	"github.com/mrpoundsign/pixelparty/internal/store"
	"github.com/mrpoundsign/pixelparty/internal/world"
	"github.com/mrpoundsign/pixelparty/web"
)

func main() {
	addr := flag.String("addr", ":8080", "HTTP listen address")
	dbPath := flag.String("db", "pixelparty.db", "SQLite database file path")
	webDir := flag.String("web-dir", "", "Optional local directory overriding embedded web/static assets")
	maxChunks := flag.Int("max-chunks", 2048, "Maximum chunks cached in memory")
	rateLimit := flag.Bool("rate-limit", true, "Enable HTTP and WebSocket rate limiting")
	trustProxy := flag.Bool("trust-proxy", false, "Trust X-Real-IP / X-Forwarded-For headers from a reverse proxy for client IP rate limiting")
	maxConns := flag.Int("max-conns", 2000, "Maximum total concurrent WebSocket connections (0 = unlimited)")
	maxConnsPerIP := flag.Int("max-conns-per-ip", 20, "Maximum concurrent WebSocket connections per client IP (0 = unlimited)")
	flag.Parse()

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	st, err := store.Open(ctx, *dbPath)
	if err != nil {
		log.Fatalf("open database %q: %v", *dbPath, err)
	}
	defer func() {
		if err := st.Close(); err != nil {
			log.Printf("close database error: %v", err)
		}
	}()

	cm, err := claims.New(ctx, st)
	if err != nil {
		log.Fatalf("load claims: %v", err)
	}

	rlCfg := ratelimit.DefaultConfig()
	rlCfg.Disabled = !*rateLimit
	rlCfg.TrustProxy = *trustProxy
	rlCfg.MaxConnsTotal = *maxConns
	rlCfg.MaxConnsPerIP = *maxConnsPerIP

	w := world.New(st, *maxChunks, 3*time.Second)
	h := hub.New(w, st, hub.WithRateLimits(rlCfg))
	h.SetClaims(cm)

	var staticFS fs.FS = web.StaticFS()
	if *webDir != "" {
		staticFS = os.DirFS(*webDir)
	}

	httpSrv := &http.Server{
		Addr:              *addr,
		Handler:           server.New(w, h, st, cm, staticFS, server.WithRateLimits(rlCfg)),
		ReadHeaderTimeout: 10 * time.Second,
	}

	ln, err := net.Listen("tcp", *addr)
	if err != nil {
		log.Fatalf("listen %q: %v", *addr, err)
	}

	printBanner(ln.Addr().String(), *dbPath)

	errCh := make(chan error, 1)
	go func() {
		if err := httpSrv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errCh <- err
		}
		close(errCh)
	}()

	select {
	case <-ctx.Done():
		log.Println("shutting down PixelParty...")
	case err := <-errCh:
		if err != nil {
			log.Fatalf("http server error: %v", err)
		}
	}

	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	if err := httpSrv.Shutdown(shutdownCtx); err != nil {
		log.Printf("http shutdown error: %v", err)
	}
	h.Shutdown()
	if err := w.Close(shutdownCtx); err != nil {
		log.Printf("world flush error: %v", err)
	}
}

func printBanner(listenAddr, dbPath string) {
	display := listenAddr
	if strings.HasPrefix(display, "[::]:") {
		display = "localhost:" + strings.TrimPrefix(display, "[::]:")
	} else if strings.HasPrefix(display, "0.0.0.0:") {
		display = "localhost:" + strings.TrimPrefix(display, "0.0.0.0:")
	} else if strings.HasPrefix(display, "127.0.0.1:") {
		display = "localhost:" + strings.TrimPrefix(display, "127.0.0.1:")
	}
	fmt.Printf("PixelParty listening on http://%s (db: %s)\n", display, dbPath)
}
