import fs from 'node:fs';
import path from 'node:path';

const WORKSPACE_MARKER = 'pnpm-workspace.yaml';
const PRODUCTION_DATA_DIR = '/var/cms/shared';

function findWorkspaceRoot(startDir: string): string {
  let current = path.resolve(startDir);
  for (;;) {
    if (fs.existsSync(path.join(current, WORKSPACE_MARKER))) return current;
    const parent = path.dirname(current);
    if (parent === current) {
      throw new Error(
        `[PATHS ERROR] Could not locate ${WORKSPACE_MARKER} walking up from ${startDir}. Set an absolute CMS_DATA_DIR.`,
      );
    }
    current = parent;
  }
}

/** Resolves the Zone 3 base directory. Pure: never touches the disk beyond reading the workspace marker. */
export function getCmsDataDir(): string {
  const raw = process.env.CMS_DATA_DIR?.trim();
  if (raw) {
    if (!path.isAbsolute(raw)) {
      throw new Error(
        `[PATHS ERROR] CMS_DATA_DIR must be an absolute path, received "${raw}".`,
      );
    }
    return path.resolve(raw);
  }
  if (process.env.NODE_ENV === 'production') return PRODUCTION_DATA_DIR;
  return path.join(findWorkspaceRoot(process.cwd()), 'data');
}

export function getDbPath(): string {
  return path.join(getCmsDataDir(), 'cms.db');
}

export function getUploadsDir(): string {
  return path.join(getCmsDataDir(), 'uploads');
}

export function getTelemetryDir(): string {
  return path.join(getCmsDataDir(), 'telemetry');
}

/** Runtime-only provisioner. Call after storage preflight and before DB/storage init. */
export function ensureDataDirs(): void {
  fs.mkdirSync(getCmsDataDir(), { recursive: true });
  fs.mkdirSync(getUploadsDir(), { recursive: true });
  fs.mkdirSync(getTelemetryDir(), { recursive: true });
}
