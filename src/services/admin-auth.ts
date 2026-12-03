import jwt from 'jsonwebtoken';
import { generateSecret, generateURI, verify } from 'otplib';

import { initialsOf } from '../lib/codes.ts';
import { env } from '../lib/env.ts';
import { ApiError } from '../lib/errors.ts';
import { checkSecret, decrypt, encrypt } from '../lib/hash.ts';
import { prisma } from '../lib/prisma.ts';
import { loadSettings } from './settings.ts';

/**
 * Admin login (CLAUDE.md §4.10): email + password, then a 6-digit code from an authenticator app
 * (Google Authenticator, Microsoft Authenticator, …). The first time, the admin scans a QR code
 * to add RoomPay to their app. The session ends after the idle timeout set in Settings.
 */
const STEP_MINUTES = 5;

type StepClaims = { sub: string; stage: '2fa'; secret?: string };

/** Step 1. Same answer for a wrong email or password. */
export async function adminLogin(email: string, password: string) {
  const a = await prisma.admin.findUnique({ where: { email: email.trim().toLowerCase() } });
  if (!a || !a.active || !(await checkSecret(a.passwordHash, password))) throw new ApiError('BAD_LOGIN', 'Wrong email or password.', {}, 401);
  // First login: a new authenticator secret, kept (encrypted) inside the short step token until confirmed.
  let setup: { secret: string; uri: string } | undefined;
  const claims: StepClaims = { sub: a.id, stage: '2fa' };
  if (!a.totpSecret) {
    const secret = generateSecret();
    setup = { secret, uri: generateURI({ issuer: 'RoomPay Admin', label: a.email, secret }) };
    claims.secret = encrypt(secret);
  }
  const stepToken = jwt.sign(claims, env.JWT_ACCESS_SECRET, { audience: 'admin-step', expiresIn: `${STEP_MINUTES}m` });
  return { stepToken, setup };
}

/** Step 2: the authenticator code. Returns the admin session token. */
export async function adminVerify(stepToken: string, code: string) {
  let c: StepClaims;
  try {
    c = jwt.verify(stepToken, env.JWT_ACCESS_SECRET, { audience: 'admin-step' }) as StepClaims & jwt.JwtPayload;
  } catch {
    throw new ApiError('CODE_EXPIRED', 'This code has expired. Log in again.', {}, 401);
  }
  const a = await prisma.admin.findUnique({ where: { id: c.sub } });
  if (!a || !a.active) throw new ApiError('BAD_LOGIN', 'Wrong email or password.', {}, 401);
  const sealed = a.totpSecret ?? c.secret;
  if (!sealed) throw new ApiError('CODE_EXPIRED', 'Log in again.', {}, 401);
  const secret = decrypt(sealed);
  const ok = await verify({ secret, token: code.trim(), epochTolerance: 30 });
  if (!ok.valid) throw new ApiError('BAD_CODE', 'That code is not right.');
  await prisma.admin.update({ where: { id: a.id }, data: { lastLoginAt: new Date(), ...(a.totpSecret ? {} : { totpSecret: sealed }) } });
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
