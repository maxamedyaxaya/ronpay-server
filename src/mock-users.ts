import { randomBytes } from 'node:crypto';
import { appendFileSync } from 'node:fs';

import type { Tier } from './generated/prisma/client.ts';
import { randomCode } from './lib/codes.ts';
import { hashSecret } from './lib/hash.ts';
import { prisma, type Tx } from './lib/prisma.ts';
import { claimDaily } from './services/daily.ts';
import { buyPackage } from './services/purchase.ts';
import { loadSettings } from './services/settings.ts';
import { approveDeposit, approveWithdrawal, payWithdrawal, rejectDeposit, rejectWithdrawal, requestWithdrawal, submitDeposit } from './services/wallet.ts';

/**
 * Mock members for demos and testing (Dec 2026).
 *
 *   npm run mock:create   adds 100 mock members with realistic activity (refuses if they exist)
 *   npm run mock:delete   removes every mock member and everything they did, nothing else
 *
 * A mock member is any member whose email ends in @mock.roompay.test (.test addresses can never
 * belong to a real person). All their money goes through the app's own services, so every
 * balance follows the money rules (CLAUDE.md §5). They only ever use each other's codes or the
 * RoomPay code, never a real member's. They all share one password, MOCK_USERS_PASSWORD in
 * api/.env (made on first run, never printed), so you can log in as any of them.
 *
 * Runs against the database in api/.env (the live one). Tests use DB_SCHEMA=test.
 */
export const MOCK_DOMAIN = '@mock.roompay.test';
const COUNT = 100;
const DAY = 86_400_000;

const FIRST = ['Ahmed', 'Mohamed', 'Abdi', 'Hassan', 'Ali', 'Omar', 'Yusuf', 'Ismail', 'Abdirahman', 'Mustafa', 'Ibrahim', 'Khalid', 'Hamza', 'Bashir', 'Farah', 'Hodan', 'Amina', 'Fadumo', 'Hawa', 'Khadija', 'Asha', 'Sahra', 'Ifrah', 'Nimco', 'Ubah', 'Sagal', 'Ayan', 'Deeqa', 'Hibo', 'Muna'];
const LAST = ['Warsame', 'Jama', 'Abdi', 'Hirsi', 'Farah', 'Aden', 'Osman', 'Yusuf', 'Duale', 'Egal', 'Elmi', 'Gulaid', 'Ismail', 'Nur', 'Samatar', 'Mahamud', 'Barre', 'Dirie', 'Awale', 'Robleh'];

/** A small seeded random generator, so every run makes the same kind of data. */
let seed = 20261208;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const pick = <T>(list: readonly T[]) => list[Math.floor(rnd() * list.length)];
const chance = (p: number) => rnd() < p;
const dollars = (min: number, max: number) => BigInt(Math.floor(min + rnd() * (max - min + 1))) * 10_000n;

const mockWhere = { email: { endsWith: MOCK_DOMAIN } };
/** Neon sometimes drops the connection during long runs: such errors are retried (a failed transaction wrote nothing). */
const dropped = (e: unknown) => /ConnectionClosed|closed the connection|Can.t reach database|ECONNRESET|P1001|P1017|timed out/i.test(String((e as Error)?.stack ?? e) + JSON.stringify(e));
async function retry<T>(fn: () => Promise<T>, tries = 5): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= tries || !dropped(e)) throw e;
      await new Promise((r) => setTimeout(r, 2000 * i));
    }
  }
}
const run = <T>(fn: (tx: Tx) => Promise<T>) => retry(() => prisma.$transaction(fn, { timeout: 60_000, maxWait: 30_000 }));

/**
 * Runs one action "at" a past time: everything it writes for mock members (money rows, deposits,
 * packages, withdrawals, notifications) is moved to that time, so dashboards and the leaderboard
 * look like 30 days of real use. Only rows of mock members written by this action are touched.
 */
async function at<T>(when: Date, ids: string[], fn: (tx: Tx) => Promise<T>): Promise<T | undefined> {
  const t0 = new Date();
  let out: T | undefined;
  try {
    out = await run(fn);
  } catch (e) {
    if (dropped(e)) throw e; // Still no connection after retries: stop, so nothing is half done.
    return undefined; // A refused action (e.g. a rule) is simply skipped.
  }
  const mine = { memberId: { in: ids }, createdAt: { gte: t0 } };
  await retry(() => prisma.transaction.updateMany({ where: mine, data: { createdAt: when } }));
  await retry(() => prisma.deposit.updateMany({ where: mine, data: { createdAt: when } }));
  await retry(() => prisma.withdrawal.updateMany({ where: mine, data: { createdAt: when } }));
  await retry(() => prisma.notification.updateMany({ where: mine, data: { createdAt: when } }));
  await retry(() => prisma.package.updateMany({ where: { memberId: { in: ids }, boughtAt: { gte: t0 } }, data: { boughtAt: when } }));
  return out;
}

