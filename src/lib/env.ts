import { z } from 'zod';

/**
 * A key pasted into a hosting dashboard often brings spaces or the quotes from .env with it, and the
 * service then refuses it ("Key not found"). Both are removed.
 */
const key = () => z.string().transform((v) => v.trim().replace(/^["'](.*)["']$/, '$1').trim()).optional();

/** Settings from api/.env, checked once at start. Secrets are never logged (CLAUDE.md §6). */
const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().default(4000),
  DATABASE_URL: z.string().url(),
  DIRECT_URL: z.string().url().optional(),
  JWT_ACCESS_SECRET: z.string().min(32, 'Run: npm run secrets'),
  JWT_REFRESH_SECRET: z.string().min(32, 'Run: npm run secrets'),
  /** Encrypts the admins' authenticator secrets (32 bytes as 64 hex characters). */
  APP_SECRET_KEY: z.string().regex(/^[0-9a-f]{64}$/i, 'Run: npm run secrets'),
  /** Websites allowed to call the API with cookies (comma separated). */
  CORS_ORIGINS: z.string().default('http://localhost:3001,http://localhost:3002,http://localhost:8081'),
  /** Where the member website runs; used in invite and package links. */
  SITE_URL: z.string().default('http://localhost:3002'),
  /** Shared with the website and admin servers: lets them pass on each visitor's address (for rate limits). */
  PROXY_KEY: z.union([z.literal(''), z.string().min(32, 'PROXY_KEY: at least 32 characters')]).optional(),
  /** Codes are always emailed (Brevo; Resend kept as a spare). There is no test mode (Dec 2026). */
  EMAIL_PROVIDER: z.enum(['brevo', 'resend']).default('brevo'),
  BREVO_API_KEY: key(),
  RESEND_API_KEY: key(),
  EMAIL_FROM: z.string().default('RoomPay <no-reply@example.com>'),
  /** Where the email pictures are (logo, banners). Default: <SITE_URL>/email (files in web/public/email). */
  EMAIL_ASSETS_URL: z.string().url().optional(),
  /** Poster images (Cloudinary → Dashboard → API Keys). */
  CLOUDINARY_CLOUD_NAME: key(),
  CLOUDINARY_API_KEY: key(),
  CLOUDINARY_API_SECRET: key(),
  /** Longest a money transaction may take (ms). Keep the default when the API runs next to the
   *  database; raise it only for development far from Neon (each query is a long round trip). */
  DB_TX_TIMEOUT_MS: z.coerce.number().int().min(5_000).max(120_000).default(20_000),
});

export const env = schema
  // The automatic tests send no email (see services/email.ts), so they need no key.
  .refine((e) => e.NODE_ENV === 'test' || e.EMAIL_PROVIDER !== 'brevo' || !!e.BREVO_API_KEY, { message: 'Emails need BREVO_API_KEY', path: ['BREVO_API_KEY'] })
  .refine((e) => e.NODE_ENV === 'test' || e.EMAIL_PROVIDER !== 'resend' || !!e.RESEND_API_KEY, { message: 'EMAIL_PROVIDER="resend" needs RESEND_API_KEY', path: ['RESEND_API_KEY'] })
  .refine((e) => e.NODE_ENV === 'test' || !e.EMAIL_FROM.includes('@example.com'), { message: 'Set EMAIL_FROM to the sender you verified', path: ['EMAIL_FROM'] })
  .parse(process.env);
export const isProd = env.NODE_ENV === 'production';
/** Developer helpers ("act as admin" buttons on a developer's computer) exist only outside production. */
export const devTools = !isProd;
