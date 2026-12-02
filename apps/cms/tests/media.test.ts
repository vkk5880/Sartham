import path from 'node:path';
import sharp from 'sharp';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  ALLOWED_MEDIA_MIME_TYPES,
  MAX_MEDIA_DIMENSION_PX,
  MAX_MEDIA_FILE_SIZE_BYTES,
  Media,
  detectImageMimeFromMagicBytes,
  sanitizeMediaFilename,
  validateMediaBeforeOperationHook,
  validateMediaBeforeValidateHook,
  validateMediaUploadFile,
} from '@/collections/Media';
import { getUploadsDir } from '@/lib/paths';

const reqFor = (roles?: string[]) => ({ req: { user: roles ? { id: 1, roles } : undefined } }) as never;
const access = Media.access as Record<string, (a: any) => any>;
const upload = Media.upload as Record<string, any>;

let png: Buffer;
let jpeg: Buffer;
let webp: Buffer;
let avif: Buffer;
let gif: Buffer;

beforeAll(async () => {
  const base = sharp({ create: { width: 64, height: 48, channels: 3, background: '#336699' } });
  png = await base.clone().png().toBuffer();
  jpeg = await base.clone().jpeg().toBuffer();
  webp = await base.clone().webp().toBuffer();
  avif = await base.clone().avif().toBuffer();
  gif = await base.clone().gif().toBuffer();
});

describe('Media config', () => {
  it('has slug, storage, sizes and formats', () => {
    expect(Media.slug).toBe('media');
    expect(upload.staticDir).toBe(getUploadsDir());
    expect(upload.formatOptions).toMatchObject({ format: 'webp', options: { quality: 85 } });
    expect(upload.resizeOptions).toEqual({ width: 2560, height: 2560, fit: 'inside', withoutEnlargement: true });
    expect(upload.adminThumbnail).toBe('thumbnail');
    const names = upload.imageSizes.map((s: any) => s.name);
    expect(names).toEqual(['thumbnail', 'card', 'card_avif', 'hero', 'hero_avif']);
    const hero = upload.imageSizes.find((s: any) => s.name === 'hero_avif');
    expect(hero).toMatchObject({ width: 1920, height: 1080, formatOptions: { format: 'avif' } });
    const alt = (Media.fields as any[]).find((f) => f.name === 'alt');
    expect(alt).toMatchObject({ type: 'text', required: true });
  });

  it('allows exactly the five raster MIME types', () => {
    expect([...ALLOWED_MEDIA_MIME_TYPES]).toEqual(['image/jpeg', 'image/png', 'image/webp', 'image/avif', 'image/gif']);
    expect(upload.mimeTypes).toEqual([...ALLOWED_MEDIA_MIME_TYPES]);
    expect(upload.mimeTypes).not.toContain('image/svg+xml');
  });

  it('has public read and editor/superadmin-only writes', () => {
    expect(access.read(reqFor())).toBe(true);
    for (const op of ['create', 'update', 'delete']) {
      expect(access[op](reqFor(['editor']))).toBe(true);
      expect(access[op](reqFor(['superadmin']))).toBe(true);
      expect(access[op](reqFor(['member']))).toBe(false);
      expect(access[op](reqFor())).toBe(false);
    }
  });
});

describe('detectImageMimeFromMagicBytes', () => {
  it('identifies real formats', () => {
    expect(detectImageMimeFromMagicBytes(png)).toBe('image/png');
    expect(detectImageMimeFromMagicBytes(jpeg)).toBe('image/jpeg');
    expect(detectImageMimeFromMagicBytes(webp)).toBe('image/webp');
    expect(detectImageMimeFromMagicBytes(avif)).toBe('image/avif');
    expect(detectImageMimeFromMagicBytes(gif)).toBe('image/gif');
  });
  it('rejects SVG, text and non-AV1 HEIF', () => {
    expect(detectImageMimeFromMagicBytes(Buffer.from('<svg><script>alert(1)</script></svg>'))).toBeNull();
    expect(detectImageMimeFromMagicBytes(Buffer.from('hello world, plain text'))).toBeNull();
    const heic = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypheicheic'), Buffer.alloc(8)]);
    expect(detectImageMimeFromMagicBytes(heic)).toBeNull();
    expect(detectImageMimeFromMagicBytes(Buffer.alloc(0))).toBeNull();
  });
});

