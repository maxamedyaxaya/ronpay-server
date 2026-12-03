import { randomBytes } from 'node:crypto';

import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

import { env } from './env.ts';
import { ApiError } from './errors.ts';

/**
 * Poster images go to Cloudflare R2 (S3-compatible), never into the database (CLAUDE.md §2).
 * Needs R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET and R2_PUBLIC_URL
 * (the bucket's public address, e.g. https://pub-….r2.dev). Until those are set, uploads are refused.
 */
const TYPES: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };
export const MAX_POSTER_BYTES = 3 * 1024 * 1024;

let client: S3Client | null = null;

export const storageReady = () =>
  Boolean(env.R2_ACCOUNT_ID && env.R2_ACCESS_KEY_ID && env.R2_SECRET_ACCESS_KEY && env.R2_BUCKET && env.R2_PUBLIC_URL);

/** Saves one poster image and returns its public address. */
export async function savePoster(bytes: Buffer, mimeType: string): Promise<string> {
  if (!storageReady()) {
    throw new ApiError('NOT_AVAILABLE', 'Image uploads need Cloudflare R2, which is not set up yet.', {}, 503);
  }
  const ext = TYPES[mimeType];
  if (!ext || !looksLike(bytes, ext)) throw new ApiError('VALIDATION', 'Use a PNG, JPG or WebP image.');
  if (bytes.length > MAX_POSTER_BYTES) throw new ApiError('VALIDATION', 'The image is too big (3 MB at most).');
  client ??= new S3Client({
    region: 'auto',
    endpoint: `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: env.R2_ACCESS_KEY_ID!, secretAccessKey: env.R2_SECRET_ACCESS_KEY! },
  });
  const key = `posters/${Date.now()}-${randomBytes(6).toString('hex')}.${ext}`;
  await client.send(
    new PutObjectCommand({ Bucket: env.R2_BUCKET, Key: key, Body: bytes, ContentType: mimeType, CacheControl: 'public, max-age=31536000, immutable' }),
  );
  return `${env.R2_PUBLIC_URL!.replace(/\/$/, '')}/${key}`;
}

/** Checks the file really starts like the image type it claims (not just its name). */
function looksLike(b: Buffer, ext: string) {
  if (ext === 'png') return b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (ext === 'jpg') return b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  return b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP';
}
