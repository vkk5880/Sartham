import os from 'node:os';

export interface WorkerInfo {
  port: number;
  workerIndex: number;
  workerTotal: number;
  isPrimaryWriter: boolean;
}

const RESERVED_RAM_MB = 256;
const RAM_PER_WORKER_MB = 250;

function parseStrictInt(name: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === '') return fallback;
  if (!/^\d+$/.test(raw)) {
    throw new Error(`[WORKER CONFIG ERROR] ${name} must be a non-negative integer, received "${raw}".`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new Error(`[WORKER CONFIG ERROR] ${name} is not a safe integer: "${raw}".`);
  }
  return value;
}

export function getWorkerInfo(): WorkerInfo {
  const port = parseStrictInt('PORT', process.env.PORT, 3000);
  const workerTotal = parseStrictInt('WORKER_TOTAL', process.env.WORKER_TOTAL, 1);
  const workerIndex = parseStrictInt('WORKER_INDEX', process.env.WORKER_INDEX, 0);

  if (port < 1 || port > 65535) {
    throw new Error(`[WORKER CONFIG ERROR] PORT must be within 1..65535, received ${port}.`);
  }
  if (workerTotal < 1) {
    throw new Error(`[WORKER CONFIG ERROR] WORKER_TOTAL must be >= 1, received ${workerTotal}.`);
  }
  if (workerIndex >= workerTotal) {
    throw new Error(
      `[WORKER CONFIG ERROR] WORKER_INDEX must be within 0..${workerTotal - 1}, received ${workerIndex}.`,
    );
  }
  return { port, workerIndex, workerTotal, isPrimaryWriter: workerIndex === 0 };
}

export function calculateRecommendedWorkers(availableRamMb: number, cpuCount: number): number {
  if (
    !Number.isFinite(availableRamMb) ||
    !Number.isFinite(cpuCount) ||
    availableRamMb <= 0 ||
    cpuCount <= 0
  ) {
    return 1;
  }
  const byRam = Math.floor(Math.max(0, availableRamMb - RESERVED_RAM_MB) / RAM_PER_WORKER_MB);
  return Math.max(1, Math.min(cpuCount, byRam));
}

function readOverride(name: string, raw: string | undefined): number | 'auto' | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  if (value.toLowerCase() === 'auto') return 'auto';
  if (!/^-?\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error(`[WORKER CONFIG ERROR] ${name} must be an integer or "auto", received "${raw}".`);
  }
  return Math.max(1, Number(value));
}

export function getRecommendedWorkers(): number {
  const override =
    readOverride('CMS_WORKERS', process.env.CMS_WORKERS) ??
    readOverride('WEB_CONCURRENCY', process.env.WEB_CONCURRENCY);
  if (typeof override === 'number') return override;

  const cpuCount =
    typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  return calculateRecommendedWorkers(os.totalmem() / (1024 * 1024), cpuCount);
}
