package cache

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"time"
)

// CachedResponseSchemaVersion is the only envelope version in this milestone.
const CachedResponseSchemaVersion = 1

// DefaultMaxEntryBytes bounds one serialized entry.
const DefaultMaxEntryBytes = 10 << 20

// L2 envelope errors.
var (
	ErrEntryTooLarge     = errors.New("cache: entry exceeds the maximum size")
	ErrSchemaVersion     = errors.New("cache: unsupported cached response schema version")
	ErrCorruptCacheEntry = errors.New("cache: corrupt cache entry")
)

// CachedResponse is the L1/L2 wire format. Entries are immutable once stored.
type CachedResponse struct {
	SchemaVersion     int         `json:"v"`
	Version           uint64      `json:"gv"`
	StatusCode        int         `json:"s"`
	Header            http.Header `json:"h"`
	Body              []byte      `json:"b"`
	ExpiresAtUnixNano int64       `json:"e"`
	// Path is the request path, used to match hard revocations.
	Path string `json:"p,omitempty"`
	// StoredAtUnixNano is when the entry was produced, used by revocation fences.
	StoredAtUnixNano int64 `json:"t,omitempty"`
	// HasLiveSlots is set once at store time: false lets L1 hits skip HTML scanning.
	HasLiveSlots bool `json:"ls,omitempty"`
}

// Clone returns a deep copy.
func (c *CachedResponse) Clone() *CachedResponse {
	if c == nil {
		return nil
	}
	out := *c
	out.Header = c.Header.Clone()
	out.Body = append([]byte(nil), c.Body...)
	return &out
}

// L2CacheStore is the second cache tier. Every error degrades to a miss or a
// skipped write at the caller. A corrupt or expired entry is a miss with a nil error.
type L2CacheStore interface {
	Get(ctx context.Context, key string) (*CachedResponse, bool, error)
	Set(ctx context.Context, key string, resp *CachedResponse, ttl time.Duration) error
	Delete(ctx context.Context, key string) error
	Close() error
}

// MarshalCachedResponse serializes resp, rejecting anything over maxBytes.
func MarshalCachedResponse(resp *CachedResponse, maxBytes int) ([]byte, error) {
	if resp == nil {
		return nil, ErrCorruptCacheEntry
	}
	if maxBytes <= 0 {
		maxBytes = DefaultMaxEntryBytes
	}
	if len(resp.Body) > maxBytes {
		return nil, ErrEntryTooLarge
	}
	c := *resp
	if c.SchemaVersion == 0 {
		c.SchemaVersion = CachedResponseSchemaVersion
	}
	if c.SchemaVersion != CachedResponseSchemaVersion {
		return nil, ErrSchemaVersion
	}
	data, err := json.Marshal(&c)
	if err != nil {
		return nil, err
	}
	if len(data) > maxBytes+maxBytes/2+4096 {
		return nil, ErrEntryTooLarge
	}
	return data, nil
}

// UnmarshalCachedResponse parses an envelope and verifies its schema version.
func UnmarshalCachedResponse(data []byte, maxBytes int) (*CachedResponse, error) {
	if maxBytes <= 0 {
		maxBytes = DefaultMaxEntryBytes
	}
	if len(data) > maxBytes+maxBytes/2+4096 {
		return nil, ErrEntryTooLarge
	}
	var c CachedResponse
	if err := json.Unmarshal(data, &c); err != nil {
		return nil, ErrCorruptCacheEntry
	}
	if c.SchemaVersion != CachedResponseSchemaVersion {
		return nil, ErrSchemaVersion
	}
	if len(c.Body) > maxBytes {
		return nil, ErrEntryTooLarge
	}
	return &c, nil
}
