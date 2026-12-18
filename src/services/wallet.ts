import { Prisma, type Deposit, type Withdrawal } from '../generated/prisma/client.ts';
import { firstName } from '../lib/codes.ts';
import { ApiError } from '../lib/errors.ts';
import { formatUsd, withdrawFee } from '../lib/money.ts';
import { prisma, type Tx } from '../lib/prisma.ts';
import { dayOf, startOfDayAt } from '../lib/time.ts';
import { addTx, balanceOf, lockMember } from './ledger.ts';
import { notify } from './notify.ts';
import { loadSettings } from './settings.ts';

// ---------- Deposits (CLAUDE.md §4.3) ----------

export type DepositIn = { method: string; amount: bigint; payer: string; payerAccount?: string; reference: string };

/** Send a deposit for review. It stays PENDING until an admin approves it. */
export async function submitDeposit(tx: Tx, memberId: string, req: DepositIn) {
  if (!(await loadSettings(tx)).depositsOpen) throw new ApiError('DEPOSITS_PAUSED', 'Deposits are paused right now. Please contact the admin.');
  const [group, key] = req.method.split(':');
  const account = await tx.depositAccount.findUnique({ where: { key: key ?? '' } });
  if (!account || !account.active || (group === 'bank') !== (account.kind === 'BANK') || (group !== 'bank' && group !== 'mobile')) {
    throw new ApiError('INVALID_INPUT', 'Pick a payment method');
  }
  if (req.amount <= 0n || req.amount % 100n !== 0n) throw new ApiError('INVALID_INPUT', 'Enter an amount in whole cents');
  const s = await loadSettings(tx);
  if (req.amount < s.depositMinimum) throw new ApiError('BELOW_MINIMUM', 'Below the minimum deposit', { minimum: s.depositMinimum });
  const reference = req.reference.trim().toUpperCase().replace(/\s+/g, '');
  const payer = req.payer.trim().replace(/\s+/g, ' ');
  const payerAccount = req.payerAccount?.trim().replace(/\s+/g, ' ') || null;
  if (!reference || !payer) throw new ApiError('INVALID_INPUT', 'Missing details');
  if (account.kind === 'BANK' && !payerAccount) throw new ApiError('INVALID_INPUT', 'Enter your account number');
  // (method, reference) is unique: one payment can never be credited twice.
  const methodKey = `${group}:${account.key}`;
  if (await tx.deposit.findUnique({ where: { methodKey_reference: { methodKey, reference } } })) {
    throw new ApiError('DUPLICATE_REFERENCE', 'This reference was already sent');
  }
  const d = await tx.deposit.create({ data: { memberId, methodKey, methodName: account.name, amount: req.amount, payer, payerAccount, reference } });
  return { id: d.id };
}

/** Admin: approving credits the wallet in the same transaction as the status change. */
export async function approveDeposit(tx: Tx, id: string, adminId: string) {
  const done = await tx.deposit.updateMany({ where: { id, status: 'PENDING' }, data: { status: 'APPROVED', reviewedBy: adminId, reviewedAt: new Date() } });
  if (done.count !== 1) throw new ApiError('CONFLICT', 'This deposit is not pending any more');
  const d = await tx.deposit.findUniqueOrThrow({ where: { id } });
  await addTx(tx, { memberId: d.memberId, type: 'DEPOSIT', amount: d.amount, depositId: d.id, adminId });
  await notify(tx, d.memberId, 'depositApproved', { method: d.methodName }, { amount: d.amount });
  return d;
}

export async function rejectDeposit(tx: Tx, id: string, adminId: string, reason: string) {
  const done = await tx.deposit.updateMany({ where: { id, status: 'PENDING' }, data: { status: 'REJECTED', rejectReason: reason, reviewedBy: adminId, reviewedAt: new Date() } });
  if (done.count !== 1) throw new ApiError('CONFLICT', 'This deposit is not pending any more');
  const d = await tx.deposit.findUniqueOrThrow({ where: { id } });
  await notify(tx, d.memberId, 'depositRejected', { method: d.methodName, reason }, { amount: d.amount });
  return d;
}

// ---------- Withdrawals (CLAUDE.md §4.7) ----------

/**
 * Ask for a withdrawal. The PIN is checked before this runs (pin.ts). The full amount leaves the
 * available balance at once (locked); the commission is kept and the member receives the rest.
 * The minimum and the daily limit count the full amount.
 */
