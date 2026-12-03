import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { hash, verify } from '@node-rs/argon2';

import { env } from './env.ts';

/** Passwords and PINs: argon2 (CLAUDE.md §6). */
export const hashSecret = (plain: string) => hash(plain);
export const checkSecret = (hashed: string, plain: string) => verify(hashed, plain).catch(() => false);

/** Refresh tokens and email codes are stored only as SHA-256 hashes. */
export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
export const sameHash = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
export const randomToken = () => randomBytes(32).toString('base64url');

/** AES-256-GCM for secrets kept in the database (admin authenticator secrets). */
const key = () => Buffer.from(env.APP_SECRET_KEY, 'hex');
export function encrypt(plain: string) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), data].map((b) => b.toString('base64url')).join('.');
}
export function decrypt(sealed: string) {
  const [iv, tag, data] = sealed.split('.').map((p) => Buffer.from(p, 'base64url'));
  const d = createDecipheriv('aes-256-gcm', key(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(data), d.final()]).toString('utf8');
}
