package main

import "testing"

func TestRunRejectsInvalidConfiguration(t *testing.T) {
	t.Setenv("DB_DRIVER", "mysql")
	if code := run(); code != 1 {
		t.Fatalf("an invalid DB_DRIVER must exit 1, got %d", code)
	}
}

func TestRunRejectsDevTLSModeInProduction(t *testing.T) {
	t.Setenv("CMS_ENV", "production")
	t.Setenv("GATEWAY_HMAC_SECRET", "gateway-secret-0123456789")
	t.Setenv("INTERNAL_HMAC_SECRET", "internal-secret-0123456789-abcdefghij")
	t.Setenv("PAYLOAD_SECRET", "payload-secret-0123456789")
	t.Setenv("GATEWAY_TLS_MODE", "dev")
	t.Setenv("CMS_DATA_DIR", t.TempDir())
	if code := run(); code != 1 {
		t.Fatalf("dev TLS in production must exit 1, got %d", code)
	}
}
