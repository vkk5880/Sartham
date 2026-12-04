#!/usr/bin/env bash
# Stack lifecycle for the CMS vs WordPress benchmark. Never run outside the manual
# GitHub Actions workflow (.github/workflows/benchmarks.yml) or an idle dedicated host.
#
# Usage: manage-stack.sh start <sartham-sqlite|sartham-postgres|wordpress-mariadb> [0|1]
#        manage-stack.sh stop
#        manage-stack.sh status
# The optional last argument is edge_mode: 1 fronts the workers with the Go gateway,
# 0 (default) fronts them with Nginx only.
#
# Env (no secrets in this file; secrets are generated per run or supplied by the caller):
#   RELEASE_DIR            extracted standalone release (contains apps/cms/server.js)   [required for sartham-*]
#   GATEWAY_BIN            path to the gateway binary                                   [required when edge_mode=1]
#   DATABASE_URL           PostgreSQL URL                                               [required for sartham-postgres]
#   CMS_WORKERS            worker count; default min(12, max(4, nproc - 4))
#   DB_MAX_TOTAL_CONNECTIONS  default 240 (PostgreSQL max_connections budget)
#   BENCH_PORT             public listener, default 18080
#   BENCH_RUNTIME_DIR      state dir (pids, logs, rendered conf); default <repo>/.bench-runtime
#   BASE_WORKER_PORT       first worker port, default 13010
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BENCH_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
RUNTIME_DIR="${BENCH_RUNTIME_DIR:-$BENCH_ROOT/.bench-runtime}"
PID_DIR="$RUNTIME_DIR/pids"
LOG_DIR="$RUNTIME_DIR/logs"
BENCH_PORT="${BENCH_PORT:-18080}"
BASE_WORKER_PORT="${BASE_WORKER_PORT:-13010}"
GATEWAY_INTERNAL_PORT="${GATEWAY_INTERNAL_PORT:-13090}"
NGINX_TPL="$BENCH_ROOT/configs/nginx-sartham.conf.tpl"

die() { echo "manage-stack: $*" >&2; exit 1; }

compute_workers() {
  if [[ -n "${CMS_WORKERS:-}" ]]; then
    [[ "$CMS_WORKERS" =~ ^[0-9]+$ && "$CMS_WORKERS" -ge 1 ]] || die "CMS_WORKERS must be a positive integer"
    echo "$CMS_WORKERS"; return
  fi
  local cores n
  cores="$(nproc 2>/dev/null || echo 8)"
  n=$(( cores - 4 ))
  (( n < 4 )) && n=4
  (( n > 12 )) && n=12
  echo "$n"
}

# Records the pid and the expected command name (basename of argv0 for node/gateway, nginx)
# so stop can refuse to signal a recycled pid.
record_pid() { echo "$2" > "$PID_DIR/$1.pid"; echo "${3:-}" > "$PID_DIR/$1.cmd"; }

# True when /proc/$1/cmdline contains the expected command name $2.
pid_matches() {
  local pid="$1" want="$2" cmdline
  [[ -n "$want" && -r "/proc/$pid/cmdline" ]] || return 1
  cmdline="$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null)" || return 1
  [[ "$cmdline" == *"$want"* ]]
}

# Build "server 127.0.0.1:PORT;" lines for the given worker index range.
upstream_lines() {
  local from="$1" to="$2" suffix="${3:-}" i out=""
  for (( i = from; i <= to; i++ )); do
    out+="    server 127.0.0.1:$(( BASE_WORKER_PORT + i ))${suffix};"$'\n'
  done
  printf '%s' "$out"
}

