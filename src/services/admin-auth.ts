import jwt from 'jsonwebtoken';

import { initialsOf } from '../lib/codes.ts';
import { env } from '../lib/env.ts';
import { ApiError } from '../lib/errors.ts';
import { checkSecret } from '../lib/hash.ts';
import { prisma } from '../lib/prisma.ts';
import { loadSettings } from './settings.ts';

/**
 * Admin login (CLAUDE.md §4.10): email + password only (owner's choice, Dec 2026: no
 * authenticator app). Login tries are rate limited, and the session ends after the idle timeout
 * set in Settings.
 */

/** Same answer for a wrong email or password, so nobody can test which emails exist. */
export async function adminLogin(email: string, password: string) {
  const a = await prisma.admin.findUnique({ where: { email: email.trim().toLowerCase() } });
  if (!a || !a.active || !(await checkSecret(a.passwordHash, password))) throw new ApiError('BAD_LOGIN', 'Wrong email or password.', {}, 401);
  await prisma.admin.update({ where: { id: a.id }, data: { lastLoginAt: new Date() } });
  return issueAdminToken(a.id);
}

export async function issueAdminToken(adminId: string) {
  const a = await prisma.admin.findUniqueOrThrow({ where: { id: adminId } });
  const minutes = (await loadSettings()).sessionTimeoutMinutes;
  const token = jwt.sign({ role: a.role }, env.JWT_ACCESS_SECRET, { subject: a.id, audience: 'admin', expiresIn: `${minutes}m` });
  return { token, admin: { name: a.name, email: a.email, initials: initialsOf(a.name), role: a.role === 'OWNER' ? 'Owner' : 'Staff' } };
}

/** Checks an admin token. Each answer carries a fresh one, so the timeout counts from the last action. */
export async function verifyAdmin(token: string) {
  try {
    const c = jwt.verify(token, env.JWT_ACCESS_SECRET, { audience: 'admin' }) as jwt.JwtPayload;
    const a = await prisma.admin.findUnique({ where: { id: String(c.sub) } });
    if (!a || !a.active) throw new Error('inactive');
    return a;
  } catch {
    throw new ApiError('UNAUTHENTICATED', 'Please log in again.');
  }
}
