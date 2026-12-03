/**
 * Money helpers (CLAUDE.md §5). Amounts are whole numbers in units of $0.0001,
 * kept as `bigint`, so no floating-point math ever touches money.
 *   $0.05 = 500n · $0.0143 = 143n · $10 = 100000n
 */
export const UNITS_PER_USD = 10000n;

/** $ amount → units, for writing constants: usd(10) = 100000n. Whole dollars only. */
export function usd(dollars: number): bigint {
  if (!Number.isInteger(dollars)) throw new Error('usd() takes whole dollars; write units for cents.');
  return BigInt(dollars) * UNITS_PER_USD;
}

function groupThousands(n: bigint): string {
  return n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

export type FormatOptions = {
  /** Show "+" for positive amounts (history lists). */
  sign?: boolean;
  /** Drop ".00" on whole dollars ("$10" for package prices). */
  whole?: boolean;
};

/**
 * 123000n → "$12.30", 123715n → "$12.37", 143n → "$0.01", 100000n (whole) → "$10".
 * Always 2 decimals (client request, Dec 2026). Amounts are still kept to $0.0001; the extra
 * digits are cut off for display (never rounded up), so a balance is never shown higher than it is.
 */
export function formatUsd(units: bigint, { sign = false, whole = false }: FormatOptions = {}): string {
  const negative = units < 0n;
  const abs = negative ? -units : units;
  const dollars = abs / UNITS_PER_USD;
  const frac = abs % UNITS_PER_USD;

  let body: string;
  if (whole && frac === 0n) body = groupThousands(dollars);
  else body = `${groupThousands(dollars)}.${(frac / 100n).toString().padStart(2, '0')}`;

  const prefix = negative ? '-' : sign && units > 0n ? '+' : '';
  return `${prefix}$${body}`;
}

/**
 * What the member typed → units. "25" → 250000n, "0.5" → 5000n, "$1,000.25" → 10002500n.
 * Returns null for anything that isn't a positive amount with at most 2 decimals (cents).
 * Text-only: never goes through a JS float.
 */
export function parseUsd(text: string): bigint | null {
  const clean = text.trim().replace(/^\$/, '').replace(/,/g, '');
  // Up to 9 digits of dollars, an optional dot, up to 4 decimals ("25", "25.", ".5", "0.0143").
  const m = /^(\d{0,9})(?:\.(\d{0,4}))?$/.exec(clean);
  if (!m || (m[1] === '' && !m[2])) return null;
  const dollars = BigInt(m[1] || '0');
  const frac = BigInt((m[2] ?? '').padEnd(4, '0'));
  const units = dollars * UNITS_PER_USD + frac;
  return units > 0n ? units : null;
}

/**
 * A percent of an amount, rounded down to whole $0.0001 units. Used for the package-link
 * reward (CLAUDE.md §4.5.2) and the withdrawal commission (§4.7). The percent may have up to
 * 2 decimals (e.g. 2.5); it is turned into an exact whole number first, so no float math
 * touches the money.
 */
export function percentOf(units: bigint, percent: number): bigint {
  const hundredths = Math.round(percent * 100);
  if (percent < 0 || Math.abs(hundredths - percent * 100) > 1e-6) throw new Error('percent must be ≥ 0 with at most 2 decimals');
  return (units * BigInt(hundredths)) / 10000n;
}

/** Cuts an amount down to whole cents: 123715n ($12.3715) → 123700n ($12.37). */
export function floorToCents(units: bigint): bigint {
  return units - (units % 100n);
}

/**
 * Withdrawal commission (CLAUDE.md §4.7): the percent of the amount, rounded down to whole cents
 * so the member always sees exact 2-decimal numbers (amount − commission = you receive).
 */
export function withdrawFee(amount: bigint, percent: number): bigint {
  return floorToCents(percentOf(amount, percent));
}

/** A percent for display: 5 → "5%", 2.5 → "2.5%". */
export const formatPercent = (percent: number) => `${Number(percent.toFixed(2))}%`;