render_nginx() {
  local db="$1" n="$2" listen_port="$3" writers readers
  [[ -f "$NGINX_TPL" ]] || die "missing template $NGINX_TPL"
  if [[ "$db" == "postgres" ]]; then
    # Every worker serves reads and writes.
    writers="$(upstream_lines 0 $(( n - 1 )))"
    readers="$writers"
  else
    # Worker 0 is the only writer. Readers are 1..N-1; worker 0 is a backup reader
    # so reads still work with N=1 but never compete with writes otherwise.
    writers="$(upstream_lines 0 0)"
    if (( n > 1 )); then
      readers="$(upstream_lines 1 $(( n - 1 )))"
      readers+="$(upstream_lines 0 0 ' backup')"
    else
      readers="$(upstream_lines 0 0)"
    fi
  fi
  local out="$RUNTIME_DIR/nginx-sartham.conf"
  WRITERS="$writers" READERS="$readers" LISTEN_PORT="$listen_port" RUNTIME="$RUNTIME_DIR" \
    awk '
      { gsub(/__LISTEN_PORT__/, ENVIRON["LISTEN_PORT"]); gsub(/__RUNTIME_DIR__/, ENVIRON["RUNTIME"]) }
      /__WRITER_SERVERS__/ { printf "%s", ENVIRON["WRITERS"]; next }
      /__READER_SERVERS__/ { printf "%s", ENVIRON["READERS"]; next }
      { print }
    ' "$NGINX_TPL" > "$out"
  echo "$out"
}

wait_ready() {
  # $1 = port. Poll the health route for up to 60 s.
  local port="$1" t
  for (( t = 0; t < 120; t++ )); do
    if curl -fsS -o /dev/null --max-time 2 "http://127.0.0.1:${port}/api/health"; then return 0; fi
    sleep 0.5
  done
  return 1
}

start_sartham() {
  local stack="$1" edge="$2" db n pool max_total
  case "$stack" in
    sartham-sqlite) db=sqlite ;;
    sartham-postgres) db=postgres; [[ -n "${DATABASE_URL:-}" ]] || die "DATABASE_URL required for sartham-postgres" ;;
  esac
  [[ -n "${RELEASE_DIR:-}" && -f "$RELEASE_DIR/apps/cms/server.js" ]] || die "RELEASE_DIR must contain apps/cms/server.js"
  command -v nginx >/dev/null || die "nginx not found"
  n="$(compute_workers)"
  max_total="${DB_MAX_TOTAL_CONNECTIONS:-240}"
  pool=$(( 180 / n )); (( pool < 1 )) && pool=1
  (( n * pool <= max_total )) || die "workers($n) * DB_POOL_MAX($pool) exceeds DB_MAX_TOTAL_CONNECTIONS($max_total)"

  mkdir -p "$PID_DIR" "$LOG_DIR" "$RUNTIME_DIR/data" "$RUNTIME_DIR/tmp"
  [[ -z "$(ls -A "$PID_DIR" 2>/dev/null)" ]] || die "stack already running (state in $RUNTIME_DIR); run stop first"

  local secret; secret="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  local data_dir="$RUNTIME_DIR/data"
  local i port urls=""
  for (( i = 0; i < n; i++ )); do
    port=$(( BASE_WORKER_PORT + i ))
    urls+="${urls:+,}http://127.0.0.1:${port}"
    (
      export NODE_ENV=production PORT="$port" HOSTNAME=127.0.0.1 WORKER_INDEX="$i" WORKER_TOTAL="$n" \
        CMS_WORKERS="$n" CMS_DATA_DIR="$data_dir" DB_DRIVER="$db" PAYLOAD_SECRET="$secret" \
        DB_POOL_MAX="$pool" DB_MAX_TOTAL_CONNECTIONS="$max_total"
      [[ "$db" == "postgres" ]] && export DATABASE_URL
      cd "$RELEASE_DIR/apps/cms"
      exec node server.js >"$LOG_DIR/worker-$i.log" 2>&1
    ) &
    record_pid "worker-$i" "$!" "server.js"
  done

  # Parallel readiness: one waiter per worker.
  local waiters=() failed=0
  for (( i = 0; i < n; i++ )); do
    wait_ready $(( BASE_WORKER_PORT + i )) & waiters+=("$!")
  done
  for w in "${waiters[@]}"; do wait "$w" || failed=1; done
  (( failed == 0 )) || die "a worker did not become ready; see $LOG_DIR"

  local nginx_listen="$BENCH_PORT" nginx_conf
  if [[ "$edge" == "1" ]]; then
    [[ -n "${GATEWAY_BIN:-}" && -x "$GATEWAY_BIN" ]] || die "GATEWAY_BIN required when edge_mode=1"
    nginx_listen=$(( GATEWAY_INTERNAL_PORT + 1 ))
    (
      export CMS_UPSTREAM_URLS="$urls" DB_DRIVER="$db" CMS_DATA_DIR="$data_dir" \
        GATEWAY_HTTP_ADDR="127.0.0.1:$BENCH_PORT" \
        GATEWAY_INTERNAL_ADDR="127.0.0.1:$GATEWAY_INTERNAL_PORT" GATEWAY_HMAC_SECRET="$secret" \
        CMS_WORKERS="$n"
      exec "$GATEWAY_BIN" >"$LOG_DIR/gateway.log" 2>&1
    ) &
    record_pid gateway "$!" "$(basename "$GATEWAY_BIN")"
    wait_ready "$BENCH_PORT" || die "gateway not ready; see $LOG_DIR/gateway.log"
  else
    nginx_conf="$(render_nginx "$db" "$n" "$nginx_listen")"
    nginx -t -c "$nginx_conf" >/dev/null 2>&1 || die "rendered nginx config invalid: $nginx_conf"
    nginx -c "$nginx_conf" -g "daemon off;" >"$LOG_DIR/nginx.log" 2>&1 &
    record_pid nginx "$!" "nginx"
    wait_ready "$BENCH_PORT" || die "nginx front not ready; see $LOG_DIR/nginx.log"
  fi
  echo "started $stack: workers=$n db_pool_max=$pool edge_mode=$edge url=http://127.0.0.1:$BENCH_PORT"
}

