import { ApiError } from '../lib/errors.ts';
import { prisma, type Tx } from '../lib/prisma.ts';
import { dayOf, weekStartOf } from '../lib/time.ts';
import { addTx, lockMember } from './ledger.ts';
import { loadSettings } from './settings.ts';

type Db = Tx | typeof prisma;

/**
 * Daily reward (CLAUDE.md §4.6). The admin sets 7 day amounts (Day 1 – Day 7). Each member gets
 * ONE round of 7 days, ever (owner's choice, Dec 2026). The day only moves on when the member
 * collects: their next day is Day (claims so far + 1), so a missed calendar day is never lost and
 * never skipped. After Day 7 is collected the daily reward is finished for that member.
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

/** The member's progress: claims so far (0–7) and whether one was made today (Somalia time). */
async function progressOf(db: Db, memberId: string, today = dayOf()) {
  const [count, todays] = await Promise.all([
    db.dailyClaim.count({ where: { memberId } }),
    db.dailyClaim.findUnique({ where: { memberId_day: { memberId, day: today } } }),
  ]);
  return { count, claimedToday: !!todays };
}

export async function daily(memberId: string) {
  const [days, p, s] = await Promise.all([weekAmounts(prisma, weekStartOf(dayOf())), progressOf(prisma, memberId), loadSettings()]);
  const count = Math.min(p.count, 7);
  const finished = count >= 7;
  // The day shown: the one collected today, or else the next one to collect.
  const todayIndex = Math.min(p.claimedToday ? count - 1 : count, 6);
  return {
    /** False while the admin has the daily reward switched off: the apps hide it. */
    enabled: s.dailyEnabled,
    /** True once all 7 days are collected: the apps hide the daily reward for good. */
    finished,
    /** Kept for older apps: there are no missed days any more (the day waits for the member). */
    missedRule: s.missedDayRule,
    missedClaimable: [] as number[],
    weeklyTotal: sumAmounts(days),
    /** The amount of the day shown; each day number can have its own (Day 1 – Day 7). */
    dailyAmount: days[todayIndex],
    dayAmounts: days,
    todayIndex,
    claimedToday: p.claimedToday,
    claimedDays: Array.from({ length: count }, (_x, i) => i),
    canClaim: s.dailyEnabled && !finished && !p.claimedToday && days[todayIndex] > 0n,
  };
}

/**
 * Collect the member's next day (Day claims-so-far + 1). One claim per member per calendar day;
 * the unique key backs this up. dayIndex is accepted from older apps but must be that next day.
 */
export async function claimDaily(tx: Tx, memberId: string, dayIndex?: number) {
  await lockMember(tx, memberId);
  if (!(await loadSettings(tx)).dailyEnabled) throw new ApiError('NOT_AVAILABLE', 'The daily reward is switched off');
  const today = dayOf();
  const p = await progressOf(tx, memberId, today);
  if (p.count >= 7) throw new ApiError('NOT_AVAILABLE', 'All 7 days are collected');
  if (p.claimedToday) throw new ApiError('ALREADY_CLAIMED', 'Already claimed today');
  const index = p.count;
  if (dayIndex !== undefined && dayIndex !== index) throw new ApiError('NOT_AVAILABLE', 'This day can’t be claimed');
  const amount = (await weekAmounts(tx, weekStartOf(today)))[index];
  if (amount <= 0n) throw new ApiError('NOT_AVAILABLE', 'No daily reward for this day');
  await tx.dailyClaim.create({ data: { memberId, day: today, amount } });
  await addTx(tx, { memberId, type: 'DAILY_REWARD', amount, day: index + 1 });
  return { amount };
}
