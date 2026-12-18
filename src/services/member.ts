import { initialsOf, shortName } from '../lib/codes.ts';
import { ApiError } from '../lib/errors.ts';
import { hashSecret } from '../lib/hash.ts';
import { prisma } from '../lib/prisma.ts';
import { periodStart } from '../lib/time.ts';
import { cleanName } from './auth.ts';
import { daily } from './daily.ts';
import { ownedPackages } from './links.ts';
import { notify } from './notify.ts';
import { checkPin } from './pin.ts';
import { inviteLevels, loadSettings } from './settings.ts';
import { wallet } from './wallet.ts';

// ---------- Profile ----------

export async function profile(memberId: string) {
  const m = await prisma.member.findUniqueOrThrow({ where: { id: memberId } });
  return {
    name: m.name,
    initials: initialsOf(m.name),
    email: m.email,
    emailConfirmed: !!m.emailConfirmedAt,
    pushEnabled: m.pushEnabled,
    withdrawMethod: m.withdrawMethod,
    // Shown in full to the member (owner's choice, Dec 2026).
    withdrawNumber: m.withdrawNumber,
    hasPin: !!m.pinHash,
    inviteCode: m.inviteCode,
  };
}

export type ProfileUpdate = { name?: string; pushEnabled?: boolean };

export async function updateProfile(memberId: string, u: ProfileUpdate) {
  const data: Record<string, unknown> = {};
  if (u.name !== undefined) {
    const name = cleanName(u.name);
    if (name.length < 2 || name.length > 60) throw new ApiError('INVALID_INPUT', 'Enter your full name');
    data.name = name;
  }
  if (u.pushEnabled !== undefined) data.pushEnabled = u.pushEnabled;
  await prisma.member.update({ where: { id: memberId }, data });
  return profile(memberId);
}

/** Where withdrawals are sent. Needs the PIN, and the member is told (security alert). */
export async function setWithdrawNumber(memberId: string, method: string, number: string, pin: string) {
  await checkPin(memberId, pin);
  const account = await prisma.withdrawMethod.findUnique({ where: { key: method } });
  const digits = number.replace(/\D/g, '');
  if (!account || !account.active || digits.length < 7 || digits.length > 15) throw new ApiError('INVALID_INPUT', 'Enter a valid number');
  await prisma.$transaction(async (tx) => {
    await tx.member.update({ where: { id: memberId }, data: { withdrawMethod: account.name, withdrawNumber: number.trim().replace(/\s+/g, ' ') } });
    await notify(tx, memberId, 'withdrawNumberChanged', { method: account.name, number: number.trim().replace(/\s+/g, ' ') });
  });
  return profile(memberId);
}

/** Set the first PIN, or change it (then the current PIN is needed). */
export async function setPin(memberId: string, newPin: string, currentPin?: string) {
  const m = await prisma.member.findUniqueOrThrow({ where: { id: memberId } });
  if (m.pinHash) await checkPin(memberId, currentPin ?? '');
  const pinHash = await hashSecret(newPin);
  await prisma.$transaction(async (tx) => {
    await tx.member.update({ where: { id: memberId }, data: { pinHash, pinTries: 0, pinLockedUntil: null } });
    if (m.pinHash) await notify(tx, memberId, 'pinChanged');
  });
  return profile(memberId);
}

export async function reportProblem(memberId: string, kind: 'deposit' | 'withdrawal', message: string, reference?: string) {
  const r = await prisma.report.create({ data: { memberId, kind, message: message.trim(), reference: reference?.trim() || null } });
  return { id: r.id };
}

// ---------- Home ----------

export async function home(memberId: string) {
  const [m, w, d, pkgs, unread, invited, confirmed, posters] = await Promise.all([
    prisma.member.findUniqueOrThrow({ where: { id: memberId } }),
    wallet(memberId),
    daily(memberId),
    ownedPackages(memberId),
    prisma.notification.count({ where: { memberId, readAt: null } }),
    prisma.member.count({ where: { inviterId: memberId } }),
    prisma.member.count({ where: { inviterId: memberId, firstPurchaseAt: { not: null } } }),
    prisma.poster.findMany({ where: { active: true }, orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }] }),
  ]);
  return {
    member: { fullName: m.name, initials: initialsOf(m.name) },
    unreadNotifications: unread > 0,
    wallet: { available: w.available, pendingDeposits: w.pendingDeposits, totalEarned: w.inviteRewards + w.linkRewards + w.dailyRewards },
    stats: { packages: pkgs.length, confirmedReferrals: confirmed, referralRewards: w.inviteRewards, invited },
    daily: d,
    posters: posters.map((p) => ({ id: p.id, imageUrl: p.imageUrl, title: p.title, link: p.link ?? undefined })),
    packages: pkgs,
    activity: w.history.slice(0, 3),
  };
}

// ---------- Team ----------

