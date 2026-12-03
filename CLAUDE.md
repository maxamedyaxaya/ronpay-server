# RoomPay API — guide for Claude

The full project guide (business rules §4, money rules §5, security §6) is `CLAUDE.md` in the
**ronpay-client** repository. When it is next to this folder (`../CLAUDE.md`), read it first; it wins
over this file. This file sums up what the backend must never get wrong.

## Layout
- This repository (**ronpay-server**) is the backend only: Node.js + Express + TypeScript, Prisma,
  PostgreSQL 18 on Neon. The schema and migrations are in `prisma/`.
- `src/routes/` only HTTP (Zod input check, call a service). `src/services/` holds the business and
  money rules. `src/lib/` holds helpers (money, time, codes, prisma). Routes never touch Prisma.
- Commands: `npm run dev`, `npm test` (real Postgres, `test` schema), `npm run typecheck`,
  `npm run lint`, `npx prisma migrate dev --name …` (every schema change is a migration).

## Money (never break these)
- Amounts are `bigint` in units of $0.0001 ($0.05 = 500, $10 = 100000). Never JavaScript floats.
  In JSON they travel as `"$bigint:…"` text (`src/lib/json.ts`).
- A balance is never stored: it is the sum of the member's rows in `transactions`.
- Every money action runs in one `prisma.$transaction` with its side effects (rewards, slot use,
  notifications, audit log), locks rows with `SELECT … FOR UPDATE`, and is idempotent
  (`Idempotency-Key`). Available balance never goes below zero.
- Write integration tests for every money flow.

## Security
- Hash passwords and PINs with argon2. Never log tokens, passwords, PINs or full account numbers.
- Rate limit login, sign-up, codes, deposits and withdrawals. Validate every input with Zod.
- No real secrets in code, tests or commits: `.env` (never committed) + `.env.example`.

## Working rules
- Plan first for anything touching money, auth or the schema; keep changes small; run typecheck
  and tests before saying a task is done. English only. Explain choices in simple English.
