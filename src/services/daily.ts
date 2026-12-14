import { ApiError } from '../lib/errors.ts';
import { prisma, type Tx } from '../lib/prisma.ts';
import { addDays, dayOf, weekStartOf } from '../lib/time.ts';
import { addTx, lockMember } from './ledger.ts';
import { loadSettings } from './settings.ts';

type Db = Tx | typeof prisma;

/**
 * Daily reward (CLAUDE.md §4.6). The admin sets 7 day amounts (Day 1 – Day 7). Each member has
 * their own 7-day cycle counted from the day they signed up (Somalia time): the sign-up day is
 * Day 1, the next day Day 2 … Day 7, then a new cycle starts at Day 1 (owner's choice, Dec 2026).
 * The amounts saved for the current calendar week (Monday) apply to every claim; old weeks saved
 * as only a total pay total ÷ 7 each day (half rounded up): $0.10 → $0.0143.
 */
export const dailyAmountOf = (weekly: bigint) => (weekly * 2n + 7n) / 14n;

/** The 7 day amounts (Day 1 – Day 7) saved for the calendar week starting on weekStart. */
export async function weekAmounts(db: Db, weekStart: Date): Promise<bigint[]> {
  const w = await db.weeklyReward.findFirst({ where: { weekStart: { lte: weekStart } }, orderBy: { weekStart: 'desc' } });
  if (!w) return Array<bigint>(7).fill(0n);
  return w.dayAmounts.length === 7 ? w.dayAmounts : Array<bigint>(7).fill(dailyAmountOf(w.weeklyTotal));
}

export const sumAmounts = (days: bigint[]) => days.reduce((a, b) => a + b, 0n);

const DAY_MS = 86_400_000;

/** Where a member is in their own 7-day cycle today: 0 = Day 1 … 6 = Day 7, and the cycle's first day. */
export function cycleOf(signedUpAt: Date, today = dayOf()) {
  const elapsed = Math.max(0, Math.round((today.getTime() - dayOf(signedUpAt).getTime()) / DAY_MS));
  const index = elapsed % 7;
  return { index, start: addDays(today, -index) };
}

export async function daily(memberId: string) {
  const today = dayOf();
  const m = await prisma.member.findUniqueOrThrow({ where: { id: memberId }, select: { createdAt: true } });
  const { index: todayIndex, start } = cycleOf(m.createdAt, today);
  const [days, claims, s] = await Promise.all([
    weekAmounts(prisma, weekStartOf(today)),
    prisma.dailyClaim.findMany({ where: { memberId, day: { gte: start, lte: today } } }),
    loadSettings(),
  ]);
  const claimedDays = claims.map((c) => Math.round((c.day.getTime() - start.getTime()) / DAY_MS)).sort();
  // Every member can claim, with or without a package (owner's choice, Dec 2026, §4.6).
  const can = s.dailyEnabled;
  return {
    /** False while the admin has the daily reward switched off: the apps hide it. */
    enabled: s.dailyEnabled,
    missedRule: s.missedDayRule,
    /** Earlier days of the member's current cycle they can still claim (rule CLAIM_UNTIL_WEEK_END). */
    missedClaimable:
      can && s.missedDayRule === 'CLAIM_UNTIL_WEEK_END' ? days.map((_a, i) => i).filter((i) => i < todayIndex && days[i] > 0n && !claimedDays.includes(i)) : [],
    weeklyTotal: sumAmounts(days),
    /** Today's amount; each day of the cycle can have its own (dayAmounts, Day 1 – Day 7). */
    dailyAmount: days[todayIndex],
    dayAmounts: days,
    todayIndex,
    claimedToday: claimedDays.includes(todayIndex),
    claimedDays,
    canClaim: can && days[todayIndex] > 0n,
  };
}

/**
 * Claim a day's reward: today, or (when the admin's missed-day rule is CLAIM_UNTIL_WEEK_END) an
 * earlier day of the member's current 7-day cycle. dayIndex is 0 = Day 1 … 6 = Day 7. One claim
 * per member per calendar day; the unique key backs this up.
 */
export async function claimDaily(tx: Tx, memberId: string, dayIndex?: number) {
  await lockMember(tx, memberId);
  if (!(await loadSettings(tx)).dailyEnabled) throw new ApiError('NOT_AVAILABLE', 'The daily reward is switched off');
  const today = dayOf();
  const m = await tx.member.findUniqueOrThrow({ where: { id: memberId }, select: { createdAt: true } });
  const { index: todayIndex, start } = cycleOf(m.createdAt, today);
  const index = dayIndex ?? todayIndex;
  if (index !== todayIndex) {
    const s = await loadSettings(tx);
    if (s.missedDayRule !== 'CLAIM_UNTIL_WEEK_END' || index < 0 || index > todayIndex) throw new ApiError('NOT_AVAILABLE', 'This day can’t be claimed');
  }
  const day = addDays(start, index);
  if (await tx.dailyClaim.findUnique({ where: { memberId_day: { memberId, day } } })) throw new ApiError('ALREADY_CLAIMED', 'Already claimed today');
  // Each day number pays its own amount, also a missed day claimed later in the cycle. The amounts
  // are the ones that apply this calendar week (the ones the member sees), even when the missed
  // day fell in the week before.
  const amount = (await weekAmounts(tx, weekStartOf(today)))[index];
  if (amount <= 0n) throw new ApiError('NOT_AVAILABLE', 'No daily reward for this day');
  await tx.dailyClaim.create({ data: { memberId, day, amount } });
  await addTx(tx, { memberId, type: 'DAILY_REWARD', amount, day: index + 1 });
  return { amount };
}
