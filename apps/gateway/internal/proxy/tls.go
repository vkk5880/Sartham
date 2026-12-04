package proxy

import (
	"context"
	"crypto/tls"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"

	"github.com/caddyserver/certmagic"
)

// TLSMode selects how the gateway terminates TLS.
type TLSMode string

// TLS modes.
const (
	TLSModeDirect   TLSMode = "direct"   // certmagic obtains certificates
	TLSModeExternal TLSMode = "external" // a front proxy terminates TLS
	TLSModeDev      TLSMode = "dev"      // plain HTTP for local development
)

// TLS errors.
var (
	ErrInvalidTLSMode         = errors.New("proxy: invalid TLS mode")
	ErrInvalidTLSDomain       = errors.New("proxy: TLS_DOMAIN must be a canonical domain name")
	ErrDevModeForbiddenInProd = errors.New("proxy: TLS dev mode is forbidden in production")
	ErrDisallowedSNI          = errors.New("proxy: server name is not allowed")
	ErrUnsafeCertDir          = errors.New("proxy: certificate directory is unsafe")
	ErrInvalidCertStorage     = errors.New("proxy: CERTMAGIC_STORAGE must be file or valkey")
	ErrCertStorageNeedsValkey = errors.New("proxy: CERTMAGIC_STORAGE=valkey requires VALKEY_URL")
)

var domainRe = regexp.MustCompile(`^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$`)

// ResolveTLSMode maps GATEWAY_TLS_MODE to a mode. An empty value means direct
// in production and dev elsewhere. It returns ErrDevModeForbiddenInProd if and
// only if the resolved mode is dev in production.
func ResolveTLSMode(raw string, isProduction bool) (TLSMode, error) {
	m := TLSMode(strings.ToLower(strings.TrimSpace(raw)))
	if m == "" {
		if isProduction {
			m = TLSModeDirect
		} else {
			m = TLSModeDev
		}
	}
	switch m {
	case TLSModeDirect, TLSModeExternal:
		return m, nil
	case TLSModeDev:
		if isProduction {
			return "", ErrDevModeForbiddenInProd
		}
		return m, nil
	}
	return "", ErrInvalidTLSMode
}

// TLSOptions configures BuildCertmagicConfig.
type TLSOptions struct {
	Mode         TLSMode
	IsProduction bool
	// Domain is the canonical domain (TLS_DOMAIN). Required for direct mode.
	Domain string
	// DataDir is $CMS_DATA_DIR. Certificates live in <DataDir>/certs.
	DataDir string
	Email   string
	Staging bool
	// HTTPSPort is used when redirecting. Zero means 443.
	HTTPSPort int
	// Storage selects the certificate store: "" or "file" for <DataDir>/certs,
	// "valkey" for ValkeyCertStorage (requires ValkeyURL).
	Storage string
	// ValkeyURL is VALKEY_URL, used only when Storage is "valkey".
	ValkeyURL string
	// ValkeyKeyPrefix is an optional namespace appended to sartham:certmagic:.
	ValkeyKeyPrefix string
	// StorageOverride, when set, replaces the storage selection (tests).
	StorageOverride certmagic.Storage
}

// ValidateTLSOptions checks the mode and the canonical domain.
func ValidateTLSOptions(o TLSOptions) error {
	if o.Mode == TLSModeDev && o.IsProduction {
		return ErrDevModeForbiddenInProd
	}
	switch strings.ToLower(strings.TrimSpace(o.Storage)) {
	case "", "file":
	case "valkey":
		if strings.TrimSpace(o.ValkeyURL) == "" && o.StorageOverride == nil {
			return ErrCertStorageNeedsValkey
		}
	default:
		return ErrInvalidCertStorage
	}
	switch o.Mode {
	case TLSModeDirect:
		d := strings.TrimSpace(o.Domain)
		if d == "" || d != strings.ToLower(d) || strings.Contains(d, "*") || len(d) > 253 || !domainRe.MatchString(d) {
			return ErrInvalidTLSDomain
		}
		if _, err := netip.ParseAddr(d); err == nil {
			return ErrInvalidTLSDomain
		}
	case TLSModeExternal, TLSModeDev:
	default:
		return ErrInvalidTLSMode
	}
	return nil
}

// TLSBundle is the direct-mode certificate manager.
type TLSBundle struct {
	Config *certmagic.Config
	Issuer *certmagic.ACMEIssuer
	cache  *certmagic.Cache
	domain string
	closer func()
}

// Close stops certificate maintenance and releases the storage backend.
func (b *TLSBundle) Close() {
	b.cache.Stop()
	if b.closer != nil {
		b.closer()
	}
}

