# Security

## Model

| Risk | Control |
| --- | --- |
| Claiming someone's wallet | A session needs an Ed25519 signature over a message the server stored. The client's address is never trusted alone |
| Replayed sign-in | Nonces are single use, expire in 5 minutes and are consumed atomically before the signature is checked |
| Phished or forwarded sign-in | The message names the configured domain. The nonce works only in the browser that requested it |
| Stolen database | Session tokens are stored as SHA-256 hashes |
| Stolen cookie | HttpOnly, SameSite=Lax, 24-hour limit. On HTTPS, also Secure with the `__Host-` prefix |
| Cross-site requests | Every non-GET request must carry this app's exact `Origin` |
| Reading another user's data | Each query filters on wallet and environment. Other users' records return 404 |
| Mixing environments | Composite foreign keys and check constraints in PostgreSQL. A provider can't be registered for another environment, and a receipt refuses to render mixed records |
| Going live by accident | Only Demo is on by default. A missing provider is an error, never a fallback |
| A session outliving an account change | A new sign-in in the same browser revokes the old session on the server |
| Claiming money that has gone | A card funding is attributed to sales only after a successful check of the wallet's real balance |
| A fake sale | A live sale needs a recognised, signed, finalized swap on Solana. Token and USDC movements alone don't count |
| SOL bought and sold in one transaction, passed off as a sale | The wallet's SOL, wrapped or not, must fall by at least the amount sold |
| Signing something other than the order | TRAZA checks a provider's transaction before the wallet sees it, and refuses it if the check can't be completed. See [below](#transactions-a-wallet-signs) |
| A transaction changed after TRAZA checked it | Only the wallet's valid signature over the exact prepared message is accepted |
| Forged webhooks | HMAC-SHA256 over the exact bytes received, compared in constant time before anything is parsed |
| Repeated or replayed webhooks | Each event is acted on once, and old ones are refused. A webhook only makes TRAZA ask Vibed: what it says is never recorded |
| Real USDC sent to a sandbox payment | Its address, QR code and checkout link are dropped as soon as they arrive |
| Sandbox results passed off as live | Vibed's answers must say `"livemode": false`. There is no setting for a live Vibed key |
| A leaked Vibed key | It is sent only to Vibed's fixed address and never follows a redirect. Errors and logs don't contain it |
| Calls to the jobs endpoint | A 32-character secret, compared in constant time. Without one, the endpoint answers 404 |
| Double spending proceeds | Wallet row lock, idempotency keys, bucket constraints |
| Tampering with history | Append-only triggers on ledger, audit log, refunds, reversals and reconciliation evidence |
| Script injection | Content Security Policy with a fresh nonce per request |
| Leaking details | Errors show a reference. Logs hold the error type and stack location, not the message. Alerts hold record ids and codes |

## Transactions a wallet signs

No connected provider asks for a signature yet. These checks are in place for the first one that does.

**Before the wallet is asked**, TRAZA refuses a transaction unless:

- the wallet pays the network fee, and no other signature is missing;
- every instruction is one a sale needs. Approvals and changes of account owner are refused;
- a simulation on TRAZA's own Solana connection ends in the ordered sale: the right token and amount, and at least the minimum USDC, paid to this wallet;
- the sale costs the wallet no more than 0.02 SOL in fees and account deposits.

TRAZA then stores the transaction, and the record can't be changed. **When it comes back signed**, the message must match the stored one byte for byte and the signature must be the wallet's. Otherwise nothing is sent.

Refusals are written to the audit log. If the provider built the wrong transaction, operators are alerted too.

What this doesn't cover:

- **The simulation shows what would happen now.** Between signing and landing, only the swap program enforces the minimum.
- **Other tokens bought and sold in one transaction.** This is refused for SOL. For any other token, TRAZA checks that the wallet ends up with less of it, but not with as much less as was sold. The USDC counted would be right, and the amount of the token sold would be too high. The rule used for SOL would close this. It gives the same answer as today for all 436 real transactions we tried, and needs a decision.
- **Purchases.** There are no checks for them, so TRAZA refuses to offer one for signing.
- **Wallets that add their own checks**, as Phantom can. The message is no longer the prepared one, so TRAZA refuses it and says why.

## Receipts

`toPublicReceipt` copies permitted fields one at a time. Withheld fields are absent from the API response, the page source and the share image, and a new database column can't become public by accident.

Public links hold 128 random bits. Taking a receipt down applies to the next request, because public responses are never cached. Republishing creates a new link. Copies saved by other people or services can't be recalled, and the app says so.

## Never stored

Private keys, recovery phrases, full card numbers, CVVs and one-time codes. The schema has no field for them. Neither has it one for the mobile number that a standard card needs: TRAZA passes it to Vibed, and doesn't log it. Payment events with unexpected fields or a merchant name resembling a card number are rejected, as are receipt notes that look like they contain one.

## Before going live

1. **Rate limiting by visitor needs a trusted proxy.** Without `TRUST_PROXY=true`, all signed-out visitors share one allowance, so one person could block sign-in for others.
2. **Database roles.** By default the app connects as the schema owner, which could disable the triggers. Set up two roles, as described [below](#database-roles).
3. **No independent review.** The code hasn't had a security audit or penetration test.
4. **Hardware wallets.** They may be unable to sign in, because TRAZA accepts only a signature over its exact message. No device has been tested. See [Supported wallets](ARCHITECTURE.md#supported-wallets). Verification isn't weakened for them.
5. **Session management.** Users can sign out of the current session only. Wallet changes are noticed only by an open page. Removing TRAZA in the wallet while no page is open [isn't noticed at all](WALLET_TESTING.md#a-limit-we-accept), so that session lasts until it expires, at most 24 hours.
6. **Data retention.** Demo workspaces, sessions and audit logs are kept forever. Set a policy that covers privacy law and the append-only design.
7. **CDN.** Public receipts send `no-store`. If you add a CDN, make sure it respects that, or purge on unpublish.
8. **Dependencies.** The project uses `embedded-postgres`, a beta release, for development and tests only. Never use it in production.
9. **Solana RPC.** Verification trusts the RPC you configure. TRAZA checks that it serves mainnet, but a dishonest or compromised one could invent transactions. Use a provider you trust, or compare two.
10. **Compliance.** Card issuing, identity checks and sanctions screening aren't covered.

## Database roles

Local development uses one role for everything. Production needs two:

| Role | Used by | Can |
| --- | --- | --- |
| Migration role | `npm run db:migrate`, only while deploying | Own the tables, triggers and types |
| Application role | The app and the worker, through `DATABASE_URL` | Read and write rows. It can't change tables, disable triggers or empty a table with `TRUNCATE` |

Run this once, after the first migration, as the migration role. That role needs `CREATEROLE`, or an administrator can run the first statement:

```sql
CREATE ROLE traza_app LOGIN PASSWORD '<a long random password>'
  NOSUPERUSER NOCREATEDB NOCREATEROLE;
GRANT USAGE ON SCHEMA public TO traza_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO traza_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO traza_app;
-- Covers tables that later migrations add.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO traza_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO traza_app;
```

Then give `db:migrate` a `DATABASE_URL` with the migration role, and everything else one with `traza_app`. TRAZA doesn't create or check these roles itself.
