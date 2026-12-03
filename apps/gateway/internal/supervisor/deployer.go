package supervisor

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/sartham/gateway/internal/egress"
)

// PoolSlot names one of the two alternating worker pools.
type PoolSlot string

const (
	PoolSlotA PoolSlot = "pool_a"
	PoolSlotB PoolSlot = "pool_b"
	PoolA              = PoolSlotA
	PoolB              = PoolSlotB
)

// Deployer defaults.
const (
	DefaultPoolABasePort          = 3010
	DefaultPoolBBasePort          = 3020
	DefaultKeepReleases           = 3
	DefaultArtifactFetchTimeout   = 60 * time.Second
	DefaultMaxArchiveBytes        = int64(512 << 20)
	DefaultMaxSingleFileBytes     = int64(128 << 20)
	DefaultDeployHealthTimeout    = 30 * time.Second
	DefaultDeployHealthPollPeriod = 50 * time.Millisecond

	// DefaultDeployBaseDir is the production layout root (releases/, shared/, current).
	DefaultDeployBaseDir = "/var/cms"

	poolPortSpan       = DefaultPoolBBasePort - DefaultPoolABasePort
	maxArchiveEntries  = 200000
	healthRequestLimit = 2 * time.Second
)

// Deployer errors.
var (
	ErrTarSlipDetected         = errors.New("supervisor: tar-slip detected in artifact")
	ErrUnsupportedTarEntry     = errors.New("supervisor: unsupported tar entry in artifact")
	ErrArtifactDownloadFailed  = errors.New("supervisor: artifact download failed")
	ErrWorkerHealthCheckFailed = errors.New("supervisor: worker health check failed")
	ErrArtifactTooLarge        = errors.New("supervisor: artifact exceeds size limit")
	ErrReleaseExists           = errors.New("supervisor: release already exists")
)

// zone3Links are linked from every release into SharedDir.
var zone3Links = []string{"data", "uploads", "themes", "plugins", "telemetry", ".installed", ".env"}

// DeployerConfig configures an ArtifactDeployer. Zero values take production defaults.
type DeployerConfig struct {
	// BaseDir is the layout root. Default /var/cms. Must be absolute.
	BaseDir string
	// ReleasesDir, SharedDir and CurrentLink default to BaseDir/releases, BaseDir/shared and BaseDir/current.
	ReleasesDir string
	SharedDir   string
	CurrentLink string
	// HTTPClient pulls artifacts. Default is the SSRF-safe egress client. A client that is not
	// SSRF-safe may only be injected here (tests).
	HTTPClient   *http.Client
	FetchTimeout time.Duration
	// MaxArchiveBytes caps the download and the total extracted bytes. MaxSingleFileBytes caps one file.
	MaxArchiveBytes    int64
	MaxSingleFileBytes int64
	// HealthClient probes workers on loopback. Default is a plain client with a short timeout.
	HealthClient     *http.Client
	HealthTimeout    time.Duration
	HealthPollPeriod time.Duration
	// FreeBytes overrides the free-space provider used by the disk preflight.
	FreeBytes func(path string) (uint64, error)
}

// ArtifactDeployer pulls, verifies and unpacks releases and manages current/pools.
type ArtifactDeployer struct {
	cfg DeployerConfig
}