describe('sanitizeMediaFilename', () => {
  it('neutralises traversal and null bytes', () => {
    for (const input of ['../../etc/passwd.png', 'foo\0/../../hack.jpg', '..\\..\\win.png', '.hidden.png']) {
      const out = sanitizeMediaFilename(input);
      expect(out).not.toMatch(/[\\/]/);
      expect(out).not.toContain('..');
      expect(out).not.toContain('\0');
      expect(out.startsWith('.')).toBe(false);
      expect(out).toBe(out.toLowerCase());
    }
    expect(sanitizeMediaFilename('../../etc/passwd.png')).toBe('passwd.png');
  });
  it('forces the verified extension', () => {
    expect(sanitizeMediaFilename('evil.exe', 'png')).toBe('evil.png');
    expect(sanitizeMediaFilename('My Photo (1).JPEG', 'jpg')).toBe('my_photo_1_.jpg');
  });
});

describe('validateMediaUploadFile', () => {
  it('accepts a real PNG and returns metadata', async () => {
    const result = await validateMediaUploadFile({ data: png, name: '../a b.png', mimetype: 'image/png', size: png.length });
    expect(result).toMatchObject({ mimeType: 'image/png', extension: 'png', sanitizedFilename: 'a_b.png', width: 64, height: 48, sizeBytes: png.length });
  });
  it('rejects spoofed content sent as image/png', async () => {
    for (const data of [Buffer.from('<svg><script>alert(1)</script></svg>'), Buffer.from('plain text')]) {
      await expect(validateMediaUploadFile({ data, name: 'evil.png', mimetype: 'image/png', size: data.length })).rejects.toMatchObject({ status: 400 });
    }
  });
  it('rejects oversize bytes', async () => {
    expect(MAX_MEDIA_FILE_SIZE_BYTES).toBe(10485760);
    const big = Buffer.concat([png, Buffer.alloc(MAX_MEDIA_FILE_SIZE_BYTES)]);
    await expect(validateMediaUploadFile({ data: big, name: 'big.png', size: big.length })).rejects.toMatchObject({ status: 400 });
  });
  it('rejects oversize dimensions', async () => {
    expect(MAX_MEDIA_DIMENSION_PX).toBe(8000);
    const wide = await sharp({ create: { width: 8001, height: 1, channels: 3, background: '#000' } }).png().toBuffer();
    await expect(validateMediaUploadFile({ data: wide, name: 'wide.png', size: wide.length })).rejects.toMatchObject({ status: 400 });
  });
  it('rejects unreadable metadata', async () => {
    const corrupt = Buffer.concat([png.subarray(0, 12), Buffer.alloc(8, 1)]);
    await expect(validateMediaUploadFile({ data: corrupt, name: 'bad.png', size: corrupt.length })).rejects.toMatchObject({ status: 400 });
  });
});

describe('hooks', () => {
  it('beforeOperation validates once, rewrites the file, and beforeValidate skips it', async () => {
    const req: any = { file: { data: jpeg, name: '../x.JPEG', mimetype: 'image/png', size: jpeg.length } };
    await (validateMediaBeforeOperationHook as any)({ args: { req }, operation: 'create', req });
    expect(req.file.name).toBe('x.jpg');
    expect(req.file.mimetype).toBe('image/jpeg');
    const sentinel = req.file;
    sentinel.name = 'derived.webp'; // later steps may rename; a second pass must not touch it
    const out = await (validateMediaBeforeValidateHook as any)({ data: { filename: 'derived.webp' }, req, operation: 'create' });
    expect(req.file.name).toBe('derived.webp');
    expect(out).toEqual({ filename: 'derived.webp' });
  });
  it('beforeValidate validates a file the first hook never saw, and rejects spoofs', async () => {
    const bad: any = { file: { data: Buffer.from('<svg/>'), name: 'a.png', mimetype: 'image/png', size: 6 } };
    await expect((validateMediaBeforeValidateHook as any)({ data: {}, req: bad, operation: 'create' })).rejects.toMatchObject({ status: 400 });
  });
  it('is wired on the collection', () => {
    expect(Media.hooks?.beforeOperation).toContain(validateMediaBeforeOperationHook);
    expect(Media.hooks?.beforeValidate).toContain(validateMediaBeforeValidateHook);
  });
});

describe('derivatives', () => {
  it('produce valid WebP and AVIF buffers', async () => {
    const source = await sharp({ create: { width: 2000, height: 1200, channels: 3, background: '#aa5500' } }).png().toBuffer();
    for (const size of upload.imageSizes as any[]) {
      const fmt = size.formatOptions?.format ?? 'webp';
      const out = await sharp(source).resize(size.width, size.height, { fit: 'cover' }).toFormat(fmt, size.formatOptions?.options).toBuffer();
      const meta = await sharp(out).metadata();
      expect(meta.format).toBe(fmt === 'avif' ? 'heif' : 'webp');
      expect(meta.width).toBe(size.width);
    }
  });
  it('uploads dir is absolute', () => {
    expect(path.isAbsolute(upload.staticDir)).toBe(true);
  });
});
