import type { Prisma, Tier } from '../generated/prisma/client.ts';
import { initialsOf, INVITE_CODE_PATTERN, maskNumber } from '../lib/codes.ts';
import { ApiError } from '../lib/errors.ts';
import { formatUsd, parseUsd, percentOf } from '../lib/money.ts';
import { prisma } from '../lib/prisma.ts';
import { addDays, dayOf, periodStart, startOfDayAt, weekdayIndex, weekStartOf } from '../lib/time.ts';
import { audit } from './audit.ts';
import { sumAmounts, weekAmounts } from './daily.ts';
import { addTx, balanceOf, lockMember } from './ledger.ts';
import { inviteLevels, loadSettings } from './settings.ts';
import { requestPasswordReset } from './auth.ts';
import * as wallet from './wallet.ts';

/**
 * The admin panel's data (CLAUDE.md §4.10), in the shapes of admin/lib/types.ts.
 * Every change writes an audit_log line in the same transaction as the change.
 */

const TIER_NAMES: Record<Tier, string> = { bronze: 'Bronze', silver: 'Silver', gold: 'Gold', platinum: 'Platinum', diamond: 'Diamond', royal: 'Royal Diamond' };
const DAY = 86_400_000;
const sum = (xs: bigint[]) => xs.reduce((a, b) => a + b, 0n);
const iso = (d: Date) => d.toISOString();
const reasonOk = (r: string) => {
  if (r.trim().length < 5) throw new ApiError('VALIDATION', 'Write a reason (at least 5 characters).');
  return r.trim();
};
const mini = (m: { id: string; name: string }) => ({ id: m.id, name: m.name });
const byPriceDesc = <T extends { price: bigint }>(a: T, b: T) => (a.price < b.price ? 1 : a.price > b.price ? -1 : 0);

async function sumAmount(where: Prisma.TransactionWhereInput) {
  return (await prisma.transaction.aggregate({ where, _sum: { amount: true } }))._sum.amount ?? 0n;
}

/** Every member's balance at once (ledger sums), for lists. */
async function balances(ids: string[]) {
  if (ids.length === 0) return new Map<string, bigint>();
  const rows = await prisma.transaction.groupBy({ by: ['memberId'], where: { memberId: { in: ids } }, _sum: { amount: true } });
  return new Map(rows.map((r) => [r.memberId, r._sum.amount ?? 0n]));
}

// ---------- Dashboard ----------

export async function badges() {
  const [deposits, withdrawals] = await Promise.all([prisma.deposit.count({ where: { status: 'PENDING' } }), prisma.withdrawal.count({ where: { status: 'PENDING' } })]);
  return { deposits, withdrawals };
}

const REWARD_TYPES: ('REFERRAL_REWARD' | 'PACKAGE_LINK_REWARD')[] = ['REFERRAL_REWARD', 'PACKAGE_LINK_REWARD'];

export async function dashboard() {
  const t0 = startOfDayAt(dayOf());
  const weekAgo = new Date(Date.now() - 7 * DAY);
  const [users, usersThisWeek, revenue, rewards, rewardCount, dailyPaid, dailyClaims, open, deposited, ledgerTotal, paid, paidToday, flagged] = await Promise.all([
    prisma.member.count(),
    prisma.member.count({ where: { createdAt: { gte: weekAgo } } }),
    sumAmount({ type: 'PACKAGE_PURCHASE' }),
    sumAmount({ type: { in: REWARD_TYPES } }),
    prisma.transaction.count({ where: { type: { in: REWARD_TYPES } } }),
    sumAmount({ type: 'DAILY_REWARD' }),
    prisma.transaction.count({ where: { type: 'DAILY_REWARD' } }),
    prisma.withdrawal.aggregate({ where: { status: { in: ['PENDING', 'APPROVED'] } }, _sum: { amount: true }, _count: true }),
    prisma.deposit.aggregate({ where: { status: 'APPROVED' }, _sum: { amount: true } }),
    sumAmount({}),
    prisma.withdrawal.findMany({ where: { status: 'PAID' }, select: { amount: true, fee: true } }),
    prisma.withdrawal.findMany({ where: { status: 'PAID', paidAt: { gte: t0 } }, select: { amount: true, fee: true } }),
    prisma.member.findMany({ where: { flagged: true, suspended: false }, select: { name: true, flagReason: true } }),
  ]);
  const pendingTotal = open._sum.amount ?? 0n;
  // What the company keeps: money received − what members can still take out − what was paid out.
  const companyBalance = (deposited._sum.amount ?? 0n) - (ledgerTotal + pendingTotal) - sum(paid.map((w) => w.amount - w.fee));

  const since = new Date(t0.getTime() - 13 * DAY);
  const recent = await prisma.transaction.findMany({
    where: { createdAt: { gte: since }, type: { in: ['PACKAGE_PURCHASE', 'REFERRAL_REWARD', 'PACKAGE_LINK_REWARD', 'DAILY_REWARD'] } },
    select: { type: true, amount: true, createdAt: true },
  });
  const chart = Array.from({ length: 14 }, (_, i) => {
    const start = new Date(since.getTime() + i * DAY);
    const end = new Date(start.getTime() + DAY);
    const inDay = recent.filter((r) => r.createdAt >= start && r.createdAt < end);
    return {
      day: iso(start),
      revenue: -sum(inDay.filter((r) => r.type === 'PACKAGE_PURCHASE').map((r) => r.amount)),
      payouts: sum(inDay.filter((r) => r.type !== 'PACKAGE_PURCHASE').map((r) => r.amount)),
    };
  });
  const today = recent.filter((r) => r.createdAt >= t0);
  return {
    stats: {
      users,
      usersThisWeek,
      revenue: -revenue,
      rewardsPaid: rewards,
      rewardCount,
      dailyPaid,
      dailyClaims,
      pendingWithdrawals: pendingTotal,
      pendingWithdrawalCount: open._count,
      companyBalance,
    },
    chart,
    today: {
      received: -sum(today.filter((r) => r.type === 'PACKAGE_PURCHASE').map((r) => r.amount)),
      rewardsOwed: sum(today.filter((r) => r.type === 'REFERRAL_REWARD' || r.type === 'PACKAGE_LINK_REWARD').map((r) => r.amount)),
      dailyOwed: sum(today.filter((r) => r.type === 'DAILY_REWARD').map((r) => r.amount)),
      withdrawalsPaid: sum(paidToday.map((w) => w.amount - w.fee)),
      commission: sum(paidToday.map((w) => w.fee)),
    },
    flagged: flagged.length ? { count: flagged.length, detail: flagged[0].flagReason ? `${flagged[0].name}: ${flagged[0].flagReason}` : 'Review in the referral tree' } : null,
    pendingWithdrawals: await withdrawalRows({ status: 'PENDING' }, 'desc'),
    badges: await badges(),
  };
}

// ---------- Members ----------

export type MemberFilter = 'all' | 'active' | 'flagged' | 'suspended' | 'noPackage';
const PAGE = 12;

