'use strict';

// Optional bare-metal PM2 profile: one stateless Next.js standalone worker per
// port, supervised by PM2 and fronted by the Go gateway started with
// CMS_UPSTREAM_URLS. Not used by the Docker or Compose deployments.
// Reading env only; no side effects at require time.

const os = require('node:os');

const MIN_WORKERS = 1;
const MAX_WORKERS = 10;
const RESERVED_RAM_MB = 256;
const RAM_PER_WORKER_MB = 250;

function fail(message) {
  return new Error(`[PM2 CONFIG ERROR] ${message}`);
}

function readInt(name, raw, min, max) {
  const value = String(raw).trim();
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw fail(`${name} must be an integer >= ${min}, received "${raw}".`);
  }
  const parsed = Number(value);
  if (parsed < min || (max !== undefined && parsed > max)) {
    const range = max === undefined ? `>= ${min}` : `within ${min}..${max}`;
    throw fail(`${name} must be ${range}, received ${parsed}.`);
  }
  return parsed;
}

function readWorkerOverride(name, raw) {
  const value = raw === undefined ? '' : String(raw).trim();
  if (value === '') return undefined;
  if (value.toLowerCase() === 'auto') return 'auto';
  return readInt(name, value, MIN_WORKERS);
}

function recommendedWorkers() {
  const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  const totalMemMb = os.totalmem() / (1024 * 1024);
  const byRam = Math.floor(Math.max(0, totalMemMb - RESERVED_RAM_MB) / RAM_PER_WORKER_MB);
  return Math.min(cpus, Math.max(1, byRam));
}

function resolveWorkerCount(env) {
  const override =
    readWorkerOverride('CMS_WORKERS', env.CMS_WORKERS) ?? readWorkerOverride('WEB_CONCURRENCY', env.WEB_CONCURRENCY);
  const count = typeof override === 'number' ? override : recommendedWorkers();
  return Math.min(MAX_WORKERS, Math.max(MIN_WORKERS, count));
}

function buildApps(env) {
  const total = resolveWorkerCount(env);
  const basePort = env.CMS_POOL_BASE_PORT ? readInt('CMS_POOL_BASE_PORT', env.CMS_POOL_BASE_PORT, 1, 65535 - MAX_WORKERS) : 3010;
  const memoryMb = env.CMS_WORKER_MEMORY_LIMIT_MB ? readInt('CMS_WORKER_MEMORY_LIMIT_MB', env.CMS_WORKER_MEMORY_LIMIT_MB, 64) : 512;
  const script = env.CMS_SERVER_JS || 'apps/cms/server.js';
  const cwd = env.CMS_CURRENT_DIR || '/var/cms/current';

  const apps = [];
  for (let i = 0; i < total; i += 1) {
    apps.push({
      name: `sartham-cms-${i}`,
      script,
      cwd,
      exec_mode: 'fork',
      instances: 1,
      autorestart: true,
      kill_timeout: 8000,
      node_args: [`--max-old-space-size=${memoryMb}`],
      env: {
        HOSTNAME: '127.0.0.1',
        PORT: String(basePort + i),
        WORKER_INDEX: String(i),
        WORKER_TOTAL: String(total),
        CMS_DATA_DIR: env.CMS_DATA_DIR || '/var/cms/shared',
        DB_DRIVER: env.DB_DRIVER || 'sqlite',
        MODERNC_SQLITE_OFD_LOCK: '1',
        CMS_MODE: env.CMS_MODE || 'visual',
      },
    });
  }
  return apps;
}

module.exports = { apps: buildApps(process.env) };
