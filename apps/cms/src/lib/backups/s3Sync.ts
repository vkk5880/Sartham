import { createHash, timingSafeEqual } from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import {
  AbortMultipartUploadCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import {
  ARCHIVE_FILENAME_REGEX,
  S3SyncConfigSchema,
  type BackupStorageDriver,
  type RemoteBackupObject,
  type S3SyncConfig,
} from '@sartham/sdk/backups/backupContracts';
import { trackActiveWriter } from '@/lib/lifecycle/quiesce';

export const S3_SINGLE_PUT_MAX_BYTES = 100 * 1024 * 1024;
export const S3_MULTIPART_PART_BYTES = 16 * 1024 * 1024;
export const S3_DELETE_BATCH_SIZE = 1000;
const MAX_LIST_PAGES = 100_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;

export class S3ConfigError extends Error {
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = 'S3ConfigError';
  }
}
export class S3SsrfError extends Error {
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = 'S3SsrfError';
  }
}
export class S3IntegrityError extends Error {
  readonly status = 502;
  constructor(message: string) {
    super(message);
    this.name = 'S3IntegrityError';
  }
}
export class S3RetentionPruneError extends Error {
  readonly status = 502;
  constructor(
    message: string,
    readonly failedKeys: string[] = [],
  ) {
    super(message);
    this.name = 'S3RetentionPruneError';
  }
}

export interface S3Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

export interface S3SendClient {
  send(command: unknown, options?: unknown): Promise<any>;
  config?: unknown;
}

export type LookupFn = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

const defaultLookup: LookupFn = (hostname) => dns.promises.lookup(hostname, { all: true, verbatim: true });

// ---------------------------------------------------------------------------
// Config validation
// ---------------------------------------------------------------------------

/** Trims, strips surrounding slashes and appends one `/`. Empty, whitespace and `/` are rejected. */
export function normalizeS3Prefix(prefix: unknown): string {
  if (typeof prefix !== 'string') throw new S3ConfigError('S3 prefix is required.');
  const trimmed = prefix.trim().replace(/^\/+|\/+$/g, '');
  if (!trimmed) throw new S3ConfigError('S3 prefix must be a non-empty, site-scoped path.');
  if (trimmed.includes('\\') || trimmed.includes('\0') || trimmed.split('/').some((s) => s === '..' || s === '.' || s === '')) {
    throw new S3ConfigError('S3 prefix must not contain traversal segments.');
  }
  return `${trimmed}/`;
}

