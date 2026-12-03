import { ApiError } from '../lib/errors.ts';
import { prisma, type Tx } from '../lib/prisma.ts';
import { addDays, dayOf, weekdayIndex, weekStartOf } from '../lib/time.ts';
import { addTx, lockMember } from './ledger.ts';
import { loadSettings } from './settings.ts';

type Db = Tx | typeof prisma;

/**
 * Daily reward (CLAUDE.md §4.6). The admin sets one weekly total; the newest one set for this
 * week or before applies, so a new 7-day cycle starts by itself every Monday (Somalia time).
 * Daily amount = weekly ÷ 7 to 4 decimals (half rounded up): $0.10 → $0.0143.
 */
export const dailyAmountOf = (weekly: bigint) => (weekly * 2n + 7n) / 14n;

async function weeklyTotal(db: Db, weekStart: Date) {
  const w = await db.weeklyReward.findFirst({ where: { weekStart: { lte: weekStart } }, orderBy: { weekStart: 'desc' } });
  return w?.weeklyTotal ?? 0n;
}

export async function daily(memberId: string) {
  const today = dayOf();
  const start = weekStartOf(today);
  const [weekly, claims, packages] = await Promise.all([
    weeklyTotal(prisma, start),
    prisma.dailyClaim.findMany({ where: { memberId, day: { gte: start, lte: today } } }),
    prisma.package.count({ where: { memberId } }),
  ]);
  const todayIndex = weekdayIndex(today);
  const claimedDays = claims.map((c) => weekdayIndex(c.day)).sort();
  return {
    weeklyTotal: weekly,
    dailyAmount: dailyAmountOf(weekly),
    todayIndex,
    claimedToday: claimedDays.includes(todayIndex),
    claimedDays,
    canClaim: packages > 0 && weekly > 0n,
  };
}

/**
 * Claim a day's reward: today, or (when the admin's missed-day rule is CLAIM_UNTIL_WEEK_END) an
 * earlier day of this week. One claim per member per day; the unique key backs this up.
 */
export async function claimDaily(tx: Tx, memberId: string, dayIndex?: number) {
  await lockMember(tx, memberId);
  if ((await tx.package.count({ where: { memberId } })) === 0) throw new ApiError('NO_ACTIVE_PACKAGE', 'Buy a package first');
  const today = dayOf();
  const start = weekStartOf(today);
  const todayIndex = weekdayIndex(today);
  const index = dayIndex ?? todayIndex;
  if (index !== todayIndex) {
    const s = await loadSettings(tx);
    if (s.missedDayRule !== 'CLAIM_UNTIL_WEEK_END' || index < 0 || index > todayIndex) throw new ApiError('NOT_AVAILABLE', 'This day can’t be claimed');
  }
  const day = addDays(start, index);
  if (await tx.dailyClaim.findUnique({ where: { memberId_day: { memberId, day } } })) throw new ApiError('ALREADY_CLAIMED', 'Already claimed today');
  const amount = dailyAmountOf(await weeklyTotal(tx, start));
  if (amount <= 0n) throw new ApiError('NOT_AVAILABLE', 'No daily reward this week');
  await tx.dailyClaim.create({ data: { memberId, day, amount } });
  await addTx(tx, { memberId, type: 'DAILY_REWARD', amount, day: index + 1 });
  return { amount };
}
