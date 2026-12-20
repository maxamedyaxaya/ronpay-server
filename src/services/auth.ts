import jwt from 'jsonwebtoken';

import type { Tier } from '../generated/prisma/client.ts';
import { initialsOf, randomCode, sixDigits } from '../lib/codes.ts';
import { env } from '../lib/env.ts';
import { ApiError } from '../lib/errors.ts';
import { checkSecret, hashSecret, randomToken, sameHash, sha256 } from '../lib/hash.ts';
import { prisma } from '../lib/prisma.ts';
import { sendCode } from './email.ts';
import { notify } from './notify.ts';
import { loadSettings } from './settings.ts';
import { findFreeLink, linkByCode, memberByInviteCode } from './links.ts';

/**
 * Accounts (CLAUDE.md §4.1): email + password only. Access token 15 minutes (JWT), refresh token
 * 30 days, rotated on every use and stored only as a hash. Codes: 6 digits, 15 minutes, 5 tries.
 */
const ACCESS_MINUTES = 15;
const REFRESH_DAYS = 30;
const CODE_MINUTES = 15;
const CODE_TRIES = 5;
const RESEND_SECONDS = 60;

export type Tokens = { token: string; refreshToken: string; expiresAt: string };
export type AccessClaims = { sub: string; sid: string };

const normalEmail = (e: string) => e.trim().toLowerCase();
export const cleanName = (n: string) => n.trim().replace(/\s+/g, ' ');

async function newSession(memberId: string, userAgent?: string): Promise<Tokens> {
  const refreshToken = randomToken();
  const s = await prisma.session.create({
    data: { memberId, tokenHash: sha256(refreshToken), expiresAt: new Date(Date.now() + REFRESH_DAYS * 86_400_000), userAgent: userAgent?.slice(0, 200) },
  });
  return { ...accessFor(memberId, s.id), refreshToken };
}

function accessFor(memberId: string, sid: string) {
  const token = jwt.sign({ sid }, env.JWT_ACCESS_SECRET, { subject: memberId, expiresIn: `${ACCESS_MINUTES}m`, audience: 'member' });
  return { token, expiresAt: new Date(Date.now() + ACCESS_MINUTES * 60_000).toISOString() };
}

/** Checks an access token. The session must still be open (log out ends it at once). */
export async function verifyAccess(token: string): Promise<AccessClaims> {
  let claims: jwt.JwtPayload;
  try {
    claims = jwt.verify(token, env.JWT_ACCESS_SECRET, { audience: 'member' }) as jwt.JwtPayload;
  } catch {
    throw new ApiError('UNAUTHENTICATED', 'Please log in again');
  }
  const session = await prisma.session.findUnique({ where: { id: String(claims.sid) } });
  if (!session || session.revokedAt || session.expiresAt < new Date()) throw new ApiError('UNAUTHENTICATED', 'Please log in again');
  const m = await prisma.member.findUnique({ where: { id: session.memberId }, select: { suspended: true } });
  if (!m || m.suspended) throw new ApiError('FORBIDDEN', 'This account is suspended. Please contact support.');
  return { sub: String(claims.sub), sid: session.id };
}

/** A new access token for a refresh token. The refresh token is replaced (rotated). */
export async function refresh(refreshToken: string, userAgent?: string): Promise<Tokens> {
  const s = await prisma.session.findUnique({ where: { tokenHash: sha256(refreshToken) } });
  if (!s || s.revokedAt || s.expiresAt < new Date()) throw new ApiError('UNAUTHENTICATED', 'Please log in again');
  const next = randomToken();
  // Only one request can swap this token: a stolen copy used later finds nothing.
  const swapped = await prisma.session.updateMany({
    where: { id: s.id, tokenHash: s.tokenHash, revokedAt: null },
    data: { tokenHash: sha256(next), lastUsedAt: new Date(), expiresAt: new Date(Date.now() + REFRESH_DAYS * 86_400_000), userAgent: userAgent?.slice(0, 200) },
  });
  if (swapped.count !== 1) throw new ApiError('UNAUTHENTICATED', 'Please log in again');
  return { ...accessFor(s.memberId, s.id), refreshToken: next };
}

/** A unique invite code that is not the RoomPay code. */
async function newInviteCode() {
  const house = (await loadSettings()).housePurchaseCode;
  for (;;) {
    const code = randomCode(6);
    if (code === house) continue;
    // Never the same as a package code either: both can be typed at checkout.
    if (!(await prisma.member.findUnique({ where: { inviteCode: code } })) && !(await prisma.package.findUnique({ where: { code } }))) return code;
  }
}

