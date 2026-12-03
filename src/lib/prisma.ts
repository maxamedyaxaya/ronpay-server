import { PrismaPg } from '@prisma/adapter-pg';

import { PrismaClient } from '../generated/prisma/client.ts';
import { env } from './env.ts';

/**
 * One database client for the whole API (Neon, pooled link). Tests set DB_SCHEMA=test and use
 * the direct link, so they run in their own schema of the same database and never touch real data.
 * Idle connections are kept for 1 minute with keep-alive on: longer, and Neon closes them under
 * us ("Server has closed the connection"). Opening a new one takes about a second.
 * search_path makes raw SQL (row locks, leaderboard) use that schema too.
 */
const schema = process.env.DB_SCHEMA;
const connectionString = schema ? (env.DIRECT_URL ?? env.DATABASE_URL) : env.DATABASE_URL;

export const prisma = new PrismaClient({
  adapter: new PrismaPg(
    { connectionString, connectionTimeoutMillis: 30_000, idleTimeoutMillis: 60_000, keepAlive: true, max: 10, ...(schema ? { options: `-c search_path=${schema}` } : {}) },
    schema ? { schema } : undefined,
  ),
  // Opening a connection to Neon can take seconds; give transactions time to start.
  transactionOptions: { maxWait: 15_000, timeout: env.DB_TX_TIMEOUT_MS },
});

/** A transaction client, passed into helpers that must run inside the caller's transaction. */
export type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];
