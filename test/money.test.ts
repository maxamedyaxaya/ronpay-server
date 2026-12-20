import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { payWithdrawal, rejectDeposit, rejectWithdrawal } from '../src/services/wallet.ts';
import { balance, buy, call, fund, key, prisma, readyToWithdraw, resetDb, signUp } from './helpers.ts';

/** Tests that create many members: each step is a round trip to Neon. */
const LONG = 300_000;

const HOUSE = 'RPAY23';
const $ = (dollars: number) => BigInt(Math.round(dollars * 10000));

beforeEach(resetDb);
afterAll(() => prisma.$disconnect());

describe('deposits (§4.3)', () => {
  it('credits the wallet only when approved, and a rejection credits nothing', async () => {
    const a = await signUp('Asha Test');
    expect(await balance(a)).toBe(0n);
    await fund(a, 10);
    expect(await balance(a)).toBe($(10));

    const d = await call('post', '/me/deposits', { method: 'mobile:evc', amount: $(5), payer: '061 000 0000', reference: 'NOPE1' }, { token: a.token, key: key() });
    await prisma.$transaction((tx) => rejectDeposit(tx, d.body.id, 'test-admin', 'Not found in statement'));
    const w = (await call('get', '/me/wallet', undefined, { token: a.token })).body;
    expect(w.available).toBe($(10));
    expect(w.history.find((t: { id: string }) => t.id === d.body.id).status).toBe('rejected');
  });

  it('never accepts the same payment reference twice', async () => {
    const a = await signUp('Asha Test');
    const b = await signUp('Bilan Test');
    const req = { method: 'mobile:zaad', amount: $(5), payer: '063 000 0000', reference: 'abc123' };
    expect((await call('post', '/me/deposits', req, { token: a.token, key: key() })).status).toBe(200);
    const again = await call('post', '/me/deposits', { ...req, reference: 'ABC123' }, { token: b.token, key: key() });
    expect(again.body.error.code).toBe('DUPLICATE_REFERENCE');
  });

  it('needs the account number for a bank transfer', async () => {
    const a = await signUp('Asha Test');
    const r = await call('post', '/me/deposits', { method: 'bank:salaam', amount: $(5), payer: 'Asha Test', reference: 'BANK1' }, { token: a.token, key: key() });
    expect(r.body.error.code).toBe('INVALID_INPUT');
  });
});

describe('package purchase (§4.4)', () => {
  it('pays from the wallet with the RoomPay code', async () => {
    const a = await signUp('Asha Test');
    await fund(a, 10);
    const r = await buy(a, 'gold', HOUSE);
    expect(r.status).toBe(200);
    expect(r.body.tier).toBe('gold');
    expect(await balance(a)).toBe(0n);
  });

  it('refuses a low balance with the missing amount and writes nothing', async () => {
    const a = await signUp('Asha Test');
    await fund(a, 3);
    const r = await buy(a, 'silver', HOUSE);
    expect(r.body.error.code).toBe('INSUFFICIENT_BALANCE');
    expect(r.body.error.details.missing).toBe($(2));
    expect(await prisma.package.count()).toBe(0);
    expect(await balance(a)).toBe($(3));
  });

  it('requires a code, and refuses unknown or own codes', async () => {
    const a = await signUp('Asha Test');
    await fund(a, 10);
    expect((await buy(a, 'bronze', '')).body.error.code).toBe('CODE_REQUIRED');
    expect((await buy(a, 'bronze', 'ZZZZZZ')).body.error.code).toBe('INVITE_NOT_FOUND');
    expect((await buy(a, 'bronze', a.inviteCode)).body.error.code).toBe('SELF_INVITE');
    expect(await balance(a)).toBe($(10));
  });

  it('does not charge twice for the same Idempotency-Key', async () => {
    const a = await signUp('Asha Test');
    await fund(a, 10);
    const k = key();
    const first = await buy(a, 'bronze', HOUSE, k);
    const again = await buy(a, 'bronze', HOUSE, k);
    expect(again.body.id).toBe(first.body.id);
    expect(await prisma.package.count()).toBe(1);
    expect(await balance(a)).toBe($(9));
  });
});

