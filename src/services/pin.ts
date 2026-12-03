import { ApiError } from '../lib/errors.ts';
import { checkSecret } from '../lib/hash.ts';
import { prisma } from '../lib/prisma.ts';

const PIN_TRIES = 5;
const PIN_LOCK_MINUTES = 15;

/**
 * Checks the transaction PIN. 5 wrong in a row lock it for 15 minutes. Runs in its own
 * write (not inside a money transaction), so a wrong try is still counted when the request fails.
 */
export async function checkPin(memberId: string, pin: string) {
  const m = await prisma.member.findUniqueOrThrow({ where: { id: memberId } });
  if (!m.pinHash) throw new ApiError('PIN_NOT_SET', 'Set a transaction PIN first');
  if (m.pinLockedUntil && m.pinLockedUntil > new Date()) throw new ApiError('PIN_LOCKED', 'Too many wrong PINs', { until: m.pinLockedUntil.toISOString() });
  if (await checkSecret(m.pinHash, pin)) {
    if (m.pinTries > 0 || m.pinLockedUntil) await prisma.member.update({ where: { id: memberId }, data: { pinTries: 0, pinLockedUntil: null } });
    return;
  }
  // Counted in the database itself, so two wrong tries at the same moment both count.
  const after = await prisma.member.update({ where: { id: memberId }, data: { pinTries: { increment: 1 } } });
  if (after.pinTries >= PIN_TRIES) {
    const until = new Date(Date.now() + PIN_LOCK_MINUTES * 60_000);
    await prisma.member.update({ where: { id: memberId }, data: { pinTries: 0, pinLockedUntil: until } });
    throw new ApiError('PIN_LOCKED', 'Too many wrong PINs', { until: until.toISOString() });
  }
  throw new ApiError('WRONG_PIN', 'Wrong PIN', { left: PIN_TRIES - after.pinTries });
}
