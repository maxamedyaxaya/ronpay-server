import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { hashSecret } from '../src/lib/hash.ts';
import { balance, buy, call, fund, key, prisma, readyToWithdraw, resetDb, signUp } from './helpers.ts';

/**
 * Admin-controlled rules (owner's requests, Dec 2026): per-tier link reward % and slots, minimum
 * deposit, bulk deposit and withdrawal decisions, the withdraw methods list, and the daily reward
 * and leaderboard switches. Test values only.
 */
const $ = (dollars: number) => BigInt(Math.round(dollars * 10_000));
const LONG = 300_000;
const PASSWORD = 'Admin-test-pass-123';

beforeEach(resetDb);
afterAll(() => prisma.$disconnect());

async function adminToken() {
  await prisma.admin.create({ data: { email: 'owner@roonpay.example', name: 'Owner Test', role: 'OWNER', passwordHash: await hashSecret(PASSWORD) } });
  const done = await call('post', '/admin/login', { email: 'owner@roonpay.example', password: PASSWORD });
  return done.body.token as string;
}
const bronze = (token: string, rewardPercent: number, slots: number) =>
  call('put', '/admin/packages/bronze', { name: 'Bronze', priceText: '1.00', visible: true, rewardPercent, slots }, { token });

describe('per-tier link reward and slots (§4.5.2)', () => {
  it('applies to new purchases only; an existing link keeps what it was bought with', async () => {
    const token = await adminToken();
    const old = await signUp('Old Owner Test');
    await fund(old, 5);
    expect((await buy(old, 'bronze', 'RPAY23')).status).toBe(200);

    // Admin: Bronze now pays 50% with 2 slots.
    expect((await bronze(token, 50, 2)).status).toBe(200);
    expect((await call('get', '/config')).body.catalog[0]).toMatchObject({ tier: 'bronze', rewardPercent: 50, slots: 2 });

    // The old link still pays 90% and has 5 slots.
    const b1 = await signUp('Buyer One Test');
    await fund(b1, 2);
    expect((await buy(b1, 'bronze', old.inviteCode)).status).toBe(200);
    expect(await balance(old)).toBe($(4) + $(0.9));
    const oldPkg = await prisma.package.findFirstOrThrow({ where: { memberId: old.id } });
    expect(oldPkg).toMatchObject({ slots: 5, rewardBp: 9000 });

    // The buyer's new link pays 50% and stops after 2 slots.
    const sold: number[] = [];
    for (const n of [1, 2, 3]) {
      const b = await signUp(`Next Buyer ${n} Test`);
      await fund(b, 2);
      sold.push((await buy(b, 'bronze', b1.inviteCode)).status);
    }
    expect(sold).toEqual([200, 200, 400]);
    expect(await balance(b1)).toBe($(1) + 2n * $(0.5));
  }, LONG);

  it('refuses slots outside 1–50 and a % over 100', async () => {
    const token = await adminToken();
    expect((await bronze(token, 90, 0)).status).toBe(400);
    expect((await bronze(token, 120, 5)).status).toBe(400);
  }, LONG);
});

describe('minimum deposit (§4.3)', () => {
  it('refuses a deposit below the admin minimum', async () => {
    const token = await adminToken();
    await call('patch', '/admin/settings', { change: { depositMinimum: $(2) } }, { token });
    const a = await signUp('Asha Test');
    const low = await call('post', '/me/deposits', { method: 'mobile:zaad', amount: $(1.5), payer: '063 000 0000', reference: 'MIN1' }, { token: a.token, key: key() });
    expect(low.body.error.code).toBe('BELOW_MINIMUM');
    expect(low.body.error.details.minimum).toBe($(2));
    expect((await call('get', '/config')).body.deposit.minimum).toBe($(2));
    const ok = await call('post', '/me/deposits', { method: 'mobile:zaad', amount: $(2), payer: '063 000 0000', reference: 'MIN2' }, { token: a.token, key: key() });
    expect(ok.status).toBe(200);
  }, LONG);
});

