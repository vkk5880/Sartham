// Package config loads and validates the gateway's environment configuration.
//
// LoadConfigFromEnv is the only place that reads os.Getenv. Every other
// package takes a GatewayConfig value. Error messages never include secret
// values or database credentials.
package config

import (
	"errors"
	"fmt"
	"net"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// Defaults and bounds.
const (
	DefaultCacheMaxMB       = 128
	DefaultL2DiskMaxMB      = 512
	DefaultL2MaxEntryMB     = 10
	DefaultMicroTTLSec      = 2
	DefaultInternalAddr     = "127.0.0.1:8081"
	DefaultHTTPPort         = 80
	DefaultHTTPSPort        = 443
	MinCacheMaxMB           = 16
	MinL2DiskMaxMB          = 16
	MinL2MaxEntryMB         = 1
	MinInternalHMACLen      = 32
	MinGatewayHMACLen       = 16
	MinPayloadSecretLen     = 16
	DefaultCMSMode          = "visual"
	DefaultDBDriver         = "sqlite"
	DefaultDataDir          = "data"
	DefaultProdDataDir      = "/var/cms/shared"
	WorkersAuto             = 0
	maxPort                 = 65535
	maxWorkerCountAllowed   = 1024
	maxCacheMaxMB           = 1 << 20
	maxMicroTTLSec          = 3600
	maxL2EntryOrDiskMBLimit = 1 << 22
)

// GatewayConfig is the typed, validated snapshot of the environment.
type GatewayConfig struct {
	IsProduction bool
	DBDriver     string
	DatabaseURL  string
	DataDir      string
	CMSMode      string

	HTTPPort  int
	HTTPSPort int
	TLSDomain string

	CacheMaxMB       int
	L2DiskMaxMB      int
	L2MaxEntryMB     int
	DynamicMicroTTLS int

	InternalAddr       string
	GatewayHMACSecret  string
	InternalHMACSecret string
	PayloadSecret      string

	ValkeyURL   string
	R2PublicURL string

	// CertmagicStorage is "file" (default) or "valkey" (CERTMAGIC_STORAGE).
	CertmagicStorage string
	// CertmagicKeyPrefix is the optional CERTMAGIC_KEY_PREFIX namespace for Valkey keys.
	CertmagicKeyPrefix string

	// PublicServerURL is forwarded to workers as NEXT_PUBLIC_SERVER_URL.
	PublicServerURL string

	// WorkerReadyTimeout overrides the worker health gate timeout (CMS_WORKER_READY_TIMEOUT, e.g. "90s"). 0 keeps the default.
	WorkerReadyTimeout time.Duration

	// Workers is 0 for "auto" (WorkersAuto) or an explicit count >= 1.
	Workers      int
	WorkerCmd    string
	UpstreamURLs []*url.URL
}

// Getenv abstracts os.Getenv for tests.
type Getenv func(string) string

// LoadConfigFromEnv reads the process environment.
func LoadConfigFromEnv() (GatewayConfig, error) {
	return LoadConfig(os.Getenv)
}

// LoadConfig reads configuration through get.
func LoadConfig(get Getenv) (GatewayConfig, error) {
	var c GatewayConfig
	c.IsProduction = strings.EqualFold(strings.TrimSpace(get("CMS_ENV")), "production") ||
		strings.EqualFold(strings.TrimSpace(get("NODE_ENV")), "production") && strings.TrimSpace(get("CMS_ENV")) == ""

	c.DBDriver = strings.ToLower(valueOr(get("DB_DRIVER"), DefaultDBDriver))
	if c.DBDriver != "sqlite" && c.DBDriver != "postgres" {
		return c, errors.New("config: DB_DRIVER must be 'sqlite' or 'postgres'")
	}
	c.DatabaseURL = strings.TrimSpace(get("DATABASE_URL"))
	if c.DatabaseURL == "" {
		c.DatabaseURL = strings.TrimSpace(get("DATABASE_URI"))
	}
	if c.DBDriver == "postgres" && c.DatabaseURL == "" {
		return c, errors.New("config: DATABASE_URL or DATABASE_URI is required when DB_DRIVER is 'postgres'")
	}

	c.CMSMode = valueOr(get("CMS_MODE"), DefaultCMSMode)
	switch c.CMSMode {
	case "headless", "studio", "visual", "mode_a", "mode_b", "single", "clustered":
	default:
		return c, errors.New("config: CMS_MODE must be 'headless', 'studio', 'visual', 'mode_a', 'mode_b', 'single' or 'clustered'")
	}

	dataDir := strings.TrimSpace(get("CMS_DATA_DIR"))
	if dataDir == "" {
		dataDir = DefaultDataDir
		if c.IsProduction {
			dataDir = DefaultProdDataDir
		}
	}
	c.DataDir = filepath.Clean(dataDir)

	var err error
	httpPortName := "GATEWAY_HTTP_PORT"
	// Platforms such as Render inject PORT; use it only when no gateway-specific HTTP variable is set.
	if strings.TrimSpace(get("GATEWAY_HTTP_ADDR")) == "" && strings.TrimSpace(get(httpPortName)) == "" && strings.TrimSpace(get("PORT")) != "" {
		httpPortName = "PORT"
	}
	if c.HTTPPort, err = portVar(get, "GATEWAY_HTTP_ADDR", httpPortName, DefaultHTTPPort); err != nil {
		return c, err
	}
	if c.HTTPSPort, err = portVar(get, "GATEWAY_HTTPS_ADDR", "GATEWAY_HTTPS_PORT", DefaultHTTPSPort); err != nil {
		return c, err
	}
	c.TLSDomain = strings.TrimSpace(get("TLS_DOMAIN"))

	if c.CacheMaxMB, err = intVar(get, "GATEWAY_CACHE_MAX_MB", DefaultCacheMaxMB, MinCacheMaxMB, maxCacheMaxMB); err != nil {
		return c, err
	}
	if c.L2DiskMaxMB, err = intVar(get, "GATEWAY_L2_DISK_MAX_MB", DefaultL2DiskMaxMB, MinL2DiskMaxMB, maxL2EntryOrDiskMBLimit); err != nil {
		return c, err
	}
	if c.L2MaxEntryMB, err = intVar(get, "GATEWAY_L2_MAX_ENTRY_MB", DefaultL2MaxEntryMB, MinL2MaxEntryMB, maxL2EntryOrDiskMBLimit); err != nil {
		return c, err
	}
	if c.DynamicMicroTTLS, err = intVar(get, "GATEWAY_DYNAMIC_MICRO_TTL_SEC", DefaultMicroTTLSec, 0, maxMicroTTLSec); err != nil {
		return c, err
	}

	c.InternalAddr = valueOr(get("GATEWAY_INTERNAL_ADDR"), DefaultInternalAddr)
	if err := ValidateLoopbackAddr(c.InternalAddr); err != nil {
		return c, fmt.Errorf("config: GATEWAY_INTERNAL_ADDR: %w", err)
	}

	c.GatewayHMACSecret = get("GATEWAY_HMAC_SECRET")
	c.InternalHMACSecret = get("INTERNAL_HMAC_SECRET")
	c.PayloadSecret = get("PAYLOAD_SECRET")
	if c.IsProduction {
		if err := validateProductionSecrets(c); err != nil {
			return c, err
		}
	}

	c.ValkeyURL = strings.TrimSpace(get("VALKEY_URL"))
	c.R2PublicURL = strings.TrimSpace(get("R2_PUBLIC_URL"))
	switch v := strings.ToLower(strings.TrimSpace(get("CERTMAGIC_STORAGE"))); v {
	case "", "file":
		c.CertmagicStorage = "file"
	case "valkey":
		if c.ValkeyURL == "" {
			return c, errors.New("config: CERTMAGIC_STORAGE=valkey requires VALKEY_URL")
		}
		c.CertmagicStorage = "valkey"
	default:
		return c, errors.New("config: CERTMAGIC_STORAGE must be empty, file or valkey")
	}
	c.CertmagicKeyPrefix = strings.TrimSpace(get("CERTMAGIC_KEY_PREFIX"))
	c.PublicServerURL = strings.TrimSpace(get("NEXT_PUBLIC_SERVER_URL"))
	if raw := strings.TrimSpace(get("CMS_WORKER_READY_TIMEOUT")); raw != "" {
		d, derr := time.ParseDuration(raw)
		if derr != nil || d <= 0 {
			return c, errors.New("config: CMS_WORKER_READY_TIMEOUT must be a positive duration such as 90s")
		}
		c.WorkerReadyTimeout = d
	}

	if raw := strings.TrimSpace(get("CMS_WORKERS")); raw != "" && !strings.EqualFold(raw, "auto") {
		n, perr := strconv.Atoi(raw)
		if perr != nil || n < 1 || n > maxWorkerCountAllowed {
			return c, errors.New("config: CMS_WORKERS must be 'auto' or an integer of 1 or more")
		}
		c.Workers = n
	}
	c.WorkerCmd = strings.TrimSpace(get("CMS_WORKER_CMD"))

	if c.UpstreamURLs, err = parseUpstreamURLs(get("CMS_UPSTREAM_URLS")); err != nil {
		return c, err
	}
	return c, nil
}

// ValidateLoopbackAddr accepts only a literal 127.0.0.1 or ::1 host with a port.
func ValidateLoopbackAddr(addr string) error {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return errors.New("must be a host:port with a literal loopback address")
	}
	ip, err := netip.ParseAddr(host)
	if err != nil {
		return errors.New("host must be a literal 127.0.0.1 or ::1 address")
	}
	if ip != netip.MustParseAddr("127.0.0.1") && ip != netip.IPv6Loopback() {
		return errors.New("host must be a literal 127.0.0.1 or ::1 address")
	}
	p, err := strconv.Atoi(port)
	if err != nil || p < 1 || p > maxPort {
		return errors.New("port must be between 1 and 65535")
	}
	return nil
}

