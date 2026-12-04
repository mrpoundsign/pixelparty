package ratelimit

import (
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"
)

type fakeClock struct {
	mu  sync.Mutex
	now time.Time
}

func newFakeClock() *fakeClock {
	return &fakeClock{now: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)}
}

func (c *fakeClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *fakeClock) Advance(d time.Duration) {
	c.mu.Lock()
	c.now = c.now.Add(d)
	c.mu.Unlock()
}

func TestBucketBasicsRefillRefundAndDisabled(t *testing.T) {
	clk := newFakeClock()
	b := NewBucket(Limit{Burst: 5, Rate: 2}, clk.Now)

	if ok, retry := b.Allow(3); !ok || retry != 0 {
		t.Fatalf("initial Allow(3) = (%v, %v), want (true, 0)", ok, retry)
	}
	if ok, retry := b.Allow(2); !ok || retry != 0 {
		t.Fatalf("second Allow(2) = (%v, %v), want (true, 0)", ok, retry)
	}
	if ok, retry := b.Allow(1); ok || retry != 500*time.Millisecond {
		t.Fatalf("empty Allow(1) = (%v, %v), want (false, 500ms)", ok, retry)
	}

	// Oversized cost (> Burst) must be denied cleanly without consuming tokens.
	if ok, retry := b.Allow(10); ok || retry != 5*time.Second {
		t.Fatalf("oversized Allow(10) = (%v, %v), want (false, 5s)", ok, retry)
	}

	// Partial refill after 250ms = 0.5 tokens; still not enough for 1.
	clk.Advance(250 * time.Millisecond)
	if ok, retry := b.Allow(1); ok || retry != 250*time.Millisecond {
		t.Fatalf("partial Allow(1) = (%v, %v), want (false, 250ms)", ok, retry)
	}

	// Advance another 300ms -> 1.1 tokens total -> Allow(1) succeeds.
	clk.Advance(300 * time.Millisecond)
	if ok, _ := b.Allow(1); !ok {
		t.Fatalf("expected Allow(1) to succeed after refill")
	}

	// Refund restores capacity clamped at burst.
	b.Refund(100)
	if ok, _ := b.Allow(5); !ok {
		t.Fatalf("expected Allow(5) to succeed after full refund")
	}
	if ok, _ := b.Allow(1); ok {
		t.Fatalf("expected bucket to be clamped at Burst=5")
	}

	// Disabled bucket is always permissive.
	disabled := NewBucket(Limit{}, clk.Now)
	if ok, retry := disabled.Allow(1_000_000); !ok || retry != 0 {
		t.Fatalf("disabled bucket = (%v, %v), want (true, 0)", ok, retry)
	}

	if got := RetryAfterSeconds(0); got != "1" {
		t.Fatalf("RetryAfterSeconds(0) = %q, want 1", got)
	}
	if got := RetryAfterSeconds(1200 * time.Millisecond); got != "2" {
		t.Fatalf("RetryAfterSeconds(1.2s) = %q, want 2", got)
	}
}

func TestKeyedLimiterIsolationTTLEvictionAndConcurrency(t *testing.T) {
	clk := newFakeClock()
	lim := NewKeyedLimiter(Limit{Burst: 2, Rate: 1}, 5*time.Second, 3, clk.Now)

	// Per-key isolation
	if ok, _ := lim.Allow("1.1.1.1"); !ok {
		t.Fatal("ip1 #1 failed")
	}
	if ok, _ := lim.Allow("1.1.1.1"); !ok {
		t.Fatal("ip1 #2 failed")
	}
	if ok, _ := lim.Allow("1.1.1.1"); ok {
		t.Fatal("ip1 #3 should be rate limited")
	}
	if ok, _ := lim.Allow("2.2.2.2"); !ok {
		t.Fatal("ip2 should have independent bucket")
	}

	// Bounded capacity evicts oldest when maxEntries=3 is reached.
	clk.Advance(100 * time.Millisecond)
	_, _ = lim.Allow("3.3.3.3")
	if lim.Len() != 3 {
		t.Fatalf("Len = %d, want 3", lim.Len())
	}
	clk.Advance(100 * time.Millisecond)
	_, _ = lim.Allow("4.4.4.4")
	if lim.Len() > 3 {
		t.Fatalf("Len exceeded maxEntries=3: got %d", lim.Len())
	}

	// Idle TTL sweep drops stale keys on next access after sweepInterval.
	clk.Advance(6 * time.Second)
	if ok, _ := lim.Allow("5.5.5.5"); !ok {
		t.Fatal("new key after idle TTL failed")
	}
	if lim.Len() != 1 {
		t.Fatalf("expected idle entries swept, Len = %d, want 1", lim.Len())
	}

	// Concurrent access under -race
	concLim := NewKeyedLimiter(Limit{Burst: 50, Rate: 50}, time.Minute, 100, nil)
	var wg sync.WaitGroup
	for g := 0; g < 8; g++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			key := "10.0.0.1"
			if id%2 == 0 {
				key = "10.0.0.2"
			}
			for i := 0; i < 25; i++ {
				concLim.Allow(key)
			}
		}(g)
	}
	wg.Wait()
}

