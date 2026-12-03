import request from 'supertest';

import { createApp } from '../src/app.ts';
import { replacer, reviver } from '../src/lib/json.ts';
import { prisma } from '../src/lib/prisma.ts';
import { approveDeposit } from '../src/services/wallet.ts';
import { seedBasics } from '../src/seed-data.ts';

export const app = createApp();
export { prisma };

/** Empties every table of the test schema and puts the starting data back. */
export async function resetDb() {
  const tables = await prisma.$queryRaw<{ tablename: string }[]>`SELECT tablename FROM pg_tables WHERE schemaname = 'test' AND tablename <> '_prisma_migrations'`;
  await prisma.$executeRawUnsafe(`TRUNCATE ${tables.map((t) => `"test"."${t.tablename}"`).join(', ')} RESTART IDENTITY CASCADE`);
  await seedBasics();
}

const parse = (text: string) => (text ? JSON.parse(text, reviver) : null);
let n = 0;
export const key = () => `test-key-${Date.now()}-${++n}-${Math.random().toString(36).slice(2)}`;

type Opts = { token?: string; key?: string; device?: string };

/** One API call; bigints go both ways as in the apps. */
export async function call(method: 'get' | 'post' | 'put' | 'patch', path: string, data?: unknown, o: Opts = {}) {
  let r = request(app)[method](path).set('content-type', 'application/json');
  if (o.token) r = r.set('authorization', `Bearer ${o.token}`);
  if (o.key) r = r.set('idempotency-key', o.key);
  if (o.device) r = r.set('x-device-id', o.device);
  const res = await r.send(data === undefined ? undefined : JSON.stringify(data, replacer)).buffer(true).parse((resp, cb) => {
    let s = '';
    resp.on('data', (c: Buffer) => (s += c.toString()));
    resp.on('end', () => cb(null, s));
  });
  return { status: res.status, body: parse(res.body as string) };
}

export type TestMember = { id: string; token: string; inviteCode: string; email: string };

/** A member signed up through the API (password and names are test values). */
export async function signUp(name: string, extra: { inviteCode?: string; packageLink?: string; device?: string } = {}): Promise<TestMember> {
  const email = `${name.toLowerCase().replace(/\s+/g, '.')}.${Math.random().toString(36).slice(2, 7)}@roonpay.example`;
  const res = await call('post', '/auth/sign-up', { name, email, password: 'Test-pass-123', inviteCode: extra.inviteCode, packageLink: extra.packageLink }, { device: extra.device ?? `dev-${Math.random().toString(36).slice(2, 12)}` });
  if (res.status !== 200) throw new Error(`sign-up failed: ${JSON.stringify(res.body)}`);
  const m = await prisma.member.findUniqueOrThrow({ where: { email } });
  return { id: m.id, token: res.body.token, inviteCode: m.inviteCode, email };
}

/** Puts money in a member's wallet the real way: a deposit an admin approves. */
export async function fund(m: TestMember, dollars: number) {
  const res = await call('post', '/me/deposits', { method: 'mobile:zaad', amount: BigInt(Math.round(dollars * 100)) * 100n, payer: '063 000 0000', reference: `REF${Math.random().toString(36).slice(2, 10)}` }, { token: m.token, key: key() });
  if (res.status !== 200) throw new Error(`deposit failed: ${JSON.stringify(res.body)}`);
  await prisma.$transaction((tx) => approveDeposit(tx, res.body.id, 'test-admin'));
}

export async function balance(m: TestMember) {
  const r = await call('get', '/me/wallet', undefined, { token: m.token });
  if (r.status !== 200) throw new Error(`wallet failed: ${JSON.stringify(r.body)}`);
  return r.body.available as bigint;
}

export const buy = (m: TestMember, tier: string, code: string, k = key()) => call('post', '/me/packages', { tier, code }, { token: m.token, key: k });

/** Confirms the email and sets PIN 1234 and a withdrawal number, so withdrawals can be tried. */
export async function readyToWithdraw(m: TestMember) {
  await prisma.member.update({ where: { id: m.id }, data: { emailConfirmedAt: new Date() } });
  await call('put', '/me/pin', { newPin: '1234' }, { token: m.token });
  await call('put', '/me/withdraw-number', { method: 'zaad', number: '063 412 7781', pin: '1234' }, { token: m.token });
}
