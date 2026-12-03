import rateLimit from 'express-rate-limit';

/**
 * Rate limits (CLAUDE.md §6), kept in memory for now (no Redis yet). Off in tests.
 * Login, sign-up, codes, deposits and withdrawals have their own limits.
 */
const make = (windowMinutes: number, limit: number) =>
  rateLimit({
    windowMs: windowMinutes * 60_000,
    limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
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
