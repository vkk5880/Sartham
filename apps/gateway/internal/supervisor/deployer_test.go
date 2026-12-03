package supervisor

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sartham/gateway/internal/egress"
)

type tarEntry struct {
	name     string
	body     string
	typeflag byte
	link     string
	mode     int64
}

func buildTarGz(t *testing.T, entries []tarEntry) []byte {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	for _, e := range entries {
		tf := e.typeflag
		if tf == 0 {
			tf = tar.TypeReg
		}
		mode := e.mode
		if mode == 0 {
			mode = 0o644
		}
		h := &tar.Header{Name: e.name, Typeflag: tf, Mode: mode, Linkname: e.link}
		if tf == tar.TypeReg {
			h.Size = int64(len(e.body))
		}
		if err := tw.WriteHeader(h); err != nil {
			t.Fatal(err)
		}
		if tf == tar.TypeReg {
			if _, err := tw.Write([]byte(e.body)); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func manifestFor(rev int64, url string, data []byte) ReleaseManifest {
	sum := sha256.Sum256(data)
	return ReleaseManifest{Revision: rev, SHA256: hex.EncodeToString(sum[:]), MigrationMode: MigrationModeNone,
		ArtifactURL: url, CreatedAt: time.Unix(1700000000, 0).UTC()}
}

// testDeployer builds a deployer in a temp dir. The plain client is the explicit test-only
// allowance that lets httptest loopback servers through; production uses the egress client.
func testDeployer(t *testing.T, mod func(*DeployerConfig)) (*ArtifactDeployer, string) {
	t.Helper()
	base := t.TempDir()
	cfg := DeployerConfig{
		BaseDir:    base,
		HTTPClient: &http.Client{Timeout: 5 * time.Second},
		FreeBytes:  func(string) (uint64, error) { return 1 << 40, nil },
	}
	if mod != nil {
		mod(&cfg)
	}
	d, err := NewArtifactDeployer(cfg)
	if err != nil {
		t.Fatal(err)
	}
	return d, base
}

func serve(t *testing.T, data []byte) *httptest.Server {
	t.Helper()
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write(data)
	}))
	t.Cleanup(s.Close)
	return s
}

func TestDeployerPullAndUnpackStripsEnvAndWiresZone3(t *testing.T) {
	data := buildTarGz(t, []tarEntry{
		{name: "./", typeflag: tar.TypeDir, mode: 0o755},
		{name: "server.js", body: "console.log(1)"},
		{name: "app/page.js", body: "page"},
		{name: ".env.production", body: "SECRET=1"},
		{name: "app/.env", body: "SECRET=2"},
		{name: "uploads/evil.txt", body: "should be replaced by symlink"},
	})
	srv := serve(t, data)
	d, base := testDeployer(t, nil)
	if err := os.MkdirAll(filepath.Join(base, "shared"), 0o755); err != nil {
		t.Fatal(err)
	}
	dir, err := d.PullAndUnpack(context.Background(), manifestFor(43, srv.URL+"/rev_43.tar.gz", data))
	if err != nil {
		t.Fatal(err)
	}
	if dir != filepath.Join(base, "releases", "rev_43") || dir != d.ReleaseDirPath(43) {
		t.Fatalf("dir = %s", dir)
	}
	if b, _ := os.ReadFile(filepath.Join(dir, "app", "page.js")); string(b) != "page" {
		t.Fatalf("page.js = %q", b)
	}
	if _, err := os.Lstat(filepath.Join(dir, "app", ".env")); !os.IsNotExist(err) {
		t.Fatalf("app/.env must be stripped: %v", err)
	}
	if _, err := os.Lstat(filepath.Join(dir, ".env.production")); !os.IsNotExist(err) {
		t.Fatalf(".env.production must be stripped: %v", err)
	}
	for _, name := range []string{"data", "uploads", "themes", "plugins", "telemetry", ".installed", ".env"} {
		got, err := os.Readlink(filepath.Join(dir, name))
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if want := filepath.Join(base, "shared", name); got != want {
			t.Fatalf("%s -> %s, want %s", name, got, want)
		}
	}
	entries, _ := os.ReadDir(filepath.Join(base, "releases"))
	if len(entries) != 1 {
		t.Fatalf("staging leftovers: %v", entries)
	}
}

