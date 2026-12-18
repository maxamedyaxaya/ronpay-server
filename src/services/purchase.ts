import type { Tier } from '../generated/prisma/client.ts';
import { firstName, randomCode } from '../lib/codes.ts';
import { ApiError } from '../lib/errors.ts';
import { percentOf } from '../lib/money.ts';
import type { Tx } from '../lib/prisma.ts';
import { addTx, balanceOf, lockMember } from './ledger.ts';
import { findExactLink, findFreeLink, linkUrl } from './links.ts';
import { notify } from './notify.ts';
import { inviteLevels, loadSettings } from './settings.ts';

/**
 * Buy a package from the wallet (CLAUDE.md §4.4). Runs inside the idempotent transaction, so
 * every write below (purchase, new package and link, slot use, rewards, notifications) is
 * saved together or not at all.
 *
 * A code is required: a member's invite code or a package link (that member earns the link
 * reward and one slot is used), or the RoomPay code (nobody earns, no slot).
 * A member can buy a tier again only when every package they own of that tier is full (all
 * slots used, §4.4).
 * The buyer's first package also pays their inviter the invite reward once (§4.5.1), unless it
 * was bought through that same inviter's link or code (then only the link reward, §4.5.2).
 */
export async function buyPackage(tx: Tx, buyerId: string, tier: Tier, code: string, linkCode?: string) {
  // The buyer's row is locked first: their purchases and withdrawals run one at a time.
  await lockMember(tx, buyerId);
  const item = await tx.packageTier.findUnique({ where: { tier } });
  if (!item || !item.visible) throw new ApiError('NOT_FOUND', 'Package not found');
  const s = await loadSettings(tx);

  // No buying a tier again while a package of that tier still has free slots (§4.4, Dec 2026).
  const mine = await tx.package.findMany({ where: { memberId: buyerId, tier }, select: { slots: true, _count: { select: { sales: true } } } });
  const open = mine.find((p) => p._count.sales < p.slots);
  if (open) {
    throw new ApiError('PACKAGE_NOT_FULL', 'You can buy this package again when all its slots are used', { used: open._count.sales, slots: open.slots });
  }

  // Every check first, so a refused code or a low balance writes nothing.
  const link = linkCode ? await findExactLink(tx, buyerId, linkCode, tier, true) : await findFreeLink(tx, buyerId, code, tier, true);
  const available = await balanceOf(tx, buyerId);
  if (available < item.price) throw new ApiError('INSUFFICIENT_BALANCE', 'Not enough balance', { missing: item.price - available });

  const buyer = await tx.member.findUniqueOrThrow({ where: { id: buyerId } });
  const pkg = await tx.package.create({
    // The new link keeps the tier's current reward % and slots for good (§4.5.2).
    data: { memberId: buyerId, tier, price: item.price, slots: item.slots, rewardBp: item.rewardBp, code: await newLinkCode(tx, tier), viaId: link.house ? null : link.pkg.id },
  });
  await addTx(tx, { memberId: buyerId, type: 'PACKAGE_PURCHASE', amount: -item.price, packageId: pkg.id, tier });
  await notify(tx, buyerId, 'packageActive', {}, { tier });

  if (!link.house) {
    // The link pays the % it was bought with.
    const reward = percentOf(item.price, link.pkg.rewardBp / 100);
    const owner = link.owner;
    await credit(tx, owner.id, owner.flagged, { type: 'PACKAGE_LINK_REWARD', amount: reward, sourceMemberId: buyerId, packageId: link.pkg.id, tier });
    if (!owner.flagged) {
      await notify(tx, owner.id, 'linkSale', { name: firstName(buyer.name) }, { amount: reward, tier });
      const left = link.slotsLeft - 1;
      if (left > 0 && left <= 2) await notify(tx, owner.id, 'slotsLow', { count: left }, { tier });
    }
  }

  // First package: the invite reward, exactly once (firstPurchaseAt is set under the row lock).
  if (!buyer.firstPurchaseAt) {
    await tx.member.update({ where: { id: buyerId }, data: { firstPurchaseAt: new Date() } });
    // Paid even when the package was bought with the inviter's own code or link (owner's choice,
    // Dec 2026): the inviter then gets both rewards.
    // Referral levels (client request, Dec 2026): Level 1 = the inviter, Level 2 = who invited them,
    // Level 3 = one more step up. A level that is off pays nothing; a short chain pays only the
    // levels that exist; nothing past Level 3.
    const seen = new Set([buyerId]);
    let nextId = buyer.inviterId;
    let below = buyer; // the member just under the earner, named in Level 2–3 notifications
    for (const lv of inviteLevels(s)) {
      if (!nextId || seen.has(nextId)) break;
      seen.add(nextId);
      const earner = await tx.member.findUniqueOrThrow({ where: { id: nextId } });
      if (lv.on && lv.amount > 0n) {
        await credit(tx, earner.id, earner.flagged, { type: 'REFERRAL_REWARD', amount: lv.amount, sourceMemberId: buyerId, level: lv.level });
        if (!earner.flagged) {
          if (lv.level === 1) await notify(tx, earner.id, 'inviteReward', { name: firstName(buyer.name) }, { amount: lv.amount });
          else await notify(tx, earner.id, 'inviteRewardLevel', { level: lv.level, name: firstName(buyer.name), via: firstName(below.name) }, { amount: lv.amount });
        }
      }
      below = earner;
      nextId = earner.inviterId;
    }
  }

  // A new package has no buyers yet.
  return { id: pkg.id, tier: pkg.tier, price: pkg.price, boughtAt: pkg.boughtAt.toISOString(), url: linkUrl(pkg.code), code: pkg.code, buyers: [] };
}

type Reward = { type: 'PACKAGE_LINK_REWARD' | 'REFERRAL_REWARD'; amount: bigint; sourceMemberId: string; packageId?: string; tier?: Tier; level?: number };

/** Pays a reward into the ledger, or holds it while the earner is flagged (§4.10). */
async function credit(tx: Tx, memberId: string, flagged: boolean, r: Reward) {
  if (r.amount <= 0n) return;
  if (flagged) await tx.heldReward.create({ data: { memberId, ...r } });
  else await addTx(tx, { memberId, ...r });
}

/** Package link code: tier letter + 5 random characters, unique. */
async function newLinkCode(tx: Tx, tier: Tier) {
  for (;;) {
    const code = randomCode(6, tier[0].toUpperCase());
    // Never the same as an invite code or the RoomPay code: both can be typed at checkout.
    if (await tx.package.findUnique({ where: { code } })) continue;
    if (await tx.member.findUnique({ where: { inviteCode: code } })) continue;
    if (code !== (await loadSettings(tx)).housePurchaseCode) return code;
  }
}