describe('accept all / reject all', () => {
  it('approves several deposits at once, all or none', async () => {
    const token = await adminToken();
    const a = await signUp('Asha Test');
    const ids: string[] = [];
    for (const ref of ['ALL1', 'ALL2']) {
      ids.push((await call('post', '/me/deposits', { method: 'mobile:zaad', amount: $(3), payer: '063 000 0000', reference: ref }, { token: a.token, key: key() })).body.id);
    }
    expect((await call('post', '/admin/deposits/decide-many', { ids, decision: 'approve' }, { token })).status).toBe(200);
    expect(await balance(a)).toBe($(6));
    // Already decided: the whole batch is refused and nothing is added twice.
    expect((await call('post', '/admin/deposits/decide-many', { ids, decision: 'approve' }, { token })).body.error.code).toBe('ALREADY_DECIDED');
    expect(await balance(a)).toBe($(6));
  }, LONG);

  it('rejecting deposits needs a reason', async () => {
    const token = await adminToken();
    const a = await signUp('Asha Test');
    const id = (await call('post', '/me/deposits', { method: 'mobile:zaad', amount: $(3), payer: '063 000 0000', reference: 'REJ1' }, { token: a.token, key: key() })).body.id;
    expect((await call('post', '/admin/deposits/decide-many', { ids: [id], decision: 'reject' }, { token })).status).toBe(400);
    expect((await call('post', '/admin/deposits/decide-many', { ids: [id], decision: 'reject', reason: 'Not in statement' }, { token })).status).toBe(200);
    expect(await balance(a)).toBe(0n);
  }, LONG);

  it('rejects several withdrawals and gives the full amounts back', async () => {
    const token = await adminToken();
    const a = await signUp('Asha Test');
    await fund(a, 30);
    await readyToWithdraw(a);
    const ids: string[] = [];
    for (let i = 0; i < 2; i++) ids.push((await call('post', '/me/withdrawals', { amount: $(10), pin: '1234' }, { token: a.token, key: key() })).body.id);
    expect(await balance(a)).toBe($(10));
    expect((await call('post', '/admin/withdrawals/reject-many', { ids, reason: 'Number not reachable' }, { token })).status).toBe(200);
    expect(await balance(a)).toBe($(30));
  }, LONG);
});

describe('withdraw methods (§4.7)', () => {
  it('members pick from the admin list; a method turned off can’t be used', async () => {
    const token = await adminToken();
    const methods = (await call('get', '/admin/withdraw-methods', undefined, { token })).body as { id: string; name: string }[];
    expect(methods.map((m) => m.name)).toEqual(['Zaad', 'EVC Plus', 'eDahab', 'Sahal']);

    const a = await signUp('Asha Test');
    await fund(a, 20);
    await readyToWithdraw(a); // saves Zaad
    const zaad = methods[0];
    await call('put', '/admin/withdraw-methods', { id: zaad.id, name: 'Zaad', enabled: false }, { token });
    expect((await call('get', '/config')).body.withdrawMethods.map((m: { name: string }) => m.name)).toEqual(['EVC Plus', 'eDahab', 'Sahal']);
    const w = await call('post', '/me/withdrawals', { amount: $(10), pin: '1234' }, { token: a.token, key: key() });
    expect(w.body.error.code).toBe('METHOD_OFF');
    expect((await call('put', '/me/withdraw-number', { method: 'zaad', number: '063 412 7781', pin: '1234' }, { token: a.token })).status).toBe(400);

    // A new method works, and a rename follows the members who use it.
    await call('put', '/admin/withdraw-methods', { name: 'Golis Pay', enabled: true }, { token });
    expect((await call('put', '/me/withdraw-number', { method: 'golispay', number: '063 412 7781', pin: '1234' }, { token: a.token })).status).toBe(200);
    const golis = ((await call('get', '/admin/withdraw-methods', undefined, { token })).body as { id: string; name: string }[]).find((m) => m.name === 'Golis Pay')!;
    await call('put', '/admin/withdraw-methods', { id: golis.id, name: 'Golis', enabled: true }, { token });
    expect((await prisma.member.findUniqueOrThrow({ where: { id: a.id } })).withdrawMethod).toBe('Golis');
    expect((await call('post', '/me/withdrawals', { amount: $(10), pin: '1234' }, { token: a.token, key: key() })).status).toBe(200);
  }, LONG);
});