export async function requestWithdrawal(tx: Tx, memberId: string, amount: bigint) {
  await lockMember(tx, memberId);
  const m = await tx.member.findUniqueOrThrow({ where: { id: memberId } });
  const s = await loadSettings(tx);
  if (!s.withdrawalsOpen) throw new ApiError('WITHDRAWALS_PAUSED', 'Withdrawals are paused right now. Please contact the admin.');
  if (!m.emailConfirmedAt) throw new ApiError('EMAIL_NOT_CONFIRMED', 'Confirm your email first');
  if (!m.withdrawNumber || !m.withdrawMethod) throw new ApiError('NO_WITHDRAW_NUMBER', 'Add a withdrawal number first');
  // The admin may have turned this method off since (§4.7): the member picks another one.
  if (!(await tx.withdrawMethod.findFirst({ where: { name: m.withdrawMethod, active: true } }))) throw new ApiError('METHOD_OFF', 'This withdrawal method is not available. Pick another one.', { method: m.withdrawMethod });
  if (amount <= 0n || amount % 100n !== 0n) throw new ApiError('INVALID_INPUT', 'Enter an amount in whole cents');
  const holdUntil = new Date(m.createdAt.getTime() + s.newAccountHoldDays * 86_400_000);
  if (holdUntil > new Date()) throw new ApiError('NOT_AVAILABLE', 'New accounts can withdraw after a few days', { until: holdUntil.toISOString() });
  if (amount < s.withdrawMinimum) throw new ApiError('BELOW_MINIMUM', 'Below the minimum', { minimum: s.withdrawMinimum });
  const today = await tx.withdrawal.aggregate({
    where: { memberId, status: { not: 'REJECTED' }, createdAt: { gte: startOfDayAt(dayOf()) } },
    _sum: { amount: true },
  });
  const usedToday = today._sum.amount ?? 0n;
  if (usedToday + amount > s.withdrawDailyLimit) throw new ApiError('ABOVE_DAILY_LIMIT', 'Above the daily limit', { left: s.withdrawDailyLimit - usedToday });
  const available = await balanceOf(tx, memberId);
  if (available < amount) throw new ApiError('INSUFFICIENT_BALANCE', 'Not enough balance', { missing: amount - available });

  const fee = withdrawFee(amount, s.withdrawFeePercent);
  const w = await tx.withdrawal.create({ data: { memberId, method: m.withdrawMethod, number: m.withdrawNumber, amount, fee } });
  await addTx(tx, { memberId, type: 'WITHDRAWAL', amount: -amount, withdrawalId: w.id });
  await notify(tx, memberId, 'withdrawalRequested', { method: m.withdrawMethod, receive: formatUsd(amount - fee) }, { amount });
  return { id: w.id, fee, receive: amount - fee };
}

const OPEN = ['PENDING', 'APPROVED'] as const;

export async function approveWithdrawal(tx: Tx, id: string, adminId: string) {
  const done = await tx.withdrawal.updateMany({ where: { id, status: 'PENDING' }, data: { status: 'APPROVED', approvedAt: new Date(), reviewedBy: adminId } });
  if (done.count !== 1) throw new ApiError('CONFLICT', 'This withdrawal is not pending any more');
  return tx.withdrawal.findUniqueOrThrow({ where: { id } });
}

export async function payWithdrawal(tx: Tx, id: string, adminId: string, payoutRef: string) {
  const ref = payoutRef.trim();
  if (!ref) throw new ApiError('INVALID_INPUT', 'Enter the payout reference');
  const done = await tx.withdrawal.updateMany({ where: { id, status: { in: [...OPEN] } }, data: { status: 'PAID', payoutRef: ref, paidAt: new Date(), reviewedBy: adminId } });
  if (done.count !== 1) throw new ApiError('CONFLICT', 'This withdrawal is not open any more');
  const w = await tx.withdrawal.findUniqueOrThrow({ where: { id } });
  // The notification shows what was actually sent (after the commission).
  await notify(tx, w.memberId, 'withdrawalPaid', { number: w.number, ref }, { amount: w.amount - w.fee });
  return w;
}

/** Rejecting gives back the full amount (commission included) with a WITHDRAWAL_REVERSAL entry. */
export async function rejectWithdrawal(tx: Tx, id: string, adminId: string, reason: string) {
  const done = await tx.withdrawal.updateMany({ where: { id, status: { in: [...OPEN] } }, data: { status: 'REJECTED', rejectReason: reason, rejectedAt: new Date(), reviewedBy: adminId } });
  if (done.count !== 1) throw new ApiError('CONFLICT', 'This withdrawal is not open any more');
  const w = await tx.withdrawal.findUniqueOrThrow({ where: { id } });
  await addTx(tx, { memberId: w.memberId, type: 'WITHDRAWAL_REVERSAL', amount: w.amount, withdrawalId: w.id, adminId });
  await notify(tx, w.memberId, 'withdrawalRejected', { reason }, { amount: w.amount });
  return w;
}

// ---------- Wallet and history ----------

type TxOut = {
  id: string;
  kind: 'invite' | 'link' | 'daily' | 'purchase' | 'deposit' | 'withdrawal' | 'adjustment';
  amount: bigint;
  status: 'credited' | 'pending' | 'paid' | 'approved' | 'rejected';
  at: string;
  name?: string;
  /** Invite rewards: 1 = direct, 2–3 = from further down the invite chain (§4.5.1). */
  level?: number;
  tier?: string;
  day?: number;
  method?: string;
  ref?: string;
  number?: string;
  fee?: bigint;
  receive?: bigint;
  payer?: string;
  payerAccount?: string;
};

