import { Prisma } from '../generated/prisma/client.ts';
import { ApiError } from '../lib/errors.ts';
import { replacer, reviver } from '../lib/json.ts';
import { prisma, type Tx } from '../lib/prisma.ts';

/**
 * Runs a money action at most once per Idempotency-Key (CLAUDE.md §5). The key is saved in the
 * SAME database transaction as the money change: either both are written or neither is. A
 * repeated key gets the first answer back; a refused request saves nothing, so it may be retried.
 */
export async function once<T>(memberId: string, key: string | undefined, route: string, run: (tx: Tx) => Promise<T>): Promise<T> {
  if (!key || key.length < 8 || key.length > 100) throw new ApiError('INVALID_INPUT', 'Missing Idempotency-Key header');
  const saved = await prisma.idempotencyKey.findUnique({ where: { memberId_key: { memberId, key } } });
  if (saved) {
    if (saved.route !== route) throw new ApiError('INVALID_INPUT', 'This Idempotency-Key was used for another action');
    return JSON.parse(JSON.stringify(saved.response), reviver) as T;
  }
  try {
    return await prisma.$transaction(async (tx) => {
      await tx.idempotencyKey.create({ data: { memberId, key, route } });
      const result = await run(tx);
      const response = JSON.parse(JSON.stringify(result ?? null, replacer)) as Prisma.InputJsonValue;
      await tx.idempotencyKey.update({ where: { memberId_key: { memberId, key } }, data: { status: 200, response } });
      return result;
    });
  } catch (e) {
    // The same key sent twice at the same moment: the other request saved it (or is still working).
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
      const done = await prisma.idempotencyKey.findUnique({ where: { memberId_key: { memberId, key } } });
      if (done?.status) return JSON.parse(JSON.stringify(done.response), reviver) as T;
      if (done) throw new ApiError('IDEMPOTENCY_IN_PROGRESS', 'This request is already being processed');
    }
    throw e;
  }
}
