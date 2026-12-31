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
| Calls to the jobs endpoint | A 32-character secret, compared in constant time. Without one, the endpoint answers 404 |
| Double spending proceeds | Wallet row lock, idempotency keys, bucket constraints |
| Tampering with history | Append-only triggers on ledger, audit log, refunds, reversals and reconciliation evidence |
| Script injection | Content Security Policy with a fresh nonce per request |
| Leaking details | Errors show a reference. Logs hold the error type and stack location, not the message. Alerts hold record ids and codes |

## Receipts

`toPublicReceipt` copies permitted fields one at a time. Withheld fields are absent from the API response, the page source and the share image, and a new database column can't become public by accident.

Public links hold 128 random bits. Taking a receipt down applies to the next request, because public responses are never cached. Republishing creates a new link. Copies saved by other people or services can't be recalled, and the app says so.

## Never stored

Private keys, recovery phrases, full card numbers, CVVs and one-time codes. The schema has no field for them. Payment events with unexpected fields or a merchant name resembling a card number are rejected, as are receipt notes that look like they contain one.

## Before going live

1. **Rate limiting by visitor needs a trusted proxy.** Without `TRUST_PROXY=true`, all signed-out visitors share one allowance, so one person could block sign-in for others.
2. **Database roles.** By default the app connects as the schema owner, which could disable the triggers. Set up two roles, as described [below](#database-roles).
3. **No independent review.** The code hasn't had a security audit or penetration test.
4. **Hardware wallets.** They may be unable to sign in, because TRAZA accepts only a signature over its exact message. See [Supported wallets](ARCHITECTURE.md#supported-wallets). Verification isn't weakened for them.
5. **Session management.** Users can sign out of the current session only. Wallet changes are noticed by the open page, so a session with no page open lasts until it expires, at most 24 hours.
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
