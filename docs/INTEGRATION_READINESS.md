# Integration readiness

**The Vibed integration is not built.** No Vibed endpoint, request or response is assumed anywhere in the code. This page lists what is ready and what we need to know.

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

1. **Client-side transaction signing.** The server can already ask for a wallet signature (`prepare` returns `wallet_signature`). The trade dialog tells the user it can't sign yet.
2. **Token records for Live.** Quotes need a row in `tokens`. Decide how tokens are listed and vetted.
3. **Card creation.** No flow issues a live card or completes any identity checks.
4. **Webhook route.** There isn't one, because we don't know how Vibed signs requests. It should read the raw body, verify the signature and timestamp, translate the event, call `ingestPaymentEvent`, and return success for duplicates. After a funding event it should also call `refreshCard` and `tryReconcile`. Events can arrive in any order, except that a refund, reversal or price needs its purchase to exist: until then it is refused, so it can be retried.
5. **Running background checks.** The worker exists but has only met the demo and simulated providers. Someone has to deploy, schedule and monitor it, and tune its retries to Vibed's limits.
6. **Quarantine for bad events.** Contradictory events are stored as ignored and raise an alert. An event that fails outright still rolls back so it can be retried, with no stored copy.
7. **Solana check on Vibed's transactions.** The rules were tried on real mainnet swaps, but not on Vibed's. If Vibed routes through a venue that isn't in `src/server/solana/programs.ts`, or takes a fee in an unusual way, those sales won't verify until the rules cover them.
8. **Buys on Live.** Only sales are verified on Solana. Buys are recorded as "Unable to verify".
9. **Sandbox.** Nothing creates a sandbox wallet, and there is no sandbox balance source. Both depend on what Vibed's sandbox is.
10. **Solana RPC capacity.** Balance checks need a dependable RPC with transaction history. Each check reads up to 60 transactions, so a very busy wallet catches up over several checks and isn't attributed until then.

## Questions for Vibed

**Trading**
- Who builds, signs and submits the transaction?
- Which identifiers and states are returned, and is there an idempotency key?
- Are platform fees taken from the USDC output, and how are they reported?
- Are partial fills possible?

**Cards**
- How is the funding fee quoted, and can it change before confirmation?
- What asset, chain and address fund a card? Is there a transaction signature to verify, and is it in every status answer?
- Does a failed load return USDC to the same wallet, and how quickly?
- What does "confirmed" guarantee, and can a load be reversed afterwards?
- Is freezing supported?
- How should card details be shown without passing through TRAZA's servers?

**Events**
- How are webhooks signed, retried and ordered?
- Is there a stable id per event and per purchase?
- Do authorisations and settlements arrive separately, and can the amount change?
- Is the USD amount always supplied for foreign purchases? With the rate, fee and source? If it's missing, does it arrive later, and in which event?
- How are refunds, voids and chargebacks told apart, and do they reference the purchase?

**Environments**
- Is there a sandbox, and are its events and ids distinguishable from live ones?
