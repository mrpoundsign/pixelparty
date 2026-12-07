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
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/mrpoundsign/pixelparty/internal/auth"
	"github.com/mrpoundsign/pixelparty/internal/claims"
	"github.com/mrpoundsign/pixelparty/internal/coord"
	"github.com/mrpoundsign/pixelparty/internal/hub"
	"github.com/mrpoundsign/pixelparty/internal/ratelimit"
	"github.com/mrpoundsign/pixelparty/internal/server"
	"github.com/mrpoundsign/pixelparty/internal/store"
	"github.com/mrpoundsign/pixelparty/internal/world"
	"github.com/mrpoundsign/pixelparty/web"
)

func envOrDefault(key, def string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return def
}

func envInt64OrDefault(key string, def int64) int64 {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		if n, err := strconv.ParseInt(v, 10, 64); err == nil {
			return n
		}
	}
	return def
}

func envBoolOrDefault(key string, def bool) bool {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		if b, err := strconv.ParseBool(v); err == nil {
			return b
		}
	}
	return def
}

func localhostURLFromAddr(listenAddr string) string {
	host := listenAddr
	switch {
	case strings.HasPrefix(host, ":"):
		host = "localhost" + host
	case strings.HasPrefix(host, "[::]:"):
		host = "localhost:" + strings.TrimPrefix(host, "[::]:")
	case strings.HasPrefix(host, "0.0.0.0:"):
		host = "localhost:" + strings.TrimPrefix(host, "0.0.0.0:")
	case strings.HasPrefix(host, "127.0.0.1:"):
		host = "localhost:" + strings.TrimPrefix(host, "127.0.0.1:")
	}
	return "http://" + host
}

