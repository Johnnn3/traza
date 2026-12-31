# Integration readiness

What is ready to be connected, and what remains. For how Vibed's documented APIs fit, see the [mapping](VIBED_INTEGRATION.md).

| Part | State |
| --- | --- |
| Cards, in Vibed's sandbox | Built from the public documentation. **Needs a test key, and hasn't been tried against Vibed**: see [Cards API sandbox](CARDS_SANDBOX_PLAN.md) |
| Cards, live | Not built |
| Trading through Vibed's Terminal | Not built. It has no documented test mode |

## Ready to implement against

| Piece | Location | To connect it |
| --- | --- | --- |
| `TradingProvider` | `src/server/trading/provider.ts` | Implement it, then register it in `src/server/providers.ts` |
| `CardsProvider` | `src/server/cards/provider.ts` | Same |
| Payment events | `src/server/payments/events.ts` | Translate each event to `PaymentEvent`, then call `ingestPaymentEvent` |
| Webhooks | `src/server/vibed/webhook.ts` | Set the webhook secret. Accepts sandbox events only |
| Solana sale check and wallet balances | `src/server/verification/solana.ts`, `src/server/wallet/` | Set `SOLANA_RPC_URL` |
| Background checks | `src/server/jobs/background.ts` | Run the worker or a scheduler. They use the providers registered above |

The engine, ledger, receipts and evidence rules don't change. `src/server/vibed/cards-provider.ts` is an example of a real `CardsProvider`.

### Contract every provider must meet

- `submit` and `fund` are idempotent on TRAZA's id. A card provider that customers pay directly has `openPayment` instead of `fund`. Opening a payment moves no money, and repeating its key opens no second one.
- They throw `ProviderRejectedError` only when the request was definitely not accepted. Any other error means "unknown", and TRAZA keeps the reservation.
- `not_found` means the provider is certain it never received the request, and `awaiting_payment` that it is certain nobody has paid.
- `failed` means the customer's money is still, or again, their own. If the provider has it, the answer is `unresolved`.
- Confirmed amounts are actual amounts.
- Status answers repeat the provider's reference, and the Solana signature for trades, in case the first response was lost. A live sale can't be verified without its signature.
- For card funding, the best reference is the signature of the transaction that took the USDC. Otherwise the amounts must be exact, or the debit is counted as an outside transfer.
- `environment` states which environment it serves. Registering it for another one stops the server.

## Work that remains

1. **Client-side transaction signing.** The server can already ask for a wallet signature (`prepare` returns `wallet_signature`), and it [checks the transaction](SECURITY.md#transactions-a-wallet-signs) before and after. The trade dialog tells the user it can't sign yet.
2. **Token records for Live.** Quotes need a row in `tokens`. Decide how tokens are listed and vetted.
3. **Live cards.** Getting a card works for the sandbox only. Live needs a USDC transfer that the customer signs, built and checked as strictly as a sale. It also needs an answer to [what must be settled with Vibed](CARDS_SANDBOX_PLAN.md#must-be-settled-with-vibed-before-live), and possibly identity checks.
4. **Card details.** Nothing shows a card's number, one-time codes, or the link for Apple Pay and Google Pay.
5. **Running background checks.** The worker exists but has only met the demo and simulated providers. Someone has to deploy and monitor it, as the [deployment guide](DEPLOYMENT.md#worker) describes, and tune its retries to Vibed's limits.
6. **Quarantine for bad events.** Contradictory events are stored as ignored and raise an alert. An event that fails outright still rolls back so it can be retried, with no stored copy.
7. **Solana check on Vibed's transactions.** The rules were tried on real mainnet swaps, but not on Vibed's. If Vibed routes through a venue that isn't in `src/server/solana/programs.ts`, or takes a fee in an unusual way, those sales won't verify until the rules cover them.
8. **Buys on Live.** Only sales are verified on Solana. Buys are recorded as "Unable to verify".
9. **Sandbox sales.** Vibed documents no test mode for its terminal, so a sandbox purchase never has a sale behind it.
10. **Solana RPC capacity.** Balance checks need a dependable RPC with transaction history: see [Solana RPC](DEPLOYMENT.md#solana-rpc). Each check reads up to 60 transactions, so a very busy wallet catches up over several checks and isn't attributed until then.

## Questions for Vibed

Vibed's public documentation answers many of our earlier questions. The mapping, and what is still open, are in [Vibed integration mapping](VIBED_INTEGRATION.md#questions-for-vibed).