func TestDeployerRejectsTarSlip(t *testing.T) {
	cases := map[string][]tarEntry{
		"dotdot":         {{name: "../../etc/cron", body: "x"}},
		"nested dotdot":  {{name: "a/../../evil", body: "x"}},
		"absolute":       {{name: "/etc/passwd", body: "x"}},
		"backslash":      {{name: `a\..\evil`, body: "x"}},
		"symlink escape": {{name: "link", typeflag: tar.TypeSymlink, link: "../../outside"}},
		"symlink abs":    {{name: "link", typeflag: tar.TypeSymlink, link: "/etc"}},
		"symlink chain": {
			{name: "d", typeflag: tar.TypeSymlink, link: "."},
			{name: "d/d/d/l", typeflag: tar.TypeSymlink, link: "../../.."},
		},
	}
	for name, entries := range cases {
		t.Run(name, func(t *testing.T) {
			data := buildTarGz(t, entries)
			srv := serve(t, data)
			d, base := testDeployer(t, nil)
			_, err := d.PullAndUnpack(context.Background(), manifestFor(7, srv.URL, data))
			if !errors.Is(err, ErrTarSlipDetected) {
				t.Fatalf("err = %v, want ErrTarSlipDetected", err)
			}
			if _, err := os.Lstat(d.ReleaseDirPath(7)); !os.IsNotExist(err) {
				t.Fatalf("release dir must not exist: %v", err)
			}
			// Nothing may exist anywhere except the empty releases dir under base.
			var found []string
			_ = filepath.WalkDir(filepath.Dir(base), func(p string, _ os.DirEntry, _ error) error {
				rel, _ := filepath.Rel(filepath.Dir(base), p)
				found = append(found, rel)
				return nil
			})
			for _, f := range found {
				if strings.Contains(f, "evil") || strings.Contains(f, "cron") || f == "outside" {
					t.Fatalf("file written outside: %s", f)
				}
			}
			entries, _ := os.ReadDir(filepath.Join(base, "releases"))
			if len(entries) != 0 {
				t.Fatalf("staging not cleaned: %v", entries)
			}
		})
	}
}

func TestDeployerRejectsSpecialEntries(t *testing.T) {
	for name, e := range map[string]tarEntry{
		"fifo":     {name: "p", typeflag: tar.TypeFifo},
		"chardev":  {name: "c", typeflag: tar.TypeChar},
		"hardlink": {name: "h", typeflag: tar.TypeLink, link: "server.js"},
	} {
		t.Run(name, func(t *testing.T) {
			data := buildTarGz(t, []tarEntry{{name: "server.js", body: "x"}, e})
			srv := serve(t, data)
			d, _ := testDeployer(t, nil)
			_, err := d.PullAndUnpack(context.Background(), manifestFor(8, srv.URL, data))
			if !errors.Is(err, ErrUnsupportedTarEntry) {
				t.Fatalf("err = %v", err)
			}
		})
	}
}

func TestDeployerRejectsSHA256Mismatch(t *testing.T) {
	data := buildTarGz(t, []tarEntry{{name: "a", body: "a"}})
	srv := serve(t, data)
	d, _ := testDeployer(t, nil)
	m := manifestFor(9, srv.URL, []byte("other"))
	_, err := d.PullAndUnpack(context.Background(), m)
	if !errors.Is(err, ErrArtifactSHA256Mismatch) {
		t.Fatalf("err = %v", err)
	}
	if _, err := os.Lstat(d.ReleaseDirPath(9)); !os.IsNotExist(err) {
		t.Fatal("release must not exist")
	}
	entries, _ := os.ReadDir(d.ReleasesDir())
	if len(entries) != 0 {
		t.Fatalf("temp download leftover: %v", entries)
	}
}

