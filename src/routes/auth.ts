import { Router, type Request, type Response } from 'express';
import { z } from 'zod';

import { isProd } from '../lib/env.ts';
import { ApiError } from '../lib/errors.ts';
import { deviceOf, me, requireMember } from '../middleware/auth.ts';
import { codeLimit, loginLimit, lookupLimit, refreshLimit, signUpLimit } from '../middleware/limits.ts';
import { body, query } from '../middleware/validate.ts';
import * as auth from '../services/auth.ts';
import { testModeCode } from '../services/email.ts';
import { getPackageLink } from '../services/links.ts';
import { prisma } from '../lib/prisma.ts';
import { devTools, emailTestMode } from '../lib/env.ts';

export const authRoutes = Router();

const email = z.string().trim().email().max(200);
const password = z.string().min(8, 'At least 8 characters').max(128);
const pin = z.string().regex(/^\d{4}$/, 'The PIN has 4 digits');
const code6 = z.string().trim().regex(/^\d{6}$/, 'Codes have 6 digits');
const TIERS = ['bronze', 'silver', 'gold', 'platinum', 'diamond', 'royal'] as const;

/**
 * The website keeps the refresh token in an httpOnly cookie (`X-Client: web`), so page scripts
 * never see it. The website reaches the API through its own /api path (a Next.js rewrite), so
 * this is a first-party cookie that browsers don't block. The app gets it in the body and keeps it in expo-secure-store.
 */
const COOKIE = 'rp_refresh';
const isWeb = (req: Request) => req.get('x-client') === 'web';
function sendTokens(req: Request, res: Response, t: auth.Tokens) {
  if (isWeb(req)) {
    res.cookie(COOKIE, t.refreshToken, { httpOnly: true, secure: isProd, sameSite: 'lax', path: '/', maxAge: 30 * 86_400_000 });
    res.json({ token: t.token, expiresAt: t.expiresAt });
  } else res.json(t);
}
const refreshTokenOf = (req: Request) => (typeof req.body?.refreshToken === 'string' ? req.body.refreshToken : (req.cookies?.[COOKIE] as string | undefined));

authRoutes.post('/auth/sign-up', signUpLimit, async (req, res) => {
  const b = body(req, z.object({ name: z.string().trim().min(2).max(60), email, password, inviteCode: z.string().max(20).optional(), packageLink: z.string().max(20).optional() }));
  sendTokens(req, res, await auth.signUp({ ...b, deviceId: deviceOf(req), userAgent: req.get('user-agent') }));
});

authRoutes.post('/auth/log-in', loginLimit, async (req, res) => {
  const b = body(req, z.object({ email, password: z.string().min(1).max(128) }));
  sendTokens(req, res, await auth.logIn(b.email, b.password, deviceOf(req), req.get('user-agent')));
});

authRoutes.post('/auth/refresh', refreshLimit, async (req, res) => {
  const token = refreshTokenOf(req);
  if (!token) throw new ApiError('UNAUTHENTICATED', 'Please log in again');
  sendTokens(req, res, await auth.refresh(token, req.get('user-agent')));
});

authRoutes.post('/auth/log-out', async (req, res) => {
  const token = refreshTokenOf(req);
  if (token) await auth.logOut(token);
  res.clearCookie(COOKIE, { path: '/' });
  res.json({ ok: true });
});

authRoutes.post('/auth/log-out-all', requireMember, async (req, res) => {
  await auth.logOutAll(me(req));
  res.clearCookie(COOKIE, { path: '/' });
  res.json({ ok: true });
});

authRoutes.post('/auth/password-reset', codeLimit, async (req, res) => {
  await auth.requestPasswordReset(body(req, z.object({ email })).email);
  res.json({ ok: true });
});

authRoutes.post('/auth/password-reset/confirm', codeLimit, async (req, res) => {
  const b = body(req, z.object({ email, code: code6, password }));
  await auth.resetPassword(b.email, b.code, b.password);
  res.json({ ok: true });
});

authRoutes.post('/auth/email-code', requireMember, codeLimit, async (req, res) => {
  await auth.sendEmailCode(me(req));
  res.json({ ok: true });
});

authRoutes.post('/auth/confirm-email', requireMember, codeLimit, async (req, res) => {
  await auth.confirmEmail(me(req), body(req, z.object({ code: code6 })).code);
  res.json({ ok: true });
});

authRoutes.post('/auth/reset-pin', requireMember, codeLimit, async (req, res) => {
  const b = body(req, z.object({ password: z.string().min(1).max(128), newPin: pin }));
  await auth.resetPin(me(req), b.password, b.newPin);
  res.json({ ok: true });
});

authRoutes.get('/auth/session', requireMember, (_req, res) => {
  res.json({ ok: true });
});

// ---------- Public lookups ----------

authRoutes.get('/invites/:code', lookupLimit, async (req, res) => {
  res.json(await auth.getInviter(String(req.params.code)));
});

authRoutes.get('/links/:code', lookupLimit, async (req, res) => {
  res.json(await getPackageLink(String(req.params.code)));
});

authRoutes.get('/code-owner', requireMember, lookupLimit, async (req, res) => {
  const q = query(req, z.object({ code: z.string().max(20), tier: z.enum(TIERS) }));
  res.json(await auth.getCodeOwner(me(req), q.code, q.tier));
});

authRoutes.get('/me/invite-code', requireMember, async (req, res) => {
  const m = await prisma.member.findUniqueOrThrow({ where: { id: me(req) }, select: { inviteCode: true } });
  res.json({ code: m.inviteCode });
});

/** Development only: the last code "emailed" in console mode, for the test-mode box. */
/**
 * Test mode (no email service yet): the code that would have been emailed. A member only ever
 * gets their OWN confirm code. Reset codes are public only on a developer's computer; live, the
 * admin sees them on the member's page (otherwise anyone could take over any account).
 */
authRoutes.get('/dev/code', async (req, res) => {
  if (!emailTestMode) throw new ApiError('NOT_FOUND', 'Not found');
  const q = query(req, z.object({ purpose: z.enum(['confirm', 'reset']), email: z.string().max(200).optional() }));
  if (q.purpose === 'reset') {
    res.json({ code: devTools ? testModeCode(q.email?.trim() ?? '', 'reset') : null });
    return;
  }
  await new Promise<void>((resolve, reject) => requireMember(req, res, (e?: unknown) => (e ? reject(e) : resolve())));
  const address = (await prisma.member.findUniqueOrThrow({ where: { id: me(req) } })).email;
  res.json({ code: testModeCode(address, 'confirm') });
});
