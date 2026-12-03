import type { Request, RequestHandler } from 'express';

import { ApiError } from '../lib/errors.ts';
import { verifyAccess } from '../services/auth.ts';

declare module 'express-serve-static-core' {
  interface Request {
    memberId?: string;
    sessionId?: string;
    adminId?: string;
  }
}

/** Member routes: `Authorization: Bearer <access token>`. */
export const requireMember: RequestHandler = async (req, _res, next) => {
  const header = req.get('authorization') ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!token) return next(new ApiError('UNAUTHENTICATED', 'Please log in again'));
  try {
    const c = await verifyAccess(token);
    req.memberId = c.sub;
    req.sessionId = c.sid;
    next();
  } catch (e) {
    next(e);
  }
};

export const me = (req: Request) => {
  if (!req.memberId) throw new ApiError('UNAUTHENTICATED', 'Please log in again');
  return req.memberId;
};

/** An install id the app or browser sends, for the same-device checks (§4.1). Never trusted alone. */
export const deviceOf = (req: Request) => {
  const d = req.get('x-device-id') ?? '';
  return /^[A-Za-z0-9_-]{8,64}$/.test(d) ? d : undefined;
};