// NewArtifactDeployer applies defaults and validates the configured paths. It touches no disk.
func NewArtifactDeployer(cfg DeployerConfig) (*ArtifactDeployer, error) {
	if cfg.BaseDir == "" {
		cfg.BaseDir = DefaultDeployBaseDir
	}
	if !filepath.IsAbs(cfg.BaseDir) {
		return nil, errors.New("supervisor: deployer base dir must be absolute")
	}
	cfg.BaseDir = filepath.Clean(cfg.BaseDir)
	if cfg.ReleasesDir == "" {
		cfg.ReleasesDir = filepath.Join(cfg.BaseDir, "releases")
	}
	if cfg.SharedDir == "" {
		cfg.SharedDir = filepath.Join(cfg.BaseDir, "shared")
	}
	if cfg.CurrentLink == "" {
		cfg.CurrentLink = filepath.Join(cfg.BaseDir, "current")
	}
	for _, p := range []string{cfg.ReleasesDir, cfg.SharedDir, cfg.CurrentLink} {
		if !filepath.IsAbs(p) {
			return nil, errors.New("supervisor: deployer paths must be absolute")
		}
	}
	cfg.ReleasesDir, cfg.SharedDir, cfg.CurrentLink = filepath.Clean(cfg.ReleasesDir), filepath.Clean(cfg.SharedDir), filepath.Clean(cfg.CurrentLink)
	if cfg.FetchTimeout <= 0 {
		cfg.FetchTimeout = DefaultArtifactFetchTimeout
	}
	if cfg.MaxArchiveBytes <= 0 {
		cfg.MaxArchiveBytes = DefaultMaxArchiveBytes
	}
	if cfg.MaxSingleFileBytes <= 0 {
		cfg.MaxSingleFileBytes = DefaultMaxSingleFileBytes
	}
	if cfg.HealthTimeout <= 0 {
		cfg.HealthTimeout = DefaultDeployHealthTimeout
	}
	if cfg.HealthPollPeriod <= 0 {
		cfg.HealthPollPeriod = DefaultDeployHealthPollPeriod
	}
	if cfg.HTTPClient == nil {
		cfg.HTTPClient = egress.NewSafeHTTPClient(egress.Options{Timeout: cfg.FetchTimeout})
	}
	if cfg.HealthClient == nil {
		cfg.HealthClient = &http.Client{Timeout: healthRequestLimit}
	}
	if cfg.FreeBytes == nil {
		cfg.FreeBytes = osFreeBytes
	}
	return &ArtifactDeployer{cfg: cfg}, nil
}

// ReleasesDir returns the directory holding rev_N release directories.
func (d *ArtifactDeployer) ReleasesDir() string { return d.cfg.ReleasesDir }

// SharedDir returns the Zone 3 directory linked into every release.
func (d *ArtifactDeployer) SharedDir() string { return d.cfg.SharedDir }

// CurrentLinkPath returns the path of the current symlink.
func (d *ArtifactDeployer) CurrentLinkPath() string { return d.cfg.CurrentLink }

// ReleaseDirPath returns the directory of revision.
func (d *ArtifactDeployer) ReleaseDirPath(revision int64) string {
	return filepath.Join(d.cfg.ReleasesDir, "rev_"+strconv.FormatInt(revision, 10))
}

// AlternatePoolPorts returns the pool opposite to active and its worker ports. An unknown
// active slot yields Pool A. It returns nil ports when workerCount is outside 1..10.
func (d *ArtifactDeployer) AlternatePoolPorts(active PoolSlot, workerCount int) (PoolSlot, []int) {
	next := PoolSlotA
	if active == PoolSlotA {
		next = PoolSlotB
	}
	return next, d.PortsForPool(next, workerCount)
}

// PortsForPool returns the contiguous worker ports of slot. It returns nil for an unknown slot
// or a workerCount outside 1..10, because a larger pool would overlap the other pool's range.
func (d *ArtifactDeployer) PortsForPool(slot PoolSlot, workerCount int) []int {
	var base int
	switch slot {
	case PoolSlotA:
		base = DefaultPoolABasePort
	case PoolSlotB:
		base = DefaultPoolBBasePort
	default:
		return nil
	}
	if workerCount < 1 || workerCount > poolPortSpan {
		return nil
	}
	ports := make([]int, workerCount)
	for i := range ports {
		ports[i] = base + i
	}
	return ports
}

// PullAndUnpack downloads the artifact, verifies its SHA-256, unpacks it into a staging
// directory, wires the Zone 3 links and renames it to rev_N. It returns the release directory.
// On any failure nothing remains on disk.
func (d *ArtifactDeployer) PullAndUnpack(ctx context.Context, m ReleaseManifest) (string, error) {
	if err := ValidateReleaseManifest(m); err != nil {
		return "", err
	}
	final := d.ReleaseDirPath(m.Revision)
	if _, err := os.Lstat(final); err == nil {
		return "", fmt.Errorf("%w: rev_%d", ErrReleaseExists, m.Revision)
	}
	if err := os.MkdirAll(d.cfg.ReleasesDir, 0o755); err != nil {
		return "", fmt.Errorf("supervisor: create releases dir: %w", err)
	}
	if err := EnsureDiskHeadroomWith([]string{d.cfg.ReleasesDir}, MinFreeBytes, d.cfg.FreeBytes); err != nil {
		return "", err
	}
	tmp, err := os.CreateTemp(d.cfg.ReleasesDir, fmt.Sprintf(".rev_%d.tar.gz-*", m.Revision))
	if err != nil {
		return "", fmt.Errorf("supervisor: create download file: %w", err)
	}
	defer func() { _ = tmp.Close(); _ = os.Remove(tmp.Name()) }()
	if err := d.download(ctx, m.ArtifactURL, tmp); err != nil {
		return "", err
	}
	if _, err := tmp.Seek(0, io.SeekStart); err != nil {
		return "", fmt.Errorf("supervisor: rewind download: %w", err)
	}
	if _, err := VerifyArtifactSHA256(tmp, m.SHA256); err != nil {
		return "", err
	}
	if _, err := tmp.Seek(0, io.SeekStart); err != nil {
		return "", fmt.Errorf("supervisor: rewind download: %w", err)
	}
	stage, err := os.MkdirTemp(d.cfg.ReleasesDir, fmt.Sprintf(".rev_%d.stage-", m.Revision))
	if err != nil {
		return "", fmt.Errorf("supervisor: create staging dir: %w", err)
	}
	if err := d.unpack(tmp, stage); err != nil {
		_ = os.RemoveAll(stage)
		return "", err
	}
	if err := d.wireZone3(stage); err != nil {
		_ = os.RemoveAll(stage)
		return "", err
	}
	if err := os.Rename(stage, final); err != nil {
		_ = os.RemoveAll(stage)
		return "", fmt.Errorf("supervisor: publish release: %w", err)
	}
	return final, nil
}

