import { prisma } from './lib/prisma.ts';
import { weekStartOf, dayOf } from './lib/time.ts';

/**
 * Starting settings, catalog and deposit accounts. Account numbers are PLACEHOLDERS until the
 * owner enters the real ones in the admin panel. Safe to run again: it never overwrites edits.
 */
export async function seedBasics() {
  await prisma.settings.upsert({ where: { id: 1 }, update: {}, create: { id: 1 } });

  const tiers = [
    ['bronze', 'Bronze', 1],
    ['silver', 'Silver', 5],
    ['gold', 'Gold', 10],
    ['platinum', 'Platinum', 25],
    ['diamond', 'Diamond', 50],
    ['royal', 'Royal Diamond', 100],
  ] as const;
  for (const [i, [tier, name, dollars]] of tiers.entries()) {
    await prisma.packageTier.upsert({ where: { tier }, update: {}, create: { tier, name, price: BigInt(dollars) * 10000n, sortOrder: i } });
  }

  const accounts = [
    { kind: 'MOBILE', key: 'zaad', name: 'Zaad', merchant: '000 000', merchantName: 'RoomPay Ltd' },
    { kind: 'MOBILE', key: 'evc', name: 'EVC Plus', merchant: '000 001', merchantName: 'RoomPay Ltd' },
    { kind: 'MOBILE', key: 'edahab', name: 'eDahab', merchant: '000 002', merchantName: 'RoomPay Ltd' },
    { kind: 'MOBILE', key: 'sahal', name: 'Sahal', merchant: '000 003', merchantName: 'RoomPay Ltd' },
    { kind: 'BANK', key: 'salaam', name: 'Salaam Bank', short: 'SB', accountName: 'RoomPay Ltd', accountNumber: '0000 0000 0000', branch: 'Hargeisa main branch' },
  ] as const;
  // Only on an empty list, so placeholders the owner removed never come back.
  const firstRun = (await prisma.depositAccount.count()) === 0;
  for (const [i, a] of firstRun ? accounts.entries() : []) {
    await prisma.depositAccount.upsert({ where: { key: a.key }, update: {}, create: { ...a, sortOrder: i } });
  }
  // Where members can be paid (§4.7); the admin changes this list in the panel.
  for (const [i, a] of accounts.filter((x) => x.kind === 'MOBILE').entries()) {
    await prisma.withdrawMethod.upsert({ where: { key: a.key }, update: {}, create: { key: a.key, name: a.name, sortOrder: i } });
  }

  // Starting weekly total $0.10 (admin-editable), from this week on.
  const weekStart = weekStartOf(dayOf());
  if ((await prisma.weeklyReward.count()) === 0) await prisma.weeklyReward.create({ data: { weekStart, weeklyTotal: 1001n, dayAmounts: Array<bigint>(7).fill(143n) } });
}
