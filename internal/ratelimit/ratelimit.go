package ratelimit

import (
	"math"
	"net"
	"net/http"
	"net/netip"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Limit defines a token-bucket capacity (Burst) and sustained refill rate (Rate tokens/sec).
// A zero or non-positive Burst or Rate disables enforcement for that limit.
type Limit struct {
	Burst float64
	Rate  float64
}

// Enabled reports whether the limit enforces a positive burst and refill rate.
func (l Limit) Enabled() bool {
	return l.Burst > 0 && l.Rate > 0
}

// Config configures HTTP and WebSocket rate limiting across PixelParty.
type Config struct {
	Disabled      bool
	TrustProxy    bool
	IdleTTL       time.Duration
	MaxTrackedIPs int

	// HTTP limits
	HTTPExport           Limit
	MaxConcurrentExports int
	HTTPWrite            Limit
	HTTPRead             Limit
	HTTPStatic           Limit

	// WebSocket upgrade & concurrency limits
	WSUpgrade     Limit
	MaxConnsTotal int
	MaxConnsPerIP int

	// WebSocket message limits
	ClientDrawFrames  Limit
	ClientDrawPixels  Limit
	IPDrawPixels      Limit
	ClientChat        Limit
	IPChat            Limit
	ClientViewport    Limit
	ClientHello       Limit
	ClientErrorNotice Limit
}

// DefaultConfig returns sensible production defaults tuned for PixelParty's
// 60Hz drawing strokes, 512x512 clipboard stamps, regional chat, and PNG exports.
func DefaultConfig() Config {
	return Config{
		Disabled:      false,
		TrustProxy:    false,
		IdleTTL:       10 * time.Minute,
		MaxTrackedIPs: 10000,

		HTTPExport:           Limit{Burst: 5, Rate: 0.5},
		MaxConcurrentExports: 4,
		HTTPWrite:            Limit{Burst: 20, Rate: 1},
		HTTPRead:             Limit{Burst: 60, Rate: 30},
		HTTPStatic:           Limit{Burst: 120, Rate: 60},

		WSUpgrade:     Limit{Burst: 20, Rate: 2},
		MaxConnsTotal: 2000,
		MaxConnsPerIP: 20,

		ClientDrawFrames:  Limit{Burst: 100, Rate: 60},
		ClientDrawPixels:  Limit{Burst: 500_000, Rate: 60_000},
		IPDrawPixels:      Limit{Burst: 1_000_000, Rate: 150_000},
		ClientChat:        Limit{Burst: 5, Rate: 0.5},
		IPChat:            Limit{Burst: 10, Rate: 1},
		ClientViewport:    Limit{Burst: 30, Rate: 20},
		ClientHello:       Limit{Burst: 5, Rate: 0.5},
		ClientErrorNotice: Limit{Burst: 5, Rate: 1},
	}
}

// DisabledConfig returns a Config with all rate and connection limits disabled.
func DisabledConfig() Config {
	cfg := DefaultConfig()
	cfg.Disabled = true
	return cfg
}

// Bucket is a single-goroutine token bucket rate limiter.
type Bucket struct {
	tokens float64
	max    float64
	rate   float64
	last   time.Time
	now    func() time.Time
}

// NewBucket constructs a Bucket initialized at full Burst capacity.
// If nowFn is nil, time.Now is used.
func NewBucket(limit Limit, nowFn func() time.Time) Bucket {
	if nowFn == nil {
		nowFn = time.Now
	}
	return Bucket{
		tokens: limit.Burst,
		max:    limit.Burst,
		rate:   limit.Rate,
		last:   nowFn(),
		now:    nowFn,
	}
}

// Enabled reports whether this bucket enforces a positive limit.
func (b *Bucket) Enabled() bool {
	return b.max > 0 && b.rate > 0
}

// Allow attempts to consume cost tokens at the current time.
// When denied, the returned duration estimates how long until cost tokens are available.
func (b *Bucket) Allow(cost float64) (bool, time.Duration) {
	nowFn := b.now
	if nowFn == nil {
		nowFn = time.Now
	}
	return b.AllowAt(nowFn(), cost)
}

// AllowAt attempts to consume cost tokens at the given timestamp.
func (b *Bucket) AllowAt(now time.Time, cost float64) (bool, time.Duration) {
	if !b.Enabled() || cost <= 0 {
		return true, 0
	}
	elapsed := now.Sub(b.last).Seconds()
	if elapsed > 0 {
		b.tokens = min(b.max, b.tokens+elapsed*b.rate)
		b.last = now
	}
	if cost > b.max {
		retry := time.Duration(math.Ceil((cost / b.rate) * float64(time.Second)))
		if retry < time.Millisecond {
			retry = time.Millisecond
		}
		return false, retry
	}
	if b.tokens < cost {
		deficit := cost - b.tokens
		retry := time.Duration(math.Ceil((deficit / b.rate) * float64(time.Second)))
		if retry < time.Millisecond {
			retry = time.Millisecond
		}
		return false, retry
	}
	b.tokens -= cost
	return true, 0
}

// Refund returns cost tokens back to the bucket, clamped to max capacity.
func (b *Bucket) Refund(cost float64) {
	if !b.Enabled() || cost <= 0 {
		return
	}
	b.tokens = min(b.max, b.tokens+cost)
}

type keyedEntry struct {
	bucket   Bucket
	lastSeen time.Time
}

// KeyedLimiter maintains thread-safe per-key token buckets with lazy idle TTL
// sweeping and bounded map capacity.
type KeyedLimiter struct {
	mu            sync.Mutex
	limit         Limit
	idleTTL       time.Duration
	sweepInterval time.Duration
	maxEntries    int
	now           func() time.Time
	lastSweep     time.Time
	entries       map[string]*keyedEntry
}

// NewKeyedLimiter creates a per-key limiter with lazy eviction and bounded memory.
func NewKeyedLimiter(limit Limit, idleTTL time.Duration, maxEntries int, nowFn func() time.Time) *KeyedLimiter {
	if idleTTL <= 0 {
		idleTTL = 10 * time.Minute
	}
	if maxEntries <= 0 {
		maxEntries = 10000
	}
	if nowFn == nil {
		nowFn = time.Now
	}
	sweepInterval := min(idleTTL/2, time.Minute)
	if sweepInterval < time.Second {
		sweepInterval = time.Second
	}
	return &KeyedLimiter{
		limit:         limit,
		idleTTL:       idleTTL,
		sweepInterval: sweepInterval,
		maxEntries:    maxEntries,
		now:           nowFn,
		lastSweep:     nowFn(),
		entries:       make(map[string]*keyedEntry),
	}
}

// Allow consumes 1 token for key.
func (l *KeyedLimiter) Allow(key string) (bool, time.Duration) {
	return l.AllowCost(key, 1)
}

// AllowCost consumes cost tokens for key.
func (l *KeyedLimiter) AllowCost(key string, cost float64) (bool, time.Duration) {
	if l == nil || !l.limit.Enabled() || cost <= 0 {
		return true, 0
	}
	l.mu.Lock()
	defer l.mu.Unlock()

	now := l.now()
	if now.Sub(l.lastSweep) >= l.sweepInterval {
		l.sweepIdleLocked(now)
	}

	e, ok := l.entries[key]
	if !ok {
		if len(l.entries) >= l.maxEntries {
			l.sweepIdleLocked(now)
			if len(l.entries) >= l.maxEntries {
				l.evictOldestLocked(max(1, l.maxEntries/10))
			}
		}
		e = &keyedEntry{
			bucket:   NewBucket(l.limit, l.now),
			lastSeen: now,
		}
		l.entries[key] = e
	} else {
		e.lastSeen = now
	}

	return e.bucket.AllowAt(now, cost)
}

// Len returns the number of currently tracked keys.
func (l *KeyedLimiter) Len() int {
	if l == nil {
		return 0
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	return len(l.entries)
}

func (l *KeyedLimiter) sweepIdleLocked(now time.Time) {
	for k, e := range l.entries {
		if now.Sub(e.lastSeen) > l.idleTTL {
			delete(l.entries, k)
		}
	}
	l.lastSweep = now
}

func (l *KeyedLimiter) evictOldestLocked(count int) {
	if count <= 0 || len(l.entries) == 0 {
		return
	}
	type candidate struct {
		key      string
		lastSeen time.Time
	}
	items := make([]candidate, 0, len(l.entries))
	for k, e := range l.entries {
		items = append(items, candidate{key: k, lastSeen: e.lastSeen})
	}
	sort.Slice(items, func(i, j int) bool {
		return items[i].lastSeen.Before(items[j].lastSeen)
	})
	if count > len(items) {
		count = len(items)
	}
	for i := 0; i < count; i++ {
		delete(l.entries, items[i].key)
	}
}

// ConnTracker tracks active concurrent WebSocket connections globally and per IP.
type ConnTracker struct {
	mu       sync.Mutex
	maxPerIP int
	maxTotal int
	total    int
	perIP    map[string]int
}

// NewConnTracker creates a concurrent connection tracker.
// Non-positive limits disable the corresponding check.
func NewConnTracker(maxPerIP, maxTotal int) *ConnTracker {
	return &ConnTracker{
		maxPerIP: maxPerIP,
		maxTotal: maxTotal,
		perIP:    make(map[string]int),
	}
}

// Acquire reserves a connection slot for ip and returns an idempotent release function.
func (t *ConnTracker) Acquire(ip string) (release func(), reason string, statusCode int, ok bool) {
	if t == nil {
		return func() {}, "", 0, true
	}
	t.mu.Lock()
	if t.maxTotal > 0 && t.total >= t.maxTotal {
		t.mu.Unlock()
		return nil, "server connection limit reached", http.StatusServiceUnavailable, false
	}
	if t.maxPerIP > 0 && t.perIP[ip] >= t.maxPerIP {
		t.mu.Unlock()
		return nil, "too many connections from this IP", http.StatusTooManyRequests, false
	}
	t.total++
	t.perIP[ip]++
	t.mu.Unlock()

	var once sync.Once
	release = func() {
		once.Do(func() {
			t.mu.Lock()
			if t.total > 0 {
				t.total--
			}
			if cur := t.perIP[ip]; cur <= 1 {
				delete(t.perIP, ip)
			} else {
				t.perIP[ip] = cur - 1
			}
			t.mu.Unlock()
		})
	}
	return release, "", 0, true
}

// Total returns the current number of active tracked connections.
func (t *ConnTracker) Total() int {
	if t == nil {
		return 0
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.total
}

// CountFor returns the current number of active tracked connections for ip.
func (t *ConnTracker) CountFor(ip string) int {
	if t == nil {
		return 0
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.perIP[ip]
}

func parseNormalizedIP(raw string) (string, bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", false
	}
	addr, err := netip.ParseAddr(s)
	if err != nil {
		return "", false
	}
	return addr.Unmap().String(), true
}

// ClientIP extracts a normalized client IP string for rate-limiting.
// Proxy headers (X-Real-IP and rightmost X-Forwarded-For) are only consulted when trustProxy is true.
func ClientIP(r *http.Request, trustProxy bool) string {
	if r == nil {
		return "unknown"
	}
	if trustProxy {
		if ip, ok := parseNormalizedIP(r.Header.Get("X-Real-IP")); ok {
			return ip
		}
		if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
			parts := strings.Split(xff, ",")
			for i := len(parts) - 1; i >= 0; i-- {
				if ip, ok := parseNormalizedIP(parts[i]); ok {
					return ip
				}
			}
		}
	}
	host := strings.TrimSpace(r.RemoteAddr)
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	if ip, ok := parseNormalizedIP(host); ok {
		return ip
	}
	if host != "" {
		return host
	}
	return "unknown"
}

// RetryAfterSeconds formats d as an HTTP Retry-After integer seconds value (>= 1).
func RetryAfterSeconds(d time.Duration) string {
	secs := int(math.Ceil(d.Seconds()))
	if secs < 1 {
		secs = 1
	}
	return strconv.Itoa(secs)
}
