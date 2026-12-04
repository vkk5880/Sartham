package config

import (
	"strings"
	"testing"
	"testing/quick"
)

func env(m map[string]string) Getenv { return func(k string) string { return m[k] } }

func TestConfigDefaults(t *testing.T) {
	c, err := LoadConfig(env(nil))
	if err != nil {
		t.Fatal(err)
	}
	if c.DBDriver != "sqlite" || c.CacheMaxMB != 128 || c.DynamicMicroTTLS != 2 || c.InternalAddr != "127.0.0.1:8081" || c.CMSMode != "visual" {
		t.Fatalf("unexpected defaults: %+v", c)
	}
}

func TestConfigInternalAddr(t *testing.T) {
	for _, a := range []string{"0.0.0.0:8081", "10.0.0.5:8081", "::", "localhost:8081", "127.0.0.1", ":8081"} {
		if _, err := LoadConfig(env(map[string]string{"GATEWAY_INTERNAL_ADDR": a})); err == nil {
			t.Errorf("%q should be rejected", a)
		}
	}
	for _, a := range []string{"127.0.0.1:8081", "[::1]:8081"} {
		if _, err := LoadConfig(env(map[string]string{"GATEWAY_INTERNAL_ADDR": a})); err != nil {
			t.Errorf("%q should pass: %v", a, err)
		}
	}
}

func prod(over map[string]string) map[string]string {
	m := map[string]string{
		"CMS_ENV":              "production",
		"GATEWAY_HMAC_SECRET":  "gateway-secret-0123456789",
		"INTERNAL_HMAC_SECRET": "internal-secret-0123456789-abcdefghij",
		"PAYLOAD_SECRET":       "payload-secret-0123456789",
	}
	for k, v := range over {
		m[k] = v
	}
	return m
}

func TestConfigProductionSecrets(t *testing.T) {
	if _, err := LoadConfig(env(prod(nil))); err != nil {
		t.Fatalf("valid production config failed: %v", err)
	}
	bad := []map[string]string{
		{"GATEWAY_HMAC_SECRET": ""},
		{"INTERNAL_HMAC_SECRET": "short-internal-secret-31-chars-xx"[:31]},
		{"PAYLOAD_SECRET": "short"},
		{"PAYLOAD_SECRET": "gateway-secret-0123456789"},
	}
	for _, o := range bad {
		if _, err := LoadConfig(env(prod(o))); err == nil {
			t.Errorf("expected failure for %v", o)
		}
	}
}

func TestConfigInvalidValues(t *testing.T) {
	cases := map[string]map[string]string{
		"DB_DRIVER":                     {"DB_DRIVER": "mysql"},
		"CMS_MODE":                      {"CMS_MODE": "invalid"},
		"GATEWAY_CACHE_MAX_MB":          {"GATEWAY_CACHE_MAX_MB": "-5"},
		"CMS_WORKERS":                   {"CMS_WORKERS": "0"},
		"DATABASE_URL":                  {"DB_DRIVER": "postgres"},
		"GATEWAY_DYNAMIC_MICRO_TTL_SEC": {"GATEWAY_DYNAMIC_MICRO_TTL_SEC": "-1"},
	}
	for name, m := range cases {
		_, err := LoadConfig(env(m))
		if err == nil || !strings.Contains(err.Error(), name) {
			t.Errorf("%s: expected error naming the variable, got %v", name, err)
		}
	}
}

func TestConfigUpstreamURLs(t *testing.T) {
	c, err := LoadConfig(env(map[string]string{"CMS_UPSTREAM_URLS": " http://127.0.0.1:3010 , https://cms.internal:3011 "}))
	if err != nil || len(c.UpstreamURLs) != 2 || c.UpstreamURLs[0].Host != "127.0.0.1:3010" {
		t.Fatalf("parse failed: %v %+v", err, c.UpstreamURLs)
	}
	for _, u := range []string{"ftp://x", "http://", "/relative", "http://user:pw@host"} {
		if _, err := LoadConfig(env(map[string]string{"CMS_UPSTREAM_URLS": u})); err == nil {
			t.Errorf("%q should be rejected", u)
		}
	}
}

func TestConfigOptionalEmpty(t *testing.T) {
	c, err := LoadConfig(env(map[string]string{"VALKEY_URL": "", "R2_PUBLIC_URL": "", "TLS_DOMAIN": ""}))
	if err != nil || c.ValkeyURL != "" {
		t.Fatalf("optional values must not fail: %v", err)
	}
	for in, want := range map[string]int{"auto": 0, "": 0, "3": 3} {
		c, err := LoadConfig(env(map[string]string{"CMS_WORKERS": in}))
		if err != nil || c.Workers != want {
			t.Errorf("CMS_WORKERS=%q: got %d %v", in, c.Workers, err)
		}
	}
}

// Feature: v1-m5, Property 5: secrets never leak into errors.
func TestConfigSecretsNeverLeakProperty(t *testing.T) {
	f := func(secret string) bool {
		if len(secret) < 8 {
			return true
		}
		m := prod(map[string]string{"DB_DRIVER": "mysql", "PAYLOAD_SECRET": secret, "GATEWAY_HMAC_SECRET": secret})
		_, err := LoadConfig(env(m))
		return err == nil || !strings.Contains(err.Error(), secret)
	}
	if err := quick.Check(f, &quick.Config{MaxCount: 100}); err != nil {
		t.Fatal(err)
	}
}