func TestConnTrackerLimitsAndIdempotentRelease(t *testing.T) {
	tr := NewConnTracker(2, 3)

	rel1, _, _, ok := tr.Acquire("1.1.1.1")
	if !ok {
		t.Fatal("acquire 1 failed")
	}
	rel2, _, _, ok := tr.Acquire("1.1.1.1")
	if !ok {
		t.Fatal("acquire 2 failed")
	}
	if _, _, code, ok := tr.Acquire("1.1.1.1"); ok || code != http.StatusTooManyRequests {
		t.Fatalf("3rd per-IP acquire = (%v, %d), want (false, 429)", ok, code)
	}

	rel3, _, _, ok := tr.Acquire("2.2.2.2")
	if !ok {
		t.Fatal("acquire from second IP failed")
	}
	if _, _, code, ok := tr.Acquire("3.3.3.3"); ok || code != http.StatusServiceUnavailable {
		t.Fatalf("4th total acquire = (%v, %d), want (false, 503)", ok, code)
	}

	// Idempotent double release must only decrement once.
	rel1()
	rel1()
	if tr.Total() != 2 || tr.CountFor("1.1.1.1") != 1 {
		t.Fatalf("unexpected counts after double release: total=%d ip1=%d", tr.Total(), tr.CountFor("1.1.1.1"))
	}

	rel2()
	rel3()
	if tr.Total() != 0 || tr.CountFor("1.1.1.1") != 0 || tr.CountFor("2.2.2.2") != 0 {
		t.Fatalf("expected all counts 0 after release: total=%d", tr.Total())
	}
}

func TestClientIPExtraction(t *testing.T) {
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.RemoteAddr = "198.51.100.7:54321"
	req.Header.Set("X-Forwarded-For", "203.0.113.1, 10.0.0.2")
	req.Header.Set("X-Real-IP", "203.0.113.9")

	if got := ClientIP(req, false); got != "198.51.100.7" {
		t.Fatalf("ClientIP(trustProxy=false) = %q, want 198.51.100.7", got)
	}
	if got := ClientIP(req, true); got != "203.0.113.9" {
		t.Fatalf("ClientIP(trustProxy=true, X-Real-IP) = %q, want 203.0.113.9", got)
	}

	req.Header.Del("X-Real-IP")
	if got := ClientIP(req, true); got != "10.0.0.2" {
		t.Fatalf("ClientIP(trustProxy=true, rightmost XFF) = %q, want 10.0.0.2", got)
	}

	// Malformed proxy headers fall back safely to RemoteAddr (including IPv4-mapped IPv6).
	req.Header.Set("X-Forwarded-For", "not-an-ip, garbage")
	req.RemoteAddr = "[::ffff:192.0.2.44]:8080"
	if got := ClientIP(req, true); got != "192.0.2.44" {
		t.Fatalf("ClientIP(malformed XFF fallback) = %q, want 192.0.2.44", got)
	}

	req.RemoteAddr = "[2001:db8::1]:443"
	if got := ClientIP(req, false); got != "2001:db8::1" {
		t.Fatalf("ClientIP(IPv6) = %q, want 2001:db8::1", got)
	}
}
