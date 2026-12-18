import { Router, type RequestHandler } from 'express';
import multer from 'multer';
import { z } from 'zod';

import { ApiError } from '../lib/errors.ts';
import { MAX_POSTER_BYTES, savePoster } from '../lib/storage.ts';
import { loginLimit } from '../middleware/limits.ts';
import { body, query } from '../middleware/validate.ts';
import * as admin from '../services/admin.ts';
import { adminLogin, issueAdminToken, verifyAdmin } from '../services/admin-auth.ts';

/**
 * Admin API (CLAUDE.md §2.2, §4.10): under /admin, its own login (email + password), and every change
 * written to the audit log (inside the services). Each answer sends a fresh token in
 * `X-Admin-Token`, so the idle timeout counts from the admin's last action.
 */
export const adminRoutes = Router();

const TIERS = ['bronze', 'silver', 'gold', 'platinum', 'diamond', 'royal'] as const;
const PERIODS = ['today', 'week', 'month', 'all'] as const;
const reason = z.string().max(500).default('');

adminRoutes.post('/admin/login', loginLimit, async (req, res) => {
  const b = body(req, z.object({ email: z.string().trim().max(200), password: z.string().max(128) }));
  res.json(await adminLogin(b.email, b.password));
});

const requireAdmin: RequestHandler = async (req, res, next) => {
  try {
    const header = req.get('authorization') ?? '';
    const a = await verifyAdmin(header.startsWith('Bearer ') ? header.slice(7) : '');
    req.adminId = a.id;
    res.set('X-Admin-Token', (await issueAdminToken(a.id)).token);
    next();
  } catch (e) {
    next(e);
  }
};
adminRoutes.use('/admin', requireAdmin);

const who = (req: { adminId?: string }) => {
  if (!req.adminId) throw new ApiError('UNAUTHENTICATED', 'Please log in again.');
  return req.adminId;
};
const id = (req: { params: Record<string, string | string[]> }) => String(req.params.id);
const ok = { ok: true };

adminRoutes.get('/admin/me', async (req, res) => res.json((await issueAdminToken(who(req))).admin));
adminRoutes.get('/admin/dashboard', async (_req, res) => res.json(await admin.dashboard()));
adminRoutes.get('/admin/badges', async (_req, res) => res.json(await admin.badges()));

// Members
adminRoutes.get('/admin/members', async (req, res) => {
  const q = query(
    req,
    z.object({
      filter: z.enum(['all', 'active', 'flagged', 'suspended', 'noPackage']).default('all'),
      q: z.string().max(100).default(''),
      tier: z.enum([...TIERS, 'any']).default('any'),
      page: z.coerce.number().int().min(0).default(0),
    }),
  );
  res.json(await admin.listMembers(q.filter, q.q, q.tier, q.page));
});
adminRoutes.get('/admin/members/export', async (req, res) => res.json(await admin.exportMembers(who(req))));
adminRoutes.get('/admin/members/search', async (req, res) => res.json(await admin.searchMembers(query(req, z.object({ q: z.string().max(100) })).q)));
adminRoutes.get('/admin/members/:id', async (req, res) => res.json(await admin.getMember(id(req))));
adminRoutes.post('/admin/members/:id/adjust', async (req, res) => {
  const b = body(req, z.object({ direction: z.enum(['credit', 'deduct']), amount: z.string().max(20), reason }));
  await admin.adjustBalance(who(req), id(req), b.direction, b.amount, b.reason);
  res.json(ok);
});
adminRoutes.post('/admin/members/:id/status', async (req, res) => {
  const b = body(req, z.object({ status: z.enum(['active', 'suspended']), reason }));
  await admin.setMemberStatus(who(req), id(req), b.status, b.reason);
  res.json(ok);
});
adminRoutes.post('/admin/members/:id/clear-flag', async (req, res) => {
  await admin.clearFlag(who(req), id(req), body(req, z.object({ reason })).reason);
  res.json(ok);
});
adminRoutes.post('/admin/members/:id/log-out', async (req, res) => {
  await admin.logoutAllDevices(who(req), id(req));
  res.json(ok);
});
adminRoutes.post('/admin/members/:id/password-reset', async (req, res) => {
  await admin.sendPasswordReset(who(req), id(req));
  res.json(ok);
});
adminRoutes.post('/admin/members/:id/suspend-chain', async (req, res) => {
  res.json({ count: await admin.suspendChain(who(req), id(req), body(req, z.object({ reason })).reason) });
});
adminRoutes.get('/admin/tree', async (_req, res) => res.json(await admin.getTree()));

