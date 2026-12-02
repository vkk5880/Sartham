import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  S3ConfigError,
  S3IntegrityError,
  S3RetentionPruneError,
  S3SsrfError,
  assertSafeS3Endpoint,
  createS3BackupClient,
  isBlockedPrivateOrReservedIp,
  listRemoteBackups,
  normalizeS3Prefix,
  pruneExpiredRemoteBackups,
  selectRemoteBackupsToPrune,
  uploadArchiveToS3,
  validateS3SyncConfig,
} from '@/lib/backups/s3Sync';
import {
  getBackupStorageDriver,
  hasBackupStorageDriver,
  isBackupStorageDriverLoaded,
  listRegisteredBackupStorageDrivers,
  registerBackupStorageDriver,
  resetBackupStorageDrivers,
} from '@/lib/backups/storageRegistry';

/** Test-only fake S3 client. Records every command and keeps objects in memory. */
class FakeS3 {
  calls: Array<{ name: string; input: any }> = [];
  objects = new Map<string, { body: Buffer; checksum?: string }>();
  failPart = false;
  headChecksum?: (key: string) => string | undefined;
  listPages?: Array<{ Contents: any[]; IsTruncated?: boolean; NextContinuationToken?: string }>;
  deleteErrors: any[] = [];
  parts = new Map<string, Buffer[]>();
  config = { requestChecksumCalculation: async () => 'WHEN_REQUIRED', requestHandler: {} };

  async send(command: any): Promise<any> {
    const name = command.constructor.name as string;
    const input = command.input;
    this.calls.push({ name, input });
    const read = async (body: any) => {
      if (Buffer.isBuffer(body) || body instanceof Uint8Array) return Buffer.from(body);
      const chunks: Buffer[] = [];
      for await (const c of body) chunks.push(Buffer.from(c));
      return Buffer.concat(chunks);
    };
    switch (name) {
      case 'PutObjectCommand':
        this.objects.set(input.Key, { body: await read(input.Body), checksum: input.ChecksumSHA256 });
        return { ETag: '"e"' };
      case 'CreateMultipartUploadCommand':
        return { UploadId: 'upload-1' };
      case 'UploadPartCommand': {
        if (this.failPart) throw new Error('part failed');
        const list = this.parts.get(input.UploadId) ?? [];
        list[input.PartNumber - 1] = await read(input.Body);
        this.parts.set(input.UploadId, list);
        return { ETag: `"p${input.PartNumber}"` };
      }
      case 'CompleteMultipartUploadCommand': {
        const body = Buffer.concat(this.parts.get(input.UploadId) ?? []);
        this.objects.set(input.Key, { body, checksum: 'Y29tcG9zaXRl-2' });
        return {};
      }
      case 'AbortMultipartUploadCommand':
        return {};
      case 'HeadObjectCommand': {
        const obj = this.objects.get(input.Key);
        return { ChecksumSHA256: this.headChecksum ? this.headChecksum(input.Key) : obj?.checksum };
      }
      case 'GetObjectCommand':
        return { Body: Readable.from([this.objects.get(input.Key)?.body ?? Buffer.alloc(0)]) };
      case 'ListObjectsV2Command': {
        const pages = this.listPages ?? [];
        const index = input.ContinuationToken ? Number(String(input.ContinuationToken).split('-')[1]) : 0;
        return pages[index] ?? { Contents: [] };
      }
      case 'DeleteObjectsCommand':
        return { Errors: this.deleteErrors };
      default:
        throw new Error(`unexpected ${name}`);
    }
  }
}