async function memberRows(where: Prisma.MemberWhereInput, skip = 0, take?: number) {
  const list = await prisma.member.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    skip,
    take,
    include: { packages: { select: { id: true, tier: true, price: true, slots: true, _count: { select: { sales: true } } } } },
  });
  const bal = await balances(list.map((m) => m.id));
  return list.map((m) => ({
    id: m.id,
    name: m.name,
    initials: initialsOf(m.name),
    email: m.email,
    phone: m.withdrawNumber,
    inviteCode: m.inviteCode,
    topTier: [...m.packages].sort(byPriceDesc)[0]?.tier ?? null,
    slotsUsed: m.packages.reduce((n, p) => n + p._count.sales, 0),
    slotsTotal: m.packages.reduce((n, p) => n + p.slots, 0),
    balance: bal.get(m.id) ?? 0n,
    joinedAt: iso(m.createdAt),
    status: m.suspended ? ('suspended' as const) : ('active' as const),
    flagged: m.flagged ? (m.flagReason ?? 'Flagged') : null,
  }));
}

export async function listMembers(filter: MemberFilter, q: string, tier: Tier | 'any', page: number) {
  const needle = q.trim();
  const byFilter: Record<MemberFilter, Prisma.MemberWhereInput> = {
    all: {},
    active: { suspended: false, flagged: false },
    flagged: { flagged: true },
    suspended: { suspended: true },
    noPackage: { packages: { none: {} } },
  };
  const where: Prisma.MemberWhereInput = {
    AND: [
      byFilter[filter],
      tier === 'any' ? {} : { packages: { some: { tier } } },
      needle
        ? { OR: [{ name: { contains: needle, mode: 'insensitive' } }, { email: { contains: needle, mode: 'insensitive' } }, { inviteCode: { contains: needle.toUpperCase() } }] }
        : {},
    ],
  };
  const [rows, total, all, active, withPackage, flagged, suspended] = await Promise.all([
    memberRows(where, page * PAGE, PAGE),
    prisma.member.count({ where }),
    prisma.member.count(),
    prisma.member.count({ where: byFilter.active }),
    prisma.member.count({ where: { packages: { some: {} } } }),
    prisma.member.count({ where: byFilter.flagged }),
    prisma.member.count({ where: byFilter.suspended }),
  ]);
  return { rows, total, counts: { all, active, withPackage, flagged, suspended, noPackage: all - withPackage } };
}

export async function exportMembers(adminId: string) {
  const rows = await memberRows({});
  await audit(prisma, adminId, 'Exported members', `${rows.length} members`, null, null);
  return rows;
}

const LEDGER_LABEL: Record<string, string> = {
  DEPOSIT: 'Deposit',
  PACKAGE_PURCHASE: 'Package purchase',
  REFERRAL_REWARD: 'Invite reward',
  PACKAGE_LINK_REWARD: 'Package link reward',
  DAILY_REWARD: 'Daily reward',
  WITHDRAWAL: 'Withdrawal',
  WITHDRAWAL_REVERSAL: 'Withdrawal returned',
  ADMIN_ADJUSTMENT: 'Admin adjustment',
  REFUND: 'Refund',
};

export async function getMember(id: string) {
  const [row] = await memberRows({ id });
  if (!row) throw new ApiError('NOT_FOUND', 'Member not found');
  const s = await loadSettings();
  const m = await prisma.member.findUniqueOrThrow({
    where: { id },
    include: {
      inviter: { select: { id: true, name: true } },
      packages: { orderBy: { boughtAt: 'desc' }, include: { _count: { select: { sales: true } }, via: { select: { member: { select: { name: true, inviteCode: true } } } } } },
      sessions: { orderBy: { lastUsedAt: 'desc' }, take: 1 },
    },
  });
  const [ledger, withdrawals, invited, sameDevice] = await Promise.all([
    prisma.transaction.findMany({ where: { memberId: id }, orderBy: { createdAt: 'desc' }, take: 200, include: { sourceMember: { select: { name: true } } } }),
    prisma.withdrawal.findMany({ where: { memberId: id } }),
    prisma.member.findMany({ where: { inviterId: id }, orderBy: { createdAt: 'desc' }, include: { packages: { orderBy: { price: 'desc' }, take: 1, select: { tier: true } } } }),
    m.deviceIds.length ? prisma.member.count({ where: { id: { not: id }, deviceIds: { hasSome: m.deviceIds } } }) : Promise.resolve(0),
  ]);
  const fromInvited = await prisma.transaction.groupBy({
    by: ['sourceMemberId'],
    where: { memberId: id, type: { in: REWARD_TYPES }, sourceMemberId: { in: invited.map((x) => x.id) } },
    _sum: { amount: true },
  });
  return {
    ...row,
    emailConfirmed: !!m.emailConfirmedAt,
    inviter: m.inviter ? mini(m.inviter) : null,
    totalEarned: sum(ledger.filter((l) => l.type === 'REFERRAL_REWARD' || l.type === 'PACKAGE_LINK_REWARD' || l.type === 'DAILY_REWARD').map((l) => l.amount)),
    withdrawn: sum(withdrawals.filter((w) => w.status === 'PAID').map((w) => w.amount)),
    locked: sum(withdrawals.filter((w) => w.status === 'PENDING' || w.status === 'APPROVED').map((w) => w.amount)),
    withdrawMethod: m.withdrawMethod,
    packages: m.packages.map((p) => ({
      id: p.id,
      tier: p.tier,
      price: p.price,
      boughtAt: iso(p.boughtAt),
      used: p._count.sales,
      total: p.slots,
      // The package's own link code, and whose code it was bought with (none = the RoomPay code).
      code: p.code,
      boughtWith: p.via ? { name: p.via.member.name, code: p.via.member.inviteCode } : null,
    })),
    team: invited.map((x) => ({
      id: x.id,
      name: x.name,
      tier: x.packages[0]?.tier ?? null,
      joinedAt: iso(x.createdAt),
      reward: fromInvited.find((f) => f.sourceMemberId === x.id)?._sum.amount ?? 0n,
    })),
    ledger: ledger.map((l) => ({
      id: l.id,
      type: l.type,
      amount: l.amount,
      at: iso(l.createdAt),
      label: l.type === 'REFERRAL_REWARD' && (l.level ?? 1) > 1 ? `Level ${l.level} invite reward` : LEDGER_LABEL[l.type],
      note: l.reason ?? (l.sourceMember ? `From ${l.sourceMember.name}` : l.tier ? TIER_NAMES[l.tier] : ''),
    })),
    security: {
      devices: m.deviceIds.map((d) => `Device ${d.slice(0, 6)}…`),
      lastLogin: iso(m.sessions[0]?.lastUsedAt ?? m.createdAt),
      sameDeviceAccounts: sameDevice,
      holdEnds: iso(new Date(m.createdAt.getTime() + s.newAccountHoldDays * DAY)),
    },
  };
}

/** Manual balance change: a reason is required; a deduction can never go below zero (§4.2). */
export async function adjustBalance(adminId: string, id: string, direction: 'credit' | 'deduct', amountText: string, reason: string) {
  const amount = parseUsd(amountText);
  if (!amount) throw new ApiError('VALIDATION', 'Enter an amount, for example 1.50');
  const why = reasonOk(reason);
  await prisma.$transaction(async (tx) => {
    const m = await tx.member.findUnique({ where: { id } });
    if (!m) throw new ApiError('NOT_FOUND', 'Member not found');
    await lockMember(tx, id);
    const before = await balanceOf(tx, id);
    if (direction === 'deduct' && amount > before) throw new ApiError('INSUFFICIENT_BALANCE', `The member only has ${formatUsd(before)} available.`);
    const signed = direction === 'credit' ? amount : -amount;
    await addTx(tx, { memberId: id, type: 'ADMIN_ADJUSTMENT', amount: signed, reason: why, adminId });
    await audit(tx, adminId, direction === 'credit' ? 'Added credit' : 'Deducted balance', m.name, formatUsd(before), formatUsd(before + signed), why, id);
  });
}

