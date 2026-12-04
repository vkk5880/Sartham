#!/usr/bin/env bash
# Sartham runtime entrypoint: entrypoint.sh [gateway|worker|analytics|<cmd...>]
# Exit codes: 0 clean stop, gateway status when it exits first, 64 unknown mode,
# 65 configuration error, 66 CMS_DATA_DIR not writable, 70 restore failed, 71 Litestream died.
set -euo pipefail

# Binary and path locations default to the in-image paths and can be overridden (tests).
GATEWAY_BIN="${GATEWAY_BIN:-/usr/local/bin/gateway}"
LITESTREAM_BIN="${LITESTREAM_BIN:-/usr/local/bin/litestream}"
ANALYTICS_BIN="${ANALYTICS_BIN:-/usr/local/bin/analytics}"
NODE_BIN="${NODE_BIN:-node}"
APP_DIR="${APP_DIR:-/app}"

CMS_DATA_DIR="${CMS_DATA_DIR:-/var/cms/shared}"
CMS_BASE_DIR="${CMS_BASE_DIR:-/var/cms}"
# Worker mode resolves the script itself when CMS_SERVER_JS is not set (see resolve_worker_server_js);
# this default is the baked bundle path of the runtime image.
CMS_SERVER_JS_EXPLICIT="${CMS_SERVER_JS:-}"
CMS_SERVER_JS="${CMS_SERVER_JS:-/app/apps/cms/server.js}"
CMS_WORKER_CMD="${CMS_WORKER_CMD:-node apps/cms/server.js}"
DB_DRIVER="${DB_DRIVER:-sqlite}"
LITESTREAM_CONFIG="${LITESTREAM_CONFIG:-/etc/litestream.yml}"
ENTRYPOINT_STOP_TIMEOUT="${ENTRYPOINT_STOP_TIMEOUT:-20}"
export CMS_DATA_DIR CMS_BASE_DIR CMS_SERVER_JS CMS_WORKER_CMD DB_DRIVER LITESTREAM_CONFIG

log() {
  printf 'entrypoint: %s\n' "$*" >&2
}

die() {
  local code="$1"
  shift
  log "$*"
  exit "$code"
}

# The restore and replicate commands go through this wrapper so the binary path is overridable.
litestream() {
  "$LITESTREAM_BIN" "$@"
}

# NAME_FILE support: if NAME is unset or empty and NAME_FILE is set, read NAME from the file.
load_file_secrets() {
  local name file_var file_path
  for name in PAYLOAD_SECRET GATEWAY_HMAC_SECRET INTERNAL_HMAC_SECRET DATABASE_URL \
    LITESTREAM_ACCESS_KEY_ID LITESTREAM_SECRET_ACCESS_KEY R2_SECRET_ACCESS_KEY; do
    file_var="${name}_FILE"
    file_path="${!file_var:-}"
    if [[ -n "${!name:-}" || -z "$file_path" ]]; then
      continue
    fi
    if [[ ! -f "$file_path" || ! -r "$file_path" ]]; then
      die 65 "cannot read the file configured by ${file_var}"
    fi
    export "$name=$(<"$file_path")"
    log "loaded ${name} from ${file_var}"
  done
}

# Polls until the process is gone or the timeout (seconds) passes, then sends SIGKILL.
wait_for_exit() {
  local pid="$1" ticks=$((ENTRYPOINT_STOP_TIMEOUT * 10)) i=0
  while kill -0 "$pid" 2>/dev/null; do
    if ((i >= ticks)); then
      log "process ${pid} ignored SIGTERM, sending SIGKILL"
      kill -KILL "$pid" 2>/dev/null || true
      break
    fi
    sleep 0.1
    i=$((i + 1))
  done
}

# Sets CHILD_RC to the exit status of a child, 0 when it is already reaped.
CHILD_RC=0
child_status() {
  CHILD_RC=0
  wait "$1" 2>/dev/null || CHILD_RC=$?
  if ((CHILD_RC == 127)); then
    CHILD_RC=0
  fi
}

prepare_zone3() {
  local dir
  for dir in data uploads themes plugins telemetry backups; do
    if ! mkdir -p "$CMS_DATA_DIR/$dir" 2>/dev/null; then
      die 66 "CMS_DATA_DIR is not writable"
    fi
  done
  if ! mkdir -p "$CMS_BASE_DIR/releases" 2>/dev/null; then
    die 66 "CMS_BASE_DIR is not writable"
  fi
  if [[ ! -w "$CMS_DATA_DIR" || ! -w "$CMS_BASE_DIR/releases" ]]; then
    die 66 "CMS_DATA_DIR is not writable"
  fi
}

