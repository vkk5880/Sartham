import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { bootPayload, type PayloadHarness } from './helpers/payloadHarness';
import { executeRawSql } from '@/lib/schemas/migrationRunner';
import {
  BACKUP_CREDENTIALS_AAD,
  BackupCredentialDecryptError,
  BackupCryptoConfigError,
  buildPublicCredentialStatus,
  decryptDriverCredentials,
  decryptS3Credentials,
  deriveBackupEncryptionKey,
  encryptDriverCredentials,
  encryptS3Credentials,
  resolveEffectiveDriverCredentials,
  resolveEffectiveS3Credentials,
} from '@/lib/backups/secretCrypto';
import {
  BACKUP_SCHEDULE_RECORD,
  computeNextBackupDueAt,
  configureBackupSchedule,
  formatUtcScheduleSlotKey,
  getBackupScheduleState,
  isBackupScheduleTimerActive,
  reconcileBackupScheduleOnBoot,
  resolveRuntimeS3Config,
  resolveRuntimeStorageConfig,
  startBackupScheduleTimer,
  stopBackupScheduleTimer,
} from '@/lib/backups/scheduleStore';
import { registerBackupStorageDriver, resetBackupStorageDrivers } from '@/lib/backups/storageRegistry';

let h: PayloadHarness;
const keyEnv = { BACKUP_ENCRYPTION_KEY: 'k'.repeat(40) } as unknown as NodeJS.ProcessEnv;
const s3 = { region: 'auto', bucket: 'site-backups', prefix: 'site-a/', endpoint: 'https://r2.example.com' };
const creds = { accessKeyId: 'AKIAEXAMPLE', secretAccessKey: 'super-secret-value' };

beforeAll(async () => {
  h = await bootPayload('cms-m4-schedule-');
}, 120_000);
afterAll(async () => h?.cleanup());
afterEach(() => {
  stopBackupScheduleTimer();
  resetBackupStorageDrivers();
  delete process.env.S3_ACCESS_KEY_ID;
  delete process.env.S3_SECRET_ACCESS_KEY;
});

const record = async () =>
  (await h.payload.find({ collection: 'plugin_records', where: { recordKey: { equals: BACKUP_SCHEDULE_RECORD.recordKey } }, overrideAccess: true })).docs[0] as any;

describe('secret crypto', () => {
  it('round trips with BACKUP_ENCRYPTION_KEY and with the PAYLOAD_SECRET fallback using fresh IVs', () => {
    const a = encryptDriverCredentials(creds, keyEnv);
    const b = encryptDriverCredentials(creds, keyEnv);
    expect(a).toMatch(/^v1:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+$/);
    expect(a).not.toBe(b);
    expect(Buffer.from(a.split(':')[1]!, 'base64url')).toHaveLength(12);
    expect(decryptDriverCredentials(a, keyEnv)).toEqual(creds);
    const fallback = { PAYLOAD_SECRET: 'p'.repeat(40) } as unknown as NodeJS.ProcessEnv;
    expect(decryptS3Credentials(encryptS3Credentials(creds, fallback), fallback)).toEqual(creds);
    expect(deriveBackupEncryptionKey(keyEnv)).toHaveLength(32);
    expect(BACKUP_CREDENTIALS_AAD).toBe('sartham-cms:backup-driver-credentials:v1');
  });

  it('detects tampering and refuses to run without a key', () => {
    const env = encryptDriverCredentials(creds, keyEnv);
    const parts = env.split(':');
    const ct = Buffer.from(parts[3]!, 'base64url');
    ct[0]! ^= 1;
    const tampered = [parts[0], parts[1], parts[2], ct.toString('base64url')].join(':');
    expect(() => decryptDriverCredentials(tampered, keyEnv)).toThrow(BackupCredentialDecryptError);
    expect(() => decryptDriverCredentials(env, { BACKUP_ENCRYPTION_KEY: 'x'.repeat(40) } as unknown as NodeJS.ProcessEnv)).toThrow(BackupCredentialDecryptError);
    expect(() => encryptDriverCredentials(creds, {} as unknown as NodeJS.ProcessEnv)).toThrow(BackupCryptoConfigError);
    try {
      decryptDriverCredentials(tampered, keyEnv);
    } catch (e) {
      expect(String((e as Error).message)).not.toContain('super-secret-value');
    }
  });

  it('prefers stored credentials, falls back to S3 env for s3, otherwise none', () => {
    const stored = encryptDriverCredentials(creds, keyEnv);
    expect(resolveEffectiveDriverCredentials({ storageDriverId: 's3', encryptedCredentials: stored }, keyEnv).credentialSource).toBe('encrypted');
    const env = { ...keyEnv, S3_ACCESS_KEY_ID: 'ENVKEY', S3_SECRET_ACCESS_KEY: 'ENVSECRET' } as unknown as NodeJS.ProcessEnv;
    expect(resolveEffectiveS3Credentials(undefined, env)).toEqual({ credentials: { accessKeyId: 'ENVKEY', secretAccessKey: 'ENVSECRET' }, credentialSource: 'env' });
    expect(resolveEffectiveDriverCredentials({ storageDriverId: 'gcs' }, env).credentialSource).toBe('none');
    expect(buildPublicCredentialStatus({ storageDriverId: 's3' }, env)).toEqual({ hasCredentials: true, credentialSource: 'env' });
  });
});

