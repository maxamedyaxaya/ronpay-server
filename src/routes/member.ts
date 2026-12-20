import { Router } from 'express';
import { z } from 'zod';

import { devTools } from '../lib/env.ts';
import { ApiError } from '../lib/errors.ts';
import { prisma } from '../lib/prisma.ts';
import { me, requireMember } from '../middleware/auth.ts';
import { depositLimit, withdrawLimit } from '../middleware/limits.ts';
import { body, idempotencyKey, query } from '../middleware/validate.ts';
import { needConfirmedEmail } from '../services/auth.ts';
import { claimDaily, daily } from '../services/daily.ts';
import { once } from '../services/idempotency.ts';
import { ownedPackages } from '../services/links.ts';
import * as member from '../services/member.ts';
import { checkPin } from '../services/pin.ts';
import { buyPackage } from '../services/purchase.ts';
import { getConfig } from '../services/settings.ts';
import * as wallet from '../services/wallet.ts';

export const memberRoutes = Router();

const TIERS = ['bronze', 'silver', 'gold', 'platinum', 'diamond', 'royal'] as const;
const pin = z.string().regex(/^\d{4}$/, 'The PIN has 4 digits');
const amount = z.bigint().positive().max(10_000_000_000n);

memberRoutes.get('/config', async (_req, res) => {
  res.json(await getConfig());
});

memberRoutes.use('/me', requireMember);

memberRoutes.get('/me/profile', async (req, res) => res.json(await member.profile(me(req))));
memberRoutes.patch('/me/profile', async (req, res) => {
  const b = body(req, z.object({ name: z.string().max(60).optional(), pushEnabled: z.boolean().optional() }));
  res.json(await member.updateProfile(me(req), b));
});
memberRoutes.put('/me/withdraw-number', withdrawLimit, async (req, res) => {
  const b = body(req, z.object({ method: z.string().max(20), number: z.string().max(30), pin }));
  res.json(await member.setWithdrawNumber(me(req), b.method, b.number, b.pin));
});
memberRoutes.put('/me/pin', withdrawLimit, async (req, res) => {
  const b = body(req, z.object({ currentPin: pin.optional(), newPin: pin }));
  res.json(await member.setPin(me(req), b.newPin, b.currentPin));
});
memberRoutes.post('/me/reports', depositLimit, async (req, res) => {
  const b = body(req, z.object({ kind: z.enum(['deposit', 'withdrawal']), reference: z.string().max(60).optional(), message: z.string().trim().min(10).max(1000) }));
  res.json(await member.reportProblem(me(req), b.kind, b.message, b.reference));
});

memberRoutes.get('/me/home', async (req, res) => res.json(await member.home(me(req))));
memberRoutes.get('/me/wallet', async (req, res) => res.json(await wallet.wallet(me(req))));
memberRoutes.get('/me/transactions/:id', async (req, res) => res.json(await wallet.transaction(me(req), String(req.params.id))));
memberRoutes.get('/me/packages', async (req, res) => res.json(await ownedPackages(me(req))));
memberRoutes.get('/me/packages/:id', async (req, res) => {
  const [p] = await ownedPackages(me(req), String(req.params.id));
  if (!p) throw new ApiError('NOT_FOUND', 'Package not found');
  res.json(p);
});
memberRoutes.get('/me/daily', async (req, res) => res.json(await daily(me(req))));
memberRoutes.get('/me/team', async (req, res) => res.json(await member.team(me(req))));
memberRoutes.get('/me/leaderboard', async (req, res) => {
  const q = query(req, z.object({ period: z.enum(['today', 'week', 'month', 'all']).default('month') }));
  res.json(await member.leaderboard(me(req), q.period));
});
memberRoutes.get('/me/notifications', async (req, res) => res.json(await member.notifications(me(req))));
memberRoutes.post('/me/notifications/read-all', async (req, res) => {
  await member.markAllRead(me(req));
  res.json({ ok: true });
});
memberRoutes.post('/me/notifications/:id/read', async (req, res) => {
  await member.markRead(me(req), String(req.params.id));
  res.json({ ok: true });
});

// ---------- Money actions: every one needs an Idempotency-Key (CLAUDE.md §5) ----------

memberRoutes.post('/me/packages', async (req, res) => {
  const b = body(req, z.object({ tier: z.enum(TIERS), code: z.string().max(20).default(''), linkCode: z.string().max(20).optional() }));
  const id = me(req);
  await needConfirmedEmail(id);
  res.json(await once(id, idempotencyKey(req), 'buyPackage', (tx) => buyPackage(tx, id, b.tier, b.code, b.linkCode)));
});

memberRoutes.post('/me/deposits', depositLimit, async (req, res) => {
  const b = body(req, z.object({ method: z.string().max(40), amount, payer: z.string().trim().min(2).max(80), payerAccount: z.string().max(40).optional(), reference: z.string().trim().min(3).max(60) }));
  const id = me(req);
  await needConfirmedEmail(id);
  res.json(await once(id, idempotencyKey(req), 'submitDeposit', (tx) => wallet.submitDeposit(tx, id, b)));
});

memberRoutes.post('/me/withdrawals', withdrawLimit, async (req, res) => {
  const b = body(req, z.object({ amount, pin }));
  const id = me(req);
  // The PIN is checked on its own first, so a wrong try is counted even though nothing is paid.
  await checkPin(id, b.pin);
  res.json(await once(id, idempotencyKey(req), 'requestWithdrawal', (tx) => wallet.requestWithdrawal(tx, id, b.amount)));
});

memberRoutes.post('/me/daily/claim', async (req, res) => {
  const b = body(req, z.object({ day: z.number().int().min(0).max(6).optional() }));
  const id = me(req);
  await needConfirmedEmail(id);
  res.json(await once(id, idempotencyKey(req), 'claimDaily', (tx) => claimDaily(tx, id, b.day)));
});

/**
 * Development only: the receipt's "Test mode · act as admin" box, on the member's OWN pending
 * deposit or withdrawal. Does not exist in production.
 */
memberRoutes.post('/me/dev/admin-action', async (req, res) => {
  if (!devTools) throw new ApiError('NOT_FOUND', 'Not found');
  const b = body(req, z.object({ id: z.string().max(40), action: z.enum(['approve', 'reject', 'pay']) }));
  const memberId = me(req);
  await prisma.$transaction(async (tx) => {
    const d = await tx.deposit.findFirst({ where: { id: b.id, memberId } });
    if (d) {
      if (b.action === 'approve') await wallet.approveDeposit(tx, d.id, 'dev');
      if (b.action === 'reject') await wallet.rejectDeposit(tx, d.id, 'dev', 'Test mode');
      return;
    }
    const w = await tx.withdrawal.findFirst({ where: { id: b.id, memberId } });
    if (!w) throw new ApiError('NOT_FOUND', 'Not found');
    if (b.action === 'pay') await wallet.payWithdrawal(tx, w.id, 'dev', `TX${Math.floor(100000 + Math.random() * 900000)}`);
    if (b.action === 'reject') await wallet.rejectWithdrawal(tx, w.id, 'dev', 'Test mode');
  });
  res.json({ ok: true });
});
