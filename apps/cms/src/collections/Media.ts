import sharp from 'sharp';
import { APIError } from 'payload';
import type { CollectionBeforeOperationHook, CollectionBeforeValidateHook, CollectionConfig } from 'payload';
import { isEditorOrAdmin, isPublic } from '@/lib/auth/access';
import { getUploadsDir } from '@/lib/paths';

export const ALLOWED_MEDIA_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/avif', 'image/gif'] as const;
export type AllowedMediaMimeType = (typeof ALLOWED_MEDIA_MIME_TYPES)[number];

export const MAX_MEDIA_FILE_SIZE_BYTES = 10 * 1024 * 1024;
export const MAX_MEDIA_DIMENSION_PX = 8000;

const EXTENSION_BY_MIME: Record<AllowedMediaMimeType, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/gif': 'gif',
};

export interface MediaUploadFileInput {
  data: Buffer;
  name: string;
  mimetype?: string;
  size?: number;
}

export interface ValidatedMediaUpload {
  mimeType: AllowedMediaMimeType;
  extension: string;
  sanitizedFilename: string;
  width: number;
  height: number;
  sizeBytes: number;
}

const bad = (message: string) => new APIError(`[MEDIA UPLOAD ERROR] ${message}`, 400, undefined, true);

/** Decides the image format from the binary header only. Client type and extension are never used. */
export function detectImageMimeFromMagicBytes(buffer: Buffer): AllowedMediaMimeType | null {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  const head6 = buffer.subarray(0, 6).toString('latin1');
  if (head6 === 'GIF87a' || head6 === 'GIF89a') return 'image/gif';
  if (buffer.subarray(0, 4).toString('latin1') === 'RIFF' && buffer.subarray(8, 12).toString('latin1') === 'WEBP') {
    return 'image/webp';
  }
  if (buffer.subarray(4, 8).toString('latin1') === 'ftyp') {
    const boxSize = buffer.readUInt32BE(0);
    const end = Math.min(boxSize >= 16 ? boxSize : 32, buffer.length, 64);
    const brands = [buffer.subarray(8, 12).toString('latin1')];
    for (let i = 16; i + 4 <= end; i += 4) brands.push(buffer.subarray(i, i + 4).toString('latin1'));
    // `mif1` alone is generic HEIF (often HEVC). Only an explicit AV1 image brand is accepted.
    if (brands.includes('avif') || brands.includes('avis')) return 'image/avif';
  }
  return null;
}

/** Returns a lower-case name of `[a-z0-9._-]` with no separators, `..`, null bytes or leading dots. */
export function sanitizeMediaFilename(filename: string, extension?: string): string {
  const noNull = String(filename ?? '').replace(/\0/g, '');
  const base = noNull.split(/[\\/]/).filter((s) => s !== '' && s !== '.' && s !== '..').pop() ?? '';
  const dot = base.lastIndexOf('.');
  const rawStem = dot > 0 ? base.slice(0, dot) : dot === 0 ? base.slice(1) : base;
  const rawExt = dot > 0 ? base.slice(dot + 1) : '';
  const clean = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '_')
      .replace(/\.{2,}/g, '.')
      .replace(/^[._]+/, '');
  let stem = clean(rawStem).replace(/^\.+/, '');
  if (!stem) stem = 'upload';
  const ext = (extension ?? clean(rawExt)).replace(/[^a-z0-9]/g, '');
  return ext ? `${stem}.${ext}` : stem;
}