// download streams the artifact into dst, bounded by MaxArchiveBytes. Errors never echo the URL.
func (d *ArtifactDeployer) download(ctx context.Context, rawURL string, dst *os.File) error {
	ctx, cancel := context.WithTimeout(ctx, d.cfg.FetchTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return fmt.Errorf("%w: bad request", ErrArtifactDownloadFailed)
	}
	resp, err := d.cfg.HTTPClient.Do(req)
	if err != nil {
		var ue *url.Error
		if errors.As(err, &ue) {
			err = ue.Err
		}
		return fmt.Errorf("%w: %w", ErrArtifactDownloadFailed, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("%w: status %d", ErrArtifactDownloadFailed, resp.StatusCode)
	}
	if resp.ContentLength > d.cfg.MaxArchiveBytes {
		return fmt.Errorf("%w: archive exceeds %d bytes", ErrArtifactDownloadFailed, d.cfg.MaxArchiveBytes)
	}
	n, err := io.Copy(dst, io.LimitReader(resp.Body, d.cfg.MaxArchiveBytes+1))
	if err != nil {
		return fmt.Errorf("%w: read body: %v", ErrArtifactDownloadFailed, err)
	}
	if n > d.cfg.MaxArchiveBytes {
		return fmt.Errorf("%w: archive exceeds %d bytes", ErrArtifactDownloadFailed, d.cfg.MaxArchiveBytes)
	}
	return nil
}

func isEnvName(name string) bool {
	for _, seg := range strings.Split(name, "/") {
		if strings.HasPrefix(seg, ".env") {
			return true
		}
	}
	return false
}

func tarSlip(reason string) error { return fmt.Errorf("%w: %s", ErrTarSlipDetected, reason) }

// cleanEntryName validates a tar entry name lexically and returns the clean relative path
// ("" for the archive root).
func cleanEntryName(name string) (string, error) {
	if strings.ContainsAny(name, "\\\x00") {
		return "", tarSlip("illegal character in entry name")
	}
	if strings.HasPrefix(name, "/") {
		return "", tarSlip("absolute entry name")
	}
	for _, seg := range strings.Split(name, "/") {
		if seg == ".." {
			return "", tarSlip("parent reference in entry name")
		}
	}
	c := path.Clean(name)
	if c == "." {
		return "", nil
	}
	return c, nil
}

// checkSymlinkTarget lexically validates a symlink target relative to the link's directory.
func checkSymlinkTarget(name, target string) error {
	if target == "" || strings.ContainsAny(target, "\\\x00") || strings.HasPrefix(target, "/") {
		return tarSlip("symlink target is absolute or malformed")
	}
	resolved := path.Join(path.Dir(name), target)
	if resolved == ".." || strings.HasPrefix(resolved, "../") {
		return tarSlip("symlink target escapes the release")
	}
	return nil
}

func isRootEscape(err error) bool {
	return err != nil && strings.Contains(err.Error(), "path escapes")
}

// unpack extracts a gzip tar into dir through an os.Root so no write can leave dir.
func (d *ArtifactDeployer) unpack(src io.Reader, dir string) error {
	gz, err := gzip.NewReader(src)
	if err != nil {
		return fmt.Errorf("%w: not a gzip archive", ErrUnsupportedTarEntry)
	}
	defer gz.Close()
	root, err := os.OpenRoot(dir)
	if err != nil {
		return fmt.Errorf("supervisor: open staging root: %w", err)
	}
	defer root.Close()

	tr := tar.NewReader(gz)
	var total int64
	for count := 0; ; count++ {
		hdr, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return fmt.Errorf("%w: corrupt tar stream", ErrUnsupportedTarEntry)
		}
		if count >= maxArchiveEntries {
			return fmt.Errorf("%w: too many entries", ErrArtifactTooLarge)
		}
		name, err := cleanEntryName(hdr.Name)
		if err != nil {
			return err
		}
		switch hdr.Typeflag {
		case tar.TypeXGlobalHeader:
			continue
		case tar.TypeReg, tar.TypeDir, tar.TypeSymlink:
		case tar.TypeLink:
			return fmt.Errorf("%w: hard links are not allowed", ErrUnsupportedTarEntry)
		default:
			return fmt.Errorf("%w: special file type", ErrUnsupportedTarEntry)
		}
		if name == "" || isEnvName(name) {
			continue
		}
		switch hdr.Typeflag {
		case tar.TypeDir:
			if err := root.MkdirAll(name, 0o755); err != nil {
				return rootErr(err)
			}
		case tar.TypeSymlink:
			if err := checkSymlinkTarget(name, hdr.Linkname); err != nil {
				return err
			}
			if err := root.MkdirAll(path.Dir(name), 0o755); err != nil {
				return rootErr(err)
			}
			if err := root.Symlink(hdr.Linkname, name); err != nil {
				return rootErr(err)
			}
		case tar.TypeReg:
			if hdr.Size > d.cfg.MaxSingleFileBytes {
				return fmt.Errorf("%w: file exceeds %d bytes", ErrArtifactTooLarge, d.cfg.MaxSingleFileBytes)
			}
			if total+hdr.Size > d.cfg.MaxArchiveBytes {
				return fmt.Errorf("%w: extracted size exceeds %d bytes", ErrArtifactTooLarge, d.cfg.MaxArchiveBytes)
			}
			if err := root.MkdirAll(path.Dir(name), 0o755); err != nil {
				return rootErr(err)
			}
			perm := fs.FileMode(hdr.Mode&0o777|0o600) &^ 0o022
			f, err := root.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, perm)
			if err != nil {
				return rootErr(err)
			}
			n, err := io.Copy(f, io.LimitReader(tr, hdr.Size))
			cerr := f.Close()
			if err != nil || cerr != nil || n != hdr.Size {
				return fmt.Errorf("%w: cannot write entry", ErrUnsupportedTarEntry)
			}
			total += n
		}
	}
	return verifySymlinksContained(dir)
}