func TestDeployerSizeCaps(t *testing.T) {
	big := buildTarGz(t, []tarEntry{{name: "a", body: strings.Repeat("A", 4096)}})
	t.Run("archive download cap", func(t *testing.T) {
		raw := bytes.Repeat([]byte{0}, 5000)
		srv := serve(t, raw)
		d, _ := testDeployer(t, func(c *DeployerConfig) { c.MaxArchiveBytes = 1000 })
		_, err := d.PullAndUnpack(context.Background(), manifestFor(1, srv.URL, raw))
		if !errors.Is(err, ErrArtifactDownloadFailed) {
			t.Fatalf("err = %v", err)
		}
	})
	t.Run("single file cap", func(t *testing.T) {
		srv := serve(t, big)
		d, _ := testDeployer(t, func(c *DeployerConfig) { c.MaxSingleFileBytes = 100 })
		_, err := d.PullAndUnpack(context.Background(), manifestFor(2, srv.URL, big))
		if !errors.Is(err, ErrArtifactTooLarge) {
			t.Fatalf("err = %v", err)
		}
	})
	t.Run("total extracted cap", func(t *testing.T) {
		data := buildTarGz(t, []tarEntry{{name: "a", body: strings.Repeat("A", 600)}, {name: "b", body: strings.Repeat("B", 600)}})
		srv := serve(t, data)
		d, _ := testDeployer(t, func(c *DeployerConfig) { c.MaxArchiveBytes = 1000; c.MaxSingleFileBytes = 1000 })
		_, err := d.PullAndUnpack(context.Background(), manifestFor(3, srv.URL, data))
		if !errors.Is(err, ErrArtifactTooLarge) {
			t.Fatalf("err = %v", err)
		}
		if _, err := os.Lstat(d.ReleaseDirPath(3)); !os.IsNotExist(err) {
			t.Fatal("release must not exist")
		}
	})
}

func TestDeployerDiskHeadroomPreflight(t *testing.T) {
	data := buildTarGz(t, []tarEntry{{name: "a", body: "a"}})
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { hits.Add(1); _, _ = w.Write(data) }))
	defer srv.Close()
	d, _ := testDeployer(t, func(c *DeployerConfig) { c.FreeBytes = func(string) (uint64, error) { return 10, nil } })
	_, err := d.PullAndUnpack(context.Background(), manifestFor(4, srv.URL, data))
	if !errors.Is(err, ErrInsufficientDiskSpace) {
		t.Fatalf("err = %v", err)
	}
	if hits.Load() != 0 {
		t.Fatal("must not download without headroom")
	}
}

func TestDeployerDownloadFailureAndExistingRelease(t *testing.T) {
	data := buildTarGz(t, []tarEntry{{name: "a", body: "a"}})
	bad := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { http.Error(w, "no", 404) }))
	defer bad.Close()
	d, _ := testDeployer(t, nil)
	if _, err := d.PullAndUnpack(context.Background(), manifestFor(5, bad.URL, data)); !errors.Is(err, ErrArtifactDownloadFailed) {
		t.Fatalf("err = %v", err)
	}
	good := serve(t, data)
	if _, err := d.PullAndUnpack(context.Background(), manifestFor(5, good.URL, data)); err != nil {
		t.Fatal(err)
	}
	if _, err := d.PullAndUnpack(context.Background(), manifestFor(5, good.URL, data)); !errors.Is(err, ErrReleaseExists) {
		t.Fatalf("err = %v", err)
	}
	if _, err := d.PullAndUnpack(context.Background(), ReleaseManifest{}); !errors.Is(err, ErrInvalidReleaseManifest) {
		t.Fatalf("err = %v", err)
	}
}

