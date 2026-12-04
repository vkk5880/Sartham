package hydrator

import (
	"context"
	"regexp"
	"sync"
)

// Capture lets an outer middleware learn how many LiveSlot values a request
// resolved and which collection they came from. It is request scoped and safe
// for concurrent use; a nil *Capture ignores every call.
type Capture struct {
	mu         sync.Mutex
	ran        bool
	count      int
	collection string
}

type captureKey struct{}

// captureSlug mirrors the telemetry sink's collection_slug validation.
var captureSlug = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)

// WithCapture returns a context carrying a fresh Capture.
func WithCapture(ctx context.Context) (context.Context, *Capture) {
	c := &Capture{}
	return context.WithValue(ctx, captureKey{}, c), c
}

// CaptureFrom returns the Capture in ctx or nil.
func CaptureFrom(ctx context.Context) *Capture {
	c, _ := ctx.Value(captureKey{}).(*Capture)
	return c
}

// record notes that a hydration ran. The first valid collection wins.
func (c *Capture) record(count int, keys []LiveSlotKey) {
	if c == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.ran = true
	c.count += count
	if c.collection != "" {
		return
	}
	for _, k := range keys {
		if k.Kind == KindStandard && captureSlug.MatchString(k.Table) {
			c.collection = k.Table
			return
		}
	}
}

// Count returns the resolved LiveSlot count and whether a hydration ran.
func (c *Capture) Count() (int, bool) {
	if c == nil {
		return 0, false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.count, c.ran
}

// Collection returns the collection of the first resolved standard LiveSlot.
func (c *Capture) Collection() string {
	if c == nil {
		return ""
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.collection
}
