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
  EMAIL_PROVIDER: z.enum(['console', 'brevo', 'resend']).default('console'),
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
  .refine((e) => e.EMAIL_PROVIDER !== 'brevo' || !!e.BREVO_API_KEY, { message: 'EMAIL_PROVIDER="brevo" needs BREVO_API_KEY', path: ['BREVO_API_KEY'] })
  .refine((e) => e.EMAIL_PROVIDER === 'console' || !e.EMAIL_FROM.includes('@example.com'), { message: 'Set EMAIL_FROM to the sender you verified', path: ['EMAIL_FROM'] })
  .parse(process.env);
export const isProd = env.NODE_ENV === 'production';
/** Test-mode helpers (codes shown on screen, "act as admin") exist only outside production. */
export const devTools = !isProd;
/**
 * Test mode for email codes: no email service yet (EMAIL_PROVIDER="console"), live or local.
 * Nothing is emailed; a member sees their own confirm code in the apps, and reset codes are shown
 * only to the admin (showing them publicly would let anyone take over any account).
 */
export const emailTestMode = env.EMAIL_PROVIDER === 'console';
