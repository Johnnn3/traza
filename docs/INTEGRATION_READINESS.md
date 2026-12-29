# Integration readiness

**The Vibed integration is not built.** No Vibed endpoint, request or response is assumed anywhere in the code. This page lists what is ready and what we need to know.

## Ready to implement against

| Piece | Location | To connect it |
| --- | --- | --- |
| `TradingProvider` | `src/server/trading/provider.ts` | Implement it, then register it in `src/server/providers.ts` |
| `CardsProvider` | `src/server/cards/provider.ts` | Same |
| Payment events | `src/server/payments/events.ts` | Translate each event to `PaymentEvent`, then call `ingestPaymentEvent` |
| Solana sale check | `src/server/verification/solana.ts` | Set `SOLANA_RPC_URL` |

The engine, ledger, receipts and evidence rules don't change.

### Contract every provider must meet

- `submit` and `fund` are idempotent on TRAZA's id.
- They throw `ProviderRejectedError` only when the request was definitely not accepted. Any other error means "unknown", and TRAZA keeps the reservation.
- `not_found` means the provider is certain it never received the request.
- Confirmed amounts are actual amounts.

## Work that remains

1. **Client-side transaction signing.** The server can already ask for a wallet signature (`prepare` returns `wallet_signature`). The trade dialog tells the user it can't sign yet.
2. **Token records for Live.** Quotes need a row in `tokens`. Decide how tokens are listed and vetted.
3. **Card creation.** No flow issues a live card or completes any identity checks.
4. **Webhook route.** There isn't one, because we don't know how Vibed signs requests. It should read the raw body, verify the signature and timestamp, translate the event, call `ingestPaymentEvent`, and return success for duplicates.
5. **Background worker.** Pending operations sync while a page is open. Live needs a scheduled job calling `syncOperations`.
6. **Quarantine for bad events.** A failed event rolls back so it can be retried. Live also needs a stored copy and an alert.
7. **Solana check on real transactions.** It is tested with constructed examples only. Test it with real swaps, including multi-hop routes and wrapped SOL.
8. **Buys on Live.** Only sales are verified on Solana. Buys are recorded as "Unable to verify".

## Questions for Vibed

**Trading**
- Who builds, signs and submits the transaction?
- Which identifiers and states are returned, and is there an idempotency key?
- Are platform fees taken from the USDC output, and how are they reported?
- Are partial fills possible?

**Cards**
- How is the funding fee quoted, and can it change before confirmation?
- What asset, chain and address fund a card? Is there a transaction signature to verify?
- What does "confirmed" guarantee, and can a load be reversed afterwards?
- Is freezing supported?
- How should card details be shown without passing through TRAZA's servers?

**Events**
- How are webhooks signed, retried and ordered?
- Is there a stable id per event and per purchase?
- Do authorisations and settlements arrive separately, and can the amount change?
- Is the USD amount always supplied for foreign purchases? With the rate, fee and source?
- How are refunds, voids and chargebacks told apart, and do they reference the purchase?

**Environments**
- Is there a sandbox, and are its events and ids distinguishable from live ones?