export async function team(memberId: string) {
  const invited = await prisma.member.findMany({
    where: { inviterId: memberId },
    orderBy: { createdAt: 'desc' },
    include: { packages: { orderBy: { boughtAt: 'asc' }, take: 1, select: { tier: true } } },
  });
  const rewards = await prisma.transaction.groupBy({
    by: ['sourceMemberId'],
    where: { memberId, type: 'REFERRAL_REWARD', level: 1, sourceMemberId: { in: invited.map((i) => i.id) } },
    _sum: { amount: true },
  });
  const rewardOf = new Map(rewards.map((r) => [r.sourceMemberId, r._sum.amount ?? 0n]));
  const s = await loadSettings();
  // Referral levels (§4.5.1): people 2 and 3 steps down (counts only, no names) and the money from each level.
  const [level2, level3, byLevel] = await Promise.all([
    prisma.member.count({ where: { inviter: { inviterId: memberId } } }),
    prisma.member.count({ where: { inviter: { inviter: { inviterId: memberId } } } }),
    prisma.transaction.groupBy({ by: ['level'], where: { memberId, type: 'REFERRAL_REWARD' }, _sum: { amount: true } }),
  ]);
  const people = [invited.length, level2, level3];
  const levels = inviteLevels(s).map((l, i) => ({
    level: l.level,
    on: l.on,
    amount: l.amount,
    people: people[i],
    earned: byLevel.find((b) => b.level === l.level)?._sum.amount ?? 0n,
  }));
  // No rank while the admin has the leaderboard switched off.
  const lb = s.leaderboardEnabled ? await leaderboard(memberId, 'month', false) : null;
  return {
    members: invited.map((i) => ({
      id: i.id,
      name: i.name,
      initials: initialsOf(i.name),
      tier: i.packages[0]?.tier,
      joinedAt: i.createdAt.toISOString(),
      reward: rewardOf.get(i.id) ?? 0n,
    })),
    rank: lb ? { rank: lb.me.rank, toTop: lb.me.toTop, top: s.leaderboardSize } : null,
    levels,
  };
}

// ---------- Leaderboard (CLAUDE.md §4.8) ----------

export type Period = 'today' | 'week' | 'month' | 'all';
type Row = { id: string; invites: bigint };

/**
 * Ranks members by how many people joined with their link or code in the period, and shows the
 * invite rewards they earned in it. Flagged accounts are left out when the admin says so.
 */
export async function leaderboard(memberId: string, period: Period, check = true) {
  const s = await loadSettings();
  if (check && (!s.leaderboardEnabled || !s.leaderboardPeriods.includes(period))) throw new ApiError('NOT_AVAILABLE', 'This leaderboard is not shown');
  const since = periodStart(period) ?? new Date(0);
  const hide = s.leaderboardHideFlagged;
  // Only invited friends who bought a package count: one paid invite reward each (§4.8,
  // owner's choice Dec 2026), so the count and the money always match. Level 1 only: rewards from
  // the people further down (Levels 2–3) don't count.
  const rows = await prisma.$queryRaw<Row[]>`
    SELECT i.id, COUNT(t.id)::bigint AS invites
    FROM transactions t JOIN members i ON i.id = t."memberId"
    WHERE t.type = 'REFERRAL_REWARD' AND t.level = 1 AND t."createdAt" >= ${since} AND (${!hide} OR i.flagged = false)
    GROUP BY i.id
    ORDER BY invites DESC, MIN(t."createdAt") ASC`;
  const top = rows.slice(0, s.leaderboardSize);
  const ids = top.map((r) => r.id);
  const [members, earned, tiers] = await Promise.all([
    prisma.member.findMany({ where: { id: { in: [...ids, memberId] } } }),
    prisma.transaction.groupBy({ by: ['memberId'], where: { memberId: { in: [...ids, memberId] }, type: 'REFERRAL_REWARD', level: 1, createdAt: { gte: since } }, _sum: { amount: true } }),
    prisma.package.findMany({ where: { memberId: { in: ids } }, select: { memberId: true, price: true, tier: true } }),
  ]);
  const byId = new Map(members.map((m) => [m.id, m]));
  const earnedOf = (id: string) => earned.find((e) => e.memberId === id)?._sum.amount ?? 0n;
  const topTier = (id: string) =>
    tiers.filter((t) => t.memberId === id).sort((a, b) => (a.price < b.price ? 1 : -1))[0]?.tier ?? 'bronze';
  const shown = (id: string) => {
    const m = byId.get(id);
    if (!m) return 'Member';
    // First name + last initial, e.g. "Ahmed M." (no nicknames since Dec 2026, §4.8).
    return shortName(m.name);
  };
  const leaders = top.map((r, i) => ({
    rank: i + 1,
    name: shown(r.id),
    initials: initialsOf(shown(r.id)),
    tier: topTier(r.id),
    invites: Number(r.invites),
    earned: earnedOf(r.id),
  }));
  const myIndex = rows.findIndex((r) => r.id === memberId);
  const mine = myIndex >= 0 ? Number(rows[myIndex].invites) : 0;
  const rank = myIndex >= 0 ? myIndex + 1 : rows.length + 1;
  // How many more invites to reach the last place of the shown list.
  const last = top.length >= s.leaderboardSize ? Number(top[top.length - 1].invites) : 0;
  const toTop = rank <= s.leaderboardSize ? 0 : Math.max(1, last - mine + 1);
  return { leaders, me: { rank, invites: mine, earned: earnedOf(memberId), toTop } };
}

// ---------- Notifications ----------

export async function notifications(memberId: string) {
  const rows = await prisma.notification.findMany({ where: { memberId }, orderBy: { createdAt: 'desc' }, take: 100 });
  return rows.map((n) => ({
    id: n.id,
    kind: n.kind,
    values: n.values as Record<string, string | number>,
    amount: n.amount ?? undefined,
    tier: n.tier ?? undefined,
    at: n.createdAt.toISOString(),
    unread: !n.readAt,
  }));
}

export const markRead = (memberId: string, id: string) => prisma.notification.updateMany({ where: { id, memberId, readAt: null }, data: { readAt: new Date() } });
export const markAllRead = (memberId: string) => prisma.notification.updateMany({ where: { memberId, readAt: null }, data: { readAt: new Date() } });