/** Who invited a new member, shown on Create account. */
export async function getInviter(code: string) {
  const m = await memberByInviteCode(code);
  if (!m) throw new ApiError('INVITE_NOT_FOUND', 'No member has this invite code');
  return { name: m.name, initials: initialsOf(m.name) };
}

export type SignUp = { name: string; email: string; password: string; inviteCode?: string; packageLink?: string; deviceId?: string; userAgent?: string };

export async function signUp(req: SignUp): Promise<Tokens> {
  const email = normalEmail(req.email);
  const name = cleanName(req.name);
  if (await prisma.member.findUnique({ where: { email } })) throw new ApiError('EMAIL_TAKEN', 'This email is already registered');

  // The inviter is set once, here (§4.1): the package link's owner, or the owner of the invite code.
  const link = req.packageLink ? await linkByCode(req.packageLink) : null;
  const byCode = !link && req.inviteCode ? await memberByInviteCode(req.inviteCode) : null;
  if (!link && req.inviteCode && !byCode) throw new ApiError('INVITE_NOT_FOUND', 'No member has this invite code');
  const inviter = link?.member ?? byCode;
  // An invite from another account on this same phone is allowed (owner's choice, Dec 2026);
  // the admin still sees accounts that share a device.

  const passwordHash = await hashSecret(req.password);
  const member = await prisma.member.create({
    data: {
      email,
      name,
      passwordHash,
      inviteCode: await newInviteCode(),
      inviterId: inviter?.id,
      signupLinkId: link?.id,
      deviceIds: req.deviceId ? [req.deviceId] : [],
    },
  });
  await issueCode(member.id, member.email, 'CONFIRM_EMAIL').catch(() => undefined);
  return newSession(member.id, req.userAgent);
}

export async function logIn(emailIn: string, password: string, deviceId?: string, userAgent?: string): Promise<Tokens> {
  const m = await prisma.member.findUnique({ where: { email: normalEmail(emailIn) } });
  // Same answer for an unknown email and a wrong password.
  if (!m || !(await checkSecret(m.passwordHash, password))) throw new ApiError('INVALID_CREDENTIALS', 'Email or password is incorrect');
  if (m.suspended) throw new ApiError('FORBIDDEN', 'This account is suspended. Please contact support.');
  const tokens = await newSession(m.id, userAgent);
  await prisma.$transaction(async (tx) => {
    if (deviceId && !m.deviceIds.includes(deviceId)) {
      await tx.member.update({ where: { id: m.id }, data: { deviceIds: { push: deviceId } } });
    }
    // Security alert (§4.9): every new login.
    await notify(tx, m.id, 'newLogin', { device: userAgent ? shortAgent(userAgent) : 'a new device' });
  });
  return tokens;
}

const shortAgent = (ua: string) =>
  /iPhone|iPad/.test(ua) ? 'iPhone' : /Android/.test(ua) ? 'Android phone' : /Windows/.test(ua) ? 'Windows computer' : /Mac OS/.test(ua) ? 'Mac' : 'a new device';

export async function logOut(refreshToken: string) {
  await prisma.session.updateMany({ where: { tokenHash: sha256(refreshToken), revokedAt: null }, data: { revokedAt: new Date() } });
}
export async function logOutSession(sid: string) {
  await prisma.session.updateMany({ where: { id: sid, revokedAt: null }, data: { revokedAt: new Date() } });
}
export async function logOutAll(memberId: string) {
  await prisma.session.updateMany({ where: { memberId, revokedAt: null }, data: { revokedAt: new Date() } });
}

// ---------- Email codes ----------

async function issueCode(memberId: string, email: string, purpose: 'CONFIRM_EMAIL' | 'RESET_PASSWORD') {
  const code = sixDigits();
  await prisma.emailCode.create({ data: { memberId, purpose, codeHash: sha256(`${memberId}:${code}`), expiresAt: new Date(Date.now() + CODE_MINUTES * 60_000) } });
  await sendCode(email, purpose === 'CONFIRM_EMAIL' ? 'confirm' : 'reset', code);
}

/** Seconds to wait before another code may be sent (0 = now). */
async function resendWait(memberId: string, purpose: 'CONFIRM_EMAIL' | 'RESET_PASSWORD') {
  const last = await prisma.emailCode.findFirst({ where: { memberId, purpose }, orderBy: { createdAt: 'desc' } });
  if (!last) return 0;
  const passed = (Date.now() - last.createdAt.getTime()) / 1000;
  return passed < RESEND_SECONDS ? Math.ceil(RESEND_SECONDS - passed) : 0;
}

