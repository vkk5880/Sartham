import { describe, expect, it } from 'vitest'
import * as root from '@sartham/sdk'
import {
  ARCHIVE_FILENAME_REGEX,
  BUILTIN_BACKUP_STORAGE_DRIVERS,
  BackupArchivePublicDtoSchema,
  BackupManifestSchema,
  BackupOptionsSchema,
  BackupScheduleConfigPublicDtoSchema,
  BackupStorageDriverIdSchema,
  InternalBackupArchiveRecordSchema,
  RemoteBackupTargetConfigSchema,
  RetentionPolicySchema,
  S3SyncConfigSchema,
  SnapshotResultSchema,
  isS3BackupTarget,
  toBackupArchivePublicDto,
  type BackupStorageDriver,
} from '@sartham/sdk/backups/backupContracts'

const sha = 'a'.repeat(64)
const iso = '2026-12-02T10:00:00.000Z'
const internal = {
  filename: 'backup-2026-12-02.zip',
  archivePath: '/var/data/backups/archives/backup-2026-12-02.zip',
  sizeBytes: 1024,
  sha256: sha,
  createdAt: iso,
  driver: 'sqlite',
  restoreVerified: true,
  remoteSynced: false,
  storageDriverId: 's3',
  lastError: 'boom',
}
const manifest = {
  manifestVersion: 1,
  recoveryScope: 'db_and_local_uploads',
  driver: 'sqlite',
  cmsVersion: '1.0.0',
  payloadVersion: '3.94.2',
  createdAt: iso,
  databaseFile: 'database.sqlite',
  databaseSha256: sha,
  databaseSizeBytes: 10,
  totalUncompressedBytes: 20,
  assets: [{ path: 'uploads/a.png', sizeBytes: 10, sha256: sha }],
}