const config = { region: 'auto', bucket: 'sartham-backups', prefix: 'site-a/', endpoint: 'https://r2.example.com', forcePathStyle: false, allowPrivateEndpoint: false };
const sha = (buf: Buffer) => createHash('sha256').update(buf).digest('hex');

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cms-s3-'));
  resetBackupStorageDrivers();
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('backup storage registry', () => {
  it('lists local and s3 on cold start and loads s3Sync lazily', async () => {
    expect(listRegisteredBackupStorageDrivers()).toEqual(['local', 's3']);
    expect(isBackupStorageDriverLoaded('s3')).toBe(false);
    const s3 = await getBackupStorageDriver('s3');
    expect(s3.id).toBe('s3');
    expect(isBackupStorageDriverLoaded('s3')).toBe(true);
  });

  it('registers custom drivers, rejects local overwrites and blank ids, and fails closed', async () => {
    const custom = { id: 'gcs', validateConfig: (c: unknown) => c, uploadArchive: async () => ({ remoteKey: 'k', sizeBytes: 1 }), listBackups: async () => [], pruneExpired: async () => ({ deleted: [], kept: [] }) };
    registerBackupStorageDriver(custom);
    expect(hasBackupStorageDriver('gcs')).toBe(true);
    expect(await (await getBackupStorageDriver('gcs')).uploadArchive({ archivePath: '/x', filename: 'a.zip', sha256: 'a', config: {} })).toEqual({ remoteKey: 'k', sizeBytes: 1 });
    expect(() => registerBackupStorageDriver({ ...custom, id: 'local' })).toThrow(/overwritten/);
    expect(() => registerBackupStorageDriver({ ...custom, id: '' })).toThrow();
    expect(() => registerBackupStorageDriver({ ...custom, id: '   ' })).toThrow();
    await expect(getBackupStorageDriver('azure-blob')).rejects.toThrow(/not registered/);
    const local = await getBackupStorageDriver('local');
    await expect(local.uploadArchive({ archivePath: '/x', filename: 'a.zip', sha256: 'a', config: {} })).rejects.toThrow(/no remote target/);
  });
});

describe('config and SSRF', () => {
  it('rejects empty, whitespace and root prefixes before a client is built', async () => {
    for (const prefix of ['', '   ', '/', '//']) {
      expect(() => normalizeS3Prefix(prefix)).toThrow(S3ConfigError);
      await expect(createS3BackupClient({ ...config, prefix }, undefined)).rejects.toBeInstanceOf(S3ConfigError);
    }
    expect(normalizeS3Prefix('/site-a/')).toBe('site-a/');
    expect(validateS3SyncConfig(config).prefix).toBe('site-a/');
  });

  it('blocks private and reserved addresses', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.5.4', '192.168.1.1', '169.254.169.254', '0.0.0.0', '::1', '::', 'fe80::1', 'fc00::1', 'fd12:3456::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.0.0.1', '100.64.0.1']) {
      expect(isBlockedPrivateOrReservedIp(ip), ip).toBe(true);
    }
    for (const ip of ['8.8.8.8', '1.1.1.1', '2606:4700::1111', '::ffff:8.8.8.8']) {
      expect(isBlockedPrivateOrReservedIp(ip), ip).toBe(false);
    }
  });

  it('rejects http endpoints and endpoints that resolve privately unless allowed', async () => {
    await expect(assertSafeS3Endpoint('http://s3.example.com')).rejects.toBeInstanceOf(S3SsrfError);
    expect(() => validateS3SyncConfig({ ...config, endpoint: 'http://minio.local:9000' })).toThrow(S3SsrfError);
    for (const address of ['127.0.0.1', '10.0.0.5', '169.254.169.254', 'fe80::1', 'fd00::1', '::ffff:192.168.0.1']) {
      await expect(assertSafeS3Endpoint('https://evil.example.com', { lookupFn: async () => [{ address, family: address.includes(':') ? 6 : 4 }] })).rejects.toBeInstanceOf(S3SsrfError);
    }
    await expect(assertSafeS3Endpoint('https://[::1]:9000')).rejects.toBeInstanceOf(S3SsrfError);
    await expect(assertSafeS3Endpoint('https://ok.example.com', { lookupFn: async () => [{ address: '93.184.216.34', family: 4 }] })).resolves.toBeUndefined();
    await expect(assertSafeS3Endpoint('http://minio.local:9000', { allowPrivateEndpoint: true })).resolves.toBeUndefined();
  });

  it('builds a client with redirects disabled for a public endpoint', async () => {
    const client = await createS3BackupClient(config, { accessKeyId: 'AKIA', secretAccessKey: 'secret' }, { lookupFn: async () => [{ address: '93.184.216.34', family: 4 }] });
    expect(await client.config.followRegionRedirects).toBe(false);
    client.destroy();
  });
});

