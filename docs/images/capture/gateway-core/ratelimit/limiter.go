package ratelimit

import (
	"sync"
	"time"
)

// Limiter holds one Bucket per client key and evicts buckets that have been
// idle longer than TTL. Eviction is lazy: Allow sweeps at most once per TTL,
// so no background goroutine is needed. An evicted client starts again with a
// full bucket, so pick TTL >= Burst/Rate to avoid granting extra tokens.
type Limiter struct {
	mu        sync.Mutex
	rate      float64
	burst     float64
	ttl       time.Duration
	now       func() time.Time
	buckets   map[string]*entry
	lastSweep time.Time
}

type entry struct {
	b        *Bucket
	lastSeen time.Time
}

func NewLimiter(rate, burst float64, ttl time.Duration) *Limiter {
	return newLimiter(rate, burst, ttl, time.Now)
}

func newLimiter(rate, burst float64, ttl time.Duration, now func() time.Time) *Limiter {
	return &Limiter{
		rate: rate, burst: burst, ttl: ttl, now: now,
		buckets:   make(map[string]*entry),
		lastSweep: now(),
	}
}

// Allow reports whether the client identified by key may proceed.
func (l *Limiter) Allow(key string) bool {
	l.mu.Lock()
	t := l.now()
	if t.Sub(l.lastSweep) >= l.ttl {
		l.sweepLocked(t)
	}
	e, ok := l.buckets[key]
	if !ok {
		b := New(l.rate, l.burst)
		b.now = l.now
		e = &entry{b: b}
		l.buckets[key] = e
	}
	e.lastSeen = t
	b := e.b
	l.mu.Unlock()
	return b.Allow()
}

// Sweep evicts every bucket idle longer than TTL.
func (l *Limiter) Sweep() {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.sweepLocked(l.now())
}

// Len returns the number of tracked clients.
func (l *Limiter) Len() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return len(l.buckets)
}

func (l *Limiter) sweepLocked(t time.Time) {
	for k, e := range l.buckets {
		if t.Sub(e.lastSeen) > l.ttl {
			delete(l.buckets, k)
		}
	}
	l.lastSweep = t
}