func TestConfigErrorsOmitDatabaseCredentials(t *testing.T) {
	_, err := LoadConfig(env(map[string]string{"DB_DRIVER": "mysql", "DATABASE_URL": "postgres://u:hunter2@h/db"}))
	if err == nil || strings.Contains(err.Error(), "hunter2") {
		t.Fatalf("unexpected: %v", err)
	}
}

func TestConfigFix10Alignment(t *testing.T) {
	c, err := LoadConfig(env(nil))
	if err != nil || c.L2DiskMaxMB != 512 || c.L2MaxEntryMB != 10 || c.HTTPPort != 80 || c.HTTPSPort != 443 {
		t.Fatalf("defaults: %+v %v", c, err)
	}
	c, err = LoadConfig(env(map[string]string{"GATEWAY_HTTP_ADDR": ":8080", "GATEWAY_HTTPS_ADDR": ":8443"}))
	if err != nil || c.HTTPPort != 8080 || c.HTTPSPort != 8443 {
		t.Fatalf("addr: %+v %v", c, err)
	}
	if c, err = LoadConfig(env(map[string]string{"GATEWAY_HTTP_PORT": "9000"})); err != nil || c.HTTPPort != 9000 {
		t.Fatalf("port fallback: %+v %v", c, err)
	}
	if _, err = LoadConfig(env(map[string]string{"GATEWAY_HTTP_ADDR": "nonsense"})); err == nil {
		t.Fatal("a malformed addr must fail")
	}
	c, err = LoadConfig(env(map[string]string{"DB_DRIVER": "postgres", "DATABASE_URI": "postgres://u@h/db"}))
	if err != nil || c.DatabaseURL != "postgres://u@h/db" {
		t.Fatalf("DATABASE_URI fallback: %+v %v", c, err)
	}
	if c, err = LoadConfig(env(prod(nil))); err != nil || c.DataDir != "/var/cms/shared" {
		t.Fatalf("production data dir: %+v %v", c.DataDir, err)
	}
	for _, m := range []string{"mode_a", "mode_b", "single", "clustered"} {
		if _, err := LoadConfig(env(map[string]string{"CMS_MODE": m})); err != nil {
			t.Errorf("CMS_MODE %s: %v", m, err)
		}
	}
	for _, u := range []string{"http://a:1,,http://b:1", "http://a:1,", ",http://a:1"} {
		if _, err := LoadConfig(env(map[string]string{"CMS_UPSTREAM_URLS": u})); err == nil {
			t.Errorf("%q must be rejected", u)
		}
	}
}

// Render and similar hosts inject PORT. It applies only when neither gateway-specific variable is set.
func TestConfigPlatformPortFallback(t *testing.T) {
	c, err := LoadConfig(env(map[string]string{"PORT": "10000"}))
	if err != nil || c.HTTPPort != 10000 {
		t.Fatalf("PORT fallback: %+v %v", c.HTTPPort, err)
	}
	if c.HTTPSPort != DefaultHTTPSPort {
		t.Fatalf("PORT must not change the HTTPS port: %d", c.HTTPSPort)
	}
	if c, err = LoadConfig(env(map[string]string{"PORT": "10000", "GATEWAY_HTTP_PORT": "9000"})); err != nil || c.HTTPPort != 9000 {
		t.Fatalf("GATEWAY_HTTP_PORT must win over PORT: %+v %v", c.HTTPPort, err)
	}
	if c, err = LoadConfig(env(map[string]string{"PORT": "10000", "GATEWAY_HTTP_ADDR": ":8080"})); err != nil || c.HTTPPort != 8080 {
		t.Fatalf("GATEWAY_HTTP_ADDR must win over PORT: %+v %v", c.HTTPPort, err)
	}
	if c, err = LoadConfig(env(map[string]string{"PORT": "  "})); err != nil || c.HTTPPort != DefaultHTTPPort {
		t.Fatalf("blank PORT keeps the default: %+v %v", c.HTTPPort, err)
	}
	for _, bad := range []string{"0", "65536", "abc", "-1"} {
		if _, err := LoadConfig(env(map[string]string{"PORT": bad})); err == nil {
			t.Fatalf("PORT=%q must fail", bad)
		}
	}
}

func TestConfigCertmagicStorage(t *testing.T) {
	for _, v := range []string{"", "file", " FILE "} {
		c, err := LoadConfig(env(map[string]string{"CERTMAGIC_STORAGE": v}))
		if err != nil || c.CertmagicStorage != "file" {
			t.Errorf("%q: got %q, %v", v, c.CertmagicStorage, err)
		}
	}
	if _, err := LoadConfig(env(map[string]string{"CERTMAGIC_STORAGE": "valkey"})); err == nil {
		t.Error("valkey without VALKEY_URL must fail")
	}
	c, err := LoadConfig(env(map[string]string{"CERTMAGIC_STORAGE": "valkey", "VALKEY_URL": "valkey://v:6379", "CERTMAGIC_KEY_PREFIX": "prod"}))
	if err != nil || c.CertmagicStorage != "valkey" || c.CertmagicKeyPrefix != "prod" {
		t.Errorf("valkey: %+v, %v", c, err)
	}
	if _, err := LoadConfig(env(map[string]string{"CERTMAGIC_STORAGE": "s3"})); err == nil {
		t.Error("unknown value must fail")
	}
}
