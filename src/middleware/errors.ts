import type { ErrorRequestHandler, RequestHandler } from 'express';
import { ZodError } from 'zod';

import { Prisma } from '../generated/prisma/client.ts';
import { ApiError } from '../lib/errors.ts';
import { replacer } from '../lib/json.ts';
import { logger } from '../lib/logger.ts';

/** Sends JSON with bigints as "$bigint:…" text (lib/json.ts), so money never becomes a float. */
export const sendJson: RequestHandler = (_req, res, next) => {
  res.json = (body: unknown) => {
    res.type('application/json').send(JSON.stringify(body ?? null, replacer));
    return res;
  };
  next();
};

/** The one error handler (CLAUDE.md §2.2): every refusal is `{ error: { code, message, details } }`. */
export const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  if (err instanceof ApiError) {
    res.status(err.status).json({ error: { code: err.code, message: err.message, details: err.details } });
    return;
  }
  if (err instanceof ZodError) {
    const first = err.issues[0];
    res.status(400).json({ error: { code: 'INVALID_INPUT', message: first ? `${first.path.join('.') || 'input'}: ${first.message}` : 'Invalid input', details: {} } });
    return;
  }
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
    res.status(409).json({ error: { code: 'CONFLICT', message: 'This was already saved', details: {} } });
    return;
  }
  if (err?.type === 'entity.parse.failed' || err?.type === 'entity.too.large') {
    res.status(400).json({ error: { code: 'INVALID_INPUT', message: 'Invalid request body', details: {} } });
    return;
  }
  logger.error({ err, path: req.path }, 'unexpected error');
  res.status(500).json({ error: { code: 'SERVER_ERROR', message: 'Something went wrong. Please try again.', details: {} } });
};

export const notFound: RequestHandler = (_req, res) => {
  res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Not found', details: {} } });
};