/** Validates the config before any client is built. Returns it with a normalized prefix. */
export function validateS3SyncConfig(input: unknown): S3SyncConfig {
  const raw = (input ?? {}) as Record<string, unknown>;
  const prefix = normalizeS3Prefix(raw.prefix);
  const parsed = S3SyncConfigSchema.safeParse({ ...raw, prefix });
  if (!parsed.success) {
    throw new S3ConfigError(`Invalid S3 configuration: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  }
  if (parsed.data.endpoint) {
    const url = new URL(parsed.data.endpoint);
    if (url.protocol !== 'https:' && !parsed.data.allowPrivateEndpoint) throw new S3SsrfError('S3 endpoints must use https:.');
    if (url.username || url.password) throw new S3ConfigError('S3 endpoints must not embed credentials.');
  }
  return parsed.data;
}

// ---------------------------------------------------------------------------
// SSRF guard
// ---------------------------------------------------------------------------

function ipv4Blocked(ip: string): boolean {
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = p as [number, number, number, number];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && p[2] === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

function expandIpv6(ip: string): number[] | null {
  let addr = (ip.toLowerCase().split('%')[0] as string).trim();
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(addr);
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number) as [number, number, number, number];
    addr = `${addr.slice(0, v4.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const parse = (s: string) => (s ? s.split(':').map((h) => (/^[0-9a-f]{1,4}$/.test(h) ? parseInt(h, 16) : NaN)) : []);
  const left = parse(halves[0] as string);
  const right = halves.length === 2 ? parse(halves[1] as string) : [];
  const fill = 8 - left.length - right.length;
  if (fill < 0 || (halves.length === 1 && fill !== 0)) return null;
  const groups = [...left, ...new Array<number>(fill).fill(0), ...right];
  return groups.length === 8 && groups.every((g) => Number.isInteger(g)) ? groups : null;
}

/** True for loopback, private, link-local, CGNAT, metadata, multicast, ULA and mapped private addresses. */
export function isBlockedPrivateOrReservedIp(ip: string): boolean {
  const kind = net.isIP(ip.split('%')[0] as string);
  if (kind === 4) return ipv4Blocked(ip);
  if (kind !== 6) return true;
  const g = expandIpv6(ip);
  if (!g) return true;
  if (g.every((x) => x === 0)) return true; // ::
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true; // ::1
  const first = g[0] as number;
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7
  if ((first & 0xff00) === 0xff00) return true; // multicast
  const mapped = g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff;
  const compat = g.slice(0, 6).every((x) => x === 0);
  if (mapped || compat) {
    const hi = g[6] as number;
    const lo = g[7] as number;
    return ipv4Blocked(`${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`);
  }
  return false;
}

export interface SafeEndpointOptions {
  allowPrivateEndpoint?: boolean;
  lookupFn?: LookupFn;
}

/** Checks the scheme and every resolved address before any request is made. */
export async function assertSafeS3Endpoint(endpoint: string | undefined, options: SafeEndpointOptions = {}): Promise<void> {
  if (!endpoint) return;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new S3ConfigError('S3 endpoint is not a valid URL.');
  }
  if (options.allowPrivateEndpoint === true) return;
  if (url.protocol !== 'https:') throw new S3SsrfError('S3 endpoints must use https:.');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = net.isIP(host) ? [{ address: host, family: net.isIP(host) }] : await (options.lookupFn ?? defaultLookup)(host);
  if (addresses.length === 0) throw new S3SsrfError('S3 endpoint did not resolve.');
  for (const { address } of addresses) {
    if (isBlockedPrivateOrReservedIp(address)) throw new S3SsrfError('S3 endpoint resolves to a private or reserved address.');
  }
}

type NodeLookup = (hostname: string, options: dns.LookupOptions, callback: (...args: any[]) => void) => void;

/** HTTP(S) agents whose DNS lookup rejects private targets, closing the DNS-rebinding gap. */
export function createHardenedS3RequestHandler(options: SafeEndpointOptions & { requestTimeoutMs?: number } = {}) {
  const lookup: NodeLookup = (hostname, lookupOptions, callback) => {
    const resolve = options.lookupFn ?? defaultLookup;
    resolve(hostname)
      .then((addresses) => {
        if (!options.allowPrivateEndpoint) {
          const bad = addresses.find((a) => isBlockedPrivateOrReservedIp(a.address));
          if (bad || addresses.length === 0) throw new S3SsrfError('S3 endpoint resolves to a private or reserved address.');
        }
        if ((lookupOptions as { all?: boolean })?.all) callback(null, addresses);
        else callback(null, addresses[0]?.address, addresses[0]?.family);
      })
      .catch((error: unknown) => callback(error));
  };
  return {
    httpsAgent: new https.Agent({ keepAlive: true, lookup: lookup as never }),
    httpAgent: new http.Agent({ keepAlive: true, lookup: lookup as never }),
    requestTimeout: options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
  };
}

function redact(error: unknown, credentials?: S3Credentials): Error {
  const err = error instanceof Error ? error : new Error(String(error));
  let message = err.message;
  for (const secret of [credentials?.accessKeyId, credentials?.secretAccessKey, credentials?.sessionToken]) {
    if (secret) message = message.split(secret).join('[redacted]');
  }
  if (message === err.message) return err;
  const out = new Error(message);
  out.name = err.name;
  return out;
}

/** Validates config and endpoint first, then builds a client with redirects disabled. */
export async function createS3BackupClient(
  input: unknown,
  credentials: S3Credentials | undefined,
  options: SafeEndpointOptions = {},
): Promise<S3Client> {
  const config = validateS3SyncConfig(input);
  await assertSafeS3Endpoint(config.endpoint, { allowPrivateEndpoint: config.allowPrivateEndpoint, lookupFn: options.lookupFn });
  return new S3Client({
    region: config.region,
    ...(config.endpoint ? { endpoint: config.endpoint } : {}),
    forcePathStyle: config.forcePathStyle,
    followRegionRedirects: false,
    ...(credentials ? { credentials } : {}),
    requestHandler: createHardenedS3RequestHandler({ allowPrivateEndpoint: config.allowPrivateEndpoint, lookupFn: options.lookupFn }),
  });
}

// ---------------------------------------------------------------------------
// Upload and verification
// ---------------------------------------------------------------------------

const hexToBase64 = (hex: string) => Buffer.from(hex, 'hex').toString('base64');

function safeEqualHex(a: string, b: string): boolean {
  const x = Buffer.from(a.toLowerCase(), 'utf8');
  const y = Buffer.from(b.toLowerCase(), 'utf8');
  return x.length === y.length && timingSafeEqual(x, y);
}

async function hashBody(body: unknown): Promise<string> {
  const hash = createHash('sha256');
  if (body && typeof (body as AsyncIterable<unknown>)[Symbol.asyncIterator] === 'function') {
    for await (const chunk of body as AsyncIterable<Uint8Array | string>) hash.update(chunk);
  } else if (body && typeof (body as { transformToByteArray?: unknown }).transformToByteArray === 'function') {
    hash.update(await (body as { transformToByteArray(): Promise<Uint8Array> }).transformToByteArray());
  } else {
    throw new S3IntegrityError('Remote object body is not readable.');
  }
  return hash.digest('hex');
}

export interface VerifyRemoteArchiveInput {
  client: S3SendClient;
  bucket: string;
  key: string;
  sha256: string;
}

/** Head checksum when it is a full-object SHA-256, otherwise a streaming download digest. */
export async function verifyRemoteArchive(input: VerifyRemoteArchiveInput): Promise<'checksum' | 'download'> {
  const head = await input.client.send(new HeadObjectCommand({ Bucket: input.bucket, Key: input.key, ChecksumMode: 'ENABLED' }));
  const checksum = head?.ChecksumSHA256 as string | undefined;
  if (checksum && !checksum.includes('-')) {
    const remoteHex = Buffer.from(checksum, 'base64').toString('hex');
    if (!safeEqualHex(remoteHex, input.sha256)) throw new S3IntegrityError('Remote archive checksum does not match.');
    return 'checksum';
  }
  const object = await input.client.send(new GetObjectCommand({ Bucket: input.bucket, Key: input.key }));
  const digest = await hashBody(object?.Body);
  if (!safeEqualHex(digest, input.sha256)) throw new S3IntegrityError('Remote archive digest does not match.');
  return 'download';
}

export interface UploadArchiveToS3Input {
  client: S3SendClient;
  config: S3SyncConfig;
  archivePath: string;
  filename: string;
  sha256: string;
  signal?: AbortSignal;
  multipartThresholdBytes?: number;
  partSizeBytes?: number;
  credentials?: S3Credentials;
}

export interface UploadArchiveResult {
  remoteKey: string;
  sizeBytes: number;
  multipart: boolean;
  verifiedBy: 'checksum' | 'download';
}

/** Streams the archive from disk: one `PutObject` up to the threshold, multipart above it. */
export async function uploadArchiveToS3(input: UploadArchiveToS3Input): Promise<UploadArchiveResult> {
  if (!ARCHIVE_FILENAME_REGEX.test(input.filename)) throw new S3ConfigError('Invalid archive filename.');
  if (!/^[a-f0-9]{64}$/.test(input.sha256)) throw new S3ConfigError('Archive sha256 must be 64 lowercase hex characters.');
  const config = validateS3SyncConfig(input.config);
  const key = `${config.prefix}${input.filename}`;
  const stat = fs.lstatSync(input.archivePath);
  if (!stat.isFile()) throw new S3ConfigError('Archive path is not a regular file.');
  const threshold = input.multipartThresholdBytes ?? S3_SINGLE_PUT_MAX_BYTES;
  const metadata = { 'sha256-checksum': input.sha256 };

  return trackActiveWriter(async () => {
    let body: fs.ReadStream | undefined;
    const openBody = () => {
      body = fs.createReadStream(input.archivePath);
      // Errors surface through the SDK call; this keeps an unconsumed stream from crashing the process.
      body.on('error', () => undefined);
      return body;
    };
    try {
      if (input.signal?.aborted) throw Object.assign(new Error('Upload aborted.'), { name: 'AbortError' });
      let multipart = false;
      if (stat.size <= threshold) {
        await input.client.send(
          new PutObjectCommand({
            Bucket: config.bucket,
            Key: key,
            Body: openBody(),
            ContentLength: stat.size,
            ContentType: 'application/zip',
            ChecksumSHA256: hexToBase64(input.sha256),
            Metadata: metadata,
          }),
          input.signal ? { abortSignal: input.signal } : undefined,
        );
      } else {
        multipart = true;
        const upload = new Upload({
          client: input.client as never,
          partSize: input.partSizeBytes ?? S3_MULTIPART_PART_BYTES,
          queueSize: 4,
          leavePartsOnError: false,
          params: {
            Bucket: config.bucket,
            Key: key,
            Body: openBody(),
            ContentLength: stat.size,
            ContentType: 'application/zip',
            ChecksumAlgorithm: 'SHA256',
            Metadata: metadata,
          },
        });
        const onAbort = () => void upload.abort();
        input.signal?.addEventListener('abort', onAbort, { once: true });
        try {
          await upload.done();
        } catch (error) {
          const state = upload as unknown as { uploadId?: string; abortMultipartUploadCommand?: unknown };
          if (state.uploadId && state.abortMultipartUploadCommand !== null) {
            await input.client
              .send(new AbortMultipartUploadCommand({ Bucket: config.bucket, Key: key, UploadId: state.uploadId }))
              .catch(() => undefined);
          }
          throw error;
        } finally {
          input.signal?.removeEventListener('abort', onAbort);
        }
      }
      const verifiedBy = await verifyRemoteArchive({ client: input.client, bucket: config.bucket, key, sha256: input.sha256 });
      return { remoteKey: key, sizeBytes: stat.size, multipart, verifiedBy };
    } catch (error) {
      throw redact(error, input.credentials);
    } finally {
      body?.destroy();
    }
  });
}

// ---------------------------------------------------------------------------
// Listing and retention
// ---------------------------------------------------------------------------

export async function listRemoteBackups(input: { client: S3SendClient; config: S3SyncConfig }): Promise<RemoteBackupObject[]> {
  const config = validateS3SyncConfig(input.config);
  const out: RemoteBackupObject[] = [];
  const seen = new Set<string>();
  let token: string | undefined;
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const res = await input.client.send(
      new ListObjectsV2Command({ Bucket: config.bucket, Prefix: config.prefix, ...(token ? { ContinuationToken: token } : {}) }),
    );
    for (const obj of (res?.Contents ?? []) as Array<{ Key?: string; Size?: number; LastModified?: Date | string }>) {
      if (!obj.Key || !obj.Key.startsWith(config.prefix)) continue;
      const name = obj.Key.slice(config.prefix.length);
      if (!ARCHIVE_FILENAME_REGEX.test(name)) continue;
      const modified = obj.LastModified instanceof Date ? obj.LastModified : new Date(obj.LastModified ?? 0);
      out.push({ key: obj.Key, sizeBytes: Number(obj.Size ?? 0), lastModified: modified.toISOString() });
    }
    if (!res?.IsTruncated) break;
    token = res.NextContinuationToken;
    if (!token) break;
    if (seen.has(token)) throw new S3ConfigError('S3 listing returned a repeated continuation token.');
    seen.add(token);
    if (page === MAX_LIST_PAGES - 1) throw new S3ConfigError('S3 listing exceeded the page limit.');
  }
  return out.sort((a, b) => b.lastModified.localeCompare(a.lastModified) || b.key.localeCompare(a.key));
}

function isoWeekKey(date: Date): string {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((d.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

export interface RetentionSelection {
  keep: RemoteBackupObject[];
  remove: RemoteBackupObject[];
}

/** Pure retention selection. The newest verified backup is always kept, even with `0/0`. */
export function selectRemoteBackupsToPrune(
  objects: readonly RemoteBackupObject[],
  policy: { keepDaily: number; keepWeekly: number },
): RetentionSelection {
  const sorted = [...objects].sort((a, b) => b.lastModified.localeCompare(a.lastModified) || b.key.localeCompare(a.key));
  const keep = new Set<string>();
  const newestVerified = sorted.find((o) => o.verified !== false);
  if (newestVerified) keep.add(newestVerified.key);
  const days = new Set<string>();
  const weeks = new Set<string>();
  for (const o of sorted) {
    const date = new Date(o.lastModified);
    const day = date.toISOString().slice(0, 10);
    if (!days.has(day) && days.size < Math.max(0, policy.keepDaily)) {
      days.add(day);
      keep.add(o.key);
    }
    const week = isoWeekKey(date);
    if (!weeks.has(week) && weeks.size < Math.max(0, policy.keepWeekly)) {
      weeks.add(week);
      keep.add(o.key);
    }
  }
  return { keep: sorted.filter((o) => keep.has(o.key)), remove: sorted.filter((o) => !keep.has(o.key)) };
}

export async function pruneExpiredRemoteBackups(input: {
  client: S3SendClient;
  config: S3SyncConfig;
  policy: { keepDaily: number; keepWeekly: number };
  isVerified?: (obj: RemoteBackupObject) => boolean;
}): Promise<{ deleted: string[]; kept: string[] }> {
  const config = validateS3SyncConfig(input.config);
  const listed = await listRemoteBackups({ client: input.client, config });
  const objects = listed.map((o) => ({ ...o, verified: input.isVerified ? input.isVerified(o) : true }));
  const { keep, remove } = selectRemoteBackupsToPrune(objects, input.policy);
  const deleted: string[] = [];
  for (let i = 0; i < remove.length; i += S3_DELETE_BATCH_SIZE) {
    const batch = remove.slice(i, i + S3_DELETE_BATCH_SIZE);
    const res = await input.client.send(
      new DeleteObjectsCommand({ Bucket: config.bucket, Delete: { Objects: batch.map((o) => ({ Key: o.key })), Quiet: true } }),
    );
    const errors = (res?.Errors ?? []) as Array<{ Key?: string }>;
    if (errors.length > 0) {
      throw new S3RetentionPruneError(`S3 refused to delete ${errors.length} expired backup(s).`, errors.map((e) => String(e.Key ?? '')));
    }
    deleted.push(...batch.map((o) => o.key));
  }
  return { deleted, kept: keep.map((o) => o.key) };
}

// ---------------------------------------------------------------------------
// Driver
// ---------------------------------------------------------------------------

type DriverInput = { config: unknown; credentials?: unknown; client?: S3SendClient; lookupFn?: LookupFn };

function asCredentials(value: unknown): S3Credentials | undefined {
  const v = value as Partial<S3Credentials> | undefined;
  return v && typeof v.accessKeyId === 'string' && typeof v.secretAccessKey === 'string' ? (v as S3Credentials) : undefined;
}

async function clientFor(input: DriverInput): Promise<S3SendClient> {
  if (input.client) return input.client;
  return createS3BackupClient(input.config, asCredentials(input.credentials), { lookupFn: input.lookupFn });
}

export const s3BackupStorageDriver: BackupStorageDriver = {
  id: 's3',
  validateConfig: (config: unknown) => validateS3SyncConfig(config),
  async uploadArchive(input) {
    const extra = input as typeof input & DriverInput & { signal?: AbortSignal };
    const config = validateS3SyncConfig(extra.config);
    const client = await clientFor(extra);
    const res = await uploadArchiveToS3({
      client,
      config,
      archivePath: input.archivePath,
      filename: input.filename,
      sha256: input.sha256,
      signal: extra.signal,
      credentials: asCredentials(extra.credentials),
    });
    return { remoteKey: res.remoteKey, sizeBytes: res.sizeBytes };
  },
  async listBackups(input) {
    const extra = input as typeof input & DriverInput;
    return listRemoteBackups({ client: await clientFor(extra), config: validateS3SyncConfig(extra.config) });
  },
  async pruneExpired(input) {
    const extra = input as typeof input & DriverInput;
    return pruneExpiredRemoteBackups({ client: await clientFor(extra), config: validateS3SyncConfig(extra.config), policy: input.policy });
  },
};

