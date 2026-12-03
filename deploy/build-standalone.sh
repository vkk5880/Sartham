#!/usr/bin/env bash
# Off-box build helper: license check, CMS build, standalone package, optional runtime image.
# Never run on a production host (refuses under /var/cms). Pass secrets through the environment only.
set -euo pipefail

usage() {
  cat <<'USAGE'
Usage: deploy/build-standalone.sh --revision <N> [options]

Options:
  --revision <N>            Release revision, positive integer (required)
  --migration-mode <mode>   none | expand_safe | exclusive_lock (default: none)
  --artifact-url <url>      Public https URL of rev_<N>.tar.gz (required unless --build-image)
  --out-dir <path>          Output directory (default: dist/release)
  --image <tag>             Image tag for --build-image (default: sartham/cms-runtime:rev_<N>)
  --skip-build              Skip "pnpm --filter cms build"
  --skip-license-check      Skip the theme license check
  --build-image             Also run docker build -f deploy/Dockerfile.runtime
  --help                    Show this help

With --build-image and no --artifact-url the placeholder
https://artifacts.example.com/rev_<N>.tar.gz is used. That output is NOT deployable.
--out-dir must be inside the repository when --build-image is used.

Exit codes: 0 success, 2 usage error, otherwise the exit code of the failing step.
USAGE
}

die_usage() {
  printf 'build-standalone: %s\n' "$1" >&2
  printf "Run with --help for usage.\n" >&2
  exit 2
}

under_var_cms() {
  case "$1" in
    /var/cms | /var/cms/*) return 0 ;;
    *) return 1 ;;
  esac
}

revision=""
migration_mode="none"
artifact_url=""
out_dir="dist/release"
image=""
skip_build=0
skip_license=0
build_image=0

need_value() {
  if [ "$1" -lt 2 ]; then
    die_usage "$2 requires a value"
  fi
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --help | -h)
      usage
      exit 0
      ;;
    --revision)
      need_value "$#" "$1"
      revision="$2"
      shift 2
      ;;
    --migration-mode)
      need_value "$#" "$1"
      migration_mode="$2"
      shift 2
      ;;
    --artifact-url)
      need_value "$#" "$1"
      artifact_url="$2"
      shift 2
      ;;
    --out-dir)
      need_value "$#" "$1"
      out_dir="$2"
      shift 2
      ;;
    --image)
      need_value "$#" "$1"
      image="$2"
      shift 2
      ;;
    --skip-build)
      skip_build=1
      shift
      ;;
    --skip-license-check)
      skip_license=1
      shift
      ;;
    --build-image)
      build_image=1
      shift
      ;;
    *)
      die_usage "unknown argument: $1"
      ;;
  esac
done

case "$revision" in
  "") die_usage "--revision is required" ;;
  0* | *[!0-9]*) die_usage "--revision must be a positive integer without leading zeros" ;;
esac

case "$migration_mode" in
  none | expand_safe | exclusive_lock) ;;
  *) die_usage "--migration-mode must be none, expand_safe or exclusive_lock" ;;
esac

if [ -z "$out_dir" ]; then
  die_usage "--out-dir must not be empty"
fi

if [ -z "$artifact_url" ]; then
  if [ "$build_image" -eq 1 ]; then
    artifact_url="https://artifacts.example.com/rev_${revision}.tar.gz"
    printf 'build-standalone: no --artifact-url, using placeholder %s (not deployable)\n' "$artifact_url" >&2
  else
    die_usage "--artifact-url is required unless --build-image is set"
  fi
fi

if [ -z "$image" ]; then
  image="sartham/cms-runtime:rev_${revision}"
fi

if under_var_cms "$PWD" || under_var_cms "${CMS_DATA_DIR:-}"; then
  printf 'build-standalone: refusing to run under /var/cms (production data). Build off-box.\n' >&2
  exit 2
fi

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$script_dir/.." && pwd)"
cd "$repo_root"

if under_var_cms "$repo_root"; then
  printf 'build-standalone: refusing to run under /var/cms (production data). Build off-box.\n' >&2
  exit 2
fi

# Repo-relative output directory, needed for the docker build context.
case "$out_dir" in
  "$repo_root") out_rel="." ;;
  "$repo_root"/*) out_rel="${out_dir#"$repo_root"/}" ;;
  /*) out_rel="" ;;
  *) out_rel="${out_dir#./}" ;;
esac
if [ "$build_image" -eq 1 ]; then
  case "/$out_rel/" in
    "//" | */../*) die_usage "--out-dir must be inside the repository when --build-image is used" ;;
  esac
fi
if [ -z "$out_rel" ]; then
  out_rel="$out_dir"
fi
tarball="${out_rel%/}/rev_${revision}.tar.gz"

run_step() {
  local name="$1"
  shift
  printf '==> %s\n' "$name"
  local rc=0
  "$@" || rc=$?
  if [ "$rc" -ne 0 ]; then
    printf 'build-standalone: step "%s" failed with exit code %s\n' "$name" "$rc" >&2
    exit "$rc"
  fi
}

if [ "$skip_license" -eq 0 ]; then
  run_step "license check" pnpm tsx scripts/check-theme-licenses.ts
fi

if [ "$skip_build" -eq 0 ]; then
  run_step "cms build" pnpm --filter cms build
fi

run_step "package standalone" pnpm tsx scripts/package-standalone.ts \
  --revision "$revision" \
  --artifact-url "$artifact_url" \
  --migration-mode "$migration_mode" \
  --out-dir "$out_rel"

if [ "$build_image" -eq 1 ]; then
  run_step "docker build" docker build \
    -f deploy/Dockerfile.runtime \
    --build-arg "RELEASE_TARBALL=$tarball" \
    -t "$image" .
fi

printf 'build-standalone: done (revision %s, output %s)\n' "$revision" "$out_rel"