func rootErr(err error) error {
	if isRootEscape(err) {
		return tarSlip("entry path escapes the release")
	}
	return fmt.Errorf("supervisor: unpack: %w", err)
}

// verifySymlinksContained resolves the real directory of every symlink and checks that its
// target stays inside dir. This catches chains such as d -> . followed by d/d/d/l -> ../../..
// that pass the per-entry lexical check.
func verifySymlinksContained(dir string) error {
	realRoot, err := filepath.EvalSymlinks(dir)
	if err != nil {
		return fmt.Errorf("supervisor: resolve staging dir: %w", err)
	}
	return filepath.WalkDir(realRoot, func(p string, de fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if de.Type()&fs.ModeSymlink == 0 {
			return nil
		}
		target, err := os.Readlink(p)
		if err != nil {
			return err
		}
		realParent, err := filepath.EvalSymlinks(filepath.Dir(p))
		if err != nil {
			return tarSlip("unresolvable symlink location")
		}
		resolved := filepath.Join(realParent, target)
		rel, err := filepath.Rel(realRoot, resolved)
		if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			return tarSlip("symlink target escapes the release")
		}
		return nil
	})
}

// wireZone3 replaces any archive-provided Zone 3 name with a link into SharedDir.
func (d *ArtifactDeployer) wireZone3(dir string) error {
	root, err := os.OpenRoot(dir)
	if err != nil {
		return fmt.Errorf("supervisor: open staging root: %w", err)
	}
	defer root.Close()
	for _, name := range zone3Links {
		if err := root.RemoveAll(name); err != nil {
			return fmt.Errorf("supervisor: clear %s: %w", name, err)
		}
		if err := root.Symlink(filepath.Join(d.cfg.SharedDir, name), name); err != nil {
			return fmt.Errorf("supervisor: link %s: %w", name, err)
		}
	}
	return nil
}