export async function setMemberStatus(adminId: string, id: string, status: 'active' | 'suspended', reason: string) {
  const why = status === 'suspended' ? reasonOk(reason) : reason.trim() || null;
  await prisma.$transaction(async (tx) => {
    const m = await tx.member.findUnique({ where: { id } });
    if (!m) throw new ApiError('NOT_FOUND', 'Member not found');
    await tx.member.update({ where: { id }, data: { suspended: status === 'suspended' } });
    // A suspended member is logged out everywhere.
    if (status === 'suspended') await tx.session.updateMany({ where: { memberId: id, revokedAt: null }, data: { revokedAt: new Date() } });
    await audit(tx, adminId, status === 'suspended' ? 'Suspended member' : 'Reactivated member', m.name, m.suspended ? 'suspended' : 'active', status, why, id);
  });
}

/** Clearing a flag also releases the rewards held while it was on (§4.10). */
export async function clearFlag(adminId: string, id: string, reason: string) {
  const why = reasonOk(reason);
  await prisma.$transaction(async (tx) => {
    const m = await tx.member.findUnique({ where: { id } });
    if (!m) throw new ApiError('NOT_FOUND', 'Member not found');
    await lockMember(tx, id);
    const held = await tx.heldReward.findMany({ where: { memberId: id, releasedAt: null, cancelledAt: null } });
    for (const h of held) {
      await addTx(tx, { memberId: id, type: h.type, amount: h.amount, sourceMemberId: h.sourceMemberId, packageId: h.packageId, tier: h.tier, level: h.level, adminId });
      await tx.heldReward.update({ where: { id: h.id }, data: { releasedAt: new Date() } });
    }
    await tx.member.update({ where: { id }, data: { flagged: false, flagReason: null } });
    const released = sum(held.map((h) => h.amount));
    await audit(tx, adminId, 'Cleared flag', m.name, m.flagReason, held.length ? `released ${formatUsd(released)} held rewards` : null, why, id);
  });
}

export async function logoutAllDevices(adminId: string, id: string) {
  await prisma.$transaction(async (tx) => {
    const m = await tx.member.findUnique({ where: { id } });
    if (!m) throw new ApiError('NOT_FOUND', 'Member not found');
    const n = await tx.session.updateMany({ where: { memberId: id, revokedAt: null }, data: { revokedAt: new Date() } });
    await audit(tx, adminId, 'Logged out of all devices', m.name, `${n.count} session(s)`, '0 sessions', null, id);
  });
}

/** Emails the member a password reset code (same as "Forgot password"; at most one a minute). */
export async function sendPasswordReset(adminId: string, id: string) {
  const m = await prisma.member.findUnique({ where: { id } });
  if (!m) throw new ApiError('NOT_FOUND', 'Member not found');
  await requestPasswordReset(m.email);
  await audit(prisma, adminId, 'Sent password reset email', m.name, null, null, null, id);
}


// ---------- Referral tree ----------

type TreeNode = {
  id: string;
  name: string;
  initials: string;
  code: string;
  topTier: Tier | null;
  paid: number;
  slots: number;
  joinedAt: string;
  flagged: string | null;
  status: 'active' | 'suspended';
  children: TreeNode[];
};

export async function getTree() {
  const all = await prisma.member.findMany({
    orderBy: { createdAt: 'asc' },
    take: 5000,
    select: { id: true, name: true, inviteCode: true, inviterId: true, createdAt: true, flagged: true, flagReason: true, suspended: true, firstPurchaseAt: true, packages: { select: { tier: true, price: true, slots: true } } },
  });
  type Row = (typeof all)[number];
  const kids = new Map<string, Row[]>();
  for (const m of all) if (m.inviterId) kids.set(m.inviterId, [...(kids.get(m.inviterId) ?? []), m]);
  const build = (m: Row): TreeNode => ({
    id: m.id,
    name: m.name,
    initials: initialsOf(m.name),
    code: m.inviteCode,
    topTier: [...m.packages].sort(byPriceDesc)[0]?.tier ?? null,
    paid: (kids.get(m.id) ?? []).filter((k) => k.firstPurchaseAt).length,
    slots: m.packages.reduce((n, p) => n + p.slots, 0),
    joinedAt: iso(m.createdAt),
    flagged: m.flagged ? (m.flagReason ?? 'Flagged') : null,
    status: m.suspended ? 'suspended' : 'active',
    children: (kids.get(m.id) ?? []).map(build),
  });
  const roots = all.filter((m) => !m.inviterId).map(build);

  // Automatic checks (§4.10): many sign-ups from one code within minutes, shared devices.
  const alerts: { id: string; kind: 'burst' | 'device' | 'self'; title: string; detail: string }[] = [];
  for (const [inviterId, list] of kids) {
    const times = list.map((k) => k.createdAt.getTime()).sort((a, b) => a - b);
    for (let i = 0; i + 4 < times.length; i++) {
      if (times[i + 4] - times[i] <= 10 * 60_000) {
        const inv = all.find((x) => x.id === inviterId);
        alerts.push({ id: `burst-${inviterId}`, kind: 'burst', title: 'Burst of sign-ups', detail: `${inv?.inviteCode ?? ''} · 5 or more sign-ups within 10 minutes` });
        break;
      }
    }
  }
  const shared = await prisma.$queryRaw<{ device: string; n: bigint }[]>`
    SELECT d AS device, COUNT(*)::bigint AS n FROM members, unnest("deviceIds") AS d GROUP BY d HAVING COUNT(*) > 1 LIMIT 20`;
  for (const d of shared) alerts.push({ id: `device-${d.device}`, kind: 'device', title: 'Shared device', detail: `${d.n} accounts on one device` });
  return { roots, alerts };
}

/** Suspend a member and everyone below them (a chain of fake accounts). */
export async function suspendChain(adminId: string, id: string, reason: string) {
  const why = reasonOk(reason);
  return prisma.$transaction(async (tx) => {
    const root = await tx.member.findUnique({ where: { id } });
    if (!root) throw new ApiError('NOT_FOUND', 'Member not found');
    const chain = [id];
    for (let i = 0; i < chain.length; i++) {
      const below = await tx.member.findMany({ where: { inviterId: chain[i] }, select: { id: true } });
      chain.push(...below.map((b) => b.id));
    }
    await tx.member.updateMany({ where: { id: { in: chain } }, data: { suspended: true } });
    await tx.session.updateMany({ where: { memberId: { in: chain }, revokedAt: null }, data: { revokedAt: new Date() } });
    await audit(tx, adminId, 'Suspended chain', `${root.name} + ${chain.length - 1} below`, 'active', 'suspended', why, id);
    return chain.length;
  });
}

// ---------- Packages, purchases, rewards ----------

export async function listPackages() {
  const [tiers, owners] = await Promise.all([prisma.packageTier.findMany({ orderBy: { sortOrder: 'asc' } }), prisma.package.groupBy({ by: ['tier', 'memberId'] })]);
  return tiers.map((t) => ({
    tier: t.tier,
    name: t.name,
    price: t.price,
    visible: t.visible,
    rewardPercent: t.rewardBp / 100,
    slots: t.slots,
    owners: owners.filter((o) => o.tier === t.tier).length,
  }));
}