seed_and_link_releases() {
  local releases="$CMS_BASE_DIR/releases" first="" tmp d n best=-1
  for d in "$releases"/rev_*; do
    if [[ -d "$d" ]]; then
      first="$d"
      break
    fi
  done
  if [[ -z "$first" ]]; then
    if [[ ! -d "$APP_DIR" ]]; then
      die 66 "no release found and the seed bundle is missing"
    fi
    log "seeding releases/rev_0 from the image bundle"
    tmp="$releases/.seed.$$"
    rm -rf "$tmp"
    mkdir -p "$tmp"
    cp -a "$APP_DIR/." "$tmp/"
    mv "$tmp" "$releases/rev_0"
  fi
  for d in "$releases"/rev_*; do
    n="${d##*/rev_}"
    if [[ -d "$d" && "$n" =~ ^[0-9]+$ ]] && ((10#$n > best)); then
      best=$((10#$n))
    fi
  done
  if ((best < 0)); then
    die 66 "no numeric release directory found"
  fi
  ln -sfn "releases/rev_${best}" "$CMS_BASE_DIR/current"
  if [[ -e "$CMS_BASE_DIR/apps" && ! -L "$CMS_BASE_DIR/apps" ]]; then
    log "apps exists and is not a symlink, leaving it"
  else
    ln -sfn "current/apps" "$CMS_BASE_DIR/apps"
  fi
  log "current -> releases/rev_${best}"
}

check_litestream_config() {
  local missing=0 var
  for var in LITESTREAM_ENDPOINT LITESTREAM_ACCESS_KEY_ID LITESTREAM_SECRET_ACCESS_KEY; do
    if [[ -z "${!var:-}" ]]; then
      log "LITESTREAM_BUCKET is set but ${var} is empty"
      missing=1
    fi
  done
  if ((missing)); then
    exit 65
  fi
}

stopping=0
on_signal() {
  stopping=1
}

run_gateway_mode() {
  local use_litestream=0 gw_pid ls_pid="" who rc gw_status=0 ls_died=0 gw_done=0

  load_file_secrets
  if [[ "$DB_DRIVER" == "sqlite" && -n "${LITESTREAM_BUCKET:-}" ]]; then
    use_litestream=1
    check_litestream_config
  fi
  prepare_zone3
  seed_and_link_releases

  if ((use_litestream)); then
    log "restoring the database from the replica when one exists"
    rc=0
    litestream restore -if-replica-exists -if-db-not-exists -config "$LITESTREAM_CONFIG" "$CMS_DATA_DIR/cms.db" >&2 || rc=$?
    if ((rc != 0)); then
      die 70 "litestream restore failed with status ${rc}"
    fi
  else
    log "litestream restore skipped (DB_DRIVER=${DB_DRIVER}, no LITESTREAM_BUCKET)"
  fi

  trap on_signal TERM INT

  if ((use_litestream)); then
    # Started directly (not through the litestream function) so the child pid receives SIGTERM.
    "$LITESTREAM_BIN" replicate -config "$LITESTREAM_CONFIG" &
    ls_pid=$!
    log "litestream replicate started"
  fi
  "$GATEWAY_BIN" &
  gw_pid=$!
  log "gateway started"

  while ((!stopping)); do
    who=""
    rc=0
    wait -n -p who || rc=$?
    if ((stopping)); then
      break
    fi
    if [[ -n "$who" && "$who" == "$gw_pid" ]]; then
      gw_status=$rc
      gw_done=1
      break
    fi
    if [[ -n "$ls_pid" && -n "$who" && "$who" == "$ls_pid" ]]; then
      ls_died=1
      ls_pid=""
      break
    fi
    if [[ -z "$who" ]] && ! kill -0 "$gw_pid" 2>/dev/null; then
      child_status "$gw_pid"
      gw_status=$CHILD_RC
      gw_done=1
      break
    fi
  done

  if ((!gw_done)); then
    log "stopping gateway"
    kill -TERM "$gw_pid" 2>/dev/null || true
    wait_for_exit "$gw_pid"
    child_status "$gw_pid"
      gw_status=$CHILD_RC
  fi
  if [[ -n "$ls_pid" ]]; then
    log "stopping litestream"
    kill -TERM "$ls_pid" 2>/dev/null || true
    wait_for_exit "$ls_pid"
    child_status "$ls_pid"
  fi

  if ((ls_died)); then
    die 71 "litestream exited unexpectedly, gateway stopped"
  fi
  exit "$gw_status"
}

# Workers are stateless replicas: they never seed releases or create links (the gateway container owns
# CMS_BASE_DIR). An explicit CMS_SERVER_JS wins; otherwise prefer the current release, then the baked bundle.
resolve_worker_server_js() {
  if [[ -n "$CMS_SERVER_JS_EXPLICIT" ]]; then
    CMS_SERVER_JS="$CMS_SERVER_JS_EXPLICIT"
  elif [[ -f "$CMS_BASE_DIR/current/apps/cms/server.js" ]]; then
    CMS_SERVER_JS="$CMS_BASE_DIR/current/apps/cms/server.js"
  elif [[ -f "$APP_DIR/apps/cms/server.js" ]]; then
    CMS_SERVER_JS="$APP_DIR/apps/cms/server.js"
  else
    die 66 "no CMS entry point found (looked in $CMS_BASE_DIR/current and $APP_DIR)"
  fi
  export CMS_SERVER_JS
}

mode="${1-gateway}"
if [[ -z "$mode" ]]; then
  die 64 "empty mode and no command"
fi

case "$mode" in
  gateway)
    run_gateway_mode
    ;;
  worker)
    load_file_secrets
    resolve_worker_server_js
    log "starting worker: ${CMS_SERVER_JS}"
    exec "$NODE_BIN" "$CMS_SERVER_JS"
    ;;
  analytics)
    shift
    if (($# == 0)); then
      set -- --serve --telemetry-dir /data/telemetry
    fi
    load_file_secrets
    exec "$ANALYTICS_BIN" "$@"
    ;;
  *)
    load_file_secrets
    exec "$@"
    ;;
esac