func TestDeployerDefaultClientBlocksSSRF(t *testing.T) {
	data := buildTarGz(t, []tarEntry{{name: "a", body: "a"}})
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { hits.Add(1); _, _ = w.Write(data) }))
	defer srv.Close()
	d, err := NewArtifactDeployer(DeployerConfig{BaseDir: t.TempDir(), FreeBytes: func(string) (uint64, error) { return 1 << 40, nil }})
	if err != nil {
		t.Fatal(err)
	}
	_, err = d.PullAndUnpack(context.Background(), manifestFor(6, srv.URL, data))
	if !errors.Is(err, ErrArtifactDownloadFailed) || !errors.Is(err, egress.ErrBlockedEgress) {
		t.Fatalf("err = %v", err)
	}
	if hits.Load() != 0 {
		t.Fatal("loopback must not be contacted by the default client")
	}
	if strings.Contains(err.Error(), srv.URL) {
		t.Fatalf("error leaks URL: %v", err)
	}
}

func TestDeployerAlternatePoolPorts(t *testing.T) {
	d, _ := testDeployer(t, nil)
	slot, ports := d.AlternatePoolPorts(PoolA, 3)
	if slot != PoolB || !reflect.DeepEqual(ports, []int{3020, 3021, 3022}) {
		t.Fatalf("got %v %v", slot, ports)
	}
	slot, ports = d.AlternatePoolPorts(PoolB, 3)
	if slot != PoolA || !reflect.DeepEqual(ports, []int{3010, 3011, 3012}) {
		t.Fatalf("got %v %v", slot, ports)
	}
	if got := d.PortsForPool(PoolSlotA, 2); !reflect.DeepEqual(got, []int{3010, 3011}) {
		t.Fatalf("got %v", got)
	}
	if got := d.PortsForPool(PoolSlotB, 0); len(got) != 0 {
		t.Fatalf("got %v", got)
	}
	if got := d.PortsForPool("bogus", 2); got != nil {
		t.Fatalf("got %v", got)
	}
	if got := d.PortsForPool(PoolSlotA, 11); got != nil {
		t.Fatalf("pool overlap must be refused, got %v", got)
	}
}

func healthServer(t *testing.T, status int) *httptest.Server {
	t.Helper()
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/health" {
			http.NotFound(w, r)
			return
		}
		w.WriteHeader(status)
	}))
	t.Cleanup(s.Close)
	return s
}

func TestDeployerPollWorkersHealth(t *testing.T) {
	fast := func(c *DeployerConfig) {
		c.HealthTimeout = 300 * time.Millisecond
		c.HealthPollPeriod = 10 * time.Millisecond
	}
	d, _ := testDeployer(t, fast)
	a, b, c := healthServer(t, 200), healthServer(t, 200), healthServer(t, 200)
	if err := d.PollWorkersHealth(context.Background(), []string{a.URL, b.URL, c.URL}); err != nil {
		t.Fatal(err)
	}
	bad := healthServer(t, 503)
	err := d.PollWorkersHealth(context.Background(), []string{a.URL, bad.URL, c.URL})
	if !errors.Is(err, ErrWorkerHealthCheckFailed) {
		t.Fatalf("err = %v", err)
	}
	if err := d.PollWorkersHealth(context.Background(), nil); !errors.Is(err, ErrWorkerHealthCheckFailed) {
		t.Fatalf("empty endpoints must fail closed: %v", err)
	}
	if err := d.PollWorkersHealth(context.Background(), []string{"http://127.0.0.1:1"}); !errors.Is(err, ErrWorkerHealthCheckFailed) {
		t.Fatalf("unreachable must fail: %v", err)
	}
}

func TestDeployerPollWorkersHealthRecovers(t *testing.T) {
	var n atomic.Int32
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if n.Add(1) < 3 {
			w.WriteHeader(503)
		}
	}))
	defer s.Close()
	d, _ := testDeployer(t, func(c *DeployerConfig) { c.HealthPollPeriod = 5 * time.Millisecond })
	if err := d.PollWorkersHealth(context.Background(), []string{s.URL}); err != nil {
		t.Fatal(err)
	}
}