/**
 * Changes apply to new purchases only: existing packages keep the price paid, and their link keeps
 * the reward % and slots it was bought with (§4.5.2).
 */
export async function updatePackage(
  adminId: string,
  tier: Tier,
  change: { name: string; priceText: string; visible: boolean; rewardPercent: number; slots: number },
) {
  const price = parseUsd(change.priceText);
  if (!price) throw new ApiError('VALIDATION', 'Enter a price, for example 10.00');
  if (price % 100n !== 0n) throw new ApiError('VALIDATION', 'Prices are in whole cents.');
  if (change.name.trim().length < 2) throw new ApiError('VALIDATION', 'Enter a name.');
  if (change.rewardPercent < 0 || change.rewardPercent > 100 || !twoDecimals(change.rewardPercent)) throw new ApiError('VALIDATION', 'The link reward must be 0–100%, with at most 2 decimals.');
  if (!Number.isInteger(change.slots) || change.slots < 1 || change.slots > 50) throw new ApiError('VALIDATION', 'Slots must be a whole number from 1 to 50.');
  await prisma.$transaction(async (tx) => {
    const t = await tx.packageTier.findUnique({ where: { tier } });
    if (!t) throw new ApiError('NOT_FOUND', 'Package not found');
    const show = (x: { name: string; price: bigint; visible: boolean; rewardBp: number; slots: number }) =>
      `${x.name} · ${formatUsd(x.price)} · ${x.rewardBp / 100}% · ${x.slots} slots · ${x.visible ? 'shown' : 'hidden'}`;
    const after = { name: change.name.trim(), price, visible: change.visible, rewardBp: Math.round(change.rewardPercent * 100), slots: change.slots };
    await tx.packageTier.update({ where: { tier }, data: after });
    await audit(tx, adminId, 'Changed package', TIER_NAMES[tier], show(t), show(after));
  });
}

export async function listPurchases(q: string) {
  const needle = q.trim();
  const rows = await prisma.package.findMany({
    where: needle ? { OR: [{ code: { contains: needle.toUpperCase() } }, { member: { name: { contains: needle, mode: 'insensitive' } } }] } : {},
    orderBy: { boughtAt: 'desc' },
    take: 200,
    include: { member: { select: { id: true, name: true } }, via: { include: { member: { select: { id: true, name: true } } } } },
  });
  const rewards = await prisma.transaction.findMany({
    where: { type: 'PACKAGE_LINK_REWARD', sourceMemberId: { in: rows.map((r) => r.memberId) } },
    select: { sourceMemberId: true, packageId: true, amount: true },
  });
  return rows.map((p) => {
    const via = p.via;
    const paid = via ? rewards.find((r) => r.packageId === via.id && r.sourceMemberId === p.memberId) : undefined;
    return {
      id: p.id,
      ref: p.code,
      member: mini(p.member),
      tier: p.tier,
      price: p.price,
      at: iso(p.boughtAt),
      linkOwner: via ? { ...mini(via.member), reward: paid?.amount ?? percentOf(p.price, via.rewardBp / 100) } : null,
    };
  });
}

export async function listRewards() {
  const rows = await prisma.transaction.findMany({
    where: { type: { in: REWARD_TYPES } },
    orderBy: { createdAt: 'desc' },
    take: 200,
    include: { member: { select: { id: true, name: true } }, sourceMember: { select: { name: true } } },
  });
  return rows.map((l) => ({ id: l.id, kind: l.type, to: mini(l.member), from: l.sourceMember?.name ?? '—', amount: l.amount, at: iso(l.createdAt) }));
}

// ---------- Deposits ----------

export type DepositStatus = 'PENDING' | 'APPROVED' | 'REJECTED';

export async function listDeposits(status: DepositStatus | 'ALL') {
  const t0 = startOfDayAt(dayOf());
  const [rows, accounts, waiting, today, decided] = await Promise.all([
    prisma.deposit.findMany({
      where: status === 'ALL' ? {} : { status },
      orderBy: { createdAt: 'desc' }, // newest first, also while waiting (owner's request, Dec 2026)
      take: 60,
      include: { member: { select: { id: true, name: true } } },
    }),
    prisma.depositAccount.findMany(),
    prisma.deposit.aggregate({ where: { status: 'PENDING' }, _count: true, _sum: { amount: true } }),
    prisma.deposit.findMany({ where: { reviewedAt: { gte: t0 } }, select: { status: true, amount: true } }),
    prisma.deposit.findMany({ where: { reviewedAt: { not: null } }, orderBy: { reviewedAt: 'desc' }, take: 200, select: { createdAt: true, reviewedAt: true } }),
  ]);
  const approved = today.filter((d) => d.status === 'APPROVED');
  return {
    rows: rows.map((d) => {
      const [group, key] = d.methodKey.split(':');
      const acc = accounts.find((a) => a.key === key);
      return {
        id: d.id,
        member: mini(d.member),
        method: d.methodName,
        methodShort: acc?.short || d.methodName.slice(0, 2),
        kind: group === 'bank' ? ('bank' as const) : ('mobile' as const),
        amount: d.amount,
        ref: d.reference,
        payer: d.payer,
        // Last 4 digits only (§6).
        payerAccount: d.payerAccount ? maskNumber(d.payerAccount) : null,
        status: d.status,
        reason: d.rejectReason,
        at: iso(d.createdAt),
        decidedAt: d.reviewedAt ? iso(d.reviewedAt) : null,
      };
    }),
    stats: {
      waiting: waiting._count,
      waitingTotal: waiting._sum.amount ?? 0n,
      approvedToday: sum(approved.map((d) => d.amount)),
      approvedTodayCount: approved.length,
      avgMinutes: decided.length ? Math.round(decided.reduce((n, d) => n + ((d.reviewedAt?.getTime() ?? 0) - d.createdAt.getTime()), 0) / decided.length / 60_000) : 0,
      rejectedToday: today.filter((d) => d.status === 'REJECTED').length,
    },
  };
}

export async function decideDeposit(adminId: string, id: string, decision: 'approve' | 'reject', reason = '') {
  const why = decision === 'reject' ? reasonOk(reason) : null;
  await prisma.$transaction(async (tx) => {
    const d = await tx.deposit.findUnique({ where: { id }, include: { member: { select: { name: true } } } });
    if (!d) throw new ApiError('NOT_FOUND', 'Deposit not found');
    if (d.status !== 'PENDING') throw new ApiError('ALREADY_DECIDED', 'This deposit was already decided.');
    if (why) await wallet.rejectDeposit(tx, id, adminId, why);
    else await wallet.approveDeposit(tx, id, adminId);
    await audit(tx, adminId, why ? 'Rejected deposit' : 'Approved deposit', `${d.reference} · ${d.member.name} · ${formatUsd(d.amount)}`, 'PENDING', why ? 'REJECTED' : 'APPROVED', why, id);
  });
}

