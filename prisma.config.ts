import { defineConfig } from 'prisma/config';

// Prisma reads api/.env itself here (the API loads it with `node --env-file`).
try {
  process.loadEnvFile('.env');
} catch {
  // No .env (e.g. on the server, where settings come from the host).
}

/**
 * The schema and migrations live in api/prisma (CLAUDE.md §1); Prisma commands run inside api/.
 * Migrations use the direct Neon link (not the pooled one). DB_SCHEMA lets the tests
 * create their own `test` schema in the same database.
 */
function migrationUrl() {
  const raw = process.env.DIRECT_URL ?? process.env.DATABASE_URL;
  if (!raw) return "";
  const u = new URL(raw);
  // Prisma's migration engine doesn't support channel_binding; the link stays encrypted (sslmode=require).
  u.searchParams.delete("channel_binding");
  // A login to Neon can take several seconds; the default 5 s limit is too short.
  u.searchParams.set("connect_timeout", "30");
  if (process.env.DB_SCHEMA) u.searchParams.set("schema", process.env.DB_SCHEMA);
  return u.toString();
}

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations', seed: 'tsx src/seed.ts' },
  datasource: { url: migrationUrl() },
});
