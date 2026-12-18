import type { Member, Package, Tier } from '../generated/prisma/client.ts';
import { cleanCode, firstName, initialsOf, INVITE_CODE_PATTERN } from '../lib/codes.ts';
import { env } from '../lib/env.ts';
import { ApiError } from '../lib/errors.ts';
import { prisma, type Tx } from '../lib/prisma.ts';
import { loadSettings } from './settings.ts';

type Db = Tx | typeof prisma;

/**
 * Package links (CLAUDE.md §4.5.2). Every package is also a link with N slots; a purchase that
 * goes through it is a package row whose `viaId` points at it, so used slots = those rows.
 * Two buyers can never take the same last slot: the link's row is locked (FOR UPDATE) and its
 * slots are counted again after the lock, inside the purchase's transaction.
 */

export async function memberByInviteCode(typed: string, db: Db = prisma) {
  const code = cleanCode(typed);
  if (!INVITE_CODE_PATTERN.test(code)) return null;
  return db.member.findUnique({ where: { inviteCode: code } });
}

export const linkUrl = (code: string) => `${env.SITE_URL.replace(/\/$/, '')}/p/${code}`;

export async function linkByCode(typed: string, db: Db = prisma) {
  const code = typed.trim().toUpperCase();
  if (!/^[A-Z0-9]{4,12}$/.test(code)) return null;
  return db.package.findUnique({ where: { code }, include: { member: true } });
}

const usedSlots = (db: Db, packageId: string) => db.package.count({ where: { viaId: packageId } });
const lockPackage = (db: Db, id: string) => db.$queryRaw`SELECT id FROM packages WHERE id = ${id} FOR UPDATE`;

export type FoundLink = { house: true } | { house: false; owner: Member; pkg: Package; slotsLeft: number };

/**
 * Only the same account counts as "yourself". Other accounts used on the same phone may use each
 * other's links and codes (owner's choice, Dec 2026); the admin still sees a "Shared device" alert.
 */
const isSelf = (buyerId: string, owner: Member) => owner.id === buyerId;

/**
 * A code typed at checkout (§4.4, §4.5.2): the RoomPay code; a member's invite code, which
 * points at that member's OLDEST package of the same tier with free slots; or one package's own
 * code (shown on its Package details), which is that exact package link. `lock` = called from
 * the purchase transaction (locks the chosen link). Throws when the code can't be used.
 */
export async function findFreeLink(db: Db, buyerId: string, typed: string, tier: Tier, lock: boolean): Promise<FoundLink> {
  const code = cleanCode(typed);
  if (!code) throw new ApiError('CODE_REQUIRED', 'Enter a member code');
  const s = await loadSettings(db);
  if (code === s.housePurchaseCode) return { house: true };
  const owner = await memberByInviteCode(code, db);
  if (!owner) {
    if (await linkByCode(code, db)) return findExactLink(db, buyerId, code, tier, lock);
    throw new ApiError('INVITE_NOT_FOUND', 'No member has this code');
  }
  if (isSelf(buyerId, owner)) throw new ApiError('SELF_INVITE', 'This is your own code');
  const candidates = await db.package.findMany({ where: { memberId: owner.id, tier }, orderBy: [{ boughtAt: 'asc' }, { id: 'asc' }] });
  for (const pkg of candidates) {
    if (lock) await lockPackage(db, pkg.id);
    const used = await usedSlots(db, pkg.id);
    if (used < pkg.slots) return { house: false, owner, pkg, slotsLeft: pkg.slots - used };
  }
  throw new ApiError('NO_FREE_SLOTS', 'This member has no package of this tier with free slots', { name: firstName(owner.name) });
}

/** Buying through a specific package link (/p/<code>): same checks as a member code. */
export async function findExactLink(db: Db, buyerId: string, linkCode: string, tier: Tier, lock: boolean): Promise<FoundLink> {
  const found = await linkByCode(linkCode, db);
  if (!found) throw new ApiError('NOT_FOUND', 'This package link does not exist');
  const { member: owner, ...pkg } = found;
  if (isSelf(buyerId, owner)) throw new ApiError('SELF_INVITE', 'This is your own package link');
  if (pkg.tier !== tier) throw new ApiError('INVALID_INPUT', 'This code is for another package');
  if (lock) await lockPackage(db, pkg.id);
  const used = await usedSlots(db, pkg.id);
  if (used >= pkg.slots) throw new ApiError('NO_FREE_SLOTS', 'This package link has no free slots', { name: firstName(owner.name) });
  return { house: false, owner, pkg, slotsLeft: pkg.slots - used };
}

/** A package link as anyone who opens it sees it (website /p/<code>). No login needed. */
export async function getPackageLink(code: string) {
  const found = await linkByCode(code);
  if (!found) throw new ApiError('NOT_FOUND', 'This package link does not exist');
  const [tier, used] = await Promise.all([prisma.packageTier.findUnique({ where: { tier: found.tier } }), usedSlots(prisma, found.id)]);
  return {
    code: found.code,
    tier: found.tier,
    price: tier?.price ?? found.price,
    owner: { name: found.member.name, initials: initialsOf(found.member.name) },
    ownerInviteCode: found.member.inviteCode,
    slotsLeft: Math.max(0, found.slots - used),
    slots: found.slots,
    rewardPercent: found.rewardBp / 100,
  };
}

/** Owned packages in the apps' shape: each with its link and one buyer per used slot. */
export async function ownedPackages(memberId: string, id?: string) {
  const rows = await prisma.package.findMany({
    where: { memberId, ...(id ? { id } : {}) },
    orderBy: { boughtAt: 'desc' },
    include: { sales: { orderBy: { boughtAt: 'asc' }, include: { member: { select: { name: true } } } } },
  });
  return rows.map((p) => ({
    id: p.id,
    tier: p.tier,
    price: p.price,
    boughtAt: p.boughtAt.toISOString(),
    url: linkUrl(p.code),
    /** This package's own code: typed at checkout, it buys through this exact link. */
    code: p.code,
    slots: p.slots,
    rewardPercent: p.rewardBp / 100,
    buyers: p.sales.map((s) => ({ name: s.member.name, initials: initialsOf(s.member.name), at: s.boughtAt.toISOString() })),
  }));
}
