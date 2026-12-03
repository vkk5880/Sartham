// Package egress is the post-DNS SSRF firewall for every outbound HTTP call
// the gateway makes on its own behalf.
//
// The destination IP is validated after resolution, again on the connected
// socket (net.Dialer.Control), and on every redirect hop. Errors are generic:
// they never carry an IP, a port or a DNS answer.
package egress

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// ErrBlockedEgress is returned (wrapped or direct) for every blocked destination.
var ErrBlockedEgress = errors.New("egress: destination is not allowed")

// Resolver resolves a host to IP addresses. *net.Resolver satisfies it.
type Resolver interface {
	LookupNetIP(ctx context.Context, network, host string) ([]netip.Addr, error)
}

// Options configures the safe transport and client.
type Options struct {
	// AllowedOrigins, when non-empty, limits requests (and redirects) to these
	// scheme://host[:port] origins.
	AllowedOrigins []string
	// AllowedPorts adds ports to the default 80 and 443.
	AllowedPorts []int
	// Resolver defaults to net.DefaultResolver.
	Resolver Resolver
	// MaxRedirects defaults to 3.
	MaxRedirects int
	// Timeout is the overall client timeout. Defaults to 10 seconds.
	Timeout time.Duration
}

var forbiddenPrefixes = mustPrefixes(
	"0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16",
	"172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16",
	"198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4",
	"::/128", "::1/128", "64:ff9b::/96", "64:ff9b:1::/48", "100::/64", "2001::/32",
	"2001:db8::/32", "2002::/16", "fc00::/7", "fe80::/10", "ff00::/8",
)

func mustPrefixes(ss ...string) []netip.Prefix {
	out := make([]netip.Prefix, len(ss))
	for i, s := range ss {
		out[i] = netip.MustParsePrefix(s)
	}
	return out
}

// IsForbiddenIP reports whether ip is in a private, loopback, link-local,
// metadata, documentation, transition or otherwise non-public range.
// IPv4-mapped IPv6 addresses are unmapped first. An invalid address is forbidden.
func IsForbiddenIP(ip netip.Addr) bool {
	if !ip.IsValid() {
		return true
	}
	ip = ip.Unmap().WithZone("")
	if ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() ||
		ip.IsMulticast() || ip.IsUnspecified() || ip.IsInterfaceLocalMulticast() {
		return true
	}
	for _, p := range forbiddenPrefixes {
		if p.Contains(ip) {
			return true
		}
	}
	return false
}

func (o Options) withDefaults() Options {
	if o.Resolver == nil {
		o.Resolver = net.DefaultResolver
	}
	if o.MaxRedirects <= 0 {
		o.MaxRedirects = 3
	}
	if o.Timeout <= 0 {
		o.Timeout = 10 * time.Second
	}
	return o
}

func originOf(u *url.URL) string {
	return strings.ToLower(u.Scheme) + "://" + strings.ToLower(u.Host)
}

func (o Options) portAllowed(u *url.URL) bool {
	p := u.Port()
	if p == "" {
		return true
	}
	n, err := strconv.Atoi(p)
	if err != nil {
		return false
	}
	if (u.Scheme == "http" && n == 80) || (u.Scheme == "https" && n == 443) {
		return true
	}
	for _, a := range o.AllowedPorts {
		if a == n {
			return true
		}
	}
	// An explicitly allowed origin carries its own port.
	return o.originAllowed(u) && len(o.AllowedOrigins) > 0
}

func (o Options) originAllowed(u *url.URL) bool {
	if len(o.AllowedOrigins) == 0 {
		return true
	}
	got := originOf(u)
	for _, a := range o.AllowedOrigins {
		if strings.EqualFold(strings.TrimRight(a, "/"), got) {
			return true
		}
	}
	return false
}

