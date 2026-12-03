import type { Tx } from '../lib/prisma.ts';
import { prisma } from '../lib/prisma.ts';

/**
 * Every admin action goes to audit_log (CLAUDE.md §4.10): who, what, when, before/after, and the
 * reason when one is needed. Written in the same transaction as the change itself.
 */
export function audit(
  db: Tx | typeof prisma,
  adminId: string,
  action: string,
  target: string,
  before: string | null,
  after: string | null,
  reason: string | null = null,
  entityId: string | null = null,
) {
  return db.auditLog.create({ data: { adminId, action, entity: target, entityId, before: before ?? undefined, after: after ?? undefined, reason } });
}