describe('uploads', () => {
  it('uploads a small archive with one PutObject carrying checksum metadata', async () => {
    const data = randomBytes(1024 * 1024);
    const file = path.join(dir, 'cms_backup_20261202_101010.zip');
    fs.writeFileSync(file, data);
    const s3 = new FakeS3();
    const res = await uploadArchiveToS3({ client: s3, config, archivePath: file, filename: path.basename(file), sha256: sha(data) });
    expect(res).toMatchObject({ remoteKey: 'site-a/cms_backup_20261202_101010.zip', multipart: false, verifiedBy: 'checksum' });
    const put = s3.calls.find((c) => c.name === 'PutObjectCommand')!;
    expect(put.input.Metadata['sha256-checksum']).toBe(sha(data));
    expect(put.input.ChecksumSHA256).toBe(Buffer.from(sha(data), 'hex').toString('base64'));
    expect(s3.calls.find((c) => c.name === 'HeadObjectCommand')!.input.ChecksumMode).toBe('ENABLED');
  });

  it('uses multipart above the threshold, falls back to a download digest for composite checksums', async () => {
    const file = path.join(dir, 'big.zip');
    const data = randomBytes(20 * 1024 * 1024);
    fs.writeFileSync(file, data);
    const s3 = new FakeS3();
    const res = await uploadArchiveToS3({ client: s3, config, archivePath: file, filename: 'big.zip', sha256: sha(data), multipartThresholdBytes: 10 * 1024 * 1024 });
    expect(res.multipart).toBe(true);
    expect(res.verifiedBy).toBe('download');
    const parts = s3.calls.filter((c) => c.name === 'UploadPartCommand');
    expect(parts).toHaveLength(2);
    expect(parts[0]!.input.Body.length ?? parts[0]!.input.Body.byteLength).toBe(16 * 1024 * 1024);
    expect(s3.calls.some((c) => c.name === 'GetObjectCommand')).toBe(true);
  });

  it('aborts a failed multipart upload with the matching bucket, key and UploadId', async () => {
    const file = path.join(dir, 'big.zip');
    fs.writeFileSync(file, randomBytes(20 * 1024 * 1024));
    const s3 = new FakeS3();
    s3.failPart = true;
    await expect(uploadArchiveToS3({ client: s3, config, archivePath: file, filename: 'big.zip', sha256: 'a'.repeat(64), multipartThresholdBytes: 1024 })).rejects.toThrow();
    const abort = s3.calls.find((c) => c.name === 'AbortMultipartUploadCommand');
    expect(abort?.input).toEqual({ Bucket: 'sartham-backups', Key: 'site-a/big.zip', UploadId: 'upload-1' });
  });

  it('raises S3IntegrityError on a mismatch and never leaks credentials', async () => {
    const file = path.join(dir, 'a.zip');
    fs.writeFileSync(file, 'hello');
    const s3 = new FakeS3();
    s3.headChecksum = () => undefined;
    s3.objects.set('site-a/a.zip', { body: Buffer.from('tampered') });
    const original = s3.send.bind(s3);
    s3.send = async (cmd: any) => {
      if (cmd.constructor.name === 'PutObjectCommand') {
        for await (const _chunk of cmd.input.Body) void _chunk;
        return {};
      }
      return original(cmd);
    };
    await expect(uploadArchiveToS3({ client: s3, config, archivePath: file, filename: 'a.zip', sha256: sha(Buffer.from('hello')) })).rejects.toBeInstanceOf(S3IntegrityError);

    const leaky = new FakeS3();
    leaky.send = async () => {
      throw new Error('denied for AKIASECRETID with key super-secret-key');
    };
    const err = await uploadArchiveToS3({ client: leaky, config, archivePath: file, filename: 'a.zip', sha256: sha(Buffer.from('hello')), credentials: { accessKeyId: 'AKIASECRETID', secretAccessKey: 'super-secret-key' } }).catch((e) => e);
    expect(String(err.message)).not.toContain('AKIASECRETID');
    expect(String(err.message)).not.toContain('super-secret-key');
  });
});