/** Verifies size, magic bytes and pixel dimensions before any resizing. Throws `400` on failure. */
export async function validateMediaUploadFile(file: MediaUploadFileInput): Promise<ValidatedMediaUpload> {
  const data = file?.data;
  if (!Buffer.isBuffer(data) || data.length === 0) throw bad('Upload is empty or unreadable.');
  const sizeBytes = data.length;
  if (sizeBytes > MAX_MEDIA_FILE_SIZE_BYTES || (typeof file.size === 'number' && file.size > MAX_MEDIA_FILE_SIZE_BYTES)) {
    throw bad(`File exceeds the ${MAX_MEDIA_FILE_SIZE_BYTES} byte limit.`);
  }
  const mimeType = detectImageMimeFromMagicBytes(data);
  if (!mimeType) throw bad('File content is not an allowed raster image type.');

  let width: number | undefined;
  let height: number | undefined;
  try {
    const meta = await sharp(data, { limitInputPixels: MAX_MEDIA_DIMENSION_PX * MAX_MEDIA_DIMENSION_PX }).metadata();
    width = meta.width;
    height = meta.height;
  } catch {
    throw bad('Image metadata could not be read.');
  }
  if (!width || !height) throw bad('Image metadata could not be read.');
  if (width > MAX_MEDIA_DIMENSION_PX || height > MAX_MEDIA_DIMENSION_PX) {
    throw bad(`Image exceeds ${MAX_MEDIA_DIMENSION_PX}x${MAX_MEDIA_DIMENSION_PX} pixels.`);
  }

  const extension = EXTENSION_BY_MIME[mimeType];
  return { mimeType, extension, sanitizedFilename: sanitizeMediaFilename(file.name, extension), width, height, sizeBytes };
}

const validatedFiles = new WeakSet<object>();

async function validateRequestFile(req: { file?: unknown } | undefined): Promise<void> {
  const file = req?.file as (MediaUploadFileInput & Record<string, unknown>) | undefined;
  if (!file || typeof file !== 'object' || validatedFiles.has(file)) return;
  const result = await validateMediaUploadFile(file);
  file.name = result.sanitizedFilename;
  file.mimetype = result.mimeType;
  file.size = result.sizeBytes;
  validatedFiles.add(file);
}

/** Runs before Payload `generateFileData()` so derivatives and saved paths use the verified name. */
export const validateMediaBeforeOperationHook: CollectionBeforeOperationHook = async ({ args, operation, req }) => {
  if (operation === 'create' || operation === 'update') {
    await validateRequestFile((req ?? (args as { req?: unknown }).req) as { file?: unknown });
  }
  return args;
};

/** Fallback for paths that skip `beforeOperation`. Files already validated are left alone. */
export const validateMediaBeforeValidateHook: CollectionBeforeValidateHook = async ({ data, req }) => {
  await validateRequestFile(req as { file?: unknown });
  return data;
};

export const Media: CollectionConfig = {
  slug: 'media',
  access: {
    read: isPublic,
    create: isEditorOrAdmin,
    update: isEditorOrAdmin,
    delete: isEditorOrAdmin,
  },
  hooks: {
    beforeOperation: [validateMediaBeforeOperationHook],
    beforeValidate: [validateMediaBeforeValidateHook],
  },
  upload: {
    staticDir: getUploadsDir(),
    mimeTypes: [...ALLOWED_MEDIA_MIME_TYPES],
    resizeOptions: { width: 2560, height: 2560, fit: 'inside', withoutEnlargement: true },
    formatOptions: { format: 'webp', options: { quality: 85 } },
    adminThumbnail: 'thumbnail',
    imageSizes: [
      { name: 'thumbnail', width: 400, height: 300, formatOptions: { format: 'webp', options: { quality: 80 } } },
      { name: 'card', width: 768, height: 512, formatOptions: { format: 'webp', options: { quality: 80 } } },
      { name: 'card_avif', width: 768, height: 512, formatOptions: { format: 'avif', options: { quality: 60 } } },
      { name: 'hero', width: 1920, height: 1080, formatOptions: { format: 'webp', options: { quality: 82 } } },
      { name: 'hero_avif', width: 1920, height: 1080, formatOptions: { format: 'avif', options: { quality: 60 } } },
    ],
  },
  fields: [
    { name: 'alt', type: 'text', required: true },
    { name: 'caption', type: 'text' },
  ],
};
