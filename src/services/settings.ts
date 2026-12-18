import type { Tier } from '../generated/prisma/client.ts';
import { env } from '../lib/env.ts';
import { prisma, type Tx } from '../lib/prisma.ts';

type Db = Tx | typeof prisma;

const SOCIAL = ['facebook', 'tiktok', 'instagram', 'youtube', 'x', 'telegram'] as const;

/** The admin settings row (id = 1), created with defaults on first use. */
export async function loadSettings(db: Db = prisma) {
  // A plain read; the row is created only the very first time (a write on every read costs round trips).
  const s = (await db.settings.findUnique({ where: { id: 1 } })) ?? (await db.settings.upsert({ where: { id: 1 }, update: {}, create: { id: 1 } }));
  const social = (s.social ?? {}) as Record<string, string>;
  return {
    ...s,
    withdrawFeePercent: s.withdrawFeeBp / 100,
    socialLinks: Object.fromEntries(SOCIAL.map((k) => [k, social[k] ?? ''])) as Record<(typeof SOCIAL)[number], string>,
  };
}
export type LoadedSettings = Awaited<ReturnType<typeof loadSettings>>;

/** The 3 invite reward levels (§4.5.1): 1 = the direct inviter, 2 and 3 = the people above. */
export const inviteLevels = (s: LoadedSettings) => [
  { level: 1, on: s.inviteL1On, amount: s.inviteReward },
  { level: 2, on: s.inviteL2On, amount: s.inviteRewardL2 },
  { level: 3, on: s.inviteL3On, amount: s.inviteRewardL3 },
];

export async function priceOf(db: Db, tier: Tier) {
  const t = await db.packageTier.findUnique({ where: { tier } });
  return t;
}

/** Everything the apps need to draw their screens (GET /config). Public: no member data. */
export async function getConfig() {
  const [s, tiers, accounts, payout] = await Promise.all([
    loadSettings(),
    prisma.packageTier.findMany({ where: { visible: true }, orderBy: { sortOrder: 'asc' } }),
    prisma.depositAccount.findMany({ where: { active: true }, orderBy: { sortOrder: 'asc' } }),
    prisma.withdrawMethod.findMany({ where: { active: true }, orderBy: { sortOrder: 'asc' } }),
  ]);
  return {
    settings: {
      inviteReward: s.inviteReward,
      supportWhatsApp: s.supportWhatsApp,
      whatsappGroupUrl: s.whatsappGroupUrl,
      social: s.socialLinks,
    },
    /** Each tier's link reward % and slots, for packages bought now (§4.5.2). */
    catalog: tiers.map((t) => ({ tier: t.tier, price: t.price, rewardPercent: t.rewardBp / 100, slots: t.slots })),
    depositAccounts: {
      mobile: accounts
        .filter((a) => a.kind === 'MOBILE')
        .map((a) => ({ key: a.key, name: a.name, merchant: a.merchant, merchantName: a.merchantName })),
      banks: accounts
        .filter((a) => a.kind === 'BANK')
        .map((a) => ({ key: a.key, name: a.name, short: a.short, accountName: a.accountName, accountNumber: a.accountNumber, branch: a.branch })),
    },
    withdraw: { minimum: s.withdrawMinimum, dailyLimit: s.withdrawDailyLimit, feePercent: s.withdrawFeePercent },
    /** Where members can be paid, set by the admin (§4.7). */
    withdrawMethods: payout.map((m) => ({ key: m.key, name: m.name })),
    deposit: { minimum: s.depositMinimum },
    /** Admin switches: the apps hide these parts while they are off. */
    features: { daily: s.dailyEnabled, leaderboard: s.leaderboardEnabled, deposits: s.depositsOpen, withdrawals: s.withdrawalsOpen },
    notes: { deposit: s.depositNote, withdraw: s.withdrawNote },
    leaderboardPeriods: s.leaderboardPeriods,
    /** The member website (SITE_URL): invite links point here, like package links (§4.5). */
    siteUrl: env.SITE_URL.replace(/\/$/, ''),
  };
}
