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
| Mixing environments | Composite foreign keys and check constraints in PostgreSQL |
| Double spending proceeds | Wallet row lock, idempotency keys, bucket constraints |
| Tampering with history | Append-only triggers on ledger, audit log, refunds and reversals |
| Script injection | Content Security Policy with a fresh nonce per request |
| Leaking details | Errors show a reference. Logs hold the error type and stack location, not the message |

## Receipts

`toPublicReceipt` copies permitted fields one at a time. Withheld fields are absent from the API response, the page source and the share image, and a new database column can't become public by accident.

Public links hold 128 random bits. Taking a receipt down applies to the next request, because public responses are never cached. Republishing creates a new link. Copies saved by other people or services can't be recalled, and the app says so.

## Never stored

Private keys, recovery phrases, full card numbers, CVVs and one-time codes. The schema has no field for them. Payment events with unexpected fields or a merchant name resembling a card number are rejected, as are receipt notes that look like they contain one.

## Before going live

1. **Rate limiting by visitor needs a trusted proxy.** Without `TRUST_PROXY=true`, all signed-out visitors share one allowance, so one person could block sign-in for others.
2. **Database roles.** The app connects as the schema owner, which could disable the triggers. Use a restricted runtime role and a separate migration role.
3. **No independent review.** The code hasn't had a security audit or penetration test.
4. **Hardware wallets.** Some can't sign plain messages and will fail to sign in.
5. **Session management.** Users can sign out of the current session only.
6. **Data retention.** Demo workspaces, sessions and audit logs are kept forever. Set a policy that covers privacy law and the append-only design.
7. **CDN.** Public receipts send `no-store`. If you add a CDN, make sure it respects that, or purge on unpublish.
8. **Dependencies.** The project uses `embedded-postgres`, a beta release, for development and tests only. Never use it in production.
9. **Compliance.** Card issuing, identity checks and sanctions screening aren't covered.
