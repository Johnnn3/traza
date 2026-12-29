# TRAZA

TRAZA connects Solana token sales to card purchases. Its Money Trail records each sale's net USDC proceeds, attributes them to card funding and purchases, and turns the result into a receipt people can share. Every event says where its evidence comes from.

Phase 1 runs end to end in a **Demo** environment with sample data. Wallet sign-in is real. Live trading and cards aren't connected: they need Vibed's private APIs.

| Document | Covers |
| --- | --- |
| [ARCHITECTURE.md](ARCHITECTURE.md) | How the code is organised and why |
| [MONEY_TRAIL.md](MONEY_TRAIL.md) | Accounting rules and assumptions |
| [INTEGRATION_READINESS.md](INTEGRATION_READINESS.md) | What Vibed integration needs |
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
| `ENABLED_ENVIRONMENTS` | No | Comma-separated: `demo`, `sandbox`, `live`. Defaults to `demo,live` |
| `SOLANA_RPC_URL` | For live sales | Server-side mainnet RPC used to verify sales |
| `TRUST_PROXY` | No | `true` only behind a proxy that overwrites `x-forwarded-for` |
| `TEST_DATABASE_URL` | No | Runs the tests against your own empty database |

## Database

- `npm run db:migrate` applies the migrations in `drizzle/`.
- `npm run db:generate` creates a migration after you change `src/server/db/schema.ts`.
- `npm run db:seed` writes to the Demo environment only. Demo visitors get their own workspace, so the app works without it.

## Tests

```bash
npm run typecheck
npm run lint
npm test              # starts its own throwaway PostgreSQL server
npm run build
npm run test:e2e      # needs `npm start` running, and Chrome or Edge installed
```

Add `-- --shots <folder>` to `test:e2e` to save screenshots.

## Demo walkthrough

1. On the sign-in page, choose **Start from zero**. **Open with activity** gives you a week of sample history instead.
2. In **Trade**, pick a token, enter an amount, then review and confirm the sale.
3. Choose **Add funds to card**, enter an amount, review the fee and confirm.
4. In **My Card**, use **Simulate a purchase**.
5. Open the purchase, then **Open Money Trail**, then **Create receipt**.
6. Choose what to share and publish. Open the link in a private window to see what a visitor sees.
7. Choose **Take down** and reload the visitor's page.

The review steps can also simulate a failed sale, a declined card load, or a timeout with an unknown outcome. The card merchants include one that pays in euros and one that supplies no USD figure.
