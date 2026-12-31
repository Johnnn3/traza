# Installation and demo guide

How to install, configure, test and explore TRAZA. For what it is and why, see the [project README](../README.md).

TRAZA runs end to end in a **Demo** environment with sample data, and only Demo is switched on by default.

**Sandbox** uses Vibed's test system for cards. It is built, but it needs a test key and hasn't been tried against Vibed yet: see [Cards API sandbox](CARDS_SANDBOX_PLAN.md). **Live** trading and cards aren't connected. That needs the work listed in the [mapping](VIBED_INTEGRATION.md).

Wallet sign-in is real. It appears once Live is on, or Sandbox with its key.

| Document | Covers |
| --- | --- |
| [ARCHITECTURE.md](ARCHITECTURE.md) | How the code is organised and why |
| [MONEY_TRAIL.md](MONEY_TRAIL.md) | Accounting rules and assumptions |
| [INTEGRATION_READINESS.md](INTEGRATION_READINESS.md) | What is ready for an integration, and what remains |
| [VIBED_INTEGRATION.md](VIBED_INTEGRATION.md) | How Vibed's documented APIs fit, and open questions |
| [CARDS_SANDBOX_PLAN.md](CARDS_SANDBOX_PLAN.md) | The Cards sandbox: first test, settings, webhooks, what is unknown |
| [0X_VERIFICATION_PROPOSAL.md](0X_VERIFICATION_PROPOSAL.md) | Proposal for verifying 0x sales. Not built |
| [DEPLOYMENT.md](DEPLOYMENT.md) | Hosting, Solana RPC, the worker and monitoring |
| [WALLET_TESTING.md](WALLET_TESTING.md) | Results with real wallets, and what is untested |
| [SECURITY.md](SECURITY.md) | Security model and remaining limitations |

## Run it locally

You need Node.js 22 or newer. You don't need Docker or a PostgreSQL install: `npm run db:start` runs a real PostgreSQL server from npm-provided binaries and keeps its data in `.data/`.

```bash
npm install
cp .env.example .env
npm run db:start      # leave this running, and use a second terminal for the rest
npm run db:migrate
npm run db:seed       # optional: adds a public sample receipt and prints its link
npm run dev
```

Open http://localhost:3000. Use `localhost`, not `127.0.0.1`: sign-in and form requests are tied to `APP_URL`.

For a production build, run `npm run build` and then `npm start`.

If `npm install` skips install scripts, run `npm approve-scripts esbuild @embedded-postgres/<your-platform>`.

## Environment variables

| Variable | Required | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | Yes | PostgreSQL connection string |
| `APP_URL` | In production | Public origin. Must be `https` unless it's localhost. Sign-in messages are bound to it |
| `ENABLED_ENVIRONMENTS` | No | Comma-separated: `demo`, `sandbox`, `live`. Defaults to `demo`. Nothing else is ever enabled automatically |
| `VIBED_SANDBOX_API_KEY` | For Sandbox | A Vibed test key, which starts with `vbd_test_`. Any other key stops the server |
| `VIBED_SANDBOX_WEBHOOK_SECRET` | No | Turns on `/api/webhooks/vibed`. Without it, TRAZA only asks Vibed for news |
| `SOLANA_RPC_URL` | For Live | Server-side mainnet RPC. Verifies sales and reads live wallets' USDC. Without it, nothing live is verified or attributed |
| `JOB_SECRET` | No | At least 32 characters. Turns on `/api/jobs/reconcile` for a scheduler |
| `ALERT_WEBHOOK_URL` | No | Also sends operator alerts here as JSON. They always go to the error log |
| `TRUST_PROXY` | No | `true` only behind a proxy that overwrites `x-forwarded-for` |
| `TEST_DATABASE_URL` | No | Runs the tests against your own empty database |

## Background checks

Trades, card fundings and wallet balances are reconciled in the background, so nobody has to keep the app open. **You have to run this yourself.** Pick one:

- `npm run worker` keeps running and checks every 5 seconds.
- `npm run worker -- --once` does one round, for cron or Task Scheduler.
- `POST /api/jobs/reconcile` with `Authorization: Bearer <JOB_SECRET>` does one round, for a hosted scheduler. `GET` on the same address answers 200 when the checks are healthy and 503 when they aren't.

After 12 attempts an operation stops being retried and raises an alert. A payment that nobody has made yet is looked at until an hour after it expires. Once the cause is fixed, `npm run worker -- --requeue <id>` (or `all`) puts it back.

Without any of these, unfinished operations move on only while someone has the app open.

## Database

- `npm run db:migrate` applies the migrations in `drizzle/`, in order. A complete database has 30 tables. In production, run it with a separate role: see [Database roles](SECURITY.md#database-roles).
- `npm run db:generate` creates a migration after you change `src/server/db/schema.ts`.
- `npm run db:seed` writes to the Demo environment only. Demo visitors get their own workspace, so the app works without it.

If you ran an earlier version, stop the app, run `npm run db:migrate`, and start it again. See [Upgrading the database](DEPLOYMENT.md#upgrading-the-database).

## Tests

```bash
npm run typecheck
npm run lint
npm test              # starts its own throwaway PostgreSQL server
npm run build
npm run test:e2e      # needs `npm start` running, and Chrome or Edge installed
```

Add `-- --shots out/shots` to `test:e2e` to save screenshots. Git ignores the `out` folder. To include wallet sign-in, start a second server with `ENABLED_ENVIRONMENTS=demo,live`, `PORT=3001` and `APP_URL=http://localhost:3001`, and set `E2E_LIVE_URL=http://localhost:3001`. Otherwise that part is skipped, and the output says so.

On Windows, if Vitest says it "failed to find the current suite", the terminal is in a folder with a lower-case drive letter. Run `cd D:\TRAZA` with a capital letter and try again.

## Demo walkthrough

1. On the sign-in page, choose **Start from zero**. **Open with activity** gives you a week of sample history instead.
2. In **Trade**, pick a token, enter an amount, then review and confirm the sale.
3. Choose **Add funds to card**, enter an amount, review the fee and confirm.
4. In **My Card**, use **Simulate a purchase**.
5. Open the purchase, then **Open Money Trail**, then **Create receipt**.
6. Choose what to share and publish. Open the link in a private window to see what a visitor sees.
7. Choose **Take down** and reload the visitor's page.

The review steps can also simulate a failed sale, a declined card load, or a timeout with an unknown outcome. The card merchants include one that pays in euros and one that supplies no USD figure. On that purchase's page, **Simulate USD figure** supplies it late.

In **Settings**, **Simulate a transfer out** moves sample USDC without telling the Money Trail, so you can watch the balance check find it.
