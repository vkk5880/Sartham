package hydrator

import (
	"context"
	"errors"
	"strconv"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
)

// Pool bounds from Requirement 11.8. pgxpool needs github.com/jackc/puddle/v2,
// which the locked go.mod does not list, so pgPool bounds the same pinned pgx
// driver itself with the same MaxConns, MinConns, lifetime and idle limits.
const (
	pgMaxConns        = 24
	pgMinConns        = 4
	pgMaxConnLifetime = 30 * time.Minute
	pgMaxConnIdle     = 5 * time.Minute
	pgQueryTimeout    = 2 * time.Second
)

var (
	errPostgresUnavailable = errors.New("hydrator: cannot connect to the database")
	errPoolClosed          = errors.New("hydrator: database pool is closed")
)

// postgresConnConfig builds the read-only connection configuration.
func postgresConnConfig(dsn string) (*pgx.ConnConfig, error) {
	cfg, err := pgx.ParseConfig(dsn)
	if err != nil {
		return nil, errors.New("hydrator: invalid DATABASE_URL")
	}
	if cfg.RuntimeParams == nil {
		cfg.RuntimeParams = map[string]string{}
	}
	cfg.RuntimeParams["default_transaction_read_only"] = "on"
	cfg.ConnectTimeout = 2 * pgQueryTimeout
	return cfg, nil
}

type pooledConn struct {
	conn     *pgx.Conn
	born     time.Time
	lastUsed time.Time
}

type pgPool struct {
	cfg    *pgx.ConnConfig
	sem    chan struct{}
	mu     sync.Mutex
	idle   []*pooledConn
	closed bool
}

func newPGPool(cfg *pgx.ConnConfig) *pgPool {
	return &pgPool{cfg: cfg, sem: make(chan struct{}, pgMaxConns)}
}

func (p *pgPool) acquire(ctx context.Context) (*pooledConn, error) {
	select {
	case p.sem <- struct{}{}:
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	for {
		p.mu.Lock()
		if p.closed {
			p.mu.Unlock()
			<-p.sem
			return nil, errPoolClosed
		}
		n := len(p.idle)
		if n == 0 {
			p.mu.Unlock()
			break
		}
		pc := p.idle[n-1]
		p.idle = p.idle[:n-1]
		p.mu.Unlock()
		now := time.Now()
		if now.Sub(pc.born) > pgMaxConnLifetime || now.Sub(pc.lastUsed) > pgMaxConnIdle || pc.conn.IsClosed() {
			_ = pc.conn.Close(context.Background())
			continue
		}
		return pc, nil
	}
	conn, err := pgx.ConnectConfig(ctx, p.cfg)
	if err != nil {
		<-p.sem
		return nil, errPostgresUnavailable
	}
	return &pooledConn{conn: conn, born: time.Now(), lastUsed: time.Now()}, nil
}

func (p *pgPool) release(pc *pooledConn, bad bool) {
	defer func() { <-p.sem }()
	p.mu.Lock()
	if bad || p.closed || pc.conn.IsClosed() {
		p.mu.Unlock()
		_ = pc.conn.Close(context.Background())
		return
	}
	pc.lastUsed = time.Now()
	p.idle = append(p.idle, pc)
	p.mu.Unlock()
}

func (p *pgPool) close() error {
	p.mu.Lock()
	p.closed = true
	idle := p.idle
	p.idle = nil
	p.mu.Unlock()
	for _, pc := range idle {
		_ = pc.conn.Close(context.Background())
	}
	return nil
}

func (p *pgPool) run(ctx context.Context, q string, maxRows int, args []any) ([]rowMap, error) {
	ctx, cancel := context.WithTimeout(ctx, pgQueryTimeout)
	defer cancel()
	pc, err := p.acquire(ctx)
	if err != nil {
		return nil, err
	}
	rows, err := pc.conn.Query(ctx, q, args...)
	if err != nil {
		p.release(pc, true)
		return nil, err
	}
	names := make([]string, 0, 8)
	for _, fd := range rows.FieldDescriptions() {
		names = append(names, fd.Name)
	}
	var out []rowMap
	for rows.Next() {
		if maxRows > 0 && len(out) >= maxRows {
			rows.Close()
			p.release(pc, true)
			return nil, ErrResultTooLarge
		}
		vals, verr := rows.Values()
		if verr != nil {
			rows.Close()
			p.release(pc, true)
			return nil, verr
		}
		m := make(rowMap, len(names))
		for i, n := range names {
			m[n] = normalize(vals[i])
		}
		out = append(out, m)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		p.release(pc, true)
		return nil, err
	}
	p.release(pc, false)
	return out, nil
}

// NewPostgresStore opens a bounded read-only pool and warms MinConns
// connections, which also verifies reachability. Errors never carry the DSN.
func NewPostgresStore(ctx context.Context, dsn string) (LiveSlotReader, error) {
	cfg, err := postgresConnConfig(dsn)
	if err != nil {
		return nil, err
	}
	pool := newPGPool(cfg)
	warm := make([]*pooledConn, 0, pgMinConns)
	for i := 0; i < pgMinConns; i++ {
		pc, err := pool.acquire(ctx)
		if err != nil {
			for _, w := range warm {
				pool.release(w, true)
			}
			_ = pool.close()
			return nil, errPostgresUnavailable
		}
		warm = append(warm, pc)
	}
	for _, w := range warm {
		pool.release(w, false)
	}
	return newPostgresSQLStore(pool), nil
}

func newPostgresSQLStore(pool *pgPool) *sqlStore {
	return &sqlStore{
		dialect: dialect{
			name:         "postgres",
			placeholder:  func(i int) string { return "$" + strconv.Itoa(i) },
			schemaTables: []string{"custom_schemas", "_custom_schemas"},
		},
		run:     pool.run,
		closeFn: pool.close,
	}
}