func validateProductionSecrets(c GatewayConfig) error {
	type secret struct {
		name   string
		value  string
		minLen int
	}
	secrets := []secret{
		{"GATEWAY_HMAC_SECRET", c.GatewayHMACSecret, MinGatewayHMACLen},
		{"INTERNAL_HMAC_SECRET", c.InternalHMACSecret, MinInternalHMACLen},
		{"PAYLOAD_SECRET", c.PayloadSecret, MinPayloadSecretLen},
	}
	for i, s := range secrets {
		if s.value == "" {
			return fmt.Errorf("config: %s is required in production", s.name)
		}
		if len(s.value) < s.minLen {
			return fmt.Errorf("config: %s must be at least %d characters in production", s.name, s.minLen)
		}
		for _, o := range secrets[i+1:] {
			if s.value == o.value {
				return fmt.Errorf("config: %s and %s must differ in production", s.name, o.name)
			}
		}
	}
	return nil
}

func parseUpstreamURLs(raw string) ([]*url.URL, error) {
	if strings.TrimSpace(raw) == "" {
		return nil, nil
	}
	var out []*url.URL
	for _, part := range strings.Split(raw, ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			return nil, errors.New("config: CMS_UPSTREAM_URLS must not contain empty entries")
		}
		u, err := url.Parse(part)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" || u.User != nil {
			return nil, errors.New("config: CMS_UPSTREAM_URLS entries must be absolute http or https URLs without credentials")
		}
		out = append(out, u)
	}
	return out, nil
}

