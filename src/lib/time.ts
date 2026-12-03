/**
 * Calendar days and weeks follow Somalia / Somaliland time (UTC+3, no daylight saving).
 * A "day" is stored as a date at 00:00 UTC with that calendar date (Postgres DATE).
 */
const OFFSET_MS = 3 * 60 * 60 * 1000;

/** The Somalia calendar date of a moment, as a UTC-midnight Date. */
export function dayOf(at: Date = new Date()): Date {
  const local = new Date(at.getTime() + OFFSET_MS);
  return new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()));
}

/** 0 = Monday … 6 = Sunday. */
export const weekdayIndex = (day: Date) => (day.getUTCDay() + 6) % 7;

/** Monday of the week that holds `day`. */
export const weekStartOf = (day: Date) => addDays(day, -weekdayIndex(day));

export const addDays = (day: Date, n: number) => new Date(day.getTime() + n * 86_400_000);

/** The real moment a Somalia calendar day starts. */
export const startOfDayAt = (day: Date) => new Date(day.getTime() - OFFSET_MS);

/** Start of a leaderboard period (Somalia time), or null for all time. */
export function periodStart(period: 'today' | 'week' | 'month' | 'all', now = new Date()): Date | null {
  const today = dayOf(now);
  if (period === 'today') return startOfDayAt(today);
  if (period === 'week') return startOfDayAt(weekStartOf(today));
  if (period === 'month') return startOfDayAt(new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1)));
  return null;
}
