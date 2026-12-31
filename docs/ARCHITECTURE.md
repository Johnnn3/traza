# Architecture

TRAZA is one Next.js application (App Router, TypeScript) with PostgreSQL. Pages read through server modules, and every change goes through an API route.

```
src/app                 Pages and API routes. No business rules.
src/components          Interface. ESLint blocks runtime imports from src/server.
src/lib                 Shared, dependency-free: money, evidence, diagram geometry
src/server/auth         Sign-in challenges, signature checks, sessions
src/server/trading      Trading provider interface, trade lifecycle, checks on what a wallet signs
src/server/cards        Cards provider interface and funding lifecycle
src/server/vibed        Vibed's Cards API: client, sandbox provider, webhooks, connection check
src/server/payments     Normalised payment events, applied exactly once
src/server/money-trail  Ledger, allocation engine, read queries
src/server/receipts     Receipt lifecycle, public projection, share image
src/server/solana       Solana RPC client, transaction decoding and parsing, known swap programs
src/server/verification Solana sale check
src/server/wallet       Wallet balance sources and reconciliation
src/server/jobs         Background checks
src/server/alerts.ts    Operator alerts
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

PostgreSQL with Drizzle. The schema is `src/server/db/schema.ts`. Migrations `0001_ledger_guards` and `0003_reconciliation_guards` add the triggers, and `0005_unresolved_money` extends the one that checks reversals. `0006_cards_sandbox` lets a card or a payment be unfinished.

- **Isolation is structural.** Financial tables use composite foreign keys on `(id, wallet_id, environment)`. PostgreSQL refuses an allocation that links two wallets or two environments, even if application code asks for it.
- **Evidence matches the environment.** Check constraints stop a live row holding `sample`, and a demo row holding `verified_solana`.
- **History is append-only.** Triggers reject updates and deletes on ledger entries, audit logs, refunds, reversals, sale verifications, balance checks, wallet outflows, purchase conversions and prepared transactions. The amounts of a completed purchase can't change, except that a missing USD figure can be supplied once.
- **Buckets must balance.** Each sale's buckets must add up to its net proceeds.
- **Duplicates collide.** Unique keys cover idempotency keys, provider references, provider events and ledger postings.

Amounts are `bigint` micro-USDC. Token amounts are `numeric(39,0)`, since a Solana `u64` doesn't fit a signed 64-bit integer.

`MoneyTrail` is one row per settled purchase. Its sales and fundings are derived from ledger entries, so they can't drift. There is no separate `Payments` table: `provider_events` holds inbound events, including contradictory ones that were ignored, with the reason.

Reconciliation adds seven tables:

| Table | Holds |
| --- | --- |
| `sale_verifications` | Each look at a live sale on Solana, and its outcome |
| `wallet_balance_checks` | Balance checks that found something or that a funding relied on |
| `wallet_monitors` | Each wallet's latest state and where to resume reading |
| `wallet_outflows` | USDC that left a wallet, and what caused it |
| `purchase_conversions` | USD figures that arrived late |
| `operation_checks` | Background schedule: attempts, next try, lease |
| `job_heartbeats` | When background checks last ran, and failures in a row |

`trade_preparations` holds each transaction TRAZA offered to a wallet, so that the signed one can be compared with it. See [Transactions a wallet signs](SECURITY.md#transactions-a-wallet-signs).

## Authentication

1. The browser finds wallets through Wallet Standard, the protocol under Solana's wallet adapter. TRAZA uses it directly, which avoids shipping `@solana/web3.js`.
2. The server creates a random 160-bit nonce, written in letters and digits only because some wallets refuse anything else, and a message naming the domain, address, nonce and expiry. It stores the exact message and sets a browser-binding cookie.
3. The wallet signs the message.
4. The server consumes the nonce in one atomic update, then checks the address, domain and Ed25519 signature against its stored message.
5. It issues a random session token in an HttpOnly cookie and stores only the token's hash.

A session points at one wallet in one environment. Signing in again from the same browser ends its previous session. If the wallet disconnects or changes account while a page is open, that page signs out. The server can't see a wallet, so a session proves control at sign-in, not now.

### Supported wallets

Any browser wallet that registers through Wallet Standard with `standard:connect` and `solana:signMessage`, such as Phantom and Solflare. Automated tests use a simulated wallet. Signing in with the real Phantom and Solflare extensions was tested on 31 December 2026: see [Wallet testing](WALLET_TESTING.md).

**Hardware wallets aren't confirmed to work.** TRAZA verifies an Ed25519 signature over the exact message text. Ledger's Solana app signs messages in Solana's off-chain format, which puts a header in front of the text, so that signature doesn't match. If the wallet reports the change, the user is told why; otherwise the server refuses the signature. We haven't tested a device, and vendor documentation doesn't settle how each wallet behaves. Verification isn't relaxed for them. Supporting them properly means verifying the off-chain format, including its domain, as a second explicit method.

## Providers

`TradingProvider` and `CardsProvider` are the only ways to reach a venue or card issuer. `providers.ts` registers the demo implementations for `demo`, and [Vibed's sandbox](CARDS_SANDBOX_PLAN.md) for cards in `sandbox`, which counts as connected once its key is set. It refuses to start if a provider is registered for an environment other than its own. Anything without a provider gets a "not connected" error, never sample data.

The demo providers behave like remote services. They keep their own order book, move through states over time, settle at amounts that differ from the quote, and can fail or time out.

Card funding uses three separate steps: reserve in a transaction, call the provider outside it, then settle in another. A crash between steps leaves a pending record that background checks resolve. Where the customer pays the provider directly, as with Vibed, TRAZA opens the payment first. That moves no money, and its exact price is what gets reserved. Open pages also call `/api/operations/sync` while anything is pending.

## Background checks

`runBackgroundChecks` in `src/server/jobs/background.ts` does one round, whether the worker or the jobs endpoint calls it.

- **Operations.** Every unfinished trade and funding is scheduled. The provider is asked for its status, and the same service code a browser uses applies the answer.
- **Retries.** The wait starts at 5 seconds and doubles, up to 15 minutes. After 12 attempts, about an hour, the operation becomes `needs_review`, with an audit record and an alert. Its reservation stays.
- **Payments nobody has made yet.** Checked every minute for half an hour, then every 10 minutes. These checks aren't counted as attempts until an hour after the payment expires.
- **Cards.** Where a provider has to be asked, the cards of people who are signed in are checked every 10 minutes, up to 20 per round.
- **Overlap.** Workers claim operations with row locks and a 3-minute lease, so several can run at once.
- **Wallets.** Wallets with unused proceeds are checked every 5 minutes, up to 20 per round.
- **Health.** The job is unhealthy after three failures in a row or 15 minutes without success. Alerts carry record ids and codes, never amounts or addresses.

An environment that isn't enabled isn't processed.

## Environments

Only Demo is on by default. Demo, Sandbox and Live share one database with separate rows. A demo visitor can't leave Demo. Signing in with a wallet leads to Live where that is on, and otherwise to Sandbox if it has a provider. From there someone can switch, and gets a separate workspace in each environment. A live one is only ever created by signing in to Live. Turning an environment off also ends the use of sessions opened in it. Set `ENABLED_ENVIRONMENTS=live` to remove the demo from a deployment. Production can also run each environment with its own `DATABASE_URL`.

Resetting the demo retires the old wallet and creates a new one. Nothing is deleted.