async function create() {
  if ((await prisma.member.count({ where: mockWhere })) > 0) {
    console.error('Mock members already exist. Run "npm run mock:delete" first.');
    process.exit(1);
  }
  let password = process.env.MOCK_USERS_PASSWORD;
  if (!password) {
    password = randomBytes(9).toString('base64url');
    appendFileSync('.env', `\n# Shared password of the mock members (npm run mock:create). Test value only.\nMOCK_USERS_PASSWORD="${password}"\n`);
    console.log('Saved a new shared password for the mock members as MOCK_USERS_PASSWORD in api/.env.');
  }
  const passwordHash = await hashSecret(password);
  const settings = await loadSettings();
  const owner = await prisma.admin.findFirst({ where: { role: 'OWNER' }, orderBy: { createdAt: 'asc' } });
  const reviewer = owner?.id ?? 'mock-seed';
  const accounts = await prisma.depositAccount.findMany({ where: { active: true } });
  const methods = await prisma.withdrawMethod.findMany({ where: { active: true } });
  const tiers = (await prisma.packageTier.findMany({ where: { visible: true }, orderBy: { price: 'asc' } })).filter((t) => t.price <= 250_000n);
  if (!accounts.length || !tiers.length) throw new Error('Run the seed first: no deposit methods or packages.');

  // 1. The members, joined over the last 30 days, many invited by an earlier mock member.
  const now = Date.now();
  const joins = Array.from({ length: COUNT }, () => now - Math.floor((2 + rnd() * 28) * DAY)).sort((a, b) => a - b);
  const members: { id: string; code: string; joined: number }[] = [];
  const used = new Set<string>();
  for (let i = 0; i < COUNT; i++) {
    const n = String(i + 1).padStart(3, '0');
    let name = `${pick(FIRST)} ${pick(LAST)}`;
    while (used.has(name)) name = `${pick(FIRST)} ${pick(LAST)}`;
    used.add(name);
    let inviteCode = randomCode(6);
    while (inviteCode === settings.housePurchaseCode || (await retry(() => prisma.member.findUnique({ where: { inviteCode } })))) inviteCode = randomCode(6);
    const inviter = i > 4 && chance(0.65) ? pick(members.slice(0, i)) : undefined;
    const confirmed = chance(0.85);
    const m = await retry(() => prisma.member.create({
      data: {
        email: `mock${n}${MOCK_DOMAIN}`,
        passwordHash,
        name,
        nickname: chance(0.2) ? `${name.split(' ')[0]}${n}` : null,
        useNickname: false,
        inviteCode,
        inviterId: inviter?.id,
        emailConfirmedAt: confirmed ? new Date(joins[i] + 3_600_000) : null,
        withdrawMethod: confirmed && methods.length && chance(0.6) ? pick(methods).name : null,
        withdrawNumber: null,
        createdAt: new Date(joins[i]),
      },
    }));
    if (m.withdrawMethod) await retry(() => prisma.member.update({ where: { id: m.id }, data: { withdrawNumber: `063${String(Math.floor(rnd() * 1e7)).padStart(7, '0')}` } }));
    members.push({ id: m.id, code: inviteCode, joined: joins[i] });
  }
  const ids = members.map((m) => m.id);
  console.log(`Created ${COUNT} mock members.`);

  // 2. Deposits: most approved, some waiting, a few rejected.
  let deposits = 0;
  for (const m of members) {
    const count = 1 + Math.floor(rnd() * 3);
    for (let k = 0; k < count; k++) {
      const when = new Date(m.joined + (k + 1) * (2 + rnd() * 20) * 3_600_000);
      if (when.getTime() > now) continue;
      const acc = pick(accounts);
      const amount = chance(0.7) ? dollars(5, 40) : dollars(41, 150);
      const fate = rnd();
      const done = await at(when, ids, async (tx) => {
        const { id } = await submitDeposit(tx, m.id, {
          method: `${acc.kind === 'BANK' ? 'bank' : 'mobile'}:${acc.key}`,
          amount,
          reference: `MOCK${randomCode(8)}`,
          payer: acc.kind === 'BANK' ? 'Mock Payer' : `063${String(Math.floor(rnd() * 1e7)).padStart(7, '0')}`,
          payerAccount: acc.kind === 'BANK' ? '0000 0000' : undefined,
        });
        if (fate < 0.85) await approveDeposit(tx, id, reviewer);
        else if (fate < 0.93) await rejectDeposit(tx, id, reviewer, 'Reference not found (mock data)');
        return id;
      });
      if (done) deposits++;
    }
  }
  console.log(`Made ${deposits} deposits.`);

  // 3. Packages, bought with another mock member's code when one has a free slot, else the RoomPay code.
  let purchases = 0;
  for (const m of members) {
    const buys = chance(0.8) ? 1 + Math.floor(rnd() * 2) : 0;
    for (let k = 0; k < buys; k++) {
      const tier = pick(tiers).tier as Tier;
      const when = new Date(Math.min(now - 60_000, m.joined + (1 + k) * (6 + rnd() * 30) * 3_600_000));
      const sellers = await retry(() => prisma.package.findMany({
        where: { tier, memberId: { in: ids, not: m.id } },
        select: { slots: true, member: { select: { inviteCode: true } }, _count: { select: { sales: true } } },
      }));
      const open = sellers.filter((p) => p._count.sales < p.slots);
      const code = open.length && chance(0.75) ? pick(open).member.inviteCode : settings.housePurchaseCode;
      if (await at(when, ids, (tx) => buyPackage(tx, m.id, tier, code))) purchases++;
    }
  }
  console.log(`Bought ${purchases} packages.`);

  // 4. Today's daily reward for most of them.
  let claims = 0;
  for (const m of members) {
    if (!chance(0.6)) continue;
    try {
      await run((tx) => claimDaily(tx, m.id));
      claims++;
    } catch {
      // Switched off, or no reward today.
    }
  }
  console.log(`Claimed ${claims} daily rewards.`);

  // 5. A few withdrawals: paid, approved, waiting and rejected.
  let withdrawals = 0;
  const ready = await retry(() => prisma.member.findMany({ where: { ...mockWhere, emailConfirmedAt: { not: null }, withdrawNumber: { not: null } }, select: { id: true } }));
  for (const r of ready.slice(0, 20)) {
    const amount = dollars(10, 20);
    const fate = rnd();
    const done = await at(new Date(now - Math.floor(rnd() * 3 * DAY)), ids, async (tx) => {
      const { id } = await requestWithdrawal(tx, r.id, amount);
      if (fate < 0.45) {
        await approveWithdrawal(tx, id, reviewer);
        await payWithdrawal(tx, id, reviewer, `MOCKPAY${randomCode(6)}`);
      } else if (fate < 0.6) await approveWithdrawal(tx, id, reviewer);
      else if (fate < 0.75) await rejectWithdrawal(tx, id, reviewer, 'Number does not match (mock data)');
      return id;
    });
    if (done) withdrawals++;
  }
  console.log(`Made ${withdrawals} withdrawals.`);
  console.log(`Done. Log in as mock001${MOCK_DOMAIN} … mock${String(COUNT).padStart(3, '0')}${MOCK_DOMAIN} with MOCK_USERS_PASSWORD from api/.env.`);
}

