package cache

import (
	"context"
	"crypto/tls"
	"errors"
	"net"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/valkey-io/valkey-go"
)

const (
	valkeyKeyPrefix   = "sartham:l2:v1:"
	valkeyOpTimeout   = 250 * time.Millisecond
	valkeyMinTTL      = time.Millisecond
	valkeyDefaultPort = "6379"
)

// ValkeyKV is the minimal key-value surface the store needs. Tests inject a fake.
type ValkeyKV interface {
	Get(ctx context.Context, key string) (value []byte, found bool, err error)
	SetPX(ctx context.Context, key string, value []byte, ttl time.Duration) error
	Del(ctx context.Context, key string) error
	Close()
}

// ValkeyL2Store is the Mode A shared L2 store. Keys are namespaced
// sartham:l2:v1:<sha256>. Runtime errors are returned so the caller degrades
// to an upstream fetch; they never carry a credential.
type ValkeyL2Store struct {
	kv            ValkeyKV
	maxEntryBytes int
	opTimeout     time.Duration
}

// ValkeyL2Options tunes the store.
type ValkeyL2Options struct {
	MaxEntryBytes int
	OpTimeout     time.Duration
}

// ErrInvalidValkeyURL is returned for a malformed VALKEY_URL. It never echoes the URL.
var ErrInvalidValkeyURL = errors.New("cache: invalid VALKEY_URL")

// ParseValkeyURL turns valkey://, redis://, valkeys:// or rediss:// into client options.
func ParseValkeyURL(raw string) (valkey.ClientOption, error) {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return valkey.ClientOption{}, ErrInvalidValkeyURL
	}
	opt := valkey.ClientOption{DisableCache: true}
	useTLS := false
	switch strings.ToLower(u.Scheme) {
	case "valkey", "redis":
	case "valkeys", "rediss":
		useTLS = true
	default:
		return valkey.ClientOption{}, ErrInvalidValkeyURL
	}
	host, port := u.Hostname(), u.Port()
	if host == "" {
		return valkey.ClientOption{}, ErrInvalidValkeyURL
	}
	if port == "" {
		port = valkeyDefaultPort
	}
	opt.InitAddress = []string{net.JoinHostPort(host, port)}
	if u.User != nil {
		opt.Username = u.User.Username()
		opt.Password, _ = u.User.Password()
	}
	if p := strings.Trim(u.Path, "/"); p != "" {
		db, err := strconv.Atoi(p)
		if err != nil || db < 0 || db > 255 {
			return valkey.ClientOption{}, ErrInvalidValkeyURL
		}
		opt.SelectDB = db
	}
	if useTLS {
		opt.TLSConfig = &tls.Config{MinVersion: tls.VersionTLS12, ServerName: host}
	}
	return opt, nil
}

// NewValkeyL2Store connects to rawURL.
func NewValkeyL2Store(rawURL string, opts ValkeyL2Options) (*ValkeyL2Store, error) {
	opt, err := ParseValkeyURL(rawURL)
	if err != nil {
		return nil, err
	}
	client, err := valkey.NewClient(opt)
	if err != nil {
		return nil, errors.New("cache: cannot connect to Valkey")
	}
	return NewValkeyL2StoreWithClient(&valkeyGoKV{c: client}, opts), nil
}

// NewValkeyL2StoreWithClient wraps kv.
func NewValkeyL2StoreWithClient(kv ValkeyKV, opts ValkeyL2Options) *ValkeyL2Store {
	if opts.MaxEntryBytes <= 0 {
		opts.MaxEntryBytes = DefaultMaxEntryBytes
	}
	if opts.OpTimeout <= 0 {
		opts.OpTimeout = valkeyOpTimeout
	}
	return &ValkeyL2Store{kv: kv, maxEntryBytes: opts.MaxEntryBytes, opTimeout: opts.OpTimeout}
}

// ValkeyKey returns the namespaced key for a cache key.
func ValkeyKey(key string) string { return valkeyKeyPrefix + hashKey(key) }

func (s *ValkeyL2Store) bounded(ctx context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(ctx, s.opTimeout)
}

// Get returns a hit, or (nil, false, nil) for a miss or a corrupt payload.
func (s *ValkeyL2Store) Get(ctx context.Context, key string) (*CachedResponse, bool, error) {
	ctx, cancel := s.bounded(ctx)
	defer cancel()
	data, found, err := s.kv.Get(ctx, ValkeyKey(key))
	if err != nil {
		return nil, false, errors.New("cache: valkey read failed")
	}
	if !found {
		return nil, false, nil
	}
	resp, uerr := UnmarshalCachedResponse(data, s.maxEntryBytes)
	if uerr != nil {
		// Drop the corrupt entry so it is not re-read on every request.
		_ = s.kv.Del(ctx, ValkeyKey(key))
		return nil, false, nil
	}
	return resp, true, nil
}

// Set stores resp with a millisecond TTL. A non-positive ttl skips the write and
// a positive sub-millisecond ttl is clamped to 1 ms.
func (s *ValkeyL2Store) Set(ctx context.Context, key string, resp *CachedResponse, ttl time.Duration) error {
	if ttl <= 0 || resp == nil {
		return nil
	}
	if ttl < valkeyMinTTL {
		ttl = valkeyMinTTL
	}
	data, err := MarshalCachedResponse(resp, s.maxEntryBytes)
	if err != nil {
		return err
	}
	ctx, cancel := s.bounded(ctx)
	defer cancel()
	if err := s.kv.SetPX(ctx, ValkeyKey(key), data, ttl); err != nil {
		return errors.New("cache: valkey write failed")
	}
	return nil
}

// Delete removes the namespaced key.
func (s *ValkeyL2Store) Delete(ctx context.Context, key string) error {
	ctx, cancel := s.bounded(ctx)
	defer cancel()
	if err := s.kv.Del(ctx, ValkeyKey(key)); err != nil {
		return errors.New("cache: valkey delete failed")
	}
	return nil
}

// Close closes the client.
func (s *ValkeyL2Store) Close() error {
	s.kv.Close()
	return nil
}

type valkeyGoKV struct{ c valkey.Client }

func (k *valkeyGoKV) Get(ctx context.Context, key string) ([]byte, bool, error) {
	b, err := k.c.Do(ctx, k.c.B().Get().Key(key).Build()).AsBytes()
	if err != nil {
		if valkey.IsValkeyNil(err) {
			return nil, false, nil
		}
		return nil, false, err
	}
	return b, true, nil
}

func (k *valkeyGoKV) SetPX(ctx context.Context, key string, value []byte, ttl time.Duration) error {
	return k.c.Do(ctx, k.c.B().Set().Key(key).Value(string(value)).PxMilliseconds(ttl.Milliseconds()).Build()).Error()
}

func (k *valkeyGoKV) Del(ctx context.Context, key string) error {
	return k.c.Do(ctx, k.c.B().Del().Key(key).Build()).Error()
}

func (k *valkeyGoKV) Close() { k.c.Close() }
