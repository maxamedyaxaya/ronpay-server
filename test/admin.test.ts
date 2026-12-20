import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { hashSecret } from '../src/lib/hash.ts';
import { addDays, dayOf } from '../src/lib/time.ts';
import { balance, buy, call, fund, key, prisma, resetDb, signUp } from './helpers.ts';

/**
 * Admin API (CLAUDE.md §4.10): email + password login, and every admin change
 * written to the audit log in the same transaction. Test values only.
 */
const $ = (dollars: number) => BigInt(Math.round(dollars * 10_000));
const LONG = 300_000;
const PASSWORD = 'Admin-test-pass-123';

beforeEach(resetDb);
afterAll(() => prisma.$disconnect());

/** A test admin, logged in the real way (email + password). */
async function adminLogin() {
  await prisma.admin.create({ data: { email: 'owner@roonpay.example', name: 'Owner Test', role: 'OWNER', passwordHash: await hashSecret(PASSWORD) } });
  const done = await call('post', '/admin/login', { email: 'owner@roonpay.example', password: PASSWORD });
  expect(done.status).toBe(200);
  return { token: done.body.token as string };
}

describe('admin login (§4.10)', () => {
  it('needs the right password, and closes admin pages to everyone else', async () => {
    await prisma.admin.create({ data: { email: 'owner@roonpay.example', name: 'Owner Test', role: 'OWNER', passwordHash: await hashSecret(PASSWORD) } });
    const wrong = await call('post', '/admin/login', { email: 'owner@roonpay.example', password: 'wrong-password' });
    expect(wrong.body.error.code).toBe('BAD_LOGIN');
    expect(wrong.body.token).toBeUndefined();
    // Without logging in, admin pages are closed.
    expect((await call('get', '/admin/dashboard')).status).toBe(401);
    const ok = await call('post', '/admin/login', { email: 'OWNER@roonpay.example', password: PASSWORD });
    expect((await call('get', '/admin/dashboard', undefined, { token: ok.body.token })).status).toBe(200);
  });

  it('refuses member tokens and switched-off admins', async () => {
    const { token } = await adminLogin();
    const member = await signUp('Asha Test');
    expect((await call('get', '/admin/dashboard', undefined, { token: member.token })).status).toBe(401);
    await prisma.admin.updateMany({ data: { active: false } });
    expect((await call('get', '/admin/dashboard', undefined, { token })).status).toBe(401);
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

  it('shows the full account number a bank deposit was paid from (§6)', async () => {
    const { token } = await adminLogin();
    const a = await signUp('Asha Test');
    const sent = await call('post', '/me/deposits', { method: 'bank:salaam', amount: $(5), payer: 'Asha Test', payerAccount: '0000 1234 5678', reference: 'ADMBANK1' }, { token: a.token, key: key() });
    expect(sent.status).toBe(200);
    const list = (await call('get', '/admin/deposits', undefined, { token })).body;
    expect(list.rows.find((d: { ref: string }) => d.ref === 'ADMBANK1').payerAccount).toBe('0000 1234 5678');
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

describe('daily reward per day (§4.6)', () => {
  it('pays each day its own amount', async () => {
    const { token } = await adminLogin();
    const days = [100n, 200n, 300n, 400n, 500n, 600n, 700n]; // Day 1 $0.01 … Day 7 $0.07
    const saved = await call('patch', '/admin/settings', { change: { daily: { enabled: true, days, week: 'this', missedRule: 'CLAIM_UNTIL_WEEK_END' } }, label: 'Daily reward' }, { token });
    expect(saved.status).toBe(200);
    const s = await call('get', '/admin/settings', undefined, { token });
    expect(s.body.daily.days).toEqual(days);
    expect(s.body.daily.weeklyTotal).toBe(2800n);

    const a = await signUp('Asha Test');
    await fund(a, 1);
    await buy(a, 'bronze', 'RPAY23');
    // Collected Day 1 and Day 2 on earlier days: today is the member's Day 3 (§4.6).
    await prisma.dailyClaim.createMany({ data: [3, 1].map((n) => ({ memberId: a.id, day: addDays(dayOf(), -n), amount: 1n })) });
    const info = await call('get', '/me/daily', undefined, { token: a.token });
    expect(info.body.todayIndex).toBe(2);
    expect(info.body.dailyAmount).toBe(days[2]);
    expect((await call('post', '/me/daily/claim', {}, { token: a.token, key: key() })).body.amount).toBe(days[2]);
    expect(await balance(a)).toBe(days[2]);
  }, LONG);

  it('sets next week without changing this week', async () => {
    const { token } = await adminLogin();
    const thisWeek = (await call('get', '/admin/settings', undefined, { token })).body.daily.days as bigint[];
    const next = [0n, 0n, 0n, 0n, 0n, 1000n, 1000n];
    await call('patch', '/admin/settings', { change: { daily: { enabled: true, days: next, week: 'next', missedRule: 'LOSE' } }, label: 'Daily reward' }, { token });
    const s = (await call('get', '/admin/settings', undefined, { token })).body.daily;
    expect(s.days).toEqual(thisWeek);
    expect(s.nextDays).toEqual(next);
    // A wrong number of days is refused.
    const bad = await call('patch', '/admin/settings', { change: { daily: { enabled: true, days: [100n], week: 'this', missedRule: 'LOSE' } } }, { token });
    expect(bad.status).toBe(400);
  }, LONG);
});