func TestDeployerPollWorkersHealthContextCancel(t *testing.T) {
	d, _ := testDeployer(t, nil)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	bad := healthServer(t, 503)
	if err := d.PollWorkersHealth(ctx, []string{bad.URL}); !errors.Is(err, ErrWorkerHealthCheckFailed) {
		t.Fatalf("err = %v", err)
	}
}

func TestDeployerSwitchCurrentSymlinkAndPrune(t *testing.T) {
	d, base := testDeployer(t, nil)
	if err := d.SwitchCurrentSymlink(1); err == nil {
		t.Fatal("switching to a missing release must fail")
	}
	for rev := int64(1); rev <= 5; rev++ {
		data := buildTarGz(t, []tarEntry{{name: "server.js", body: fmt.Sprint(rev)}})
		srv := serve(t, data)
		if _, err := d.PullAndUnpack(context.Background(), manifestFor(rev, srv.URL, data)); err != nil {
			t.Fatal(err)
		}
		if err := d.SwitchCurrentSymlink(rev); err != nil {
			t.Fatal(err)
		}
		got, err := os.Readlink(d.CurrentLinkPath())
		if err != nil || got != d.ReleaseDirPath(rev) {
			t.Fatalf("current = %q %v", got, err)
		}
	}
	if _, err := os.Lstat(filepath.Join(base, "current.tmp.5")); !os.IsNotExist(err) {
		t.Fatal("temp symlink must not remain")
	}
	removed, err := d.PruneOldReleases(DefaultKeepReleases)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(removed, []int64{2, 1}) {
		t.Fatalf("removed = %v", removed)
	}
	entries, _ := os.ReadDir(d.ReleasesDir())
	var names []string
	for _, e := range entries {
		names = append(names, e.Name())
	}
	if !reflect.DeepEqual(names, []string{"rev_3", "rev_4", "rev_5"}) {
		t.Fatalf("names = %v", names)
	}
	if _, err := d.PruneOldReleases(0); err == nil {
		t.Fatal("keepCount < 1 must fail")
	}
}

func TestDeployerPrunePreservesActiveCurrent(t *testing.T) {
	d, _ := testDeployer(t, nil)
	for rev := int64(1); rev <= 5; rev++ {
		if err := os.MkdirAll(d.ReleaseDirPath(rev), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.MkdirAll(filepath.Join(d.ReleasesDir(), "rev_x"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := d.SwitchCurrentSymlink(1); err != nil {
		t.Fatal(err)
	}
	removed, err := d.PruneOldReleases(3)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(removed, []int64{2}) {
		t.Fatalf("removed = %v", removed)
	}
	if _, err := os.Stat(d.ReleaseDirPath(1)); err != nil {
		t.Fatal("active release must survive")
	}
	if _, err := os.Stat(filepath.Join(d.ReleasesDir(), "rev_x")); err != nil {
		t.Fatal("non-release entries must be untouched")
	}
}

func TestNewArtifactDeployerDefaults(t *testing.T) {
	d, err := NewArtifactDeployer(DeployerConfig{BaseDir: "/nonexistent-base"})
	if err != nil {
		t.Fatal(err)
	}
	if d.ReleasesDir() != "/nonexistent-base/releases" || d.SharedDir() != "/nonexistent-base/shared" || d.CurrentLinkPath() != "/nonexistent-base/current" {
		t.Fatalf("%s %s %s", d.ReleasesDir(), d.SharedDir(), d.CurrentLinkPath())
	}
	if _, err := NewArtifactDeployer(DeployerConfig{BaseDir: "relative"}); err == nil {
		t.Fatal("relative base must be rejected")
	}
	d, _ = NewArtifactDeployer(DeployerConfig{})
	if d.ReleasesDir() != "/var/cms/releases" {
		t.Fatalf("default base = %s", d.ReleasesDir())
	}
}
