import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { hashSecret } from '../src/lib/hash.ts';
import { balance, buy, call, fund, prisma, resetDb, signUp, type TestMember } from './helpers.ts';

/**
 * Referral levels (CLAUDE.md §4.5.1): when a member buys their first package, up to 3 people above
 * them in the invite chain are paid: Level 1 = their inviter, Level 2 and 3 = one and two steps up.
 * Test values only.
 */
const $ = (dollars: number) => BigInt(Math.round(dollars * 10_000));
const LONG = 300_000;
const HOUSE = 'RPAY23';
const PASSWORD = 'Admin-test-pass-123';

beforeEach(resetDb);
afterAll(() => prisma.$disconnect());

async function adminLogin() {
  await prisma.admin.create({ data: { email: 'owner@roonpay.example', name: 'Owner Test', role: 'OWNER', passwordHash: await hashSecret(PASSWORD) } });
  const done = await call('post', '/admin/login', { email: 'owner@roonpay.example', password: PASSWORD });
  return done.body.token as string;
}

/** Level 1 $0.05, Level 2 $0.02, Level 3 $0.01, with the given switches. */
async function setLevels(on: [boolean, boolean, boolean]) {
  await prisma.settings.upsert({
    where: { id: 1 },
    update: { inviteReward: $(0.05), inviteRewardL2: $(0.02), inviteRewardL3: $(0.01), inviteL1On: on[0], inviteL2On: on[1], inviteL3On: on[2] },
    create: { id: 1, inviteReward: $(0.05), inviteRewardL2: $(0.02), inviteRewardL3: $(0.01), inviteL1On: on[0], inviteL2On: on[1], inviteL3On: on[2] },
  });
}

/** A invites B, B invites C, C invites D, D invites E. */
async function chain() {
  const a = await signUp('Asha Test');
  const b = await signUp('Bashir Test', { inviteCode: a.inviteCode });
  const c = await signUp('Cawo Test', { inviteCode: b.inviteCode });
  const d = await signUp('Dahir Test', { inviteCode: c.inviteCode });
  const e = await signUp('Eelo Test', { inviteCode: d.inviteCode });
  return { a, b, c, d, e };
}

async function firstPackage(m: TestMember) {
  await fund(m, 1);
  expect((await buy(m, 'bronze', HOUSE)).status).toBe(200);
}

describe('referral levels (§4.5.1)', () => {
  it('pays Levels 1–3 once on the first package, and nothing past Level 3', { timeout: LONG }, async () => {
    await setLevels([true, true, true]);
    const { a, b, c, d, e } = await chain();
    await firstPackage(e);
    expect(await balance(d)).toBe($(0.05)); // Level 1: invited E
    expect(await balance(c)).toBe($(0.02)); // Level 2
    expect(await balance(b)).toBe($(0.01)); // Level 3
    expect(await balance(a)).toBe(0n); // Level 4 doesn't exist

    // A second package pays nobody again.
    await fund(e, 1);
    await prisma.package.updateMany({ where: { memberId: e.id }, data: { slots: 0 } }); // let E buy Bronze again
    expect((await buy(e, 'bronze', HOUSE)).status).toBe(200);
    expect(await balance(d)).toBe($(0.05));
    expect(await balance(c)).toBe($(0.02));

    const rows = await prisma.transaction.findMany({ where: { type: 'REFERRAL_REWARD' }, orderBy: { level: 'asc' } });
    expect(rows.map((r) => [r.memberId, r.level, r.sourceMemberId])).toEqual([
      [d.id, 1, e.id],
      [c.id, 2, e.id],
      [b.id, 3, e.id],
    ]);
    const notes = await prisma.notification.findMany({ where: { memberId: c.id, kind: 'inviteRewardLevel' } });
    expect(notes[0].values).toMatchObject({ level: 2, name: 'Eelo', via: 'Dahir' });
  });

  it('a level that is off pays nothing; a short chain pays only the levels that exist', { timeout: LONG }, async () => {
    await setLevels([true, false, true]);
    const { a, b, c } = await chain();
    await firstPackage(c); // chain above C: B (L1), A (L2, off), nobody at L3
    expect(await balance(b)).toBe($(0.05));
    expect(await balance(a)).toBe(0n);
  });

  it('holds a flagged member’s level reward', { timeout: LONG }, async () => {
    await setLevels([true, true, true]);
    const { a, b, c } = await chain();
    await prisma.member.update({ where: { id: a.id }, data: { flagged: true } });
    await firstPackage(c);
    expect(await balance(a)).toBe(0n);
    const held = await prisma.heldReward.findMany({ where: { memberId: a.id } });
    expect(held.map((h) => [h.amount, h.level])).toEqual([[$(0.02), 2]]);
    expect(await balance(b)).toBe($(0.05));
  });

  it('the leaderboard counts only Level 1', { timeout: LONG }, async () => {
    await setLevels([true, true, true]);
    const { a, c } = await chain();
    await firstPackage(c);
    const board = (await call('get', '/me/leaderboard?period=all', undefined, { token: a.token })).body;
    expect(board.leaders.map((l: { name: string }) => l.name)).toEqual(['Bashir T.']);
    expect(board.me).toMatchObject({ invites: 0, earned: 0n });
  });

  it('Team shows people and money per level', { timeout: LONG }, async () => {
    await setLevels([true, true, true]);
    const { a, c } = await chain();
    await firstPackage(c);
    const team = (await call('get', '/me/team', undefined, { token: a.token })).body;
    expect(team.levels).toMatchObject([
      { level: 1, on: true, people: 1, earned: 0n },
      { level: 2, on: true, people: 1, earned: $(0.02) },
      { level: 3, on: true, people: 1, earned: 0n },
    ]);
  });

  it('admin: saving the levels needs a reason, which goes to the audit log', { timeout: LONG }, async () => {
    const token = await adminLogin();
    const levels = [
      { on: true, amount: $(0.05) },
      { on: true, amount: $(0.02) },
      { on: false, amount: $(0.01) },
    ];
    const noReason = await call('patch', '/admin/settings', { change: { inviteLevels: { levels, reason: '' } }, label: 'Invite levels' }, { token });
    expect(noReason.body.error.code).toBe('VALIDATION');
    const saved = await call('patch', '/admin/settings', { change: { inviteLevels: { levels, reason: 'Client asked for Level 2' } }, label: 'Invite levels' }, { token });
    expect(saved.status).toBe(200);
    const s = (await call('get', '/admin/settings', undefined, { token })).body;
    expect(s.inviteLevels).toMatchObject([
      { level: 1, on: true, amount: $(0.05) },
      { level: 2, on: true, amount: $(0.02) },
      { level: 3, on: false, amount: $(0.01) },
    ]);
    const log = await prisma.auditLog.findFirst({ where: { entity: { contains: 'invite levels' } } });
    expect(log).toMatchObject({ before: 'L1 $0.05 · L2 off · L3 off', after: 'L1 $0.05 · L2 $0.02 · L3 off', reason: 'Client asked for Level 2' });
  });
});
