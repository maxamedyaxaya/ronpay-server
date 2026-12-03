import type { Request } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';

import { env } from '../lib/env.ts';
import { sameHash } from '../lib/hash.ts';

/**
 * Rate limits (CLAUDE.md §6), kept in memory for now (no Redis yet). Off in tests.
 * Login, sign-up, codes, deposits and withdrawals have their own limits.
 */

/**
 * Who is asking. The website and admin panel call the API from their own servers, so for those
 * calls the visitor's address comes in `x-client-ip`, trusted only with the shared PROXY_KEY
 * (otherwise anyone could fake it and dodge the limits).
 */
export function clientIp(req: Request) {
  const key = req.get('x-proxy-key');
  const forwarded = req.get('x-client-ip');
  if (env.PROXY_KEY && key && forwarded && sameHash(key, env.PROXY_KEY)) return forwarded;
  return req.ip ?? 'unknown';
}
const make = (windowMinutes: number, limit: number) =>
  rateLimit({
    windowMs: windowMinutes * 60_000,
    limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    keyGenerator: (req) => ipKeyGenerator(clientIp(req)),
    skip: () => process.env.NODE_ENV === 'test',
    handler: (_req, res) => {
      res.status(429).json({ error: { code: 'RATE_LIMITED', message: 'Too many tries. Please wait a few minutes.', details: { seconds: windowMinutes * 60 } } });
    },
  });

export const loginLimit = make(15, 10);
/** Renewing a login (each page reload on the website). Looser than log-in, still capped. */
export const refreshLimit = make(15, 120);
export const signUpLimit = make(60, 10);
export const codeLimit = make(15, 10);
export const depositLimit = make(60, 20);
export const withdrawLimit = make(60, 10);
export const lookupLimit = make(5, 60);
export const generalLimit = make(1, 300);
