import { z } from 'zod'

/**
 * V1-M4 backup contracts. Internal records carry paths and driver detail.
 * Public DTO schemas are strict so a path or credential can never leak through them.
 * Pure Zod: no AWS SDK, archiver or Node imports.
 */

export const BUILTIN_BACKUP_STORAGE_DRIVERS = ['local', 's3'] as const
export const BACKUP_STORAGE_DRIVER_ID_REGEX = /^[a-z][a-z0-9_-]{0,31}$/
export const SHA256_HEX_REGEX = /^[a-f0-9]{64}$/
export const ARCHIVE_FILENAME_REGEX = /^[a-zA-Z0-9._-]+\.zip$/

const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const UTC_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/

export const BackupDriverSchema = z.enum(['sqlite', 'postgres'])
export const BackupStorageDriverIdSchema = z.string().regex(BACKUP_STORAGE_DRIVER_ID_REGEX, 'Invalid backup storage driver id')

const Sha256Schema = z.string().regex(SHA256_HEX_REGEX, 'Expected a 64-character lowercase hex SHA-256')
const SizeSchema = z.number().int().min(0)
const UtcIsoSchema = z.string().regex(UTC_ISO, 'Expected a UTC ISO timestamp').refine((v) => !Number.isNaN(Date.parse(v)), 'Invalid date')

/** Archive filenames cannot contain separators. Dot-only prefixes are rejected too. */
export const ArchiveFilenameSchema = z
  .string()
  .max(255)
  .regex(ARCHIVE_FILENAME_REGEX, 'Invalid archive filename')
  .refine((v) => !v.startsWith('.') && !v.includes('..'), 'Invalid archive filename')

export const RetentionPolicySchema = z.strictObject({
  keepDaily: z.number().int().min(1).max(365).default(7),
  keepWeekly: z.number().int().min(0).max(104).default(4),
})

export const SnapshotResultSchema = z.strictObject({
  driver: BackupDriverSchema,
  snapshotPath: z.string().min(1),
  sizeBytes: SizeSchema,
  sha256: Sha256Schema,
  createdAt: UtcIsoSchema,
  durationMs: z.number().min(0),
})

export const BackupManifestAssetSchema = z.strictObject({
  path: z.string().min(1).max(1024),
  sizeBytes: SizeSchema,
  sha256: Sha256Schema,
})

export const BackupManifestSchema = z.strictObject({
  manifestVersion: z.literal(1),
  recoveryScope: z.literal('db_and_local_uploads'),
  driver: BackupDriverSchema,
  cmsVersion: z.string().min(1).max(64),
  payloadVersion: z.string().min(1).max(64),
  createdAt: UtcIsoSchema,
  databaseFile: z.string().min(1).max(255),
  databaseSha256: Sha256Schema,
  databaseSizeBytes: SizeSchema,
  totalUncompressedBytes: SizeSchema,
  assets: z.array(BackupManifestAssetSchema),
})

export const InternalBackupArchiveRecordSchema = z.strictObject({
  filename: ArchiveFilenameSchema,
  archivePath: z.string().min(1),
  sizeBytes: SizeSchema,
  sha256: Sha256Schema,
  createdAt: UtcIsoSchema,
  driver: BackupDriverSchema,
  restoreVerified: z.boolean().default(false),
  remoteSynced: z.boolean().default(false),
  storageDriverId: BackupStorageDriverIdSchema.default('local'),
  lastError: z.string().max(2000).optional(),
})

export const BackupArchivePublicDtoSchema = z.strictObject({
  filename: ArchiveFilenameSchema,
  sizeBytes: SizeSchema,
  sha256: Sha256Schema,
  createdAt: UtcIsoSchema,
  driver: BackupDriverSchema,
  restoreVerified: z.boolean(),
  remoteSynced: z.boolean(),
})

export type InternalBackupArchiveRecord = z.infer<typeof InternalBackupArchiveRecordSchema>
export type BackupArchivePublicDto = z.infer<typeof BackupArchivePublicDtoSchema>

/** Strips `archivePath`, `storageDriverId` and `lastError`. */
export function toBackupArchivePublicDto(record: InternalBackupArchiveRecord): BackupArchivePublicDto {
  return {
    filename: record.filename,
    sizeBytes: record.sizeBytes,
    sha256: record.sha256,
    createdAt: record.createdAt,
    driver: record.driver,
    restoreVerified: record.restoreVerified,
    remoteSynced: record.remoteSynced,
  }
}