describe('invite reward (§4.5.1)', () => {
  it('pays the inviter $0.05 once, on the first package only', async () => {
    const inviter = await signUp('Hodan Test');
    const friend = await signUp('Faarax Test', { inviteCode: inviter.inviteCode.toLowerCase() });
    await fund(friend, 20);
    expect(await balance(inviter)).toBe(0n); // a deposit alone pays nothing
    await buy(friend, 'bronze', HOUSE);
    expect(await balance(inviter)).toBe($(0.05));
    await buy(friend, 'silver', HOUSE);
    expect(await balance(inviter)).toBe($(0.05));
    const team = (await call('get', '/me/team', undefined, { token: inviter.token })).body;
    expect(team.members[0]).toMatchObject({ name: 'Faarax Test', tier: 'bronze', reward: $(0.05) });
  });

  it('blocks sign-up with a code nobody has', async () => {
    const r = await call('post', '/auth/sign-up', { name: 'Nobody Test', email: 'nobody@roonpay.example', password: 'Test-pass-123', inviteCode: 'ZZZZZZ' });
    expect(r.body.error.code).toBe('INVITE_NOT_FOUND');
  });

  it('allows invites and package codes between two accounts on the same phone (owner, Dec 2026)', async () => {
    const owner = await signUp('Owner Test', { device: 'device-same-123' });
    await fund(owner, 1);
    await buy(owner, 'bronze', HOUSE);
    const second = await signUp('Second Test', { inviteCode: owner.inviteCode, device: 'device-same-123' });
    await fund(second, 1);
    expect((await buy(second, 'bronze', owner.inviteCode)).status).toBe(200);
    expect(await balance(owner)).toBe($(0.9) + $(0.05));
  }, LONG);
});