const depositOut = (d: Deposit): TxOut => ({
  id: d.id,
  kind: 'deposit',
  amount: d.amount,
  status: d.status === 'APPROVED' ? 'approved' : d.status === 'PENDING' ? 'pending' : 'rejected',
  at: d.createdAt.toISOString(),
  method: d.methodName,
  ref: d.reference,
  payer: d.payer,
  payerAccount: d.payerAccount ?? undefined,
});

const withdrawalOut = (w: Withdrawal): TxOut => ({
  id: w.id,
  kind: 'withdrawal',
  amount: -w.amount,
  status: w.status.toLowerCase() as TxOut['status'],
  at: w.createdAt.toISOString(),
  method: w.method,
  ref: w.payoutRef ?? undefined,
  number: w.number,
  fee: w.fee,
  receive: w.amount - w.fee,
});

/**
 * The wallet history: ledger rows, plus every deposit and withdrawal whatever its status (a
 * pending deposit has no ledger row yet). Deposit and withdrawal lines use their own ids, so a
 * receipt opens the same way before and after approval.
 */
export async function history(memberId: string, limit = 100): Promise<TxOut[]> {
  const [rows, deposits, withdrawals] = await Promise.all([
    prisma.transaction.findMany({
      where: { memberId, type: { notIn: ['DEPOSIT', 'WITHDRAWAL', 'WITHDRAWAL_REVERSAL'] } },
      orderBy: { createdAt: 'desc' },
      take: limit,
      include: { sourceMember: { select: { name: true } } },
    }),
    prisma.deposit.findMany({ where: { memberId }, orderBy: { createdAt: 'desc' }, take: limit }),
    prisma.withdrawal.findMany({ where: { memberId }, orderBy: { createdAt: 'desc' }, take: limit }),
  ]);
  const out: TxOut[] = [...deposits.map(depositOut), ...withdrawals.map(withdrawalOut)];
  for (const t of rows) {
    const base = { id: t.id, amount: t.amount, status: 'credited' as const, at: t.createdAt.toISOString() };
    const who = t.sourceMember?.name;
    switch (t.type) {
      case 'PACKAGE_PURCHASE':
        out.push({ ...base, kind: 'purchase', tier: t.tier ?? undefined });
        break;
      case 'REFERRAL_REWARD':
        // level 2–3: a reward from a friend further down the invite chain (§4.5.1).
        out.push({ ...base, kind: 'invite', name: who ? firstName(who) : undefined, level: t.level ?? 1 });
        break;
      case 'PACKAGE_LINK_REWARD':
        out.push({ ...base, kind: 'link', name: who ? firstName(who) : undefined, tier: t.tier ?? undefined });
        break;
      case 'DAILY_REWARD':
        out.push({ ...base, kind: 'daily', day: t.day ?? undefined });
        break;
      default:
        // ADMIN_ADJUSTMENT and REFUND: shown with the admin's reason.
        out.push({ ...base, kind: 'adjustment', name: t.reason ?? undefined });
    }
  }
  out.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  return out.slice(0, limit);
}

const sumOf = async (memberId: string, type: Prisma.TransactionWhereInput['type']) =>
  (await prisma.transaction.aggregate({ where: { memberId, type }, _sum: { amount: true } }))._sum.amount ?? 0n;

export async function wallet(memberId: string) {
  const [available, locked, pendingDeposits, inviteRewards, linkRewards, dailyRewards, withdrawn, list] = await Promise.all([
    balanceOf(prisma, memberId),
    prisma.withdrawal.aggregate({ where: { memberId, status: { in: [...OPEN] } }, _sum: { amount: true } }).then((r) => r._sum.amount ?? 0n),
    prisma.deposit.aggregate({ where: { memberId, status: 'PENDING' }, _sum: { amount: true } }).then((r) => r._sum.amount ?? 0n),
    sumOf(memberId, 'REFERRAL_REWARD'),
    sumOf(memberId, 'PACKAGE_LINK_REWARD'),
    sumOf(memberId, 'DAILY_REWARD'),
    prisma.withdrawal.aggregate({ where: { memberId, status: 'PAID' }, _sum: { amount: true } }).then((r) => r._sum.amount ?? 0n),
    history(memberId),
  ]);
  return { available, locked, pendingDeposits, inviteRewards, linkRewards, dailyRewards, withdrawn, history: list };
}

/** One history line, for the receipt screen. */
export async function transaction(memberId: string, id: string): Promise<TxOut> {
  const d = await prisma.deposit.findFirst({ where: { id, memberId } });
  if (d) return depositOut(d);
  const w = await prisma.withdrawal.findFirst({ where: { id, memberId } });
  if (w) return withdrawalOut(w);
  const found = (await history(memberId, 1000)).find((t) => t.id === id);
  if (!found) throw new ApiError('NOT_FOUND', 'Transaction not found');
  return found;
}

