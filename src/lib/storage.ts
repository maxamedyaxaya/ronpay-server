import { createHash } from 'node:crypto';

import { env } from './env.ts';
import { ApiError } from './errors.ts';
import { logger } from './logger.ts';

/**
 * Poster images go to Cloudinary (free plan, no card), never into the database (CLAUDE.md §2).
 * Needs CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET (Cloudinary →
 * Dashboard → API Keys). Until those are set, uploads are refused.
 */
const TYPES: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };
export const MAX_POSTER_BYTES = 3 * 1024 * 1024;
const FOLDER = 'roompay/posters';
/**
 * How members get each poster: the best format for their phone (e.g. WebP), compressed, and at
 * most 1200 px wide (posters are 2:1, e.g. 1200×600). Saves their mobile data and our free credits.
 */
const DELIVERY = 'f_auto,q_auto,w_1200,c_limit';

export const storageReady = () => Boolean(env.CLOUDINARY_CLOUD_NAME && env.CLOUDINARY_API_KEY && env.CLOUDINARY_API_SECRET);

/** Saves one poster image and returns its public address. */
export async function savePoster(bytes: Buffer, mimeType: string): Promise<string> {
  if (!storageReady()) {
    throw new ApiError('NOT_AVAILABLE', 'Image uploads need Cloudinary, which is not set up yet.', {}, 503);
  }
  const ext = TYPES[mimeType];
  if (!ext || !looksLike(bytes, ext)) throw new ApiError('VALIDATION', 'Use a PNG, JPG or WebP image.');
  if (bytes.length > MAX_POSTER_BYTES) throw new ApiError('VALIDATION', 'The image is too big (3 MB at most).');

  // Signed upload: the secret never leaves the server; Cloudinary checks the signature.
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signed = { folder: FOLDER, timestamp };
  const toSign = Object.entries(signed)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  const signature = createHash('sha1').update(toSign + env.CLOUDINARY_API_SECRET!).digest('hex');

  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(bytes)], { type: mimeType }), `poster.${ext}`);
  form.append('api_key', env.CLOUDINARY_API_KEY!);
  form.append('folder', FOLDER);
  form.append('timestamp', timestamp);
  form.append('signature', signature);

  const res = await fetch(`https://api.cloudinary.com/v1_1/${env.CLOUDINARY_CLOUD_NAME}/image/upload`, { method: 'POST', body: form });
  const data = (await res.json().catch(() => ({}))) as { secure_url?: string; error?: { message?: string } };
  if (!res.ok || !data.secure_url) {
    // Cloudinary's reason. It can repeat the API key, so long numbers are hidden.
    const reason = data.error?.message?.slice(0, 300).replace(/\d{8,}/g, '<hidden>');
    logger.error({ status: res.status, reason }, 'poster not uploaded');
    throw new ApiError('NOT_AVAILABLE', 'The image could not be uploaded. Please try again.', {}, 502);
  }
  // …/image/upload/v123/roompay/posters/x.jpg → …/image/upload/f_auto,…/v123/roompay/posters/x.jpg
  return data.secure_url.replace('/image/upload/', `/image/upload/${DELIVERY}/`);
}

/** Checks the file really starts like the image type it claims (not just its name). */
function looksLike(b: Buffer, ext: string) {
  if (ext === 'png') return b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (ext === 'jpg') return b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  return b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP';
}