describe('package link (§4.5.2)', () => {
  it('pays the code owner 90% of the price and uses one slot of their package', async () => {
    const owner = await signUp('Owner Test');
    await fund(owner, 1);
    await buy(owner, 'bronze', HOUSE);
    const buyer = await signUp('Buyer Test');
    await fund(buyer, 1);
    expect((await buy(buyer, 'bronze', owner.inviteCode)).status).toBe(200);
    expect(await balance(owner)).toBe($(0.9));
    const pkgs = (await call('get', '/me/packages', undefined, { token: owner.token })).body;
    expect(pkgs[0].buyers).toHaveLength(1);
  });

  it('a package’s own code buys through that exact package (Package details)', async () => {
    const owner = await signUp('Owner Test');
    await fund(owner, 2);
    await buy(owner, 'bronze', HOUSE);
    // Fill the first bronze, buy a second one: its code must use the second package's slots.
    for (let i = 0; i < 5; i++) {
      const b = await signUp(`Filler ${i}`);
      await fund(b, 1);
      await buy(b, 'bronze', owner.inviteCode);
    }
    await buy(owner, 'bronze', HOUSE);
    const [newest] = (await call('get', '/me/packages', undefined, { token: owner.token })).body;
    expect(newest.code).toMatch(/^B[A-Z2-9]{5}$/);
    expect(newest.url.endsWith(`/p/${newest.code}`)).toBe(true);
    const buyer = await signUp('Buyer Test');
    await fund(buyer, 1);
    const who = await call('get', `/code-owner?code=${newest.code.toLowerCase()}&tier=bronze`, undefined, { token: buyer.token });
    expect(who.body).toMatchObject({ name: 'Owner Test', slotsLeft: 5 });
    expect((await buy(buyer, 'silver', newest.code)).body.error.code).toBe('INVALID_INPUT');
    expect((await buy(buyer, 'bronze', newest.code)).status).toBe(200);
    const after = (await call('get', '/me/packages', undefined, { token: owner.token })).body;
    expect(after[0].buyers).toHaveLength(1);
  }, LONG);

  it('refuses your own package code, already at the checkout preview', async () => {
    const owner = await signUp('Owner Test');
    await fund(owner, 2);
    const bought = await buy(owner, 'bronze', HOUSE);
    const code = bought.body.code as string;
    expect((await call('get', `/code-owner?code=${code}&tier=bronze`, undefined, { token: owner.token })).body.error.code).toBe('SELF_INVITE');
  }, LONG);

  it('lets a member buy the same tier again only when their package is full (§4.4)', async () => {
    const owner = await signUp('Owner Test');
    await fund(owner, 7);
    await buy(owner, 'bronze', HOUSE);
    const early = await buy(owner, 'bronze', HOUSE);
    expect(early.body.error.code).toBe('PACKAGE_NOT_FULL');
    expect(early.body.error.details).toEqual({ used: 0, slots: 5 });
    // Another tier is fine.
    expect((await buy(owner, 'silver', HOUSE)).status).toBe(200);
    // Once all 5 slots are used, bronze can be bought again.
    for (let i = 0; i < 5; i++) {
      const b = await signUp(`Buyer ${i}`);
      await fund(b, 1);
      expect((await buy(b, 'bronze', owner.inviteCode)).status).toBe(200);
    }
    expect((await buy(owner, 'bronze', HOUSE)).status).toBe(200);
  }, LONG);

  it('refuses a code whose owner has no package of that tier', async () => {
    const owner = await signUp('Owner Test');
    const buyer = await signUp('Buyer Test');
    await fund(buyer, 5);
    const r = await buy(buyer, 'silver', owner.inviteCode);
    expect(r.body.error.code).toBe('NO_FREE_SLOTS');
    expect(await balance(buyer)).toBe($(5));
  });

  it('stops after 5 slots', async () => {
    const owner = await signUp('Owner Test');
    await fund(owner, 1);
    await buy(owner, 'bronze', HOUSE);
    for (let i = 0; i < 5; i++) {
      const b = await signUp(`Buyer${i} Test`);
      await fund(b, 1);
      expect((await buy(b, 'bronze', owner.inviteCode)).status).toBe(200);
    }
    const late = await signUp('Late Test');
    await fund(late, 1);
    expect((await buy(late, 'bronze', owner.inviteCode)).body.error.code).toBe('NO_FREE_SLOTS');
    expect(await balance(owner)).toBe($(4.5));
  }, LONG);

  it('never lets two buyers take the same last slot', async () => {
    const owner = await signUp('Owner Test');
    await fund(owner, 1);
    await buy(owner, 'bronze', HOUSE);
    for (let i = 0; i < 4; i++) {
      const b = await signUp(`Early${i} Test`);
      await fund(b, 1);
      await buy(b, 'bronze', owner.inviteCode);
    }
    const x = await signUp('Racer One');
    const y = await signUp('Racer Two');
    await fund(x, 1);
    await fund(y, 1);
    const results = await Promise.all([buy(x, 'bronze', owner.inviteCode), buy(y, 'bronze', owner.inviteCode)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
    expect(results.find((r) => r.status === 400)?.body.error.code).toBe('NO_FREE_SLOTS');
    const link = await prisma.package.findFirstOrThrow({ where: { memberId: owner.id } });
    expect(await prisma.package.count({ where: { viaId: link.id } })).toBe(5);
  }, LONG);

  it('first package through the inviter’s own code pays the link reward and the invite reward', async () => {
    const inviter = await signUp('Hodan Test');
    await fund(inviter, 1);
    await buy(inviter, 'bronze', HOUSE);
    const friend = await signUp('Faarax Test', { inviteCode: inviter.inviteCode });
    await fund(friend, 1);
    await buy(friend, 'bronze', inviter.inviteCode);
    expect(await balance(inviter)).toBe($(0.95)); // $0.90 link reward + $0.05 invite reward (Dec 2026)
  });

  it('signing up through a package link makes its owner the inviter', async () => {
    const owner = await signUp('Owner Test');
    await fund(owner, 1);
    const pkg = (await buy(owner, 'bronze', HOUSE)).body;
    const code = pkg.url.split('/p/')[1];
    const info = await call('get', `/links/${code}`);
    expect(info.body).toMatchObject({ tier: 'bronze', slotsLeft: 5, rewardPercent: 90 });
    const friend = await signUp('Friend Test', { packageLink: code });
    expect((await prisma.member.findUniqueOrThrow({ where: { id: friend.id } })).inviterId).toBe(owner.id);
  });
});

describe('leaderboard (§4.8)', () => {
  it('counts only invited friends who bought a package', async () => {
    const inviter = await signUp('Hodan Test');
    const buyer = await signUp('Faarax Test', { inviteCode: inviter.inviteCode });
    await signUp('Sahra Test', { inviteCode: inviter.inviteCode }); // signed up, never buys
    const lonely = await signUp('Omar Test');
    await signUp('Nimco Test', { inviteCode: lonely.inviteCode }); // signed up, never buys
    await fund(buyer, 1);
    await buy(buyer, 'bronze', HOUSE);
    const board = (await call('get', '/me/leaderboard?period=all', undefined, { token: inviter.token })).body;
    expect(board.leaders).toHaveLength(1);
    expect(board.leaders[0]).toMatchObject({ name: 'Hodan T.', invites: 1, earned: $(0.05) });
    expect(board.me).toMatchObject({ rank: 1, invites: 1, earned: $(0.05) });
  });
});

describe('daily reward (§4.6)', () => {
  it('pays weekly ÷ 7 once per day, also without a package', async () => {
    const a = await signUp('Asha Test');
    // No package needed (owner's choice, Dec 2026).
    const first = await call('post', '/me/daily/claim', {}, { token: a.token, key: key() });
    expect(first.body.amount).toBe(143n); // $0.10 ÷ 7 = $0.0143
    const second = await call('post', '/me/daily/claim', {}, { token: a.token, key: key() });
    expect(second.body.error.code).toBe('ALREADY_CLAIMED');
    expect(await balance(a)).toBe(143n);
  });
});

describe('email confirmation (§4.1)', () => {
  it('refuses every money action until the email is confirmed, then allows it', async () => {
    const a = await signUp('Asha Test', { unconfirmed: true });
    await call('put', '/me/pin', { newPin: '1234' }, { token: a.token });
    const deposit = { method: 'mobile:zaad', amount: $(5), payer: '063 000 0000', reference: 'CONFIRM1' };
    const tries: [string, unknown][] = [
      ['/me/deposits', deposit],
      ['/me/packages', { tier: 'bronze', code: HOUSE }],
      ['/me/daily/claim', {}],
      ['/me/withdrawals', { amount: $(10), pin: '1234' }],
    ];
    for (const [path, data] of tries) {
      const r = await call('post', path, data, { token: a.token, key: key() });
      expect(r.body.error?.code, path).toBe('EMAIL_NOT_CONFIRMED');
    }
    expect(await prisma.deposit.count({ where: { memberId: a.id } })).toBe(0);
    // The profile still opens, so the app can show the Confirm your email screen.
    expect((await call('get', '/me/profile', undefined, { token: a.token })).body.emailConfirmed).toBe(false);

    await prisma.member.update({ where: { id: a.id }, data: { emailConfirmedAt: new Date() } });
    expect((await call('post', '/me/deposits', deposit, { token: a.token, key: key() })).status).toBe(200);
  });
});

describe('withdrawals (§4.7)', () => {

  it('locks the full amount, keeps 5% commission, and pays out', async () => {
    const a = await signUp('Asha Test');
    await fund(a, 20);
    await readyToWithdraw(a);
    const r = await call('post', '/me/withdrawals', { amount: $(10), pin: '1234' }, { token: a.token, key: key() });
    expect(r.body).toMatchObject({ fee: $(0.5), receive: $(9.5) });
    const w = (await call('get', '/me/wallet', undefined, { token: a.token })).body;
    expect(w.available).toBe($(10));
    expect(w.locked).toBe($(10));
    await prisma.$transaction((tx) => payWithdrawal(tx, r.body.id, 'test-admin', 'TX123456'));
    const after = (await call('get', '/me/wallet', undefined, { token: a.token })).body;
    expect(after).toMatchObject({ available: $(10), locked: 0n, withdrawn: $(10) });
  });

  it('gives back the full amount when rejected', async () => {
    const a = await signUp('Asha Test');
    await fund(a, 20);
    await readyToWithdraw(a);
    const r = await call('post', '/me/withdrawals', { amount: $(15), pin: '1234' }, { token: a.token, key: key() });
    await prisma.$transaction((tx) => rejectWithdrawal(tx, r.body.id, 'test-admin', 'Wrong number'));
    expect(await balance(a)).toBe($(20));
    await expect(prisma.$transaction((tx) => rejectWithdrawal(tx, r.body.id, 'test-admin', 'again'))).rejects.toThrow();
    expect(await balance(a)).toBe($(20));
  });

  it('checks minimum, daily limit and the PIN', async () => {
    const a = await signUp('Asha Test');
    await fund(a, 500);
    await readyToWithdraw(a);
    expect((await call('post', '/me/withdrawals', { amount: $(5), pin: '1234' }, { token: a.token, key: key() })).body.error.code).toBe('BELOW_MINIMUM');
    expect((await call('post', '/me/withdrawals', { amount: $(10), pin: '9999' }, { token: a.token, key: key() })).body.error).toMatchObject({ code: 'WRONG_PIN', details: { left: 4 } });
    expect((await call('post', '/me/withdrawals', { amount: $(150), pin: '1234' }, { token: a.token, key: key() })).status).toBe(200);
    const over = await call('post', '/me/withdrawals', { amount: $(60), pin: '1234' }, { token: a.token, key: key() });
    expect(over.body.error).toMatchObject({ code: 'ABOVE_DAILY_LIMIT', details: { left: $(50) } });
  });

  it('two requests at once can never spend the same money', async () => {
    const a = await signUp('Asha Test');
    await fund(a, 15);
    await readyToWithdraw(a);
    const both = await Promise.all([
      call('post', '/me/withdrawals', { amount: $(10), pin: '1234' }, { token: a.token, key: key() }),
      call('post', '/me/withdrawals', { amount: $(10), pin: '1234' }, { token: a.token, key: key() }),
    ]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 400]);
    expect(await balance(a)).toBe($(5));
  });
});