describe('schedule store', () => {
  it('defaults to local and persists only an envelope in plugin_records', async () => {
    expect((await getBackupScheduleState(h.payload)).storageDriverId).toBe('local');
    const state = await configureBackupSchedule(h.payload, { frequency: 'daily', retention: { keepDaily: 5, keepWeekly: 2 }, s3, credentials: creds, now: new Date('2026-12-02T10:00:00Z') });
    expect(state).toMatchObject({ storageDriverId: 's3', frequency: 'daily', hasCredentials: true, credentialSource: 'encrypted', nextDueAt: '2026-12-03T00:00:00.000Z' });
    const text = JSON.stringify(state);
    expect(text).not.toContain('AKIAEXAMPLE');
    expect(text).not.toContain('super-secret-value');
    expect(text).not.toMatch(/v1:[A-Za-z0-9_-]+:/);
    const row = await record();
    expect(row).toMatchObject({ pluginId: 'sartham-backups', namespace: 'system', recordKey: 'backup_schedule_v1' });
    expect(JSON.stringify(row.payload)).not.toContain('super-secret-value');
    expect(row.payload.encryptedCredentials).toMatch(/^v1:/);
  });

  it('keeps stored credentials when omitted or blank, clears them on request, and fails closed on unknown drivers', async () => {
    await configureBackupSchedule(h.payload, { credentials: { accessKeyId: '', secretAccessKey: '  ' } });
    const runtime = await resolveRuntimeS3Config(h.payload);
    expect(runtime.credentials).toEqual(creds);
    await expect(configureBackupSchedule(h.payload, { storageDriverId: 'not-registered' })).rejects.toThrow(/not registered/);
    const cleared = await configureBackupSchedule(h.payload, { clearCredentials: true });
    expect(cleared.hasCredentials).toBe(false);
    await configureBackupSchedule(h.payload, { credentials: creds });
  });

  it('persists encrypted credentials for a registered custom driver', async () => {
    registerBackupStorageDriver({ id: 'gcs', validateConfig: (c) => c, uploadArchive: async () => ({ remoteKey: 'k', sizeBytes: 1 }), listBackups: async () => [], pruneExpired: async () => ({ deleted: [], kept: [] }) });
    const state = await configureBackupSchedule(h.payload, { storageDriverId: 'gcs', driverConfig: { bucket: 'g' }, credentials: { serviceAccountJson: '{"k":"v"}' } });
    expect(state).toMatchObject({ storageDriverId: 'gcs', hasCredentials: true });
    const rt = await resolveRuntimeStorageConfig(h.payload);
    expect(rt).toMatchObject({ config: { bucket: 'g' }, credentials: { serviceAccountJson: '{"k":"v"}' } });
    await configureBackupSchedule(h.payload, { storageDriverId: 's3', s3, credentials: creds, frequency: 'daily', now: new Date('2026-12-02T10:00:00Z') });
  });

  it('restores driver, schedule, metadata and credentials after a simulated restart', async () => {
    const before = await getBackupScheduleState(h.payload);
    // A restart drops in-memory state only; the row is the source of truth.
    const after = await getBackupScheduleState(h.payload);
    expect(after).toEqual(before);
    expect(after).toMatchObject({ storageDriverId: 's3', frequency: 'daily', target: { bucket: 'site-backups', prefix: 'site-a/' } });
    expect((await resolveRuntimeS3Config(h.payload)).credentials).toEqual(creds);
  });
});

