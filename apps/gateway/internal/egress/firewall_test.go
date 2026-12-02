package egress

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"testing"
)

type fakeResolver struct {
	answers [][]netip.Addr
	calls   int
}

func (f *fakeResolver) LookupNetIP(context.Context, string, string) ([]netip.Addr, error) {
	i := f.calls
	if i >= len(f.answers) {
		i = len(f.answers) - 1
	}
	f.calls++
	return f.answers[i], nil
}

func TestEgressBlockedDestinations(t *testing.T) {
	c := NewSafeHTTPClient(Options{})
	t.Setenv("HTTP_PROXY", "http://127.0.0.1:9")
	t.Setenv("HTTPS_PROXY", "http://127.0.0.1:9")
	for _, u := range []string{
		"http://169.254.169.254/latest/meta-data",
		"http://127.0.0.1:3010",
		"http://10.0.0.1",
		"http://[::1]:8080",
		"http://[::ffff:127.0.0.1]/",
		"https://user:pass@93.184.216.34/",
		"https://93.184.216.34:8443/",
		"ftp://93.184.216.34/",
	} {
		_, err := c.Get(u)
		if !errors.Is(err, ErrBlockedEgress) {
			t.Errorf("%s: expected ErrBlockedEgress, got %v", u, err)
			continue
		}
		// http.Client prefixes the caller's own URL. The wrapped cause must be generic.
		var ue *url.Error
		if errors.As(err, &ue) && ue.Err.Error() != ErrBlockedEgress.Error() {
			t.Errorf("%s: cause is not generic: %v", u, ue.Err)
		}
	}
}

func TestEgressTransportIgnoresProxyEnv(t *testing.T) {
	t.Setenv("HTTP_PROXY", "http://proxy.invalid:3128")
	if NewSafeTransport(Options{}).inner.Proxy != nil {
		t.Fatal("proxy must be nil")
	}
}

func TestEgressRebindingBlockedAtDial(t *testing.T) {
	r := &fakeResolver{answers: [][]netip.Addr{{netip.MustParseAddr("93.184.216.34")}, {netip.MustParseAddr("127.0.0.1")}}}
	st := NewSafeTransport(Options{Resolver: r})
	// First answer is public, but the dial-time answer is loopback.
	r.calls = 1
	_, err := st.inner.DialContext(context.Background(), "tcp", "rebind.example:80")
	if !errors.Is(err, ErrBlockedEgress) {
		t.Fatalf("expected block, got %v", err)
	}
	// A mixed answer set is also blocked.
	r2 := &fakeResolver{answers: [][]netip.Addr{{netip.MustParseAddr("93.184.216.34"), netip.MustParseAddr("10.0.0.1")}}}
	st2 := NewSafeTransport(Options{Resolver: r2})
	if _, err := st2.inner.DialContext(context.Background(), "tcp", "mixed.example:80"); !errors.Is(err, ErrBlockedEgress) {
		t.Fatalf("expected block, got %v", err)
	}
}

type redirectRT struct{ to string }

func (r redirectRT) RoundTrip(req *http.Request) (*http.Response, error) {
	return &http.Response{
		StatusCode: http.StatusFound,
		Header:     http.Header{"Location": []string{r.to}},
		Body:       io.NopCloser(strings.NewReader("")),
		Request:    req,
	}, nil
}

func TestEgressRedirectRevalidated(t *testing.T) {
	opts := Options{}
	for _, to := range []string{"http://169.254.169.254/", "http://127.0.0.1/", "https://user:pw@93.184.216.34/"} {
		c := NewClientWithTransport(redirectRT{to: to}, opts)
		_, err := c.Get("https://93.184.216.34/start")
		if err == nil || !errors.Is(err, ErrBlockedEgress) {
			t.Errorf("redirect to %s must be blocked, got %v", to, err)
		}
	}
}

func TestEgressAllowedOrigins(t *testing.T) {
	opts := Options{AllowedOrigins: []string{"https://assets.r2.example"}}
	if err := opts.validateURL(mustURL(t, "https://assets.r2.example/a.css")); err != nil {
		t.Fatalf("configured origin must pass: %v", err)
	}
	if err := opts.validateURL(mustURL(t, "https://other.example/a.css")); !errors.Is(err, ErrBlockedEgress) {
		t.Fatalf("other origin must be blocked: %v", err)
	}
	c := NewClientWithTransport(redirectRT{to: "https://other.example/x"}, opts)
	if _, err := c.Get("https://assets.r2.example/a"); !errors.Is(err, ErrBlockedEgress) {
		t.Fatalf("redirect off the allowed origin must be blocked: %v", err)
	}
	custom := Options{AllowedOrigins: []string{"https://assets.r2.example:8443"}}
	if err := custom.validateURL(mustURL(t, "https://assets.r2.example:8443/a")); err != nil {
		t.Fatalf("configured origin port must pass: %v", err)
	}
}

func TestEgressRedirectCap(t *testing.T) {
	c := NewClientWithTransport(redirectRT{to: "https://93.184.216.34/again"}, Options{MaxRedirects: 2})
	if _, err := c.Get("https://93.184.216.34/"); !errors.Is(err, ErrBlockedEgress) {
		t.Fatalf("redirect loop must be capped: %v", err)
	}
}

func TestIsForbiddenIP(t *testing.T) {
	allowed := []string{"93.184.216.34", "2606:4700:4700::1111", "8.8.8.8"}
	blocked := []string{"100.64.0.1", "172.16.0.5", "192.168.1.1", "198.18.0.1", "192.0.2.1", "64:ff9b::127.0.0.1",
		"2001:db8::1", "fc00::1", "fe80::1", "127.0.0.1", "::1", "0.0.0.0", "169.254.169.254", "::ffff:10.0.0.1", "224.0.0.1"}
	for _, s := range allowed {
		if IsForbiddenIP(netip.MustParseAddr(s)) {
			t.Errorf("%s should be allowed", s)
		}
	}
	for _, s := range blocked {
		if !IsForbiddenIP(netip.MustParseAddr(s)) {
			t.Errorf("%s should be blocked", s)
		}
	}
	if !IsForbiddenIP(netip.Addr{}) {
		t.Error("invalid address must be blocked")
	}
}

func mustURL(t *testing.T, s string) *url.URL {
	t.Helper()
	u, err := url.Parse(s)
	if err != nil {
		t.Fatal(err)
	}
	return u
}