/** Approve or reject several at once (one reason for all when rejecting). All or none: each must still be PENDING. */
export async function decideDeposits(adminId: string, ids: string[], decision: 'approve' | 'reject', reason = '') {
  const why = decision === 'reject' ? reasonOk(reason) : null;
  await prisma.$transaction(
    async (tx) => {
      for (const id of new Set(ids)) {
        const d = await tx.deposit.findUnique({ where: { id }, include: { member: { select: { name: true } } } });
        if (!d || d.status !== 'PENDING') throw new ApiError('ALREADY_DECIDED', 'One of these was already decided. Refresh and try again.');
        if (why) await wallet.rejectDeposit(tx, id, adminId, why);
        else await wallet.approveDeposit(tx, id, adminId);
        await audit(tx, adminId, why ? 'Rejected deposit' : 'Approved deposit', `${d.reference} · ${d.member.name} · ${formatUsd(d.amount)}`, 'PENDING', why ? 'REJECTED' : 'APPROVED', why, id);
      }
    },
    { timeout: 60_000 },
  );
}

export async function listMethods() {
  const rows = await prisma.depositAccount.findMany({ orderBy: { sortOrder: 'asc' } });
  return rows.map((a) => ({
    id: a.id,
    kind: a.kind === 'BANK' ? ('bank' as const) : ('mobile' as const),
    name: a.name,
    short: a.short,
    accountName: a.kind === 'BANK' ? a.accountName : a.merchantName,
    number: a.kind === 'BANK' ? a.accountNumber : a.merchant,
    branch: a.branch,
    enabled: a.active,
  }));
}

export type MethodIn = { id: string; kind: 'mobile' | 'bank'; name: string; short: string; accountName: string; number: string; branch: string; enabled: boolean };

export async function saveMethod(adminId: string, m: MethodIn) {
  if (m.name.trim().length < 2) throw new ApiError('VALIDATION', 'Enter the name.');
  if (m.number.trim().length < 3) throw new ApiError('VALIDATION', m.kind === 'bank' ? 'Enter the account number.' : 'Enter the merchant number.');
  if (m.kind === 'bank' && m.accountName.trim().length < 2) throw new ApiError('VALIDATION', 'Enter the account name.');
  const name = m.name.trim();
  const fields =
    m.kind === 'bank' ? { accountName: m.accountName.trim(), accountNumber: m.number.trim(), branch: m.branch.trim() } : { merchantName: m.accountName.trim(), merchant: m.number.trim() };
  const data = { name, short: m.short.trim() || name.slice(0, 2), active: m.enabled, ...fields };
  await prisma.$transaction(async (tx) => {
    const existing = m.id ? await tx.depositAccount.findUnique({ where: { id: m.id } }) : null;
    if (existing) {
      const num = existing.kind === 'BANK' ? existing.accountNumber : existing.merchant;
      await tx.depositAccount.update({ where: { id: existing.id }, data });
      await audit(tx, adminId, 'Changed payment method', name, `${existing.name} · ${num} · ${existing.active ? 'on' : 'off'}`, `${name} · ${m.number.trim()} · ${m.enabled ? 'on' : 'off'}`, null, existing.id);
    } else {
      const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 20) || 'method';
      const count = await tx.depositAccount.count();
      const key = (await tx.depositAccount.findUnique({ where: { key: base } })) ? `${base}${count + 1}` : base;
      const created = await tx.depositAccount.create({ data: { ...data, kind: m.kind === 'bank' ? 'BANK' : 'MOBILE', key, sortOrder: count } });
      await audit(tx, adminId, 'Added payment method', name, null, `${name} · ${m.number.trim()}`, null, created.id);
    }
  });
}

// ---------- Withdrawals ----------

export type WithdrawalStatus = 'PENDING' | 'APPROVED' | 'PAID' | 'REJECTED';

async function withdrawalRows(where: Prisma.WithdrawalWhereInput, order: 'asc' | 'desc') {
  const rows = await prisma.withdrawal.findMany({ where, orderBy: { createdAt: order }, take: 200, include: { member: { select: { id: true, name: true } } } });
  const bal = await balances([...new Set(rows.map((w) => w.memberId))]);
  return rows.map((w) => ({
    id: w.id,
    member: mini(w.member),
    method: w.method,
    // The admin needs the full number to send the money.
    number: w.number,
    amount: w.amount,
    fee: w.fee,
    receive: w.amount - w.fee,
    balanceAfter: bal.get(w.memberId) ?? 0n,
    status: w.status,
    payoutRef: w.payoutRef,
    reason: w.rejectReason,
    at: iso(w.createdAt),
  }));
}

export async function listWithdrawals(status: WithdrawalStatus) {
  const [rows, grouped] = await Promise.all([withdrawalRows({ status }, 'desc'), prisma.withdrawal.groupBy({ by: ['status'], _count: true })]);
  const counts = { PENDING: 0, APPROVED: 0, PAID: 0, REJECTED: 0 };
  for (const g of grouped) counts[g.status] = g._count;
  return { rows, counts };
}

/** Approve several at once (§4.7). All or none: each one must still be PENDING. */
export async function approveWithdrawals(adminId: string, ids: string[]) {
  await prisma.$transaction(async (tx) => {
    for (const id of ids) {
      const w = await tx.withdrawal.findUnique({ where: { id }, include: { member: { select: { name: true } } } });
      if (!w || w.status !== 'PENDING') throw new ApiError('ALREADY_DECIDED', 'One of these was already decided. Refresh and try again.');
      await wallet.approveWithdrawal(tx, id, adminId);
      await audit(tx, adminId, 'Approved withdrawal', `${w.member.name} · ${formatUsd(w.amount)}`, 'PENDING', 'APPROVED', null, id);
    }
  });
}

export async function payWithdrawal(adminId: string, id: string, payoutRef: string) {
  const ref = payoutRef.trim().toUpperCase();
  if (!/^[A-Z0-9-]{4,30}$/.test(ref)) throw new ApiError('VALIDATION', 'Enter the payout reference (4–30 letters or numbers).');
  await prisma.$transaction(async (tx) => {
    const w = await tx.withdrawal.findUnique({ where: { id }, include: { member: { select: { name: true } } } });
    if (!w) throw new ApiError('NOT_FOUND', 'Withdrawal not found');
    if (w.status !== 'APPROVED') throw new ApiError('ALREADY_DECIDED', 'Only approved withdrawals can be marked paid.');
    await wallet.payWithdrawal(tx, id, adminId, ref);
    await audit(tx, adminId, 'Paid withdrawal', `${w.member.name} · ${formatUsd(w.amount - w.fee)} to ${w.method}`, 'APPROVED', `PAID · ${ref}`, null, id);
  });
}

export async function rejectWithdrawal(adminId: string, id: string, reason: string) {
  const why = reasonOk(reason);
  await prisma.$transaction(async (tx) => {
    const w = await tx.withdrawal.findUnique({ where: { id }, include: { member: { select: { name: true } } } });
    if (!w) throw new ApiError('NOT_FOUND', 'Withdrawal not found');
    if (w.status !== 'PENDING' && w.status !== 'APPROVED') throw new ApiError('ALREADY_DECIDED', 'This withdrawal was already finished.');
    await wallet.rejectWithdrawal(tx, id, adminId, why);
    await audit(tx, adminId, 'Rejected withdrawal', `${w.member.name} · ${formatUsd(w.amount)}`, w.status, 'REJECTED', why, id);
  });
}

/** Reject several at once with one reason; each gets its full amount back. All or none. */
export async function rejectWithdrawals(adminId: string, ids: string[], reason: string) {
  const why = reasonOk(reason);
  await prisma.$transaction(
    async (tx) => {
      for (const id of new Set(ids)) {
        const w = await tx.withdrawal.findUnique({ where: { id }, include: { member: { select: { name: true } } } });
        if (!w || (w.status !== 'PENDING' && w.status !== 'APPROVED')) throw new ApiError('ALREADY_DECIDED', 'One of these was already finished. Refresh and try again.');
        await wallet.rejectWithdrawal(tx, id, adminId, why);
        await audit(tx, adminId, 'Rejected withdrawal', `${w.member.name} · ${formatUsd(w.amount)}`, w.status, 'REJECTED', why, id);
      }
    },
    { timeout: 60_000 },
  );
}