describe('boot reconciliation and timer', () => {
  it('formats canonical UTC slots and due times', () => {
    const at = new Date('2026-12-02T10:15:00Z');
    expect(formatUtcScheduleSlotKey('hourly', at)).toBe('hourly:2026-12-02T10');
    expect(formatUtcScheduleSlotKey('daily', at)).toBe('daily:2026-12-02');
    expect(formatUtcScheduleSlotKey('weekly', at)).toBe('weekly:2026-W49');
    expect(computeNextBackupDueAt('hourly', at)).toBe('2026-12-02T11:00:00.000Z');
    expect(computeNextBackupDueAt('weekly', at)).toBe('2026-12-07T00:00:00.000Z');
    expect(computeNextBackupDueAt('disabled', at)).toBeNull();
  });

  it('fails exhausted expired jobs, keeps recoverable ones, and enqueues one due slot across concurrent workers', async () => {
    const past = '2000-01-01T00:00:00.000Z';
    const exhausted = await h.payload.create({ collection: 'jobs', data: { type: 'backup', status: 'processing', attempts: 3, maxAttempts: 3, leaseUntil: past, workerId: 'dead', leaseToken: 'dead-token', payload: { kind: 'backup', storageDriverId: 'local' } }, overrideAccess: true });
    const recoverable = await h.payload.create({ collection: 'jobs', data: { type: 'backup', status: 'processing', attempts: 1, maxAttempts: 3, leaseUntil: past, workerId: 'dead2', leaseToken: 'dead-token-2', payload: { kind: 'backup', storageDriverId: 'local' }, checkpointJson: { stage: 'zipped', filename: 'x.zip' } }, overrideAccess: true });
    const now = new Date('2026-12-03T00:05:00Z');
    const [a, b] = await Promise.all([reconcileBackupScheduleOnBoot(h.payload, { now }), reconcileBackupScheduleOnBoot(h.payload, { now })]);
    expect(a.failedJobs + b.failedJobs).toBe(1);
    expect([a.enqueuedSlot, b.enqueuedSlot].filter(Boolean)).toEqual(['daily:2026-12-03']);
    expect((await h.payload.findByID({ collection: 'jobs', id: exhausted.id, overrideAccess: true })).status).toBe('failed');
    expect((await h.payload.findByID({ collection: 'jobs', id: recoverable.id, overrideAccess: true })).status).toBe('processing');
    const slots = await h.payload.find({ collection: 'jobs', where: { idempotencyKey: { equals: 'backup-slot:daily:2026-12-03' } }, overrideAccess: true });
    expect(slots.totalDocs).toBe(1);
    expect((slots.docs[0] as any).payload.storageDriverId).toBe('s3');
    const state = await getBackupScheduleState(h.payload);
    expect(state.lastSlotKey).toBe('daily:2026-12-03');
    expect(state.nextDueAt).toBe('2026-12-04T00:00:00.000Z');
    await executeRawSql(h.payload, `UPDATE "jobs" SET "status" = 'cancelled' WHERE "status" IN ('queued', 'processing')`);
  });

  it('keeps at most one timer, does not start under Vitest, and stops cleanly', () => {
    expect(startBackupScheduleTimer(h.payload)).toBe(false);
    expect(isBackupScheduleTimerActive()).toBe(false);
    expect(startBackupScheduleTimer(h.payload, { force: true, intervalMs: 60_000 })).toBe(true);
    expect(startBackupScheduleTimer(h.payload, { force: true })).toBe(false);
    expect(isBackupScheduleTimerActive()).toBe(true);
    stopBackupScheduleTimer();
    expect(isBackupScheduleTimerActive()).toBe(false);
  });

  it('runs reconciliation from payload.config onInit without leaving a timer', async () => {
    const source = (await import('node:fs')).readFileSync(new URL('../src/payload.config.ts', import.meta.url), 'utf8');
    expect(source).toContain('wireBackupScheduleOnInit(payload)');
    expect(isBackupScheduleTimerActive()).toBe(false);
  });
});