function safePrefix(prefix: string): boolean {
  if (prefix === '/' || prefix.startsWith('/')) return false
  if (prefix.includes('\\') || prefix.includes('\0')) return false
  return !prefix.split('/').some((segment) => segment === '..' || segment === '.')
}

export const S3SyncConfigSchema = z.strictObject({
  endpoint: z.string().url().max(2048).optional(),
  region: z.string().min(1).max(64),
  bucket: z.string().min(3).max(63),
  prefix: z.string().min(1).max(512).refine(safePrefix, 'Prefix must be relative and free of traversal'),
  forcePathStyle: z.boolean().default(false),
  allowPrivateEndpoint: z.boolean().default(false),
})

function hasPrototypeKey(value: unknown, depth = 0): boolean {
  if (depth > 16) return true
  if (Array.isArray(value)) return value.some((v) => hasPrototypeKey(v, depth + 1))
  if (typeof value === 'object' && value !== null) {
    return Object.keys(value).some((k) => PROTOTYPE_KEYS.has(k) || hasPrototypeKey((value as Record<string, unknown>)[k], depth + 1))
  }
  return false
}

export const RemoteBackupTargetConfigSchema = z
  .strictObject({
    driverId: BackupStorageDriverIdSchema.optional(),
    s3: S3SyncConfigSchema.optional(),
    driverConfig: z.record(z.string(), z.unknown()).optional(),
  })
  .refine((v) => !hasPrototypeKey(v.driverConfig), { message: 'driverConfig contains a reserved key', path: ['driverConfig'] })
  .transform((v) => ({ ...v, driverId: v.driverId ?? (v.s3 ? 's3' : 'local') }))

export type S3SyncConfig = z.infer<typeof S3SyncConfigSchema>
export type RemoteBackupTargetConfig = z.infer<typeof RemoteBackupTargetConfigSchema>

export function isS3BackupTarget(target: { driverId: string; s3?: unknown }): target is { driverId: 's3'; s3: S3SyncConfig } {
  return target.driverId === 's3' && target.s3 !== undefined
}

export const BackupScheduleTargetPublicDtoSchema = z.strictObject({
  driverId: BackupStorageDriverIdSchema,
  bucket: z.string().optional(),
  region: z.string().optional(),
  prefix: z.string().optional(),
  endpoint: z.string().optional(),
  hasCredentials: z.boolean(),
})

export const BackupScheduleConfigPublicDtoSchema = z.strictObject({
  frequency: z.enum(['disabled', 'hourly', 'daily', 'weekly']),
  retention: RetentionPolicySchema,
  storageDriverId: BackupStorageDriverIdSchema.default('local'),
  availableStorageDrivers: z.array(BackupStorageDriverIdSchema).default(['local', 's3']),
  target: BackupScheduleTargetPublicDtoSchema.optional(),
  hasCredentials: z.boolean(),
  credentialSource: z.string().optional(),
  lastSlotKey: z.string().optional(),
  lastRunAt: UtcIsoSchema.optional(),
  nextDueAt: UtcIsoSchema.optional(),
})

export const BackupOptionsSchema = z.strictObject({
  includeUploads: z.boolean().default(true),
  verify: z.boolean().default(true),
  sync: z.boolean().default(false),
  maxFiles: z.number().int().min(1).max(500_000).default(50_000),
})

export interface RemoteBackupObject {
  key: string
  sizeBytes: number
  lastModified: string
  sha256?: string
  verified?: boolean
}

/** Pure driver seam. Implementations live in the CMS (`@/lib/backups/storageRegistry`, `s3Sync`). */
export interface BackupStorageDriver {
  readonly id: string
  validateConfig(config: unknown): unknown
  uploadArchive(input: { archivePath: string; filename: string; sha256: string; config: unknown; credentials?: unknown }): Promise<{ remoteKey: string; sizeBytes: number }>
  listBackups(input: { config: unknown; credentials?: unknown }): Promise<RemoteBackupObject[]>
  pruneExpired(input: { config: unknown; credentials?: unknown; policy: z.infer<typeof RetentionPolicySchema>; now?: Date }): Promise<{ deleted: string[]; kept: string[] }>
}
