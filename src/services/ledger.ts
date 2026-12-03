import type { Prisma } from '../generated/prisma/client.ts';
import type { prisma, Tx } from '../lib/prisma.ts';

/**
 * The ledger (CLAUDE.md §4.2). A balance is always the sum of the member's rows; it is never
 * stored. Withdrawals are written (negative) when requested, so money locked by a pending
 * withdrawal is already out of the available balance.
 */
export async function balanceOf(tx: Tx | typeof prisma, memberId: string): Promise<bigint> {
  const r = await tx.transaction.aggregate({ where: { memberId }, _sum: { amount: true } });
  return r._sum.amount ?? 0n;
}

/**
 * Locks the member's row until the transaction ends (SELECT … FOR UPDATE, CLAUDE.md §5), so two
 * money actions for the same member run one after the other and can't both spend the same money.
 */
export async function lockMember(tx: Tx, memberId: string) {
  await tx.$queryRaw`SELECT id FROM members WHERE id = ${memberId} FOR UPDATE`;
}

export const addTx = (tx: Tx, data: Prisma.TransactionUncheckedCreateInput) => tx.transaction.create({ data });