describe('admin switches', () => {
  it('daily reward off: hidden and can’t be claimed', async () => {
    const token = await adminToken();
    const a = await signUp('Asha Test');
    await fund(a, 1);
    await buy(a, 'bronze', 'RPAY23');
    const s = (await call('get', '/admin/settings', undefined, { token })).body;
    await call('patch', '/admin/settings', { change: { daily: { enabled: false, missedRule: 'LOSE', days: s.daily.days, week: 'this' } } }, { token });
    expect((await call('get', '/config')).body.features.daily).toBe(false);
    expect((await call('get', '/me/daily', undefined, { token: a.token })).body).toMatchObject({ enabled: false, canClaim: false });
    expect((await call('post', '/me/daily/claim', {}, { token: a.token, key: key() })).body.error.code).toBe('NOT_AVAILABLE');
  }, LONG);

  it('a new member starts on Day 1; the cycle restarts after Day 7', async () => {
    const a = await signUp('Asha Test');
    expect((await call('get', '/me/daily', undefined, { token: a.token })).body).toMatchObject({ todayIndex: 0, claimedDays: [], missedClaimable: [] });
    // Signed up 9 days ago: Day 1 … Day 7, then Day 1, Day 2 → today is Day 3 of the second cycle.
    await prisma.member.update({ where: { id: a.id }, data: { createdAt: new Date(Date.now() - 9 * 86_400_000) } });
    expect((await call('get', '/me/daily', undefined, { token: a.token })).body.todayIndex).toBe(2);
  }, LONG);

  it('missed days can be claimed later in the cycle when the admin allows it', async () => {
    const token = await adminToken();
    const today = 3; // signed up 3 days ago: today is Day 4
    const a = await signUp('Asha Test');
    await prisma.member.update({ where: { id: a.id }, data: { createdAt: new Date(Date.now() - today * 86_400_000) } });
    await fund(a, 1);
    await buy(a, 'bronze', 'RPAY23');
    const days = [$(0.01), $(0.02), $(0.03), $(0.04), $(0.05), $(0.06), $(0.07)];
    await call('patch', '/admin/settings', { change: { daily: { enabled: true, missedRule: 'CLAIM_UNTIL_WEEK_END', days, week: 'this' } } }, { token });
    const d = (await call('get', '/me/daily', undefined, { token: a.token })).body;
    expect(d.missedClaimable).toEqual([...Array(today).keys()]);
    expect((await call('post', '/me/daily/claim', { day: 0 }, { token: a.token, key: key() })).status).toBe(200);
    expect(await balance(a)).toBe(days[0]);
    // A day later in the cycle than today can't be claimed yet.
    expect((await call('post', '/me/daily/claim', { day: 5 }, { token: a.token, key: key() })).body.error.code).toBe('NOT_AVAILABLE');
  }, LONG);

  it('leaderboard off: members can’t open it', async () => {
    const token = await adminToken();
    const a = await signUp('Asha Test');
    await call('patch', '/admin/settings', { change: { leaderboard: { enabled: false, periods: ['week'], size: 20, hideFlagged: true } } }, { token });
    expect((await call('get', '/config')).body.features.leaderboard).toBe(false);
    expect((await call('get', '/me/leaderboard?period=week', undefined, { token: a.token })).body.error.code).toBe('NOT_AVAILABLE');
    expect((await call('get', '/me/team', undefined, { token: a.token })).body.rank).toBeNull();
  }, LONG);
});