// ---------- Withdraw methods (§4.7) ----------

export async function listWithdrawMethods() {
  const rows = await prisma.withdrawMethod.findMany({ orderBy: { sortOrder: 'asc' } });
  return rows.map((m) => ({ id: m.id, name: m.name, enabled: m.active }));
}

/**
 * Add or change a method. A rename also updates members who saved that method, so their
 * withdrawals keep working; members on a method that is turned off must pick another one.
 */
export async function saveWithdrawMethod(adminId: string, m: { id: string; name: string; enabled: boolean }) {
  const name = m.name.trim().replace(/\s+/g, ' ');
  if (name.length < 2) throw new ApiError('VALIDATION', 'Enter the name.');
  await prisma.$transaction(async (tx) => {
    const clash = await tx.withdrawMethod.findFirst({ where: { name: { equals: name, mode: 'insensitive' }, ...(m.id ? { id: { not: m.id } } : {}) } });
    if (clash) throw new ApiError('VALIDATION', 'A method with this name already exists.');
    const existing = m.id ? await tx.withdrawMethod.findUnique({ where: { id: m.id } }) : null;
    if (existing) {
      await tx.withdrawMethod.update({ where: { id: existing.id }, data: { name, active: m.enabled } });
      if (existing.name !== name) await tx.member.updateMany({ where: { withdrawMethod: existing.name }, data: { withdrawMethod: name } });
      await audit(tx, adminId, 'Changed withdraw method', name, `${existing.name} · ${existing.active ? 'on' : 'off'}`, `${name} · ${m.enabled ? 'on' : 'off'}`, null, existing.id);
    } else {
      const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 20) || 'method';
      const count = await tx.withdrawMethod.count();
      const key = (await tx.withdrawMethod.findUnique({ where: { key: base } })) ? `${base}${count + 1}` : base;
      const created = await tx.withdrawMethod.create({ data: { key, name, active: m.enabled, sortOrder: count } });
      await audit(tx, adminId, 'Added withdraw method', name, null, `${name} · ${m.enabled ? 'on' : 'off'}`, null, created.id);
    }
  });
}

export async function moveWithdrawMethod(adminId: string, id: string, dir: -1 | 1) {
  await prisma.$transaction(async (tx) => {
    const rows = await tx.withdrawMethod.findMany({ orderBy: { sortOrder: 'asc' } });
    const i = rows.findIndex((r) => r.id === id);
    if (i < 0) throw new ApiError('NOT_FOUND', 'Method not found');
    const j = i + dir;
    if (j < 0 || j >= rows.length) return;
    [rows[i], rows[j]] = [rows[j], rows[i]];
    for (const [n, r] of rows.entries()) await tx.withdrawMethod.update({ where: { id: r.id }, data: { sortOrder: n } });
    await audit(tx, adminId, 'Moved withdraw method', rows[j].name, String(i + 1), String(j + 1));
  });
}

// ---------- Settings ----------

export async function getSettings() {
  const s = await loadSettings();
  const thisMonday = weekStartOf(dayOf());
  const [days, nextDays] = await Promise.all([weekAmounts(prisma, thisMonday), weekAmounts(prisma, addDays(thisMonday, 7))]);
  return {
    inviteReward: s.inviteReward,
    /** Referral levels (§4.5.1): each with its on/off switch and amount. */
    inviteLevels: inviteLevels(s),
    housePurchaseCode: s.housePurchaseCode,
    depositMinimum: s.depositMinimum,
    withdraw: { minimum: s.withdrawMinimum, dailyLimit: s.withdrawDailyLimit, holdDays: s.newAccountHoldDays, feePercent: s.withdrawFeePercent },
    notes: { deposit: s.depositNote, withdraw: s.withdrawNote },
    /** Open = members can send new deposits / withdrawal requests (the admin can pause each). */
    pages: { deposits: s.depositsOpen, withdrawals: s.withdrawalsOpen },
    /** days / nextDays: Mon–Sun of this week and next week (next = this week's unless set on its own). */
    daily: { enabled: s.dailyEnabled, missedRule: s.missedDayRule, weeklyTotal: sumAmounts(days), days, nextDays, thisWeekStart: thisMonday },
    leaderboard: { enabled: s.leaderboardEnabled, periods: s.leaderboardPeriods, size: s.leaderboardSize, hideFlagged: s.leaderboardHideFlagged },
    supportWhatsApp: s.supportWhatsApp,
    whatsappGroupUrl: s.whatsappGroupUrl,
    social: s.socialLinks,
    sessionTimeoutMinutes: s.sessionTimeoutMinutes,
  };
}
export type AdminSettings = Awaited<ReturnType<typeof getSettings>>;
/** What the admin sends for the daily reward: the 7 day amounts (Mon–Sun) and which week they are for. */
export type DailyChange = { enabled: boolean; missedRule: AdminSettings['daily']['missedRule']; days: bigint[]; week: 'this' | 'next' };
/** The 3 referral levels, saved together with the admin's required reason (audit log). */
export type InviteLevelsChange = { levels: { on: boolean; amount: bigint }[]; reason: string };
export type SettingsChange = Partial<Omit<AdminSettings, 'daily' | 'inviteLevels'>> & { daily?: DailyChange; inviteLevels?: InviteLevelsChange };

const describe = (v: unknown): string =>
  typeof v === 'bigint' ? formatUsd(v) : Array.isArray(v) ? v.join(', ') : typeof v === 'object' && v ? JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? formatUsd(x) : x)) : String(v);
/** At most 2 decimals, e.g. 5, 2.5, 0.25. */
const twoDecimals = (p: number) => Math.abs(Math.round(p * 100) - p * 100) < 1e-6;

