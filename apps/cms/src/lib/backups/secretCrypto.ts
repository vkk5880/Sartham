import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

/**
 * AES-256-GCM envelope for backup driver credentials. The key is derived with domain-separated
 * HKDF-SHA256 from `BACKUP_ENCRYPTION_KEY`, falling back to `PAYLOAD_SECRET`. There is no default key.
 */

export const BACKUP_CREDENTIALS_AAD = 'sartham-cms:backup-driver-credentials:v1';
const HKDF_SALT = 'sartham-cms:backup-key-salt:v1';
const ENVELOPE_PREFIX = 'v1';
const IV_BYTES = 12;
const TAG_BYTES = 16;

export class BackupCryptoConfigError extends Error {
  readonly status = 500;
  constructor(message = 'Set BACKUP_ENCRYPTION_KEY (or PAYLOAD_SECRET) to store backup credentials.') {
    super(message);
    this.name = 'BackupCryptoConfigError';
  }
}

export class BackupCredentialDecryptError extends Error {
  readonly status = 500;
  constructor(message = 'Stored backup credentials could not be decrypted.') {
    super(message);
    this.name = 'BackupCredentialDecryptError';
  }
}

export type CredentialSource = 'encrypted' | 'env' | 'none';

export function deriveBackupEncryptionKey(env: NodeJS.ProcessEnv = process.env): Buffer {
  const material = env.BACKUP_ENCRYPTION_KEY?.trim() || env.PAYLOAD_SECRET?.trim();
  if (!material) throw new BackupCryptoConfigError();
  return Buffer.from(hkdfSync('sha256', Buffer.from(material, 'utf8'), Buffer.from(HKDF_SALT, 'utf8'), Buffer.from(BACKUP_CREDENTIALS_AAD, 'utf8'), 32));
}

const b64 = (buf: Buffer) => buf.toString('base64url');

export function encryptDriverCredentials(credentials: Record<string, unknown>, env: NodeJS.ProcessEnv = process.env): string {
  const key = deriveBackupEncryptionKey(env);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(BACKUP_CREDENTIALS_AAD, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(credentials), 'utf8'), cipher.final()]);
  return `${ENVELOPE_PREFIX}:${b64(iv)}:${b64(cipher.getAuthTag())}:${b64(ciphertext)}`;
}

export function decryptDriverCredentials(envelope: string, env: NodeJS.ProcessEnv = process.env): Record<string, unknown> {
  const key = deriveBackupEncryptionKey(env);
  const parts = typeof envelope === 'string' ? envelope.split(':') : [];
  if (parts.length !== 4 || parts[0] !== ENVELOPE_PREFIX) throw new BackupCredentialDecryptError();
  try {
    const iv = Buffer.from(parts[1] as string, 'base64url');
    const tag = Buffer.from(parts[2] as string, 'base64url');
    if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) throw new Error('bad envelope');
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(Buffer.from(BACKUP_CREDENTIALS_AAD, 'utf8'));
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(Buffer.from(parts[3] as string, 'base64url')), decipher.final()]).toString('utf8');
    const parsed = JSON.parse(plain) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('bad payload');
    return parsed as Record<string, unknown>;
  } catch {
    throw new BackupCredentialDecryptError();
  }
}

export interface S3Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

export function encryptS3Credentials(credentials: S3Credentials, env: NodeJS.ProcessEnv = process.env): string {
  return encryptDriverCredentials({ ...credentials }, env);
}

export function decryptS3Credentials(envelope: string, env: NodeJS.ProcessEnv = process.env): S3Credentials {
  const raw = decryptDriverCredentials(envelope, env);
  if (typeof raw.accessKeyId !== 'string' || typeof raw.secretAccessKey !== 'string') throw new BackupCredentialDecryptError();
  return { accessKeyId: raw.accessKeyId, secretAccessKey: raw.secretAccessKey, ...(typeof raw.sessionToken === 'string' ? { sessionToken: raw.sessionToken } : {}) };
}

export interface EffectiveCredentials<T> {
  credentials?: T;
  credentialSource: CredentialSource;
}

/** Stored credentials first, then S3 environment variables for the `s3` driver. */
export function resolveEffectiveDriverCredentials(
  input: { storageDriverId: string; encryptedCredentials?: string | null },
  env: NodeJS.ProcessEnv = process.env,
): EffectiveCredentials<Record<string, unknown>> {
  if (input.encryptedCredentials) return { credentials: decryptDriverCredentials(input.encryptedCredentials, env), credentialSource: 'encrypted' };
  if (input.storageDriverId === 's3' && env.S3_ACCESS_KEY_ID?.trim() && env.S3_SECRET_ACCESS_KEY?.trim()) {
    return { credentials: { accessKeyId: env.S3_ACCESS_KEY_ID.trim(), secretAccessKey: env.S3_SECRET_ACCESS_KEY.trim() }, credentialSource: 'env' };
  }
  return { credentialSource: 'none' };
}

export function resolveEffectiveS3Credentials(encryptedCredentials: string | null | undefined, env: NodeJS.ProcessEnv = process.env): EffectiveCredentials<S3Credentials> {
  const res = resolveEffectiveDriverCredentials({ storageDriverId: 's3', encryptedCredentials }, env);
  if (!res.credentials) return { credentialSource: res.credentialSource };
  const c = res.credentials as Partial<S3Credentials>;
  if (typeof c.accessKeyId !== 'string' || typeof c.secretAccessKey !== 'string') throw new BackupCredentialDecryptError();
  return { credentials: c as S3Credentials, credentialSource: res.credentialSource };
}

/** The only credential facts a public DTO may carry. */
export function buildPublicCredentialStatus(
  input: { storageDriverId: string; encryptedCredentials?: string | null },
  env: NodeJS.ProcessEnv = process.env,
): { hasCredentials: boolean; credentialSource: CredentialSource } {
  if (input.encryptedCredentials) return { hasCredentials: true, credentialSource: 'encrypted' };
  if (input.storageDriverId === 's3' && env.S3_ACCESS_KEY_ID?.trim() && env.S3_SECRET_ACCESS_KEY?.trim()) return { hasCredentials: true, credentialSource: 'env' };
  return { hasCredentials: false, credentialSource: 'none' };
}
