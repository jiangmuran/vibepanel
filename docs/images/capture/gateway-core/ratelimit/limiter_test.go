package ratelimit

import (
	"fmt"
	"sync"
	"testing"
	"time"
)

type fakeClock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *fakeClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.t
}

func (c *fakeClock) Advance(d time.Duration) {
	c.mu.Lock()
	c.t = c.t.Add(d)
	c.mu.Unlock()
}

func TestLimiterEvictsIdleBuckets(t *testing.T) {
	clk := &fakeClock{t: time.Unix(1000, 0)}
	l := newLimiter(1, 1, time.Minute, clk.Now)

	l.Allow("a")
	l.Allow("b")
	if n := l.Len(); n != 2 {
		t.Fatalf("Len = %d, want 2", n)
	}

	clk.Advance(30 * time.Second)
	l.Allow("a") // keeps a fresh
	clk.Advance(31 * time.Second)
	l.Sweep() // b idle 61s, a idle 31s
	if _, ok := l.buckets["b"]; ok {
		t.Error("b not evicted")
	}
	if _, ok := l.buckets["a"]; !ok {
		t.Error("a evicted while active")
	}

	// Exactly TTL idle is kept; beyond it, Allow's lazy sweep evicts.
	clk.Advance(29 * time.Second) // a idle 60s
	l.Sweep()
	if l.Len() != 1 {
		t.Fatal("a evicted at exactly TTL")
	}
	clk.Advance(2 * time.Minute)
	l.Allow("c")
	if _, ok := l.buckets["a"]; ok || l.Len() != 1 {
		t.Errorf("lazy sweep in Allow did not evict a; len=%d", l.Len())
	}
}

func TestLimiterBucketUsesClock(t *testing.T) {
	clk := &fakeClock{t: time.Unix(1000, 0)}
	l := newLimiter(1, 1, time.Hour, clk.Now)
	if !l.Allow("a") {
		t.Fatal("first request denied")
	}
	if l.Allow("a") {
		t.Fatal("second request allowed with empty bucket")
	}
	clk.Advance(time.Second)
	if !l.Allow("a") {
		t.Fatal("not refilled after 1s on fake clock")
	}
	if !l.Allow("b") {
		t.Fatal("clients share a bucket")
	}
}

func TestLimiterConcurrent(t *testing.T) {
	clk := &fakeClock{t: time.Unix(1000, 0)}
	l := newLimiter(100, 10, time.Millisecond, clk.Now)
	var wg sync.WaitGroup
	for i := range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := range 500 {
				l.Allow(fmt.Sprint(i, "-", j%20))
				clk.Advance(time.Microsecond * 50)
				if j%50 == 0 {
					l.Sweep()
				}
			}
		}()
	}
	wg.Wait()
}
