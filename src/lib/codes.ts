import { randomInt } from 'node:crypto';

/**
 * Personal invite codes (CLAUDE.md §4.5.1) and package link codes: letters and numbers without
 * the look-alikes 0/O, 1/I/L. Same alphabet as the apps' lib/invite.ts.
 */
export const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const INVITE_CODE_PATTERN = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/;

/** What the member typed → upper case, allowed characters only. */
export const cleanCode = (typed: string) =>
  typed
    .toUpperCase()
    .split('')
    .filter((c) => CODE_CHARS.includes(c))
    .join('');

/** A random code (crypto-strong). */
export function randomCode(length = 6, prefix = '') {
  let c = prefix;
  while (c.length < length) c += CODE_CHARS[randomInt(CODE_CHARS.length)];
  return c;
}

/** 6-digit email code. */
export const sixDigits = () => String(randomInt(100000, 1000000));

export function initialsOf(name: string) {
  const parts = name.trim().split(/\s+/);
  return ((parts[0]?.[0] ?? '') + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase();
}

export const firstName = (name: string) => name.trim().split(/\s+/)[0] ?? name;

/** "Ahmed Mohamed Ali" → "Ahmed A." (leaderboard, §4.8). */
export function shortName(name: string) {
  const parts = name.trim().split(/\s+/);
  return parts.length > 1 ? `${parts[0]} ${parts[parts.length - 1][0].toUpperCase()}.` : (parts[0] ?? name);
}

/** "063 412 7781" → "••• 7781": a payer's deposit account in the admin lists (§6). */
export const maskNumber = (n: string) => `••• ${n.replace(/\D/g, '').slice(-4)}`;
