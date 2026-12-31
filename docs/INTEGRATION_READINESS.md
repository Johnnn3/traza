# Integration readiness

**The Vibed integration is not built.** No Vibed endpoint, request or response is assumed anywhere in the code. This page lists what is ready and what remains. For how Vibed's documented APIs fit, see the [mapping](VIBED_INTEGRATION.md).

## Ready to implement against

| Piece | Location | To connect it |
| --- | --- | --- |
| `TradingProvider` | `src/server/trading/provider.ts` | Implement it, then register it in `src/server/providers.ts` |
| `CardsProvider` | `src/server/cards/provider.ts` | Same |
| Payment events | `src/server/payments/events.ts` | Translate each event to `PaymentEvent`, then call `ingestPaymentEvent` |
| Solana sale check and wallet balances | `src/server/verification/solana.ts`, `src/server/wallet/` | Set `SOLANA_RPC_URL` |
| Background checks | `src/server/jobs/background.ts` | Run the worker or a scheduler. They use the providers registered above |

The engine, ledger, receipts and evidence rules don't change.

### Contract every provider must meet

- `submit` and `fund` are idempotent on TRAZA's id.
- They throw `ProviderRejectedError` only when the request was definitely not accepted. Any other error means "unknown", and TRAZA keeps the reservation.
- `not_found` means the provider is certain it never received the request.
- Confirmed amounts are actual amounts.
- Status answers repeat the provider's reference, and the Solana signature for trades, in case the first response was lost. A live sale can't be verified without its signature.
- For card funding, the best reference is the signature of the transaction that took the USDC. Otherwise the amounts must be exact, or the debit is counted as an outside transfer.
- `environment` states which environment it serves. Registering it for another one stops the server.

## Work that remains

1. **Client-side transaction signing.** The server can already ask for a wallet signature (`prepare` returns `wallet_signature`), and it [checks the transaction](SECURITY.md#transactions-a-wallet-signs) before and after. The trade dialog tells the user it can't sign yet.
2. **Token records for Live.** Quotes need a row in `tokens`. Decide how tokens are listed and vetted.
3. **Card creation.** No flow issues a live card or completes any identity checks.
4. **Webhook route.** There isn't one yet. It should read the raw body, verify the signature, translate the event, call `ingestPaymentEvent`, and return success for duplicates. After a funding event it should also call `refreshCard` and `tryReconcile`. Events can arrive in any order, except that a refund, reversal or price needs its purchase to exist: until then it is refused, so it can be retried.
5. **Running background checks.** The worker exists but has only met the demo and simulated providers. Someone has to deploy and monitor it, as the [deployment guide](DEPLOYMENT.md#worker) describes, and tune its retries to Vibed's limits.
6. **Quarantine for bad events.** Contradictory events are stored as ignored and raise an alert. An event that fails outright still rolls back so it can be retried, with no stored copy.
7. **Solana check on Vibed's transactions.** The rules were tried on real mainnet swaps, but not on Vibed's. If Vibed routes through a venue that isn't in `src/server/solana/programs.ts`, or takes a fee in an unusual way, those sales won't verify until the rules cover them.
8. **Buys on Live.** Only sales are verified on Solana. Buys are recorded as "Unable to verify".
9. **Sandbox.** Nothing creates a sandbox wallet, and there is no sandbox balance source. Vibed documents a sandbox for cards but none for its terminal.
10. **Solana RPC capacity.** Balance checks need a dependable RPC with transaction history: see [Solana RPC](DEPLOYMENT.md#solana-rpc). Each check reads up to 60 transactions, so a very busy wallet catches up over several checks and isn't attributed until then.

## Questions for Vibed

Vibed's public documentation answers many of our earlier questions. The mapping, and what is still open, are in [Vibed integration mapping](VIBED_INTEGRATION.md#questions-for-vibed).