/** Save part of the settings. Each changed value gets its own audit line with before/after. */
export async function saveSettings(adminId: string, change: SettingsChange, label: string) {
  const c = change;
  if (c.withdraw) {
    const w = c.withdraw;
    if (w.minimum <= 0n || w.dailyLimit < w.minimum) throw new ApiError('VALIDATION', 'The daily limit must be at least the minimum.');
    if (w.feePercent < 0 || w.feePercent > 50 || !twoDecimals(w.feePercent)) throw new ApiError('VALIDATION', 'Commission must be between 0 and 50%, with at most 2 decimals.');
    if (!Number.isInteger(w.holdDays) || w.holdDays < 0 || w.holdDays > 90) throw new ApiError('VALIDATION', 'Hold must be 0–90 days.');
  }
  if (c.depositMinimum !== undefined && (c.depositMinimum < 100n || c.depositMinimum % 100n !== 0n)) throw new ApiError('VALIDATION', 'The minimum deposit must be at least $0.01, in whole cents.');
  if (c.inviteReward !== undefined && c.inviteReward < 0n) throw new ApiError('VALIDATION', 'The invite reward can’t be negative.');
  if (c.inviteLevels) {
    if (c.inviteLevels.levels.length !== 3 || c.inviteLevels.levels.some((l) => l.amount < 0n)) throw new ApiError('VALIDATION', 'Set an amount (0 or more) for each of the 3 levels.');
    if (c.inviteLevels.reason.trim().length < 3) throw new ApiError('VALIDATION', 'Enter the reason for these changes.');
  }
  if (c.housePurchaseCode !== undefined) {
    if (!INVITE_CODE_PATTERN.test(c.housePurchaseCode)) throw new ApiError('VALIDATION', 'The RoomPay code has 6 letters and numbers, without 0, O, 1, I or L.');
    if ((await prisma.member.findUnique({ where: { inviteCode: c.housePurchaseCode } })) || (await prisma.package.findUnique({ where: { code: c.housePurchaseCode } }))) throw new ApiError('VALIDATION', 'A member already has this code. Pick another one.');
  }
  if (c.daily && (c.daily.days.length !== 7 || c.daily.days.some((d) => d < 0n))) throw new ApiError('VALIDATION', 'Set an amount (0 or more) for each of the 7 days.');
  if (c.leaderboard && c.leaderboard.periods.length === 0) throw new ApiError('VALIDATION', 'Show at least one period.');
  if (c.supportWhatsApp !== undefined && !/^\d{8,15}$/.test(c.supportWhatsApp))
    throw new ApiError('VALIDATION', 'WhatsApp number: digits only, with the country code (e.g. 252631234567).');
  if (c.sessionTimeoutMinutes !== undefined && (!Number.isInteger(c.sessionTimeoutMinutes) || c.sessionTimeoutMinutes < 5 || c.sessionTimeoutMinutes > 240))
    throw new ApiError('VALIDATION', 'Session timeout must be 5–240 minutes.');

  const before = await getSettings();
  const data: Prisma.SettingsUpdateInput = {};
  if (c.inviteReward !== undefined) data.inviteReward = c.inviteReward;
  if (c.inviteLevels) {
    const [l1, l2, l3] = c.inviteLevels.levels;
    Object.assign(data, { inviteL1On: l1.on, inviteReward: l1.amount, inviteL2On: l2.on, inviteRewardL2: l2.amount, inviteL3On: l3.on, inviteRewardL3: l3.amount });
  }
  if (c.housePurchaseCode !== undefined) data.housePurchaseCode = c.housePurchaseCode;
  if (c.depositMinimum !== undefined) data.depositMinimum = c.depositMinimum;
  if (c.withdraw) {
    Object.assign(data, { withdrawMinimum: c.withdraw.minimum, withdrawDailyLimit: c.withdraw.dailyLimit, newAccountHoldDays: c.withdraw.holdDays, withdrawFeeBp: Math.round(c.withdraw.feePercent * 100) });
  }
  if (c.notes) Object.assign(data, { depositNote: c.notes.deposit.trim(), withdrawNote: c.notes.withdraw.trim() });
  if (c.pages) Object.assign(data, { depositsOpen: c.pages.deposits, withdrawalsOpen: c.pages.withdrawals });
  if (c.daily) Object.assign(data, { dailyEnabled: c.daily.enabled, missedDayRule: c.daily.missedRule });
  if (c.leaderboard) {
    Object.assign(data, { leaderboardEnabled: c.leaderboard.enabled, leaderboardPeriods: c.leaderboard.periods, leaderboardSize: c.leaderboard.size, leaderboardHideFlagged: c.leaderboard.hideFlagged });
  }
  if (c.supportWhatsApp !== undefined) data.supportWhatsApp = c.supportWhatsApp;
  if (c.whatsappGroupUrl !== undefined) data.whatsappGroupUrl = c.whatsappGroupUrl.trim();
  if (c.social) data.social = c.social;
  if (c.sessionTimeoutMinutes !== undefined) data.sessionTimeoutMinutes = c.sessionTimeoutMinutes;

  await prisma.$transaction(async (tx) => {
    await tx.settings.update({ where: { id: 1 }, data });
    // The 7 day amounts apply from this week's or next week's Monday (§4.6), and to every week
    // after it until the admin sets another one.
    if (c.daily) {
      const was = c.daily.week === 'next' ? before.daily.nextDays : before.daily.days;
      if (c.daily.days.some((d, i) => d !== was[i])) {
        const weekStart = c.daily.week === 'next' ? addDays(weekStartOf(dayOf()), 7) : weekStartOf(dayOf());
        const row = { dayAmounts: c.daily.days, weeklyTotal: sumAmounts(c.daily.days) };
        await tx.weeklyReward.upsert({ where: { weekStart }, update: row, create: { weekStart, ...row } });
      }
    }
    // Referral levels: one audit line with the admin's reason.
    if (c.inviteLevels) {
      const show = (ls: { on: boolean; amount: bigint }[]) => ls.map((l, i) => `L${i + 1} ${l.on ? formatUsd(l.amount) : 'off'}`).join(' · ');
      const b = show(before.inviteLevels);
      const a = show(c.inviteLevels.levels);
      if (b !== a) await audit(tx, adminId, 'Changed setting', `${label} · invite levels`, b, a, c.inviteLevels.reason.trim());
    }
    for (const [k, v] of Object.entries(c) as [keyof AdminSettings, unknown][]) {
      if (k === 'inviteLevels') continue;
      // Daily: compare the same fields on both sides (the week the admin saved).
      const d = c.daily;
      const b = describe(k === 'daily' && d ? { enabled: before.daily.enabled, missedRule: before.daily.missedRule, week: d.week, days: d.week === 'next' ? before.daily.nextDays : before.daily.days } : before[k]);
      const a = describe(k === 'daily' && d ? { enabled: d.enabled, missedRule: d.missedRule, week: d.week, days: d.days } : v);
      if (b !== a) await audit(tx, adminId, 'Changed setting', `${label} · ${k}`, b, a);
    }
  });
}

// ---------- Daily rewards & leaderboard ----------

export async function getRewardStats() {
  const t0 = startOfDayAt(dayOf());
  const since = (d: Date) => sumAmount({ type: 'DAILY_REWARD', createdAt: { gte: d } });
  const [today, week, month, settings] = await Promise.all([since(t0), since(new Date(Date.now() - 7 * DAY)), since(new Date(Date.now() - 30 * DAY)), getSettings()]);
  return { today, week, month, dailyAmount: settings.daily.days[weekdayIndex(dayOf())] };
}

export async function getLeaderboard(period: 'today' | 'week' | 'month' | 'all') {
  const s = await loadSettings();
  const since = periodStart(period) ?? new Date(0);
  // Same as the members' leaderboard: only friends who bought a package (paid invite rewards, §4.8).
  const rows = await prisma.$queryRaw<{ id: string; invites: bigint }[]>`
    SELECT i.id, COUNT(t.id)::bigint AS invites
    FROM transactions t JOIN members i ON i.id = t."memberId"
    WHERE t.type = 'REFERRAL_REWARD' AND t.level = 1 AND t."createdAt" >= ${since} AND (${!s.leaderboardHideFlagged} OR i.flagged = false)
    GROUP BY i.id ORDER BY invites DESC, MIN(t."createdAt") ASC LIMIT ${s.leaderboardSize}`;
  const ids = rows.map((r) => r.id);
  const [members, earned, pkgs] = await Promise.all([
    prisma.member.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } }),
    prisma.transaction.groupBy({ by: ['memberId'], where: { memberId: { in: ids }, type: 'REFERRAL_REWARD', level: 1, createdAt: { gte: since } }, _sum: { amount: true } }),
    prisma.package.findMany({ where: { memberId: { in: ids } }, select: { memberId: true, tier: true, price: true } }),
  ]);
  return rows.map((r, i) => ({
    rank: i + 1,
    id: r.id,
    name: members.find((m) => m.id === r.id)?.name ?? 'Member',
    topTier: pkgs.filter((p) => p.memberId === r.id).sort(byPriceDesc)[0]?.tier ?? null,
    invites: Number(r.invites),
    earned: earned.find((e) => e.memberId === r.id)?._sum.amount ?? 0n,
  }));
}

