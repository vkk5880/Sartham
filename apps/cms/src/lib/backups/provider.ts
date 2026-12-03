import type { SnapshotResultSchema } from '@sartham/sdk/backups/backupContracts';
import type { z } from 'zod';
import { createPostgresBackupProvider } from '@/lib/backups/postgresSnapshot';
import { createSqliteBackupProvider } from '@/lib/backups/sqliteSnapshot';

/** One snapshot driver per database engine (`VACUUM INTO` for SQLite, `pg_dump` for PostgreSQL). */

export type BackupSnapshotResult = z.infer<typeof SnapshotResultSchema>;

export interface BackupSnapshotOptions {
  signal?: AbortSignal;
}

export interface BackupProvider {
  readonly driver: string;
  takeSnapshot(options?: BackupSnapshotOptions): Promise<BackupSnapshotResult>;
}

export type BackupProviderFactory = () => BackupProvider;

const registry = new Map<string, BackupProviderFactory>();
const builtinIds = new Set<string>();

/** Built-in drivers, registered on first use so callers never depend on import order. */
const BUILTIN_BACKUP_DRIVERS: ReadonlyArray<readonly [string, BackupProviderFactory]> = [
  ['sqlite', () => createSqliteBackupProvider()],
  ['postgres', () => createPostgresBackupProvider()],
];

/** Registers or overrides a driver. Overrides persist across `ensureDefaultBackupDriversRegistered`. */
export function registerBackupDriver(driver: string, factory: BackupProviderFactory): void {
  const id = driver?.trim().toLowerCase();
  if (!id || !/^[a-z][a-z0-9_-]{0,31}$/.test(id)) throw new Error(`Invalid backup driver id: ${String(driver)}`);
  if (typeof factory !== 'function') throw new Error('Backup driver factory must be a function.');
  registry.set(id, factory);
  builtinIds.delete(id);
}

export function ensureDefaultBackupDriversRegistered(): void {
  for (const [id, factory] of BUILTIN_BACKUP_DRIVERS) {
    if (!registry.has(id)) {
      registry.set(id, factory);
      builtinIds.add(id);
    }
  }
}

/** Resolves the provider for `driver`, `DB_DRIVER` or `sqlite`. */
export function getBackupProvider(driver?: string): BackupProvider {
  ensureDefaultBackupDriversRegistered();
  const id = (driver ?? process.env.DB_DRIVER ?? 'sqlite').trim().toLowerCase() || 'sqlite';
  const factory = registry.get(id);
  if (!factory) throw new Error(`Unsupported backup DB_DRIVER: ${id}`);
  return factory();
}

export function listRegisteredBackupDrivers(): string[] {
  ensureDefaultBackupDriversRegistered();
  return [...registry.keys()].sort();
}

/** Test and reload helper: forgets every driver. Built-ins come back on the next lookup. */
export function resetBackupDrivers(): void {
  registry.clear();
  builtinIds.clear();
}
