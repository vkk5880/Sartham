package telemetry

import (
	"net/http"
	"os"
	"sync"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promhttp"

	"github.com/sartham/gateway/internal/cache"
)

// StatsProvider feeds the cache counters, so internal/cache needs no Prometheus.
type StatsProvider func() cache.CacheStats

// GatewayMetrics exposes the gateway's Prometheus metrics on an isolated registry.
type GatewayMetrics struct {
	reg      *prometheus.Registry
	stats    StatsProvider
	walPath  string
	hydrate  *prometheus.HistogramVec
	hits     prometheus.Counter
	misses   prometheus.Counter
	evicts   prometheus.Counter
	swr      prometheus.Counter
	ramBytes prometheus.Gauge
	walBytes prometheus.Gauge

	mu   sync.Mutex
	last cache.CacheStats
}

// NewGatewayMetrics registers every metric. walPath is <data dir>/cms.db-wal.
func NewGatewayMetrics(stats StatsProvider, walPath string) *GatewayMetrics {
	m := &GatewayMetrics{reg: prometheus.NewRegistry(), stats: stats, walPath: walPath}
	m.hits = prometheus.NewCounter(prometheus.CounterOpts{Name: "gateway_cache_hits_total", Help: "L1 and L2 cache hits."})
	m.misses = prometheus.NewCounter(prometheus.CounterOpts{Name: "gateway_cache_misses_total", Help: "Cache misses."})
	m.evicts = prometheus.NewCounter(prometheus.CounterOpts{Name: "gateway_otter_evictions_total", Help: "L1 size evictions."})
	m.swr = prometheus.NewCounter(prometheus.CounterOpts{Name: "gateway_cache_swr_hits_total", Help: "Stale-while-revalidate hits."})
	m.ramBytes = prometheus.NewGauge(prometheus.GaugeOpts{Name: "gateway_cache_ram_bytes", Help: "Weighted L1 size in bytes."})
	m.walBytes = prometheus.NewGauge(prometheus.GaugeOpts{Name: "gateway_sqlite_wal_bytes", Help: "Size of cms.db-wal in bytes (0 when absent)."})
	m.hydrate = prometheus.NewHistogramVec(prometheus.HistogramOpts{
		Name:    "gateway_liveslot_hydration_duration_seconds",
		Help:    "LiveSlot hydration duration by mode.",
		Buckets: []float64{0.0001, 0.0005, 0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1},
	}, []string{"mode"})
	m.reg.MustRegister(m.hits, m.misses, m.evicts, m.swr, m.ramBytes, m.walBytes, m.hydrate)
	return m
}

// SyncCacheStats folds the cache's cumulative counters into the Prometheus
// counters. Counters only move forward, so a repeated sync never double counts.
func (m *GatewayMetrics) SyncCacheStats() {
	if m.stats == nil {
		return
	}
	cur := m.stats()
	m.mu.Lock()
	defer m.mu.Unlock()
	add := func(c prometheus.Counter, now, prev uint64) {
		if now > prev {
			c.Add(float64(now - prev))
		}
	}
	add(m.hits, cur.Hits, m.last.Hits)
	add(m.misses, cur.Misses, m.last.Misses)
	add(m.evicts, cur.Evictions, m.last.Evictions)
	add(m.swr, cur.SWRHits, m.last.SWRHits)
	if cur.Hits > m.last.Hits {
		m.last.Hits = cur.Hits
	}
	if cur.Misses > m.last.Misses {
		m.last.Misses = cur.Misses
	}
	if cur.Evictions > m.last.Evictions {
		m.last.Evictions = cur.Evictions
	}
	if cur.SWRHits > m.last.SWRHits {
		m.last.SWRHits = cur.SWRHits
	}
	m.ramBytes.Set(float64(cur.RAMBytes))
}

func (m *GatewayMetrics) syncWAL() {
	var n float64
	if m.walPath != "" {
		if fi, err := os.Stat(m.walPath); err == nil {
			n = float64(fi.Size())
		}
	}
	m.walBytes.Set(n)
}

// ObserveDuration records one hydration. Only the bounded modes "html", "api",
// "auth" and "custom" are labels; anything else is "other".
func (m *GatewayMetrics) ObserveDuration(mode string, d time.Duration) {
	switch mode {
	case "html", "api", "auth", "custom":
	default:
		mode = "other"
	}
	m.hydrate.WithLabelValues(mode).Observe(d.Seconds())
}

// Handler serves GET and HEAD /internal/metrics. Other methods get 405.
func (m *GatewayMetrics) Handler() http.Handler {
	inner := promhttp.HandlerFor(m.reg, promhttp.HandlerOpts{})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.Header().Set("Allow", "GET, HEAD")
			http.Error(w, "Method Not Allowed", http.StatusMethodNotAllowed)
			return
		}
		m.SyncCacheStats()
		m.syncWAL()
		w.Header().Set("Cache-Control", "no-store")
		inner.ServeHTTP(w, r)
	})
}
