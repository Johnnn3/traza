# Architecture

TRAZA is one Next.js application (App Router, TypeScript) with PostgreSQL. Pages read through server modules, and every change goes through an API route.

```
src/app                 Pages and API routes. No business rules.
src/components          Interface. ESLint blocks runtime imports from src/server.
src/lib                 Shared, dependency-free: money, evidence, diagram geometry
src/server/auth         Sign-in challenges, signature checks, sessions
src/server/trading      Trading provider interface and trade lifecycle
src/server/cards        Cards provider interface and funding lifecycle
src/server/payments     Normalised payment events, applied exactly once
src/server/money-trail  Ledger, allocation engine, read queries
src/server/receipts     Receipt lifecycle, public projection, share image
src/server/verification Solana sale check
src/server/demo         Demo providers, workspace, simulations
src/server/http         Route wrapper, cookies, rate limits
src/server/providers.ts The only map from environment to provider
```

## Frontend

Pages are server components that query the database directly. Client components handle forms, progress and dialogs, call the API, then refresh the page's data.

Colours, radii and shadows are tokens in `src/app/globals.css`. **The colours are provisional**, because no brand specification was supplied. The logo is a placeholder in `src/components/logo.tsx`. The dark ground of the receipt, the card and the share image uses fixed colours in their own files.

Trail diagrams share one layout function (`src/lib/flow.ts`). It converts amounts to numbers only to place pixels.

## Backend

`route()` in `src/server/http/route.ts` wraps every API route with an origin check, session lookup, rate limit, strict Zod validation and error shaping. Money crosses the network as decimal strings of integer units.

## Database

PostgreSQL with Drizzle. The schema is `src/server/db/schema.ts`. Migration `0001_ledger_guards` adds the triggers.

- **Isolation is structural.** Financial tables use composite foreign keys on `(id, wallet_id, environment)`. PostgreSQL refuses an allocation that links two wallets or two environments, even if application code asks for it.
- **Evidence matches the environment.** Check constraints stop a live row holding `sample`, and a demo row holding `verified_solana`.
- **History is append-only.** Triggers reject updates and deletes on ledger entries, audit logs, refunds and reversals.
- **Buckets must balance.** Each sale's buckets must add up to its net proceeds.
- **Duplicates collide.** Unique keys cover idempotency keys, provider references, provider events and ledger postings.

Amounts are `bigint` micro-USDC. Token amounts are `numeric(39,0)`, since a Solana `u64` doesn't fit a signed 64-bit integer.

`MoneyTrail` is one row per settled purchase. Its sales and fundings are derived from ledger entries, so they can't drift. There is no separate `Payments` table: `provider_events` holds inbound events.

## Authentication

1. The browser finds wallets through Wallet Standard, the protocol under Solana's wallet adapter. TRAZA uses it directly, which avoids shipping `@solana/web3.js`.
2. The server creates a 192-bit nonce and a message naming the domain, address, nonce and expiry. It stores the exact message and sets a browser-binding cookie.
3. The wallet signs the message.
4. The server consumes the nonce in one atomic update, then checks the address, domain and Ed25519 signature against its stored message.
5. It issues a random session token in an HttpOnly cookie and stores only the token's hash.

A session points at one wallet in one environment. If the wallet disconnects or changes account, the app signs out.

## Providers

`TradingProvider` and `CardsProvider` are the only ways to reach a venue or card issuer. `providers.ts` registers the demo implementations for `demo` and nothing else. Any other environment gets a "not connected" error, never sample data.

The demo providers behave like remote services. They keep their own order book, move through states over time, settle at amounts that differ from the quote, and can fail or time out.

Card funding uses three separate steps: reserve in a transaction, call the provider outside it, then settle in another. A crash between steps leaves a pending record that `/api/operations/sync` resolves later. Open pages call it while anything is pending.

## Environments

Demo, Sandbox and Live share one database with separate rows. A demo visitor can't leave Demo. A signed-in wallet can switch, and gets a separate demo wallet. Set `ENABLED_ENVIRONMENTS=live` to remove the demo from a deployment. Production can also run each environment with its own `DATABASE_URL`.

Resetting the demo retires the old wallet and creates a new one. Nothing is deleted.
