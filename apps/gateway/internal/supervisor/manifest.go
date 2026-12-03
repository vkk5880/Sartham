package supervisor

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/url"
	"regexp"
	"strings"
	"time"
)

// HeaderGatewayHMAC carries the hex HMAC-SHA256 of the exact request body.
const HeaderGatewayHMAC = "X-Gateway-HMAC"

// MigrationMode is the database migration strategy of a release.
type MigrationMode string

const (
	MigrationModeNone          MigrationMode = "none"
	MigrationModeExpandSafe    MigrationMode = "expand_safe"
	MigrationModeExclusiveLock MigrationMode = "exclusive_lock"
)

var (
	// ErrInvalidReleaseManifest is returned for any manifest that fails parsing or validation.
	ErrInvalidReleaseManifest = errors.New("supervisor: invalid release manifest")
	// ErrArtifactSHA256Mismatch is returned when the streamed digest differs from the expected one.
	ErrArtifactSHA256Mismatch = errors.New("supervisor: artifact sha256 mismatch")
)

var sha256HexRe = regexp.MustCompile(`^[a-f0-9]{64}$`)

// ReleaseManifest is the signed payload of POST /internal/deploy.
type ReleaseManifest struct {
	Revision      int64         `json:"revision"`
	SHA256        string        `json:"sha256"`
	MigrationMode MigrationMode `json:"migrationMode"`
	ArtifactURL   string        `json:"artifactUrl"`
	CreatedAt     time.Time     `json:"createdAt"`
}

// IsValidMigrationMode reports whether mode is one of the three locked values.
func IsValidMigrationMode(mode MigrationMode) bool {
	switch mode {
	case MigrationModeNone, MigrationModeExpandSafe, MigrationModeExclusiveLock:
		return true
	}
	return false
}

func invalidManifest(reason string) error {
	return fmt.Errorf("%w: %s", ErrInvalidReleaseManifest, reason)
}

// ParseAndValidateReleaseManifest decodes raw strictly (unknown fields and trailing data rejected) and validates it.
// Errors never echo the artifact URL.
func ParseAndValidateReleaseManifest(raw []byte) (ReleaseManifest, error) {
	var m ReleaseManifest
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&m); err != nil {
		return ReleaseManifest{}, invalidManifest("malformed JSON")
	}
	if _, err := dec.Token(); err != io.EOF {
		return ReleaseManifest{}, invalidManifest("trailing data")
	}
	if err := ValidateReleaseManifest(m); err != nil {
		return ReleaseManifest{}, err
	}
	return m, nil
}

// ValidateReleaseManifest enforces the manifest invariants.
func ValidateReleaseManifest(m ReleaseManifest) error {
	if m.Revision <= 0 {
		return invalidManifest("revision must be positive")
	}
	if !sha256HexRe.MatchString(m.SHA256) {
		return invalidManifest("sha256 must be 64 lowercase hex characters")
	}
	if !IsValidMigrationMode(m.MigrationMode) {
		return invalidManifest("unknown migrationMode")
	}
	if m.CreatedAt.IsZero() {
		return invalidManifest("createdAt must be an RFC3339 timestamp")
	}
	return validateArtifactURL(m.ArtifactURL)
}

func validateArtifactURL(raw string) error {
	if raw == "" {
		return invalidManifest("artifactUrl is required")
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || u.Hostname() == "" {
		return invalidManifest("artifactUrl is not a valid URL")
	}
	if u.User != nil {
		return invalidManifest("artifactUrl must not embed credentials")
	}
	switch strings.ToLower(u.Scheme) {
	case "https":
		return nil
	case "http":
		host := u.Hostname()
		if strings.EqualFold(host, "localhost") {
			return nil
		}
		if ip := net.ParseIP(host); ip != nil && ip.IsLoopback() {
			return nil
		}
		return invalidManifest("artifactUrl must use https (http only for loopback)")
	}
	return invalidManifest("artifactUrl scheme must be https")
}

func deployMAC(secret string, body []byte) []byte {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write(body)
	return mac.Sum(nil)
}

// SignDeployHMAC returns the hex HMAC-SHA256 of body. It fails on an empty or blank secret.
func SignDeployHMAC(secret string, body []byte) (string, error) {
	if strings.TrimSpace(secret) == "" {
		return "", errors.New("supervisor: empty HMAC secret")
	}
	return hex.EncodeToString(deployMAC(secret, body)), nil
}

// VerifyDeployHMAC checks the X-Gateway-HMAC header in constant time. It fails closed on an
// empty or blank secret and on malformed hex.
func VerifyDeployHMAC(secret, signatureHeader string, body []byte) bool {
	if strings.TrimSpace(secret) == "" {
		return false
	}
	got, err := hex.DecodeString(strings.TrimSpace(signatureHeader))
	if err != nil || len(got) != sha256.Size {
		return false
	}
	return hmac.Equal(got, deployMAC(secret, body))
}

// VerifyArtifactSHA256 streams r through SHA-256 without buffering it and returns the byte count.
// It returns ErrArtifactSHA256Mismatch when the digest differs from expectedHex.
func VerifyArtifactSHA256(r io.Reader, expectedHex string) (int64, error) {
	want, err := hex.DecodeString(strings.TrimSpace(expectedHex))
	if err != nil || len(want) != sha256.Size {
		return 0, errors.New("supervisor: malformed expected sha256")
	}
	h := sha256.New()
	n, err := io.Copy(h, r)
	if err != nil {
		return n, fmt.Errorf("supervisor: read artifact: %w", err)
	}
	if !hmac.Equal(h.Sum(nil), want) {
		return n, ErrArtifactSHA256Mismatch
	}
	return n, nil
}