func main() {
	addr := flag.String("addr", ":8080", "HTTP listen address")
	dbPath := flag.String("db", "pixelparty.db", "SQLite database file path")
	webDir := flag.String("web-dir", "", "Optional local directory overriding embedded web/static assets")
	maxChunks := flag.Int("max-chunks", 2048, "Maximum chunks cached in memory")
	rateLimit := flag.Bool("rate-limit", true, "Enable HTTP and WebSocket rate limiting")
	trustProxy := flag.Bool("trust-proxy", false, "Trust X-Real-IP / X-Forwarded-For headers from a reverse proxy for client IP rate limiting")
	maxConns := flag.Int("max-conns", 2000, "Maximum total concurrent WebSocket connections (0 = unlimited)")
	maxConnsPerIP := flag.Int("max-conns-per-ip", 20, "Maximum concurrent WebSocket connections per client IP (0 = unlimited)")

	twitchClientID := flag.String("twitch-client-id", envOrDefault("TWITCH_CLIENT_ID", ""), "Twitch OAuth client ID (enables Twitch auth when set)")
	twitchClientSecret := flag.String("twitch-client-secret", envOrDefault("TWITCH_CLIENT_SECRET", ""), "Twitch OAuth client secret (optional for public PKCE clients)")
	baseURL := flag.String("base-url", envOrDefault("PIXELPARTY_BASE_URL", ""), "Public base URL (e.g. https://pixelparty.mrpoundsign.com)")
	twitchRedirectURI := flag.String("twitch-redirect-uri", envOrDefault("TWITCH_REDIRECT_URI", ""), "Explicit Twitch OAuth redirect URI (defaults to <base-url>/auth/twitch/callback)")
	starterSize := flag.Int64("starter-size", envInt64OrDefault("PIXELPARTY_STARTER_SIZE", 1024), "Unauthenticated guest starter area size when Twitch auth is active (0 = disabled)")
	starterTag := flag.String("starter-tag", envOrDefault("PIXELPARTY_STARTER_TAG", "welcome"), "Hashtag bookmark to center the starter area on (empty = origin 0,0)")
	allowGuestDraw := flag.Bool("allow-guest-draw", envBoolOrDefault("PIXELPARTY_ALLOW_GUEST_DRAW", true), "Allow unauthenticated guests to draw and chat inside the starter area when Twitch auth is active")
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

	effectiveBaseURL := strings.TrimSpace(*baseURL)
	if strings.TrimSpace(*twitchClientID) != "" && effectiveBaseURL == "" {
		effectiveBaseURL = localhostURLFromAddr(*addr)
	}
	authMgr := auth.New(st, auth.Config{
		ClientID:     *twitchClientID,
		ClientSecret: *twitchClientSecret,
		BaseURL:      effectiveBaseURL,
		RedirectURI:  *twitchRedirectURI,
	})
	if authMgr.Enabled() {
		authMgr.StartPruner(ctx)
	}

	rlCfg := ratelimit.DefaultConfig()
	rlCfg.Disabled = !*rateLimit
	rlCfg.TrustProxy = *trustProxy
	rlCfg.MaxConnsTotal = *maxConns
	rlCfg.MaxConnsPerIP = *maxConnsPerIP

	hubOpts := []hub.Option{
		hub.WithRateLimits(rlCfg),
		hub.WithAuth(authMgr),
		hub.WithAllowGuestDraw(*allowGuestDraw),
	}
	srvOpts := []server.Option{
		server.WithRateLimits(rlCfg),
		server.WithAuth(authMgr),
		server.WithAllowGuestDraw(*allowGuestDraw),
	}
	starterBounds, starterCX, starterCY, starterNormTag, hasStarter := coord.StarterBoundsForTag(*starterTag, *starterSize)
	if authMgr.Enabled() && hasStarter {
		cm.SetNoClaimBounds(starterBounds)
		hubOpts = append(hubOpts, hub.WithStarterBounds(starterBounds))
		srvOpts = append(srvOpts, server.WithStarterBounds(starterBounds), server.WithStarterMeta(starterNormTag, starterCX, starterCY))
	}

	w := world.New(st, *maxChunks, 3*time.Second)
	h := hub.New(w, st, hubOpts...)
	h.SetClaims(cm)

	var staticFS fs.FS = web.StaticFS()
	if *webDir != "" {
		staticFS = os.DirFS(*webDir)
	}

	httpSrv := &http.Server{
		Addr:              *addr,
		Handler:           server.New(w, h, st, cm, staticFS, srvOpts...),
		ReadHeaderTimeout: 10 * time.Second,
	}

	ln, err := net.Listen("tcp", *addr)
	if err != nil {
		log.Fatalf("listen %q: %v", *addr, err)
	}

	printBanner(ln.Addr().String(), *dbPath, authMgr, starterBounds, starterNormTag, hasStarter, *allowGuestDraw)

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

func printBanner(listenAddr, dbPath string, authMgr *auth.Manager, sb coord.Bounds, starterTag string, hasStarter, allowGuestDraw bool) {
	display := listenAddr
	if strings.HasPrefix(display, "[::]:") {
		display = "localhost:" + strings.TrimPrefix(display, "[::]:")
	} else if strings.HasPrefix(display, "0.0.0.0:") {
		display = "localhost:" + strings.TrimPrefix(display, "0.0.0.0:")
	} else if strings.HasPrefix(display, "127.0.0.1:") {
		display = "localhost:" + strings.TrimPrefix(display, "127.0.0.1:")
	}
	fmt.Printf("PixelParty listening on http://%s (db: %s)\n", display, dbPath)
	if authMgr != nil && authMgr.Enabled() {
		starterDesc := "disabled"
		if hasStarter {
			locLabel := "(0,0)"
			if starterTag != "" {
				locLabel = "#" + starterTag
			}
			starterDesc = fmt.Sprintf("%s [%d..%d]x[%d..%d]", locLabel, sb.MinX, sb.MaxX, sb.MinY, sb.MaxY)
		}
		fmt.Printf("Twitch OAuth enabled (redirect: %s, starter: %s, guest-draw: %v)\n", authMgr.RedirectURI(), starterDesc, allowGuestDraw)
	} else {
		fmt.Println("Auth mode: zero-auth prototyping (set TWITCH_CLIENT_ID to enable Twitch OAuth)")
	}
}