// validateURL applies the scheme, userinfo, origin, port and literal-IP rules.
func (o Options) validateURL(u *url.URL) error {
	if u == nil || (u.Scheme != "http" && u.Scheme != "https") || u.User != nil || u.Hostname() == "" {
		return ErrBlockedEgress
	}
	if !o.originAllowed(u) || !o.portAllowed(u) {
		return ErrBlockedEgress
	}
	if ip, err := netip.ParseAddr(u.Hostname()); err == nil && IsForbiddenIP(ip) {
		return ErrBlockedEgress
	}
	return nil
}

// SafeTransport validates every request URL and every dialed socket.
type SafeTransport struct {
	opts  Options
	inner *http.Transport
}

// NewSafeTransport builds the transport. It never uses proxy environment variables.
func NewSafeTransport(opts Options) *SafeTransport {
	opts = opts.withDefaults()
	st := &SafeTransport{opts: opts}
	dialer := &net.Dialer{
		Timeout:   5 * time.Second,
		KeepAlive: 30 * time.Second,
		Control:   controlCheck,
	}
	st.inner = &http.Transport{
		Proxy:                 nil,
		DialContext:           st.dialContext(dialer),
		TLSHandshakeTimeout:   5 * time.Second,
		ResponseHeaderTimeout: opts.Timeout,
		MaxIdleConns:          32,
		IdleConnTimeout:       30 * time.Second,
		ForceAttemptHTTP2:     true,
	}
	return st
}

// controlCheck re-validates the actual peer address of the socket.
func controlCheck(_, address string, _ syscall.RawConn) error {
	host, _, err := net.SplitHostPort(address)
	if err != nil {
		return ErrBlockedEgress
	}
	ip, err := netip.ParseAddr(host)
	if err != nil || IsForbiddenIP(ip) {
		return ErrBlockedEgress
	}
	return nil
}

func (s *SafeTransport) dialContext(d *net.Dialer) func(context.Context, string, string) (net.Conn, error) {
	return func(ctx context.Context, network, addr string) (net.Conn, error) {
		host, port, err := net.SplitHostPort(addr)
		if err != nil {
			return nil, ErrBlockedEgress
		}
		var ips []netip.Addr
		if ip, perr := netip.ParseAddr(host); perr == nil {
			ips = []netip.Addr{ip}
		} else {
			ips, err = s.opts.Resolver.LookupNetIP(ctx, "ip", host)
			if err != nil || len(ips) == 0 {
				return nil, ErrBlockedEgress
			}
		}
		for _, ip := range ips {
			if IsForbiddenIP(ip) {
				return nil, ErrBlockedEgress
			}
		}
		var lastErr error = ErrBlockedEgress
		for _, ip := range ips {
			conn, derr := d.DialContext(ctx, network, net.JoinHostPort(ip.Unmap().String(), port))
			if derr == nil {
				return conn, nil
			}
			if errors.Is(derr, ErrBlockedEgress) {
				return nil, ErrBlockedEgress
			}
			lastErr = errors.New("egress: connection failed")
		}
		return nil, lastErr
	}
}

// RoundTrip validates the URL, then delegates.
func (s *SafeTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	if err := s.opts.validateURL(req.URL); err != nil {
		return nil, err
	}
	resp, err := s.inner.RoundTrip(req)
	if err != nil {
		if errors.Is(err, ErrBlockedEgress) {
			return nil, ErrBlockedEgress
		}
		return nil, err
	}
	return resp, nil
}

// CloseIdleConnections releases idle sockets.
func (s *SafeTransport) CloseIdleConnections() { s.inner.CloseIdleConnections() }

// NewSafeHTTPClient returns a client that re-validates every redirect hop.
func NewSafeHTTPClient(opts Options) *http.Client {
	opts = opts.withDefaults()
	return NewClientWithTransport(NewSafeTransport(opts), opts)
}

// NewClientWithTransport applies the redirect policy to a caller-supplied
// transport. It exists so redirect handling can be exercised without a socket.
func NewClientWithTransport(rt http.RoundTripper, opts Options) *http.Client {
	opts = opts.withDefaults()
	return &http.Client{
		Transport: rt,
		Timeout:   opts.Timeout,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) > opts.MaxRedirects {
				return ErrBlockedEgress
			}
			return opts.validateURL(req.URL)
		},
	}
}
