# Deployment guide

What a public TRAZA needs, how it behaves when Solana or the database lets it down, and how to keep an eye on it. For running it on your own computer, see the [installation guide](README.md).

Nothing is deployed yet. What this page says about TRAZA was read from the code and tested. What it says about other companies' services was read in their documentation on 31 December 2026, so check it again before you depend on it.

## What you need

| Part | How | Notes |
| --- | --- | --- |
| App | `npm run build`, then `npm start` | Node.js 22 or newer. Keeps nothing on disk, so several can run side by side |
| Worker | `npm run worker` | Same code and settings as the app. It must always be running: see [Worker](#worker) |
| Database | PostgreSQL 16 or newer | Managed, with backups. The full test suite passes on 16 and on the 19 beta |
| Solana RPC | A hosted provider's mainnet address | Only for Live: see [Solana RPC](#solana-rpc) |
| Public address | HTTPS | `APP_URL` must match it exactly |

The simplest arrangement is a host that keeps two processes running from the same repository, plus a managed PostgreSQL database.

### Steps

1. Create the database and its two roles, as described in [Database roles](SECURITY.md#database-roles).
2. Give the app and the worker the [settings](#settings) below.
3. Run `npm ci`, then `npm run build`. The build needs the development packages. Afterwards they can be removed: the app, the worker and the migration all run without them.
4. Run `npm run db:migrate` with the migration role, before the new version starts. For an existing database, see [Upgrading the database](#upgrading-the-database).
5. Start the app and the worker, both set to restart if they stop.
6. Go through [Check it works](#check-it-works).

## Settings

[Environment variables](README.md#environment-variables) lists them all. Set them in your host's secret store. None belongs in the repository, and none is ever sent to a browser.

| Variable | App | Worker | For a public deployment |
| --- | :-: | :-: | --- |
| `DATABASE_URL` | ✓ | ✓ | **Secret.** Use the application role, and end it with `?sslmode=verify-full` |
| `APP_URL` | ✓ | ✓ | Your public address, such as `https://traza.example`. Sign-in messages and cookies are tied to it |
| `ENABLED_ENVIRONMENTS` | ✓ | ✓ | `demo,live` or `live`. The worker skips any environment missing from its own list |
| `VIBED_SANDBOX_API_KEY` | ✓ | ✓ | **Secret.** Only for the [Cards sandbox](CARDS_SANDBOX_PLAN.md). Leave it empty otherwise |
| `VIBED_SANDBOX_WEBHOOK_SECRET` | ✓ | | **Secret.** Only for the sandbox's webhooks |
| `SOLANA_RPC_URL` | ✓ | ✓ | **Secret.** Most providers put your API key in this address |
| `ALERT_WEBHOOK_URL` | ✓ | ✓ | **Secret.** Both processes raise alerts |
| `JOB_SECRET` | ✓ | | **Secret.** For the scheduler and the health check. Create one with `openssl rand -hex 32` |
| `TRUST_PROXY` | ✓ | | `true` if your host's proxy adds the visitor's address to `x-forwarded-for`, as most do |

TRAZA uses the last address in `x-forwarded-for`. If you put a CDN in front of your host's own proxy, that is the CDN's address, and visitors share one allowance.

The app checks its settings when it starts, and stops if one is missing or wrong. The log names the variable and never its value.

Each process opens up to 10 database connections. On a serverless host, where many copies of the app run at once, use your database provider's connection pooler.

## Upgrading the database

Three migrations came after Phase 1's four. They have only been run on test databases and on a copy of a local one, where every existing row stayed as it was.

| Migration | Adds | Rows that already exist |
| --- | --- | --- |
| `0004_trade_preparations` | A table of the transactions offered to a wallet for signing. Its rows can't be changed or deleted | Unchanged. The new table starts empty |
| `0005_unresolved_money` | A status, two ledger entries and a bucket for money that the card provider holds. The check on reversals covers them | Unchanged. The new bucket starts at zero |
| `0006_cards_sandbox` | States for cards and payments that aren't finished, and four columns. A card may lack its reference, last 4 digits and balance until it can be used | Unchanged. The new columns start empty |

1. Back up the database.
2. Stop the app and the worker. The previous version doesn't know the new states.
3. Run `npm run db:migrate` with the migration role. The migrations are applied together or not at all. While PostgreSQL checks the existing rows, it locks the tables for sale proceeds, allocations, ledger entries, cards and card fundings.
4. Start the new version.

**There is no way back except the backup**, because PostgreSQL can't remove a state once it has been added.

## Solana RPC

### What the provider must offer

| Method | Used to | Reads at |
| --- | --- | --- |
| `getGenesisHash` | Confirm the address serves mainnet, once per process | |
| `simulateTransaction` | Check a sale before the wallet is asked to sign it | confirmed |
| `getTransaction` | Verify a sale | finalized |
| | Read what moved a wallet's USDC | confirmed |
| `getTokenAccountsByOwner` | Read a wallet's USDC balance | confirmed |
| `getSignaturesForAddress` | List a USDC account's transactions | confirmed |
| `getBlockTime` | Tell how old a balance is | |

- **Full history.** It has to reach back to each wallet's first sale in TRAZA.
- **Version 1 transactions.** Of 72 real trades we read from 0x, the router named on Vibed's own terminal, 64 were in this new format.
- **Balances in simulations.** The answer must include SOL and token balances before and after. Agave 4.5.2 sends them. Without them TRAZA refuses to offer the transaction for signing.
- **No other network.** TRAZA refuses an endpoint for devnet or testnet.

### Ask your provider about Agave 5.0

Agave is the software most Solana nodes run. **Version 5.0, [expected in January 2027](https://github.com/solana-foundation/solana-com/blob/main/apps/media/content/upgrades/rpc-v2-0-and-agave-rpc-removal.mdx), is planned to stop answering 31 methods, including all of the above except `simulateTransaction`.** [`getTokenAccountsByOwner` is already gone](https://github.com/anza-xyz/agave/blob/master/CHANGELOG.md) from its beta. Hosted providers are expected to serve these methods from new software under the same names, so TRAZA shouldn't need changes. On 31 December 2026, Solana's free public address already answered some of them that way, and every call TRAZA makes worked. Whether it will keep doing so hasn't been announced.

Before you choose a provider, ask whether it will keep serving these methods, with full history, once it moves to Agave 5.0.

If a method disappears, TRAZA doesn't produce wrong figures. Balance checks end as "couldn't be checked", no new card funding is attributed to sales, and an alert goes out.

### How many requests TRAZA makes

| Work | Requests |
| --- | --- |
| Offering a sale to the wallet | 1 |
| Verifying a finished sale | 1 for each look |
| Checking a wallet's balance | 3, plus 1 for each extra USDC account and 1 for each new transaction, up to 60, five at a time |

Wallets with unused sale proceeds are checked every 5 minutes, and around each sale and card funding. A hundred quiet wallets need about 300 requests every 5 minutes, in bursts. A plan that allows 10 requests a second is enough to begin with.

Solana's free public address isn't meant for production. It [allows](https://github.com/solana-foundation/solana-com/blob/main/apps/docs/content/docs/en/references/clusters.mdx) 100 requests every 10 seconds, and 40 for any one method. In our tests it began refusing at more than about 3 a second.

### When a sale counts

1. **Before signing.** TRAZA simulates the transaction and refuses it if the result isn't the sale the user asked for.
2. **Sending.** The trading provider sends it, not TRAZA. The signature identifies the transaction, so TRAZA knows what to look for before anyone sends it.
3. **Confirmed.** Shown as progress. No proceeds are recorded.
4. **Finalized.** TRAZA reads the finalized transaction from its own RPC and applies its sale rules. Only then are proceeds recorded, as "Verified on Solana".

A signed transaction that waits too long can no longer land on Solana. Once the provider says it never received the order, TRAZA waits 2 minutes and then marks the trade failed.

### When the RPC fails

Every failure means "we don't know", never "no".

| Reason in the log | Cause |
| --- | --- |
| `not_configured` | `SOLANA_RPC_URL` is empty |
| `wrong_network` | The address isn't mainnet |
| `unreachable`, `timeout` | No answer, a redirect, or more than 10 seconds |
| `rate_limited` | HTTP 429 |
| `node_behind` | The node hasn't caught up, or its latest balance is over 90 seconds old |
| `history_unavailable` | The node no longer has a transaction it should have |
| `too_much_history` | More than 5,000 transactions on one account since the last check |
| `unsupported_version` | The node can't return this transaction's format |
| `malformed_response` | The answer lacks something TRAZA relies on |
| `rpc_error` | Anything else, including a method the node no longer offers and a blocked address |

What TRAZA does then:

- **A sale about to be signed.** The wallet isn't asked to sign. The user is told nothing was sent and can try again.
- **A sale being verified.** It stays unfinished and is looked at again after 5 seconds, then at growing intervals up to 15 minutes. After 12 attempts, about an hour, it needs a person and raises an alert.
- **A balance check.** What was read so far is kept, and the next check carries on from there. Until one succeeds, nothing new is attributed. Six unfinished checks in a row raise an alert.

TRAZA knows one address and never switches to another by itself. If you want a fallback, choose a provider that arranges it behind a single address.

## Worker

It finishes trades and card fundings, and keeps wallet balances checked, when nobody has the app open. Run it in one of these ways:

| Way | When to choose it |
| --- | --- |
| `npm run worker` | Recommended. Runs a round every 5 seconds, and waits up to 60 seconds after failures. When stopped, it finishes its round first |
| `POST /api/jobs/reconcile` | For hosts without long-running processes. Each call does one round, so have a scheduler call it every minute |
| `npm run worker -- --once` | For cron on a server of your own |

Running several at once is safe. Each claims its work in the database for 3 minutes, so if one crashes another takes over.

A round handles up to 50 operations, 20 wallets and 20 cards. With a slow RPC, one wallet can take 20 seconds, and the endpoint asks its host for 60 seconds in total. With many wallets, use the process.

**On Vercel**, [Schedules](https://vercel.com/docs/schedules/handle-runs) fit this endpoint. They send a `POST` with `Authorization: Bearer <CRON_SECRET>`, so give `CRON_SECRET` and `JOB_SECRET` the same value. We haven't tried it. The free plan runs them at most every 15 minutes, which is too rarely. The older Cron Jobs send a `GET`, which only reads the health report.

### Access to the worker

- The worker process has no address and no secret of its own. It reaches the database through `DATABASE_URL`, and whoever holds that has the same power.
- The endpoint doesn't exist (404) until `JOB_SECRET` is set. A missing or wrong secret gets a 401, and the comparison takes the same time either way.
- Send the secret in the `Authorization` header, never in the address, where logs would keep it.
- To replace the secret, change it in the app and the scheduler together. Only one is valid at a time, and a few missed rounds do no harm.

## Monitoring

**Point an uptime monitor at the health report.** A worker that has died can't raise an alert about itself.

```bash
curl -H "Authorization: Bearer $JOB_SECRET" https://traza.example/api/jobs/reconcile
```

It answers 200 when background checks are healthy. It answers 503 when none has succeeded for 15 minutes or three in a row have failed. It needs the app and the database as well, so one monitor covers all three. The answer also counts operations that are waiting, overdue or in need of review, and wallets that aren't reconciled.

### Alerts

| Alert | Raised when | What to do |
| --- | --- | --- |
| `operation_needs_review` | A trade or card funding has no outcome after 12 checks | Look the id up at the provider. Once the cause is fixed, run `npm run worker -- --requeue <id>` |
| `funding_unresolved` | The card provider has the money for a card funding, but the card wasn't credited | Find the payment at the provider and settle it with the customer. TRAZA doesn't return the money by itself |
| `wallet_not_reconciled` | Six balance checks in a row couldn't be finished | Check the RPC. The alert gives the reason |
| `job_failing` | Three rounds in a row failed | Check the database |
| `event_ignored` | A provider event contradicts a settled record | Compare the record with the provider's |
| `unexpected_live_event` | A webhook that isn't marked as a test reached the sandbox | Nothing was done with it. Check why this Vibed account has live activity |
| `transaction_mismatch` | A provider's transaction didn't match the user's order, or the provider named a transaction other than the signed one | Turn trading off and ask the provider why |

Each alert is one line of JSON in the error log. With `ALERT_WEBHOOK_URL` set, the same JSON is posted there. Its `text` field is the one Slack displays. For Discord, add `/slack` to the end of the webhook address. Delivery is tried once, so treat the log as the full record, and send yourself a test first:

```bash
curl -X POST -H "content-type: application/json" -d '{"text":"TRAZA test alert"}' "$ALERT_WEBHOOK_URL"
```

Alerts and logs hold record ids and codes. They never hold amounts, wallet addresses or provider messages.

`funding_unresolved` means that a customer is owed money. To list every open case, read the database:

```sql
select f.id, f.environment, f.provider_ref, f.unresolved_at, sum(a.unresolved_micro) / 1e6 as usdc
from card_fundings f join allocations a on a.funding_id = f.id
group by f.id having sum(a.unresolved_micro) > 0 order by f.unresolved_at;
```

There is no error tracking, no metrics and no dashboard yet.

## Check it works

1. Open `/sign-in` on the public address. It should offer a wallet sign-in if Live is on.
2. Sign in with a wallet. If it fails only here, `APP_URL` doesn't match the address in the browser.
3. Ask for the health report. It should answer 200 within a minute of starting the worker.
4. Stop the worker for 15 minutes and confirm your monitor notices.
5. Ask your RPC for the method most at risk. This reads a USDC account list, and should answer with a `result`, not an `error`:

```bash
curl -X POST -H "content-type: application/json" "$SOLANA_RPC_URL" -d '{"jsonrpc":"2.0","id":1,"method":"getTokenAccountsByOwner","params":["11111111111111111111111111111111",{"mint":"EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"},{"encoding":"jsonParsed"}]}'
```

Then work through [Before going live](SECURITY.md#before-going-live).