// Packages, purchases, rewards
adminRoutes.get('/admin/packages', async (_req, res) => res.json(await admin.listPackages()));
adminRoutes.put('/admin/packages/:tier', async (req, res) => {
  const tier = z.enum(TIERS).parse(req.params.tier);
  const b = body(req, z.object({ name: z.string().max(40), priceText: z.string().max(20), visible: z.boolean(), rewardPercent: z.number().min(0).max(100), slots: z.number().int().min(1).max(50) }));
  await admin.updatePackage(who(req), tier, b);
  res.json(ok);
});
adminRoutes.get('/admin/purchases', async (req, res) => res.json(await admin.listPurchases(query(req, z.object({ q: z.string().max(100).default('') })).q)));
adminRoutes.get('/admin/rewards', async (_req, res) => res.json(await admin.listRewards()));

// Deposits
adminRoutes.get('/admin/deposits', async (req, res) => {
  const q = query(req, z.object({ status: z.enum(['PENDING', 'APPROVED', 'REJECTED', 'ALL']).default('PENDING') }));
  res.json(await admin.listDeposits(q.status));
});
/** Approve or reject several pending deposits at once. All or none. */
adminRoutes.post('/admin/deposits/decide-many', async (req, res) => {
  const b = body(req, z.object({ ids: z.array(z.string().max(40)).min(1).max(100), decision: z.enum(['approve', 'reject']), reason }));
  await admin.decideDeposits(who(req), b.ids, b.decision, b.reason);
  res.json(ok);
});
adminRoutes.post('/admin/deposits/:id/decide', async (req, res) => {
  const b = body(req, z.object({ decision: z.enum(['approve', 'reject']), reason }));
  await admin.decideDeposit(who(req), id(req), b.decision, b.reason);
  res.json(ok);
});
adminRoutes.get('/admin/methods', async (_req, res) => res.json(await admin.listMethods()));
adminRoutes.put('/admin/methods', async (req, res) => {
  const b = body(
    req,
    z.object({
      id: z.string().max(40).default(''),
      kind: z.enum(['mobile', 'bank']),
      name: z.string().max(60),
      short: z.string().max(4).default(''),
      accountName: z.string().max(80).default(''),
      number: z.string().max(40),
      branch: z.string().max(80).default(''),
      enabled: z.boolean(),
    }),
  );
  await admin.saveMethod(who(req), b);
  res.json(ok);
});

// Withdrawals
adminRoutes.get('/admin/withdrawals', async (req, res) => {
  const q = query(req, z.object({ status: z.enum(['PENDING', 'APPROVED', 'PAID', 'REJECTED']).default('PENDING') }));
  res.json(await admin.listWithdrawals(q.status));
});
adminRoutes.post('/admin/withdrawals/approve', async (req, res) => {
  await admin.approveWithdrawals(who(req), body(req, z.object({ ids: z.array(z.string().max(40)).min(1).max(100) })).ids);
  res.json(ok);
});
/** Reject several at once with one reason (pending or approved). All or none. */
adminRoutes.post('/admin/withdrawals/reject-many', async (req, res) => {
  const b = body(req, z.object({ ids: z.array(z.string().max(40)).min(1).max(100), reason }));
  await admin.rejectWithdrawals(who(req), b.ids, b.reason);
  res.json(ok);
});
// Withdraw methods members can pick (§4.7)
adminRoutes.get('/admin/withdraw-methods', async (_req, res) => res.json(await admin.listWithdrawMethods()));
adminRoutes.put('/admin/withdraw-methods', async (req, res) => {
  const b = body(req, z.object({ id: z.string().max(40).default(''), name: z.string().max(40), enabled: z.boolean() }));
  await admin.saveWithdrawMethod(who(req), b);
  res.json(ok);
});
adminRoutes.post('/admin/withdraw-methods/:id/move', async (req, res) => {
  await admin.moveWithdrawMethod(who(req), id(req), body(req, z.object({ dir: z.union([z.literal(-1), z.literal(1)]) })).dir);
  res.json(ok);
});
adminRoutes.post('/admin/withdrawals/:id/pay', async (req, res) => {
  await admin.payWithdrawal(who(req), id(req), body(req, z.object({ payoutRef: z.string().max(40) })).payoutRef);
  res.json(ok);
});
adminRoutes.post('/admin/withdrawals/:id/reject', async (req, res) => {
  await admin.rejectWithdrawal(who(req), id(req), body(req, z.object({ reason })).reason);
  res.json(ok);
});

