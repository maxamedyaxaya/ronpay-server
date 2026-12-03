import type { Tier } from '../generated/prisma/client.ts';
import type { Tx } from '../lib/prisma.ts';

/**
 * In-app notification (CLAUDE.md §4.9), written in the same transaction as the money change.
 * Push messages are sent from these rows once Firebase is set up (off for now). No SMS.
 */
export function notify(
  tx: Tx,
  memberId: string,
  kind: string,
  values: Record<string, string | number> = {},
  extra: { amount?: bigint; tier?: Tier } = {},
) {
  return tx.notification.create({ data: { memberId, kind, values, amount: extra.amount, tier: extra.tier } });
}
