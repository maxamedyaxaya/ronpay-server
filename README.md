# RoomPay API

The backend for the RoomPay app, website and admin panel: Node.js + Express + TypeScript,
Prisma, PostgreSQL on Neon. Business rules: `CLAUDE.md` in the ronpay-client repository (§4–§6);
the backend rules are summed up in `CLAUDE.md` here.

## First-time setup

```
npm install                 # also generates the database client
npm run secrets             # fills the empty secrets in .env (never prints them)
npx prisma migrate deploy   # creates/updates the tables on Neon
npm run db:seed             # settings, packages, deposit accounts (placeholders)
```

`.env` needs the two Neon links (`DATABASE_URL` pooled, `DIRECT_URL` direct). See `.env.example`.

### Admin account

Put `ADMIN_EMAIL` and `ADMIN_PASSWORD` (at least 12 characters) in `.env`, then:

```
npm run admin:create
```

On the first admin login you scan a QR code with an authenticator app (Google Authenticator,
Microsoft Authenticator…). After that, delete `ADMIN_PASSWORD` from `.env`.
Running `admin:create` again resets the password and the authenticator.

## Every day

```
npm run dev          # API on http://localhost:4000 (restarts on changes)
npm test             # integration tests (a separate "test" schema in the same Neon database)
npm run typecheck
npx prisma migrate dev --name what-changed   # after editing prisma/schema.prisma
```

The tests talk to Neon over the internet, so they take several minutes.

## How it is built

- `src/routes/` HTTP only: check the input (Zod), call a service.
- `src/services/` business and money rules. Every money action runs in one database
  transaction with its side effects (rewards, slot use, notifications, audit log).
- Money is `bigint` in $0.0001 units. In JSON it travels as text (`"$bigint:12000"`, see
  `src/lib/json.ts`), so it never becomes a floating-point number.
- Balances are never stored: they are the sum of the member's rows in `transactions`.
- Money endpoints need an `Idempotency-Key` header; a repeated key returns the first answer.
- Row locks (`SELECT … FOR UPDATE`) on the member, and on the package link when buying through it.

## Outside services

| Service | Status |
|---|---|
| Neon (database) | connected |
| Email codes | `EMAIL_PROVIDER="console"` (development). Set `brevo` + `BREVO_API_KEY` + a verified `EMAIL_FROM` for real emails |
| Cloudflare R2 (posters) | not set up yet: poster uploads answer "not available" until the five `R2_` settings are filled in |
| Firebase (push) | not set up yet; in-app notifications work |
| SMS | none, by decision |

## Going live (Render)

`render.yaml` holds the settings (region Ohio, next to Neon). Build: `npm ci --include=dev && npx prisma migrate deploy`
(new migrations are applied on every deploy). Start: `npm start`. Health check: `/health`.
Settings to enter in Render: the two Neon links, `APP_SECRET_KEY` (same as your `.env`), `CORS_ORIGINS`,
`SITE_URL`, and later the Brevo ones. `PROXY_KEY` must be the same on the API, website and admin services.
On the free plan the service sleeps after 15 minutes without visits; the first visit then takes about a minute.
