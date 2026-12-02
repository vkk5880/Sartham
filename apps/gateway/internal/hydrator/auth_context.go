package hydrator

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

const payloadTokenCookie = "payload-token"

// SessionChecker confirms a Payload session id is still active.
type SessionChecker interface {
	// SessionActive returns an error when the check cannot run (fail to CMS).
	SessionActive(ctx context.Context, userID, sessionID string, now time.Time) (bool, error)
}

// DeriveJWTKey reproduces Payload 3.94.2: SHA-256 of the trimmed secret,
// hex-encoded and truncated to 32 characters.
func DeriveJWTKey(secret string) []byte {
	sum := sha256.Sum256([]byte(strings.TrimSpace(secret)))
	return []byte(hex.EncodeToString(sum[:])[:32])
}

type payloadClaims struct {
	jwt.RegisteredClaims
	ID          any    `json:"id"`
	Collection  string `json:"collection"`
	SessionID   string `json:"sid"`
	AuthVersion *int   `json:"authVersion,omitempty"`
}

func tokenFromRequest(r *http.Request) string {
	if c, err := r.Cookie(payloadTokenCookie); err == nil && c.Value != "" {
		return c.Value
	}
	h := r.Header.Get("Authorization")
	for _, p := range []string{"JWT ", "Bearer "} {
		if strings.HasPrefix(h, p) {
			return strings.TrimSpace(h[len(p):])
		}
	}
	return ""
}

func claimUserID(v any) string {
	switch t := v.(type) {
	case string:
		return t
	case float64:
		if t == float64(int64(t)) {
			return strconv.FormatInt(int64(t), 10)
		}
	}
	return ""
}

// ExtractVerifiedUserID verifies the payload-token and returns the user id.
// ("id", false) is a verified user, ("", false) is anonymous or invalid, and
// ("", true) means the session check was unavailable so :auth slots must fall
// back to the CMS. Only HS256 tokens of a `users` document with an active
// session are accepted. The signature is checked before any claim is trusted.
func ExtractVerifiedUserID(ctx context.Context, r *http.Request, secret string, checker SessionChecker, now time.Time) (string, bool) {
	raw := tokenFromRequest(r)
	if raw == "" {
		return "", false
	}
	if strings.TrimSpace(secret) == "" || checker == nil {
		// A token is present but cannot be verified here: let the CMS decide.
		return "", true
	}
	var claims payloadClaims
	tok, err := jwt.ParseWithClaims(raw, &claims, func(*jwt.Token) (any, error) { return DeriveJWTKey(secret), nil },
		jwt.WithValidMethods([]string{"HS256"}), jwt.WithExpirationRequired(), jwt.WithTimeFunc(func() time.Time { return now }))
	if err != nil || !tok.Valid {
		return "", false
	}
	uid := claimUserID(claims.ID)
	if claims.Collection != "users" || uid == "" || claims.SessionID == "" {
		return "", false
	}
	if claims.AuthVersion != nil && *claims.AuthVersion != 1 {
		return "", false
	}
	active, err := checker.SessionActive(ctx, uid, claims.SessionID, now)
	if err != nil {
		return "", true
	}
	if !active {
		return "", false
	}
	return uid, false
}

// ReaderSessionChecker checks `users_sessions` through a LiveSlotReader.
type ReaderSessionChecker struct{ Reader LiveSlotReader }

// SessionActive implements SessionChecker.
func (c ReaderSessionChecker) SessionActive(ctx context.Context, userID, sessionID string, now time.Time) (bool, error) {
	if c.Reader == nil {
		return false, errors.New("hydrator: no session reader")
	}
	n, err := strconv.ParseInt(userID, 10, 64)
	if err != nil {
		return false, nil
	}
	ph := func(i int) string { return "?" }
	var expiry any = now.UTC().Format("2006-01-02T15:04:05.000Z")
	if c.Reader.Dialect() == "postgres" {
		ph = func(i int) string { return fmt.Sprintf("$%d", i) }
		expiry = now.UTC()
	}
	q := fmt.Sprintf(`SELECT 1 AS "ok" FROM "users_sessions" WHERE "_parent_id" = %s AND "id" = %s AND "expires_at" > %s`, ph(1), ph(2), ph(3))
	rows, err := c.Reader.QueryRows(ctx, q, 1, n, sessionID, expiry)
	if err != nil {
		return false, err
	}
	return len(rows) > 0, nil
}