// PollWorkersHealth polls GET /api/health on every endpoint (a base URL such as
// http://127.0.0.1:3020, scheme optional) concurrently until all return 200 or HealthTimeout
// elapses. It fails closed on an empty list.
func (d *ArtifactDeployer) PollWorkersHealth(ctx context.Context, endpoints []string) error {
	if len(endpoints) == 0 {
		return fmt.Errorf("%w: no endpoints", ErrWorkerHealthCheckFailed)
	}
	ctx, cancel := context.WithTimeout(ctx, d.cfg.HealthTimeout)
	defer cancel()
	errs := make([]error, len(endpoints))
	var wg sync.WaitGroup
	for i, ep := range endpoints {
		wg.Add(1)
		go func() {
			defer wg.Done()
			errs[i] = d.pollOne(ctx, ep)
		}()
	}
	wg.Wait()
	for _, err := range errs {
		if err != nil {
			return err
		}
	}
	return nil
}

func (d *ArtifactDeployer) pollOne(ctx context.Context, endpoint string) error {
	base := strings.TrimRight(endpoint, "/")
	if !strings.Contains(base, "://") {
		base = "http://" + base
	}
	target := base + "/api/health"
	last := "no response"
	for {
		rctx, cancel := context.WithTimeout(ctx, healthRequestLimit)
		req, err := http.NewRequestWithContext(rctx, http.MethodGet, target, nil)
		if err != nil {
			cancel()
			return fmt.Errorf("%w: invalid endpoint", ErrWorkerHealthCheckFailed)
		}
		resp, err := d.cfg.HealthClient.Do(req)
		if err == nil {
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
			resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				cancel()
				return nil
			}
			last = "status " + strconv.Itoa(resp.StatusCode)
		} else {
			last = "unreachable"
		}
		cancel()
		select {
		case <-ctx.Done():
			return fmt.Errorf("%w: %s (%s)", ErrWorkerHealthCheckFailed, base, last)
		case <-time.After(d.cfg.HealthPollPeriod):
		}
	}
}

// SwitchCurrentSymlink atomically points CurrentLink at rev_N through a temp symlink and rename.
func (d *ArtifactDeployer) SwitchCurrentSymlink(revision int64) error {
	target := d.ReleaseDirPath(revision)
	if info, err := os.Stat(target); err != nil || !info.IsDir() {
		return fmt.Errorf("supervisor: release rev_%d does not exist", revision)
	}
	tmp := filepath.Join(filepath.Dir(d.cfg.CurrentLink), "current.tmp."+strconv.FormatInt(revision, 10))
	_ = os.Remove(tmp)
	if err := os.Symlink(target, tmp); err != nil {
		return fmt.Errorf("supervisor: create temp symlink: %w", err)
	}
	if err := os.Rename(tmp, d.cfg.CurrentLink); err != nil {
		_ = os.Remove(tmp)
		return fmt.Errorf("supervisor: swap current symlink: %w", err)
	}
	return nil
}

// PruneOldReleases keeps the newest keepCount rev_N directories and the one CurrentLink points
// to. It returns the removed revisions, newest first. Entries not named rev_<positive int> are untouched.
func (d *ArtifactDeployer) PruneOldReleases(keepCount int) ([]int64, error) {
	if keepCount < 1 {
		return nil, errors.New("supervisor: keepCount must be at least 1")
	}
	entries, err := os.ReadDir(d.cfg.ReleasesDir)
	if err != nil {
		return nil, fmt.Errorf("supervisor: read releases dir: %w", err)
	}
	var revs []int64
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		digits, ok := strings.CutPrefix(e.Name(), "rev_")
		if !ok {
			continue
		}
		n, err := strconv.ParseInt(digits, 10, 64)
		if err != nil || n <= 0 || strconv.FormatInt(n, 10) != digits {
			continue
		}
		revs = append(revs, n)
	}
	sort.Slice(revs, func(i, j int) bool { return revs[i] > revs[j] })
	var active string
	if target, err := os.Readlink(d.cfg.CurrentLink); err == nil {
		active = filepath.Clean(target)
	}
	var removed []int64
	for i, rev := range revs {
		if i < keepCount {
			continue
		}
		dir := d.ReleaseDirPath(rev)
		if dir == active {
			continue
		}
		if err := os.RemoveAll(dir); err != nil {
			return removed, fmt.Errorf("supervisor: remove rev_%d: %w", rev, err)
		}
		removed = append(removed, rev)
	}
	return removed, nil
}