async function remove() {
  const ids = (await prisma.member.findMany({ where: mockWhere, select: { id: true } })).map((m) => m.id);
  if (!ids.length) {
    console.log('There are no mock members.');
    return;
  }
  const mine = { memberId: { in: ids } };
  const counts = await run(async (tx) => {
    // Links from real members to mock ones are cut, never deleted (normally there are none).
    const realVia = await tx.package.updateMany({ where: { memberId: { notIn: ids }, via: { memberId: { in: ids } } }, data: { viaId: null } });
    const realSource = await tx.transaction.updateMany({ where: { memberId: { notIn: ids }, sourceMemberId: { in: ids } }, data: { sourceMemberId: null } });
    const realInvited = await tx.member.updateMany({ where: { id: { notIn: ids }, inviterId: { in: ids } }, data: { inviterId: null } });
    if (realVia.count + realSource.count + realInvited.count > 0) {
      console.log(`Note: ${realVia.count + realSource.count + realInvited.count} links from real members to mock ones were cut (their money stays).`);
    }
    const out = {
      transactions: (await tx.transaction.deleteMany({ where: mine })).count,
      heldRewards: (await tx.heldReward.deleteMany({ where: { OR: [mine, { sourceMemberId: { in: ids } }] } })).count,
      deposits: (await tx.deposit.deleteMany({ where: mine })).count,
      withdrawals: (await tx.withdrawal.deleteMany({ where: mine })).count,
      dailyClaims: (await tx.dailyClaim.deleteMany({ where: mine })).count,
      reports: (await tx.report.deleteMany({ where: mine })).count,
      idempotencyKeys: (await tx.idempotencyKey.deleteMany({ where: mine })).count,
      auditEntries: (await tx.auditLog.deleteMany({ where: { entityId: { in: ids } } })).count,
      packages: (await tx.package.deleteMany({ where: mine })).count,
      members: 0,
    };
    await tx.member.updateMany({ where: { id: { in: ids } }, data: { inviterId: null } });
    // Sessions, email codes and notifications go with the member (cascade).
    out.members = (await tx.member.deleteMany({ where: { id: { in: ids } } })).count;
    return out;
  });
  console.log('Deleted the mock members and everything they did:', counts);
}

const command = process.argv[2];
try {
  if (command === 'create') await create();
  else if (command === 'delete') await remove();
  else console.error('Use: npm run mock:create  or  npm run mock:delete');
} finally {
  await prisma.$disconnect();
}