/** Checks the newest code. Wrong tries count; after 5 the code is cancelled. */
async function useCode(memberId: string, purpose: 'CONFIRM_EMAIL' | 'RESET_PASSWORD', typed: string) {
  const c = await prisma.emailCode.findFirst({ where: { memberId, purpose, usedAt: null }, orderBy: { createdAt: 'desc' } });
  if (!c) throw new ApiError('INVALID_CODE', 'Ask for a new code');
  if (c.expiresAt < new Date()) throw new ApiError('CODE_EXPIRED', 'This code has expired');
  if (c.tries >= CODE_TRIES) throw new ApiError('TOO_MANY_TRIES', 'Too many wrong tries');
  if (!sameHash(c.codeHash, sha256(`${memberId}:${typed.trim()}`))) {
    const tries = c.tries + 1;
    await prisma.emailCode.update({ where: { id: c.id }, data: { tries } });
    if (tries >= CODE_TRIES) throw new ApiError('TOO_MANY_TRIES', 'Too many wrong tries');
    throw new ApiError('INVALID_CODE', 'Wrong code', { left: CODE_TRIES - tries });
  }
  const used = await prisma.emailCode.updateMany({ where: { id: c.id, usedAt: null }, data: { usedAt: new Date() } });
  if (used.count !== 1) throw new ApiError('INVALID_CODE', 'Ask for a new code');
}

export async function sendEmailCode(memberId: string) {
  const m = await prisma.member.findUniqueOrThrow({ where: { id: memberId } });
  if (m.emailConfirmedAt) return;
  const wait = await resendWait(memberId, 'CONFIRM_EMAIL');
  if (wait > 0) throw new ApiError('RATE_LIMITED', 'Wait before asking for a new code', { seconds: wait });
  await issueCode(m.id, m.email, 'CONFIRM_EMAIL');
}

/** Until the email is confirmed a member can't use their account: no deposit, purchase, daily reward or withdrawal (§4.1). */
export async function needConfirmedEmail(memberId: string) {
  const m = await prisma.member.findUniqueOrThrow({ where: { id: memberId }, select: { emailConfirmedAt: true } });
  if (!m.emailConfirmedAt) throw new ApiError('EMAIL_NOT_CONFIRMED', 'Confirm your email first');
}

export async function confirmEmail(memberId: string, code: string) {
  const m = await prisma.member.findUniqueOrThrow({ where: { id: memberId } });
  if (m.emailConfirmedAt) return;
  await useCode(memberId, 'CONFIRM_EMAIL', code);
  await prisma.member.update({ where: { id: memberId }, data: { emailConfirmedAt: new Date() } });
}

/** Always "succeeds", so nobody can test which emails are registered. */
export async function requestPasswordReset(emailIn: string) {
  const m = await prisma.member.findUnique({ where: { email: normalEmail(emailIn) } });
  if (!m || (await resendWait(m.id, 'RESET_PASSWORD')) > 0) return;
  await issueCode(m.id, m.email, 'RESET_PASSWORD').catch(() => undefined);
}

/** New password with an emailed code. The member is logged out on every device (§4.1). */
export async function resetPassword(emailIn: string, code: string, password: string) {
  const m = await prisma.member.findUnique({ where: { email: normalEmail(emailIn) } });
  if (!m) throw new ApiError('INVALID_CODE', 'Wrong code');
  await useCode(m.id, 'RESET_PASSWORD', code);
  const passwordHash = await hashSecret(password);
  await prisma.$transaction([
    prisma.member.update({ where: { id: m.id }, data: { passwordHash } }),
    prisma.session.updateMany({ where: { memberId: m.id, revokedAt: null }, data: { revokedAt: new Date() } }),
  ]);
}

/** Forgot PIN: the account password proves it is the member. Also clears a PIN lock. */
export async function resetPin(memberId: string, password: string, newPin: string) {
  const m = await prisma.member.findUniqueOrThrow({ where: { id: memberId } });
  if (!(await checkSecret(m.passwordHash, password))) throw new ApiError('INVALID_CREDENTIALS', 'Wrong password');
  const pinHash = await hashSecret(newPin);
  await prisma.$transaction(async (tx) => {
    await tx.member.update({ where: { id: memberId }, data: { pinHash, pinTries: 0, pinLockedUntil: null } });
    await notify(tx, memberId, 'pinChanged');
  });
}

// ---------- Codes at checkout ----------

/** Who a code at checkout belongs to, before paying (§4.4). Writes nothing. */
export async function getCodeOwner(buyerId: string, code: string, tier: Tier) {
  const found = await findFreeLink(prisma, buyerId, code, tier, false);
  if (found.house) return { name: 'RoomPay', initials: 'RP', slotsLeft: 0, house: true };
  return { name: found.owner.name, initials: initialsOf(found.owner.name), slotsLeft: found.slotsLeft };
}