function rng(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const hex = (r: () => number, n: number) => Array.from({ length: n }, () => '0123456789abcdef'[Math.floor(r() * 16)]).join('')

describe('driver ids and snapshot', () => {
  it('lists builtin drivers and validates ids', () => {
    expect([...BUILTIN_BACKUP_STORAGE_DRIVERS]).toEqual(['local', 's3'])
    for (const ok of ['local', 's3', 'gcs', 'r2', 'azure-blob', 'sftp_vault']) expect(BackupStorageDriverIdSchema.safeParse(ok).success, ok).toBe(true)
    for (const bad of ['S3', 'bad driver', '../evil', 'a'.repeat(40)]) expect(BackupStorageDriverIdSchema.safeParse(bad).success, bad).toBe(false)
  })

  it('parses a snapshot result', () => {
    expect(SnapshotResultSchema.safeParse({ driver: 'postgres', snapshotPath: '/x/s.dump', sizeBytes: 5, sha256: sha, createdAt: iso, durationMs: 12 }).success).toBe(true)
    expect(SnapshotResultSchema.safeParse({ driver: 'mysql', snapshotPath: '/x', sizeBytes: 5, sha256: sha, createdAt: iso, durationMs: 1 }).success).toBe(false)
  })
})

describe('manifest', () => {
  it('enforces version, scope, digest, sizes and UTC timestamps', () => {
    expect(BackupManifestSchema.safeParse(manifest).success).toBe(true)
    expect(BackupManifestSchema.safeParse({ ...manifest, manifestVersion: 2 }).success).toBe(false)
    expect(BackupManifestSchema.safeParse({ ...manifest, recoveryScope: 'full' }).success).toBe(false)
    expect(BackupManifestSchema.safeParse({ ...manifest, databaseSha256: 'abc' }).success).toBe(false)
    expect(BackupManifestSchema.safeParse({ ...manifest, databaseSizeBytes: -1 }).success).toBe(false)
    expect(BackupManifestSchema.safeParse({ ...manifest, databaseSizeBytes: 1.5 }).success).toBe(false)
    expect(BackupManifestSchema.safeParse({ ...manifest, createdAt: '2026-12-02T10:00:00+02:00' }).success).toBe(false)
  })
})

describe('archive records', () => {
  it('keeps internal and public shapes separate', () => {
    const rec = InternalBackupArchiveRecordSchema.parse(internal)
    const dto = toBackupArchivePublicDto(rec)
    expect(dto).not.toHaveProperty('archivePath')
    expect(dto).not.toHaveProperty('storageDriverId')
    expect(dto).not.toHaveProperty('lastError')
    expect(BackupArchivePublicDtoSchema.parse(dto)).toEqual(dto)
    for (const extra of [{ archivePath: '/x' }, { accessKeyId: 'AKIA' }, { secretAccessKey: 's' }, { cipher: 'v1:abc:def:ghi' }]) {
      expect(BackupArchivePublicDtoSchema.safeParse({ ...dto, ...extra }).success).toBe(false)
    }
  })

  it('validates filenames on both schemas', () => {
    expect(ARCHIVE_FILENAME_REGEX.test('a.b-c_d.zip')).toBe(true)
    for (const bad of ['../a.zip', 'a/b.zip', 'a.tar', 'a b.zip', '..zip', '.hidden.zip']) {
      expect(InternalBackupArchiveRecordSchema.safeParse({ ...internal, filename: bad }).success, bad).toBe(false)
      expect(BackupArchivePublicDtoSchema.safeParse({ ...toBackupArchivePublicDto(InternalBackupArchiveRecordSchema.parse(internal)), filename: bad }).success, bad).toBe(false)
    }
  })
})

describe('retention, S3 and targets', () => {
  it('bounds retention', () => {
    expect(RetentionPolicySchema.parse({ keepDaily: 1, keepWeekly: 0 })).toEqual({ keepDaily: 1, keepWeekly: 0 })
    for (const bad of [{ keepDaily: 0 }, { keepDaily: 366 }, { keepWeekly: -1 }, { keepWeekly: 105 }, { keepDaily: 1.5 }]) {
      expect(RetentionPolicySchema.safeParse(bad).success).toBe(false)
    }
  })

  it('keeps the S3 config intact', () => {
    const cfg = S3SyncConfigSchema.parse({ region: 'auto', bucket: 'my-bucket', prefix: 'site-a/' })
    expect(cfg.allowPrivateEndpoint).toBe(false)
    expect(S3SyncConfigSchema.safeParse({ region: 'auto', bucket: 'my-bucket', prefix: '' }).success).toBe(false)
    expect(S3SyncConfigSchema.safeParse({ region: 'auto', bucket: 'my-bucket', prefix: '/' }).success).toBe(false)
    expect(S3SyncConfigSchema.safeParse({ region: 'auto', bucket: 'my-bucket', prefix: 'a/../b' }).success).toBe(false)
    expect(S3SyncConfigSchema.safeParse({ bucket: 'my-bucket', prefix: 'a/' }).success).toBe(false)
  })

  it('defaults the driver id and rejects bad ids and prototype keys', () => {
    const offsite = RemoteBackupTargetConfigSchema.parse({ s3: { region: 'r', bucket: 'bbb', prefix: 'p/' } })
    expect(offsite.driverId).toBe('s3')
    expect(isS3BackupTarget(offsite)).toBe(true)
    expect(RemoteBackupTargetConfigSchema.parse({}).driverId).toBe('local')
    expect(RemoteBackupTargetConfigSchema.parse({ driverId: 'gcs', driverConfig: { bucket: 'x' } }).driverId).toBe('gcs')
    expect(RemoteBackupTargetConfigSchema.safeParse({ driverId: 'Bad Id' }).success).toBe(false)
    const polluted = JSON.parse('{"driverId":"gcs","driverConfig":{"a":{"__proto__":{"x":1}}}}')
    expect(RemoteBackupTargetConfigSchema.safeParse(polluted).success).toBe(false)
  })

  it('requires hasCredentials and stays strict on the schedule DTO', () => {
    const base = { frequency: 'daily', retention: { keepDaily: 7, keepWeekly: 4 }, hasCredentials: false }
    const parsed = BackupScheduleConfigPublicDtoSchema.parse(base)
    expect(parsed.storageDriverId).toBe('local')
    expect(parsed.availableStorageDrivers).toEqual(['local', 's3'])
    expect(BackupScheduleConfigPublicDtoSchema.safeParse({ frequency: 'daily', retention: base.retention }).success).toBe(false)
    expect(BackupScheduleConfigPublicDtoSchema.safeParse({ ...base, secretAccessKey: 'x' }).success).toBe(false)
    expect(BackupScheduleConfigPublicDtoSchema.safeParse({ ...base, credentialSource: 'env', lastSlotKey: 'daily:2026-01-01' }).success).toBe(true)
    expect(BackupOptionsSchema.parse({}).maxFiles).toBe(50_000)
  })

  it('exposes the driver interface type without runtime imports', () => {
    const driver: BackupStorageDriver = {
      id: 'x',
      validateConfig: (c) => c,
      uploadArchive: async () => ({ remoteKey: 'k', sizeBytes: 1 }),
      listBackups: async () => [],
      pruneExpired: async () => ({ deleted: [], kept: [] }),
    }
    expect(driver.id).toBe('x')
  })
})

describe('root barrel', () => {
  it('re-exports schemas and backups without collisions', () => {
    expect(root.BackupManifestSchema).toBe(BackupManifestSchema)
    expect(root.CustomSchemaDefinitionSchema).toBeDefined()
    expect(root.MenuItemSchema).toBeDefined()
  })
})

describe('properties', () => {
  it('Feature: v1-m4, Property 2: manifest JSON round trip', () => {
    const r = rng(2)
    for (let i = 0; i < 120; i++) {
      const m = {
        ...manifest,
        driver: r() > 0.5 ? 'sqlite' : 'postgres',
        databaseSha256: hex(r, 64),
        databaseSizeBytes: Math.floor(r() * 1e9),
        totalUncompressedBytes: Math.floor(r() * 1e9),
        assets: Array.from({ length: Math.floor(r() * 5) }, (_, j) => ({ path: `uploads/${j}.png`, sizeBytes: Math.floor(r() * 1e6), sha256: hex(r, 64) })),
      }
      const parsed = BackupManifestSchema.parse(m)
      expect(BackupManifestSchema.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed)
    }
  })

  it('Feature: v1-m4, Property 5: public DTOs never carry internal fields', () => {
    const r = rng(5)
    const extras = ['archivePath', 'accessKeyId', 'secretAccessKey', 'storageDriverId', 'lastError', 'ciphertext']
    for (let i = 0; i < 120; i++) {
      const rec = InternalBackupArchiveRecordSchema.parse({ ...internal, sha256: hex(r, 64), sizeBytes: Math.floor(r() * 1e9) })
      const dto = toBackupArchivePublicDto(rec)
      for (const key of ['archivePath', 'storageDriverId', 'lastError']) expect(dto).not.toHaveProperty(key)
      const extra = extras[Math.floor(r() * extras.length)] as string
      expect(BackupArchivePublicDtoSchema.safeParse({ ...dto, [extra]: `v1:${hex(r, 12)}` }).success).toBe(false)
      expect(BackupScheduleConfigPublicDtoSchema.safeParse({ frequency: 'daily', retention: { keepDaily: 7, keepWeekly: 4 }, hasCredentials: true, [extra === 'storageDriverId' ? 'archivePath' : extra]: 'x' }).success).toBe(false)
    }
  })
})
