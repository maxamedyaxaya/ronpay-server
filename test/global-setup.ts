import { execSync } from 'node:child_process';

/** Applies the migrations to the `test` schema before the tests run. */
export default function setup() {
  execSync('npx prisma migrate deploy', { stdio: 'inherit', env: { ...process.env, DB_SCHEMA: 'test' } });
}