// prepareCertDir creates <dataDir>/certs with mode 0700 and rejects symlinks.
func prepareCertDir(dataDir string) (string, error) {
	dir := filepath.Join(dataDir, "certs")
	if fi, err := os.Lstat(dir); err == nil {
		if fi.Mode()&os.ModeSymlink != 0 || !fi.IsDir() {
			return "", ErrUnsafeCertDir
		}
	} else if errors.Is(err, os.ErrNotExist) {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return "", ErrUnsafeCertDir
		}
	} else {
		return "", ErrUnsafeCertDir
	}
	if err := os.Chmod(dir, 0o700); err != nil {
		return "", ErrUnsafeCertDir
	}
	// No symlink may sit inside the certificate tree.
	bad := false
	_ = filepath.WalkDir(dir, func(p string, d os.DirEntry, err error) error {
		if err == nil && d.Type()&os.ModeSymlink != 0 {
			bad = true
		}
		return nil
	})
	if bad {
		return "", ErrUnsafeCertDir
	}
	return dir, nil
}

// BuildCertmagicConfig builds a certmagic configuration with file storage in
// <DataDir>/certs, OCSP stapling, HTTP-01 and TLS-ALPN-01, and an optional
// staging CA. It makes no network call.
func BuildCertmagicConfig(o TLSOptions) (*TLSBundle, error) {
	if o.Mode != TLSModeDirect {
		return nil, ErrInvalidTLSMode
	}
	if err := ValidateTLSOptions(o); err != nil {
		return nil, err
	}
	var storage certmagic.Storage
	var closer func()
	switch {
	case o.StorageOverride != nil:
		storage = o.StorageOverride
	case strings.EqualFold(strings.TrimSpace(o.Storage), "valkey"):
		vs, err := NewValkeyCertStorage(strings.TrimSpace(o.ValkeyURL), o.ValkeyKeyPrefix)
		if err != nil {
			return nil, err
		}
		storage, closer = vs, vs.Close
	default:
		dir, err := prepareCertDir(o.DataDir)
		if err != nil {
			return nil, err
		}
		storage = &certmagic.FileStorage{Path: dir}
	}
	var cfg *certmagic.Config
	cache := certmagic.NewCache(certmagic.CacheOptions{
		GetConfigForCert: func(certmagic.Certificate) (*certmagic.Config, error) { return cfg, nil },
	})
	cfg = certmagic.New(cache, certmagic.Config{Storage: storage})
	ca := certmagic.LetsEncryptProductionCA
	if o.Staging {
		ca = certmagic.LetsEncryptStagingCA
	}
	issuer := certmagic.NewACMEIssuer(cfg, certmagic.ACMEIssuer{CA: ca, Email: strings.TrimSpace(o.Email), Agreed: true})
	cfg.Issuers = []certmagic.Issuer{issuer}
	return &TLSBundle{Config: cfg, Issuer: issuer, cache: cache, domain: o.Domain, closer: closer}, nil
}

// Manage obtains and renews the certificate for the canonical domain.
func (b *TLSBundle) Manage(ctx context.Context) error {
	return b.Config.ManageSync(ctx, []string{b.domain})
}

// TLSConfig returns the server configuration. Only the canonical SNI is served.
func (b *TLSBundle) TLSConfig() *tls.Config {
	base := b.Config.TLSConfig()
	base.NextProtos = []string{"h2", "http/1.1", "acme-tls/1"}
	base.MinVersion = tls.VersionTLS12
	inner := base.GetCertificate
	base.GetCertificate = func(hello *tls.ClientHelloInfo) (*tls.Certificate, error) {
		if err := CheckSNI(hello.ServerName, b.domain); err != nil {
			return nil, err
		}
		return inner(hello)
	}
	return base
}

// CheckSNI allows only the canonical domain. An ALPN challenge hello carries the same name.
func CheckSNI(serverName, canonical string) error {
	if !strings.EqualFold(strings.TrimSuffix(strings.TrimSpace(serverName), "."), canonical) {
		return ErrDisallowedSNI
	}
	return nil
}

// ChallengeHandler answers an ACME HTTP-01 request and reports whether it did.
type ChallengeHandler func(w http.ResponseWriter, r *http.Request) bool

// HTTPChallengeOrRedirectHandler serves ACME HTTP-01 challenges and redirects
// every other request with 308 to https://<canonical domain><path>. The request
// Host is never used for the redirect target.
func HTTPChallengeOrRedirectHandler(challenge ChallengeHandler, canonicalDomain string, httpsPort int, permanent301 bool) http.Handler {
	status := http.StatusPermanentRedirect
	if permanent301 {
		status = http.StatusMovedPermanently
	}
	host := canonicalDomain
	if httpsPort != 0 && httpsPort != 443 {
		host = net.JoinHostPort(canonicalDomain, strconv.Itoa(httpsPort))
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if challenge != nil && strings.HasPrefix(r.URL.Path, "/.well-known/acme-challenge/") && challenge(w, r) {
			return
		}
		p := r.URL.EscapedPath()
		if p == "" || p[0] != '/' {
			p = "/" + p
		}
		target := "https://" + host + "/" + strings.TrimLeft(p, "/")
		if r.URL.RawQuery != "" {
			target += "?" + r.URL.RawQuery
		}
		w.Header().Set("Cache-Control", "no-store")
		http.Redirect(w, r, target, status)
	})
}
