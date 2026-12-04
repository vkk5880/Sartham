package gateway

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"github.com/sartham/gateway/internal/hydrator"
	"github.com/sartham/gateway/internal/proxy"
	"github.com/sartham/gateway/internal/telemetry"
)

func TestForwardedWorkerEnvAllowlist(t *testing.T) {
	env := map[string]string{"NODE_ENV": "production", "TRUST_PROXY": "1", "SITE_URL": " ", "S3_BUCKET": "b", "S3_SECRET": "s",
		"EMAIL_FROM": "a@b.c", "SMTP_HOST": "h", "BREVO_API_KEY": "k", "UNRELATED": "x", "S3_EMPTY": "", "DATABASE_URL": "dup"}
	environ := func() []string {
		var l []string
		for k, v := range env {
			l = append(l, k+"="+v)
		}
		l = append(l, "MALFORMED")
		return l
	}
	got := forwardedWorkerEnv(func(k string) string { return env[k] }, environ, []string{"NODE_ENV=already"})
	joined := "," + strings.Join(got, ",") + ","
	for _, want := range []string{"TRUST_PROXY=1", "S3_BUCKET=b", "S3_SECRET=s", "EMAIL_FROM=a@b.c", "SMTP_HOST=h", "BREVO_API_KEY=k"} {
		if !strings.Contains(joined, ","+want+",") {
			t.Errorf("missing %s in %v", want, got)
		}
	}
	for _, bad := range []string{"NODE_ENV", "SITE_URL", "UNRELATED", "S3_EMPTY", "DATABASE_URL"} {
		if strings.Contains(joined, ","+bad+"=") {
			t.Errorf("unexpected %s in %v", bad, got)
		}
	}
}

func TestFillTelemetryLayerFields(t *testing.T) {
	const tid = "0af7651916cd43dd8448eb211c80319c"
	r := httptest.NewRequest(http.MethodGet, "/", nil)
	r.Header.Set("Traceparent", "00-"+tid+"-b7ad6b7169203331-01")
	r.Header.Set("Cookie", "secret=1")
	ev := telemetry.EdgeTelemetryEvent{CacheStatus: telemetry.CacheStatusMiss}
	fillTelemetryLayerFields(&ev, r, 3001)
	if ev.TraceID != tid || ev.WorkerPort != 3001 || ev.WorkerID != "worker-3001" || ev.Layer != telemetry.LayerNextSSRPool {
		t.Fatalf("unexpected %+v", ev)
	}
	ev = telemetry.EdgeTelemetryEvent{CacheStatus: telemetry.CacheStatusL1Hit}
	fillTelemetryLayerFields(&ev, httptest.NewRequest(http.MethodGet, "/", nil), 0)
	if ev.WorkerPort != 0 || ev.WorkerID != "" || ev.TraceID != "" || ev.Layer != telemetry.LayerL1Cache {
		t.Fatalf("unexpected %+v", ev)
	}
}

func TestUpstreamCaptureNilSafe(t *testing.T) {
	var c *proxy.UpstreamCapture
	if c.Port() != 0 {
		t.Fatal("nil capture must report 0")
	}
	_ = url.URL{}
}

func TestFillTelemetrySlotFields(t *testing.T) {
	_, c := hydrator.WithCapture(context.Background())
	ev := telemetry.EdgeTelemetryEvent{}
	fillTelemetrySlotFields(&ev, "/api/ext/products/42", c)
	if ev.CollectionSlug != "products" || ev.LiveSlotCount != nil {
		t.Fatalf("unexpected %+v", ev)
	}
	ev = telemetry.EdgeTelemetryEvent{}
	fillTelemetrySlotFields(&ev, "/api/ext/Bad Slug/x", nil)
	if ev.CollectionSlug != "" || ev.LiveSlotCount != nil {
		t.Fatalf("unexpected %+v", ev)
	}
	ev = telemetry.EdgeTelemetryEvent{}
	fillTelemetrySlotFields(&ev, "/", nil)
	if ev.CollectionSlug != "" || ev.LiveSlotCount != nil {
		t.Fatalf("unexpected %+v", ev)
	}
}
