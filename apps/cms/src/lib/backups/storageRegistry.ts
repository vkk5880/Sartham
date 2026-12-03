import {
  BACKUP_STORAGE_DRIVER_ID_REGEX,
  type BackupStorageDriver,
} from '@sartham/sdk/backups/backupContracts';

/**
 * Open registry of offsite backup storage drivers. `local` is the zero-config base and never acts
 * as a remote target. `s3` is pre-registered and loads `s3Sync.ts` only when first requested.
 */

export class BackupStorageDriverError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = 'BackupStorageDriverError';
    this.status = status;
  }
}

type DriverLoader = () => Promise<BackupStorageDriver> | BackupStorageDriver;
interface Entry {
  load: DriverLoader;
  driver?: BackupStorageDriver;
}

const localFailure = () => {
  throw new BackupStorageDriverError('The local storage driver keeps archives on this server and has no remote target.', 400);
};

export const localBackupStorageDriver: BackupStorageDriver = {
  id: 'local',
  validateConfig: (config: unknown) => config ?? {},
  uploadArchive: async () => localFailure(),
  listBackups: async () => localFailure(),
  pruneExpired: async () => localFailure(),
};

const registry = new Map<string, Entry>();

function seed(): void {
  if (!registry.has('local')) registry.set('local', { load: () => localBackupStorageDriver, driver: localBackupStorageDriver });
  if (!registry.has('s3')) {
    registry.set('s3', { load: async () => (await import('@/lib/backups/s3Sync')).s3BackupStorageDriver });
  }
}

function assertDriverId(id: unknown): string {
  if (typeof id !== 'string' || !id.trim() || !BACKUP_STORAGE_DRIVER_ID_REGEX.test(id)) {
    throw new BackupStorageDriverError(`Invalid backup storage driver id: ${JSON.stringify(id)}`);
  }
  return id;
}

/** Registers a driver instance or a lazy loader. `local` can never be replaced. */
export function registerBackupStorageDriver(driver: BackupStorageDriver | { id: string; load: DriverLoader }): void {
  seed();
  const id = assertDriverId(driver?.id);
  if (id === 'local') throw new BackupStorageDriverError('The local storage driver cannot be overwritten.');
  if ('load' in driver && typeof driver.load === 'function') {
    registry.set(id, { load: driver.load });
    return;
  }
  const instance = driver as BackupStorageDriver;
  for (const method of ['validateConfig', 'uploadArchive', 'listBackups', 'pruneExpired'] as const) {
    if (typeof instance[method] !== 'function') throw new BackupStorageDriverError(`Driver "${id}" is missing ${method}().`);
  }
  registry.set(id, { load: () => instance, driver: instance });
}

export function hasBackupStorageDriver(id: string): boolean {
  seed();
  return typeof id === 'string' && registry.has(id);
}

export function listRegisteredBackupStorageDrivers(): string[] {
  seed();
  return [...registry.keys()].sort((a, b) => (a === 'local' ? -1 : b === 'local' ? 1 : a.localeCompare(b)));
}

/** True once a lazily registered driver has been loaded. */
export function isBackupStorageDriverLoaded(id: string): boolean {
  seed();
  return Boolean(registry.get(id)?.driver);
}

/** Resolves a driver. Unknown ids fail closed and never fall back to `local` or `s3`. */
export async function getBackupStorageDriver(id: string): Promise<BackupStorageDriver> {
  seed();
  const key = assertDriverId(id);
  const entry = registry.get(key);
  if (!entry) throw new BackupStorageDriverError(`Backup storage driver "${key}" is not registered.`, 400);
  if (!entry.driver) {
    const loaded = await entry.load();
    if (!loaded || loaded.id !== key) throw new BackupStorageDriverError(`Backup storage driver "${key}" failed to load.`, 500);
    entry.driver = loaded;
  }
  return entry.driver;
}

/** Test and reload helper. `local` and `s3` come back on the next call. */
export function resetBackupStorageDrivers(): void {
  registry.clear();
}