// ---------- Notifications (announcements) ----------

export type Audience = { kind: 'all' } | { kind: 'tier'; tier: Tier } | { kind: 'member'; id: string; name: string };

const audienceWhere = (a: Audience): Prisma.MemberWhereInput =>
  a.kind === 'all' ? { suspended: false } : a.kind === 'tier' ? { suspended: false, packages: { some: { tier: a.tier } } } : { id: a.id };

export const audienceSize = (a: Audience) => prisma.member.count({ where: audienceWhere(a) });

export async function searchMembers(q: string) {
  const needle = q.trim();
  if (needle.length < 2) return [];
  return prisma.member.findMany({
    where: { OR: [{ name: { contains: needle, mode: 'insensitive' } }, { email: { contains: needle.toLowerCase() } }] },
    take: 6,
    select: { id: true, name: true, email: true },
  });
}

/**
 * An announcement: an in-app notification for each member in the audience (push goes out from
 * these once Firebase is set up). No SMS (§4.9).
 */
export async function sendNotification(adminId: string, input: { audience: Audience; title: string; body: string; channels: ('push' | 'inApp')[] }) {
  if (input.title.trim().length < 3) throw new ApiError('VALIDATION', 'Write a title.');
  if (input.body.trim().length < 5) throw new ApiError('VALIDATION', 'Write the message.');
  if (input.channels.length === 0) throw new ApiError('VALIDATION', 'Pick at least one channel.');
  const label = input.audience.kind === 'all' ? 'All members' : input.audience.kind === 'tier' ? TIER_NAMES[input.audience.tier] : input.audience.name;
  const members = await prisma.member.findMany({ where: audienceWhere(input.audience), select: { id: true } });
  const title = input.title.trim();
  const body = input.body.trim();
  return prisma.$transaction(async (tx) => {
    await tx.notification.createMany({ data: members.map((m) => ({ memberId: m.id, kind: 'announcement', values: { title, body } })) });
    const b = await tx.broadcast.create({ data: { adminId, title, body, audience: label, reach: members.length, channels: input.channels } });
    await audit(tx, adminId, 'Sent notification', label, null, title);
    return { id: b.id, title, body, audience: label, reach: members.length, channels: input.channels, at: iso(b.createdAt) };
  });
}

export async function listSent() {
  const rows = await prisma.broadcast.findMany({ orderBy: { createdAt: 'desc' }, take: 100 });
  return rows.map((b) => ({ id: b.id, title: b.title, body: b.body, audience: b.audience, reach: b.reach, channels: b.channels, at: iso(b.createdAt) }));
}

// ---------- Posters ----------

export async function listPosters() {
  const rows = await prisma.poster.findMany({ orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }] });
  return rows.map((p) => ({ id: p.id, title: p.title, imageUrl: p.imageUrl, link: p.link ?? '', active: p.active, order: p.sortOrder }));
}

function checkLink(link: string) {
  const l = link.trim();
  if (l && !l.startsWith('/') && !/^https:\/\/[^\s]+$/.test(l)) throw new ApiError('VALIDATION', 'The link must be an app path like /packages or a web address starting with https://');
}

export async function addPoster(adminId: string, p: { title: string; imageUrl: string; link: string }) {
  if (p.title.trim().length < 3) throw new ApiError('VALIDATION', 'Write a short description (read aloud by screen readers).');
  if (!p.imageUrl) throw new ApiError('VALIDATION', 'Choose an image.');
  // Only a real web address (an uploaded image), never a link that exists in one browser only.
  if (!/^https?:\/\/\S+$/.test(p.imageUrl)) throw new ApiError('VALIDATION', 'Upload the image first.');
  checkLink(p.link);
  await prisma.$transaction(async (tx) => {
    const last = await tx.poster.aggregate({ _max: { sortOrder: true } });
    const created = await tx.poster.create({ data: { title: p.title.trim(), imageUrl: p.imageUrl, link: p.link.trim() || null, sortOrder: (last._max.sortOrder ?? 0) + 1 } });
    await audit(tx, adminId, 'Added poster', created.title, null, 'shown', null, created.id);
  });
}

export async function updatePoster(adminId: string, id: string, change: { title?: string; link?: string; active?: boolean }) {
  if (change.link !== undefined) checkLink(change.link);
  await prisma.$transaction(async (tx) => {
    const p = await tx.poster.findUnique({ where: { id } });
    if (!p) throw new ApiError('NOT_FOUND', 'Poster not found');
    const show = (x: { title: string; link: string | null; active: boolean }) => `${x.title} · ${x.link || 'no link'} · ${x.active ? 'shown' : 'hidden'}`;
    const after = await tx.poster.update({
      where: { id },
      data: { title: change.title?.trim(), link: change.link === undefined ? undefined : change.link.trim() || null, active: change.active },
    });
    await audit(tx, adminId, 'Changed poster', after.title, show(p), show(after), null, id);
  });
}

export async function movePoster(adminId: string, id: string, dir: -1 | 1) {
  await prisma.$transaction(async (tx) => {
    const list = await tx.poster.findMany({ orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }] });
    const i = list.findIndex((p) => p.id === id);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= list.length) return;
    // Renumber the whole list, so equal numbers can't get stuck.
    [list[i], list[j]] = [list[j], list[i]];
    for (const [n, p] of list.entries()) await tx.poster.update({ where: { id: p.id }, data: { sortOrder: n + 1 } });
    await audit(tx, adminId, 'Reordered posters', list[j].title, String(i + 1), String(j + 1), null, id);
  });
}

export async function deletePoster(adminId: string, id: string) {
  await prisma.$transaction(async (tx) => {
    const p = await tx.poster.findUnique({ where: { id } });
    if (!p) return;
    await tx.poster.delete({ where: { id } });
    await audit(tx, adminId, 'Deleted poster', p.title, 'shown', null, null, id);
  });
}

// ---------- Audit log ----------

export async function listAudit(q: string) {
  const needle = q.trim();
  const rows = await prisma.auditLog.findMany({
    where: needle
      ? { OR: [{ action: { contains: needle, mode: 'insensitive' } }, { entity: { contains: needle, mode: 'insensitive' } }, { reason: { contains: needle, mode: 'insensitive' } }] }
      : {},
    orderBy: { createdAt: 'desc' },
    take: 200,
  });
  const admins = await prisma.admin.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.adminId))] } }, select: { id: true, name: true } });
  const text = (v: unknown) => (v === null || v === undefined ? null : typeof v === 'string' ? v : JSON.stringify(v));
  return rows.map((r) => ({
    id: r.id,
    admin: admins.find((a) => a.id === r.adminId)?.name ?? (r.adminId === 'dev' ? 'Test mode' : 'System'),
    action: r.action,
    target: r.entity,
    before: text(r.before),
    after: text(r.after),
    reason: r.reason,
    at: iso(r.createdAt),
  }));
}