// Settings
const money = z.bigint().min(0n).max(10_000_000_000n);
const settingsChange = z
  .object({
    inviteReward: money,
    inviteLevels: z.object({ levels: z.array(z.object({ on: z.boolean(), amount: money })).length(3), reason: z.string().max(300) }),
    depositMinimum: money,
    housePurchaseCode: z.string().max(10),
    withdraw: z.object({ minimum: money, dailyLimit: money, holdDays: z.number().int(), feePercent: z.number() }),
    notes: z.object({ deposit: z.string().max(300), withdraw: z.string().max(300) }),
    pages: z.object({ deposits: z.boolean(), withdrawals: z.boolean() }),
    daily: z.object({ enabled: z.boolean(), days: z.array(money).length(7), week: z.enum(['this', 'next']).default('this'), missedRule: z.enum(['LOSE', 'CLAIM_UNTIL_WEEK_END']) }),
    leaderboard: z.object({ enabled: z.boolean(), periods: z.array(z.enum(PERIODS)), size: z.number().int().min(3).max(100), hideFlagged: z.boolean() }),
    supportWhatsApp: z.string().max(20),
    whatsappGroupUrl: z.string().max(300),
    social: z.object({ facebook: z.string().max(300), tiktok: z.string().max(300), instagram: z.string().max(300), youtube: z.string().max(300), x: z.string().max(300), telegram: z.string().max(300) }),
    sessionTimeoutMinutes: z.number().int(),
  })
  .partial();
adminRoutes.get('/admin/settings', async (_req, res) => res.json(await admin.getSettings()));
adminRoutes.patch('/admin/settings', async (req, res) => {
  const b = body(req, z.object({ change: settingsChange, label: z.string().max(60).default('Settings') }));
  await admin.saveSettings(who(req), b.change, b.label);
  res.json(ok);
});

// Daily rewards & leaderboard
adminRoutes.get('/admin/reward-stats', async (_req, res) => res.json(await admin.getRewardStats()));
adminRoutes.get('/admin/leaderboard', async (req, res) => res.json(await admin.getLeaderboard(query(req, z.object({ period: z.enum(PERIODS).default('month') })).period)));

// Notifications
const audience = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('all') }),
  z.object({ kind: z.literal('tier'), tier: z.enum(TIERS) }),
  z.object({ kind: z.literal('member'), id: z.string().max(40), name: z.string().max(80) }),
]);
adminRoutes.post('/admin/audience-size', async (req, res) => res.json({ size: await admin.audienceSize(body(req, z.object({ audience })).audience) }));
adminRoutes.post('/admin/notifications', async (req, res) => {
  const b = body(req, z.object({ audience, title: z.string().max(80), body: z.string().max(500), channels: z.array(z.enum(['push', 'inApp'])) }));
  res.json(await admin.sendNotification(who(req), b));
});
adminRoutes.get('/admin/notifications', async (_req, res) => res.json(await admin.listSent()));

// Posters
adminRoutes.get('/admin/posters', async (_req, res) => res.json(await admin.listPosters()));
/** Step 1 of adding a poster: the image goes to Cloudinary; the answer is its public address. */
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_POSTER_BYTES, files: 1 } });
adminRoutes.post('/admin/posters/upload', (req, res, next) => {
  upload.single('image')(req, res, (err: unknown) => {
    if (err) return next(new ApiError('VALIDATION', 'The image is too big (3 MB at most).'));
    if (!req.file) return next(new ApiError('VALIDATION', 'Choose an image.'));
    savePoster(req.file.buffer, req.file.mimetype)
      .then((url) => res.json({ url }))
      .catch(next);
  });
});
adminRoutes.post('/admin/posters', async (req, res) => {
  const b = body(req, z.object({ title: z.string().max(200), imageUrl: z.string().max(500), link: z.string().max(300).default('') }));
  await admin.addPoster(who(req), b);
  res.json(ok);
});
adminRoutes.patch('/admin/posters/:id', async (req, res) => {
  const b = body(req, z.object({ title: z.string().max(200).optional(), link: z.string().max(300).optional(), active: z.boolean().optional() }));
  await admin.updatePoster(who(req), id(req), b);
  res.json(ok);
});
adminRoutes.post('/admin/posters/:id/move', async (req, res) => {
  const b = body(req, z.object({ dir: z.union([z.literal(-1), z.literal(1)]) }));
  await admin.movePoster(who(req), id(req), b.dir);
  res.json(ok);
});
adminRoutes.delete('/admin/posters/:id', async (req, res) => {
  await admin.deletePoster(who(req), id(req));
  res.json(ok);
});

// Audit log
adminRoutes.get('/admin/audit', async (req, res) => res.json(await admin.listAudit(query(req, z.object({ q: z.string().max(100).default('') })).q)));