describe('listing and pruning', () => {
  const obj = (i: number, date: string) => ({ Key: `site-a/cms_backup_${i}.zip`, Size: 10, LastModified: new Date(date) });

  it('follows continuation tokens across more than 1,000 keys and sorts newest first', async () => {
    const s3 = new FakeS3();
    const base = Date.UTC(2026, 0, 1);
    const all = Array.from({ length: 2500 }, (_, i) => obj(i, new Date(base + i * 60_000).toISOString()));
    s3.listPages = [
      { Contents: all.slice(0, 1000), IsTruncated: true, NextContinuationToken: 't-1' },
      { Contents: all.slice(1000, 2000), IsTruncated: true, NextContinuationToken: 't-2' },
      { Contents: [...all.slice(2000), { Key: 'site-a/notes.txt', Size: 1, LastModified: new Date() }], IsTruncated: false },
    ];
    const list = await listRemoteBackups({ client: s3, config });
    expect(list).toHaveLength(2500);
    expect(list[0]!.key).toBe('site-a/cms_backup_2499.zip');
  });

  it('detects pagination loops', async () => {
    const s3 = new FakeS3();
    s3.listPages = [
      { Contents: [], IsTruncated: true, NextContinuationToken: 't-1' },
      { Contents: [], IsTruncated: true, NextContinuationToken: 't-1' },
    ];
    await expect(listRemoteBackups({ client: s3, config })).rejects.toThrow(/repeated/);
  });

  it('keeps the newest verified backup with 0/0 retention and deletes in batches of 1,000', async () => {
    const s3 = new FakeS3();
    const base = Date.UTC(2026, 0, 1);
    const all = Array.from({ length: 2500 }, (_, i) => obj(i, new Date(base + i * 86_400_000).toISOString()));
    s3.listPages = [{ Contents: all, IsTruncated: false }];
    const res = await pruneExpiredRemoteBackups({ client: s3, config, policy: { keepDaily: 0, keepWeekly: 0 } });
    expect(res.kept).toEqual(['site-a/cms_backup_2499.zip']);
    expect(res.deleted).toHaveLength(2499);
    const batches = s3.calls.filter((c) => c.name === 'DeleteObjectsCommand');
    expect(batches.map((b) => b.input.Delete.Objects.length)).toEqual([1000, 1000, 499]);
  });

  it('keeps daily UTC and ISO-week buckets and throws on delete errors', async () => {
    const objects = [
      { key: 'a', sizeBytes: 1, lastModified: '2026-12-07T10:00:00.000Z' },
      { key: 'b', sizeBytes: 1, lastModified: '2026-12-07T01:00:00.000Z' },
      { key: 'c', sizeBytes: 1, lastModified: '2026-12-06T10:00:00.000Z' },
      { key: 'd', sizeBytes: 1, lastModified: '2026-11-29T10:00:00.000Z' },
      { key: 'e', sizeBytes: 1, lastModified: '2026-11-20T10:00:00.000Z' },
    ];
    const sel = selectRemoteBackupsToPrune(objects, { keepDaily: 2, keepWeekly: 3 });
    expect(sel.keep.map((o) => o.key)).toEqual(['a', 'c', 'd']);
    const s3 = new FakeS3();
    s3.listPages = [{ Contents: [obj(1, '2026-12-01T00:00:00Z'), obj(2, '2026-11-01T00:00:00Z')], IsTruncated: false }];
    s3.deleteErrors = [{ Key: 'site-a/cms_backup_2.zip', Code: 'AccessDenied' }];
    await expect(pruneExpiredRemoteBackups({ client: s3, config, policy: { keepDaily: 1, keepWeekly: 0 } })).rejects.toBeInstanceOf(S3RetentionPruneError);
  });

  it('Feature: v1-m4, Property 13: retention pruning always keeps the newest verified backup', () => {
    const r = rng(13);
    for (let i = 0; i < 200; i++) {
      const n = 1 + Math.floor(r() * 40);
      const objects = Array.from({ length: n }, (_, j) => ({
        key: `k${i}-${j}`,
        sizeBytes: 1,
        lastModified: new Date(Date.UTC(2026, 0, 1) + Math.floor(r() * 400) * 3_600_000).toISOString(),
        verified: r() > 0.3,
      }));
      const policy = { keepDaily: Math.floor(r() * 4), keepWeekly: Math.floor(r() * 3) };
      const { keep, remove } = selectRemoteBackupsToPrune(objects, policy);
      const newest = [...objects].filter((o) => o.verified).sort((a, b) => b.lastModified.localeCompare(a.lastModified) || b.key.localeCompare(a.key))[0];
      if (newest) expect(keep.map((o) => o.key)).toContain(newest.key);
      expect(keep.length + remove.length).toBe(n);
    }
  });
});