start_wordpress() {
  # The WordPress lane (PHP-FPM + MariaDB + Nginx FastCGI cache) is provisioned by the
  # workflow from its own templates; this script only manages the Sartham lanes.
  die "wordpress-mariadb is provisioned by the benchmark workflow, not by this script"
}

stop_stack() {
  # Kills only PIDs recorded in this script's own pid directory, and only while the live
  # process still matches the command recorded at start. No pkill, no global kills.
  [[ -d "$PID_DIR" ]] || { echo "nothing to stop"; return 0; }
  local f pid name want
  for f in "$PID_DIR"/*.pid; do
    [[ -e "$f" ]] || continue
    name="$(basename "$f" .pid)"; pid="$(cat "$f")"
    want="$(cat "$PID_DIR/$name.cmd" 2>/dev/null || true)"
    [[ "$pid" =~ ^[0-9]+$ ]] && kill -0 "$pid" 2>/dev/null || continue
    if pid_matches "$pid" "$want"; then kill -TERM "$pid" 2>/dev/null || true
    else echo "skip $name: pid $pid does not match '$want' (stale pid file)"; fi
  done
  sleep 2
  for f in "$PID_DIR"/*.pid; do
    [[ -e "$f" ]] || continue
    name="$(basename "$f" .pid)"; pid="$(cat "$f")"
    want="$(cat "$PID_DIR/$name.cmd" 2>/dev/null || true)"
    if [[ "$pid" =~ ^[0-9]+$ ]] && kill -0 "$pid" 2>/dev/null && pid_matches "$pid" "$want"; then
      kill -KILL "$pid" 2>/dev/null || true
    fi
    rm -f "$f" "$PID_DIR/$name.cmd"
  done
  echo "stopped"
}

status_stack() {
  [[ -d "$PID_DIR" ]] || { echo "not running"; return 0; }
  local f pid
  for f in "$PID_DIR"/*.pid; do
    [[ -e "$f" ]] || continue
    pid="$(cat "$f")"
    if [[ "$pid" =~ ^[0-9]+$ ]] && kill -0 "$pid" 2>/dev/null; then echo "$(basename "$f" .pid) up ($pid)"; else echo "$(basename "$f" .pid) down"; fi
  done
}

cmd="${1:-}"
case "$cmd" in
  start)
    stack="${2:-}"; edge="${3:-0}"
    [[ "$edge" == "0" || "$edge" == "1" ]] || die "edge_mode must be 0 or 1"
    case "$stack" in
      sartham-sqlite|sartham-postgres) start_sartham "$stack" "$edge" ;;
      wordpress-mariadb) start_wordpress ;;
      *) die "usage: $0 start <sartham-sqlite|sartham-postgres|wordpress-mariadb> [0|1]" ;;
    esac ;;
  stop) stop_stack ;;
  status) status_stack ;;
  *) die "usage: $0 {start|stop|status}" ;;
esac