func valueOr(v, def string) string {
	v = strings.TrimSpace(v)
	if v == "" {
		return def
	}
	return v
}

func intVar(get Getenv, name string, def, min, max int) (int, error) {
	raw := strings.TrimSpace(get(name))
	if raw == "" {
		return def, nil
	}
	n, err := strconv.Atoi(raw)
	if err != nil || n < min || n > max {
		return 0, fmt.Errorf("config: %s must be an integer between %d and %d", name, min, max)
	}
	return n, nil
}

// portVar resolves a listen port from an ADDR variable (":80" or "host:80"),
// then the legacy PORT variable, then def. The gateway binds all interfaces,
// so only the port of an ADDR value is used.
func portVar(get Getenv, addrName, portName string, def int) (int, error) {
	if raw := strings.TrimSpace(get(addrName)); raw != "" {
		_, port, err := net.SplitHostPort(raw)
		if err != nil {
			return 0, fmt.Errorf("config: %s must be host:port such as ':80'", addrName)
		}
		n, err := strconv.Atoi(port)
		if err != nil || n < 1 || n > maxPort {
			return 0, fmt.Errorf("config: %s port must be between 1 and %d", addrName, maxPort)
		}
		return n, nil
	}
	return intVar(get, portName, def, 1, maxPort)
}
