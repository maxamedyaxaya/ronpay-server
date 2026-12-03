import { generate } from 'otplib';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { hashSecret } from '../src/lib/hash.ts';
import { balance, call, fund, key, prisma, resetDb, signUp } from './helpers.ts';

/**
 * Admin API (CLAUDE.md §4.10): 2-step login with an authenticator app, and every admin change
 * written to the audit log in the same transaction. Test values only.
 */
const $ = (dollars: number) => BigInt(Math.round(dollars * 10_000));
const LONG = 300_000;
const PASSWORD = 'Admin-test-pass-123';

beforeEach(resetDb);
afterAll(() => prisma.$disconnect());

/** A test admin, logged in the real way: password, then a code from the "authenticator". */
async function adminLogin() {
  await prisma.admin.create({ data: { email: 'owner@roonpay.example', name: 'Owner Test', role: 'OWNER', passwordHash: await hashSecret(PASSWORD) } });
  const step = await call('post', '/admin/login', { email: 'owner@roonpay.example', password: PASSWORD });
  expect(step.status).toBe(200);
  // First login: the API hands out the authenticator secret to scan.
  const secret: string = step.body.setup.secret;
  const done = await call('post', '/admin/login/verify', { stepToken: step.body.stepToken, code: await generate({ secret }) });
  expect(done.status).toBe(200);
  return { token: done.body.token as string, secret };
}

describe('admin login (§4.10)', () => {
  it('needs the password and a valid authenticator code', async () => {
    await prisma.admin.create({ data: { email: 'owner@roonpay.example', name: 'Owner Test', role: 'OWNER', passwordHash: await hashSecret(PASSWORD) } });
    expect((await call('post', '/admin/login', { email: 'owner@roonpay.example', password: 'wrong-password' })).body.error.code).toBe('BAD_LOGIN');
    const step = await call('post', '/admin/login', { email: 'owner@roonpay.example', password: PASSWORD });
    expect((await call('post', '/admin/login/verify', { stepToken: step.body.stepToken, code: '000000' })).body.error.code).toBe('BAD_CODE');
    // Without logging in, admin pages are closed.
    expect((await call('get', '/admin/dashboard')).status).toBe(401);
  });

  it('keeps the authenticator after the first login and refuses member tokens', async () => {
    const { token, secret } = await adminLogin();
    expect((await call('get', '/admin/dashboard', undefined, { token })).status).toBe(200);
    const again = await call('post', '/admin/login', { email: 'owner@roonpay.example', password: PASSWORD });
    expect(again.body.setup).toBeUndefined();
    expect((await call('post', '/admin/login/verify', { stepToken: again.body.stepToken, code: await generate({ secret }) })).status).toBe(200);
    const member = await signUp('Asha Test');
    expect((await call('get', '/admin/dashboard', undefined, { token: member.token })).status).toBe(401);
  }, LONG);
});

describe('admin money actions', () => {
  it('approves a deposit once, with an audit entry', async () => {
    const { token } = await adminLogin();
    const a = await signUp('Asha Test');
    const d = await call('post', '/me/deposits', { method: 'mobile:zaad', amount: $(5), payer: '063 000 0000', reference: 'ADM1' }, { token: a.token, key: key() });
    expect((await call('post', `/admin/deposits/${d.body.id}/decide`, { decision: 'approve' }, { token })).status).toBe(200);
    expect(await balance(a)).toBe($(5));
    // A second decision is refused, so the money is never added twice.
    expect((await call('post', `/admin/deposits/${d.body.id}/decide`, { decision: 'approve' }, { token })).body.error.code).toBe('ALREADY_DECIDED');
    expect(await balance(a)).toBe($(5));
    expect(await prisma.auditLog.count({ where: { action: 'Approved deposit', entityId: d.body.id } })).toBe(1);
  }, LONG);

  it('adjusts a balance only with a reason, and never below zero', async () => {
    const { token } = await adminLogin();
    const a = await signUp('Asha Test');
    await fund(a, 2);
    const noReason = await call('post', `/admin/members/${a.id}/adjust`, { direction: 'credit', amount: '1.00', reason: '' }, { token });
    expect(noReason.status).toBe(400);
    expect((await call('post', `/admin/members/${a.id}/adjust`, { direction: 'deduct', amount: '5.00', reason: 'Test correction' }, { token })).body.error.code).toBe('INSUFFICIENT_BALANCE');
    expect((await call('post', `/admin/members/${a.id}/adjust`, { direction: 'credit', amount: '1.50', reason: 'Test correction' }, { token })).status).toBe(200);
    expect(await balance(a)).toBe($(3.5));
    const history = (await call('get', '/me/wallet', undefined, { token: a.token })).body.history as { kind: string; name?: string }[];
    expect(history.find((t) => t.kind === 'adjustment')?.name).toBe('Test correction');
    expect(await prisma.auditLog.count({ where: { action: 'Added credit', entityId: a.id } })).toBe(1);
  }, LONG);

  it('refuses a poster whose image was not uploaded', async () => {
    const { token } = await adminLogin();
    const r = await call('post', '/admin/posters', { title: 'Invite friends', imageUrl: 'blob:http://localhost:3001/x', link: '' }, { token });
    expect(r.body.error.code).toBe('VALIDATION');
    expect(await prisma.poster.count()).toBe(0);
  }, LONG);
});
