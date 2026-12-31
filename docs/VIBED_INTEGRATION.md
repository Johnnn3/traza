# Vibed integration mapping

How Vibed's documented APIs line up with TRAZA's provider interfaces, and exactly what has to be built or changed. **None of it is built, and no Vibed endpoint has been called.**

Everything about Vibed on this page comes from its public documentation as read on 31 December 2026: the [API docs](https://vibed.cards/developers/docs), [llms.txt](https://vibed.cards/llms.txt), [OpenAPI 2.1.0](https://vibed.cards/openapi.json), [Cards API](https://vibed.cards/cards-api) and [fees](https://vibed.cards/docs). "Not documented" means we didn't find it there. What we would need to know is under [Questions for Vibed](#questions-for-vibed).

## At a glance

| Part of the journey | Vibed offers | What TRAZA needs |
| --- | --- | --- |
| Find a token | Terminal: search, token list, market data | An adapter, and a rule for which tokens to list |
| Sell it | Terminal: quote, build, submit | An adapter, four interface extensions, and signing in the browser |
| Verify the sale | Nothing, and TRAZA doesn't need it to | [A decision to recognise 0x](#decisions-needed-first), or most sales won't verify |
| Get a card | Cards: issue a card | A new method, a new flow and new card states |
| Fund it | Cards: a payment the customer makes, or a load from a prepaid balance | A decision between the two, then an extension |
| Hear about purchases | Cards: webhooks | A webhook route, and the exact fields, which aren't documented |
| Attribute, and make a receipt | | Nothing. The engine, the ledger and receipts stay as they are |

## Access

| | Cards API | Terminal API |
| --- | --- | --- |
| Address | `https://vibed.cards/api/v1` | `https://vibed.cards/api/v1/terminal` |
| Key | `Authorization: Bearer vbd_live_…`. Server only | `x-vibed-key: pk_term_…`. Publishable, so safe in a browser |
| How to get one | Sign in at vibed.cards/developers. Free | The same place, in the Terminal tab |
| Test mode | Yes: a `vbd_test_` key, a fake $1,000, the same endpoints | None documented. Testing a sale means a small real one |

TRAZA would call both from its server, because its pages may talk only to TRAZA itself. New settings: the Cards API key, its webhook secret, the terminal key, and a test key for the sandbox.

## Trading

Interface: `TradingProvider` in `src/server/trading/provider.ts`.

| TRAZA method | Vibed's documentation | Fit |
| --- | --- | --- |
| `searchTokens` | `GET /search?q=` (2 to 64 characters), `GET /tokens`, `GET /tokens/{mint}` | **Adapter.** Search results don't show `decimals`, so each new token needs `/tokens/{mint}` as well |
| `getHoldings` | Not documented | **Adapter, using TRAZA's own Solana RPC.** Needs new calls for all token accounts and for SOL |
| `getQuote` | `POST /quote` with `wallet`, `mint`, `side` and `amount` (sell, base units) or `usd` (buy, 1 to 10,000) | **Extend.** TRAZA passes no wallet address, expresses a buy in tokens instead of dollars, and has no field for the trading fee, `feeOut`, which the user should see. The answer has a minimum, but no expiry, slippage or network fee |
| `prepare` | `POST /build` returns `transaction`, `fingerprint` and its own `quote` | **Extend.** The fingerprint has to be stored with the prepared transaction |
| `submit` | `POST /submit` with `wallet`, `mint`, `signed_transaction` and `fingerprint`. Waits, then returns `signature` | **Extend.** It has to receive the fingerprint. There is no order id and no idempotency key |
| `getStatus` | Not documented | **Extend.** Ask Solana by signature. TRAZA stores the signature before sending but doesn't pass it to this method |

What the adapter must take care of:

- **`not_found` is a strong word.** If a trade hasn't changed for 2 minutes, TRAZA takes it as final and marks the trade failed. A signed transaction can still land until its blockhash expires, so the adapter may say `not_found` only after that, judged at finalized commitment.
- **A repeated submit is harmless.** The same signed transaction can land only once, so its signature serves as the reference.
- **Errors from `/submit` mean "unknown"** unless Vibed documents that nothing was sent. An error from `/build` is harmless, but TRAZA shows it as a general one until `confirmTrade` handles it.
- **Actual amounts.** `finalized` needs the real amounts, which come from the transaction itself and not from the quote.
- **Prices are JSON numbers.** They are for display only, and are converted through their decimal text.

Vibed also hosts a ready-made terminal page. Nothing documented tells TRAZA about trades made there, so they couldn't enter the Money Trail.

### The signature

`/build` asks for a signature "without changes", and `/submit` checks that the transaction "is exactly the one /build made". TRAZA is equally strict: it checks the transaction before the wallet sees it, and refuses anything but the wallet's signature over that same message. See [Security](SECURITY.md#transactions-a-wallet-signs).

Two things can get in the way:

1. **Phantom can add its own safety checks** to a transaction before signing. That changes the message, so TRAZA refuses it and says why. By its own description Vibed would too.
2. **The browser step is missing.** The server can hand out a transaction and accept it back signed, but the trade dialog doesn't ask the wallet yet.

## Cards

Interface: `CardsProvider` in `src/server/cards/provider.ts`.

| TRAZA method | Vibed's documentation | Fit |
| --- | --- | --- |
| `getCard` | `GET /cards/{id}`: `status`, `last4`, `balance_usd`, `frozen`, `activation_pending`, `balance_as_of` | **Extend.** Before a card is switched on, its last 4 digits and balance are unknown. TRAZA requires both, and has no "switching on" or "failed" state |
| `setFrozen` | `POST /cards/{id}/freeze` and `/unfreeze` | **Adapter** |
| `quoteFunding` | `GET /pricing`. The exact price comes from `POST /payments` | **Extend.** The price depends on the type of card, which TRAZA doesn't pass |
| `fund` | `POST /payments` or `POST /cards/{id}/topup` | **Extend.** See [Funding](#funding) |
| `getFundingStatus` | `GET /payments/{id}`: `waiting`, `paid`, `processing`, `completed`, `failed`, `expired`, `underpaid` | **Extend.** `waiting` and `underpaid` have no counterpart |

Documented by Vibed, with nothing in TRAZA to connect it to:

| Vibed | What TRAZA would need |
| --- | --- |
| `POST /cards` | A method and a flow to issue a card. A standard card needs the customer's mobile number, which is personal data TRAZA doesn't collect today. An `online` card doesn't |
| `activation_pending` | A state that is checked every 30 to 60 seconds. There is no webhook for the switch-on. After 10 minutes without one the card is cancelled |
| `GET /cards/{id}?reveal=true` | A way to show the number and CVV without storing or logging them, behind a fresh wallet signature, because [a session can outlive the wallet's permission](WALLET_TESTING.md#a-limit-we-accept). Some cards return a single-use `details_url` instead, which would suit TRAZA better |
| `POST /cards/{id}/wallet-code` | A button for Apple Pay and Google Pay |
| `GET /cards/{id}/codes`, `card.otp` | A panel for one-time codes. They must never be stored |

Prices on that date: a card costs $20.10 and an online card $10.05. A top-up costs 3%, from $9, with a first one of at least $10. An online card's top-up costs 3.8% + $0.10, from $5.

Amounts are JSON numbers in dollars. The adapter converts them through their decimal text, never by multiplying. It sends the funding's id as `Idempotency-Key`, and TRAZA's id for the wallet as `client_ref`, which is how Vibed groups cards and money by customer.

### Funding

| | The customer pays: `POST /payments` | TRAZA pays: `POST /cards/{id}/topup` |
| --- | --- | --- |
| Whose money | The user sends an exact USDC amount from their own wallet to a one-time address | TRAZA's prepaid balance, collected from the user some other way |
| Fits "Sale Proceeds → card" | Yes. The transfer is visible on Solana, and TRAZA's balance check can match it | No. The user's USDC and the card load are separate events |
| If it fails, or too little arrives | The money is **in TRAZA's API balance**, not in the user's wallet | It returns to TRAZA's balance |
| Custody | Only when something fails | Always |

**We recommend the customer payment.** It needs:

- `fund` to return what to pay, where, and until when, with a "waiting for payment" state. Payment links last 24 hours, but TRAZA's background checks give up after about an hour.
- A USDC transfer that TRAZA builds itself, with checks as strict as those for sales.
- A policy for money that lands in TRAZA's balance. Today a failed or reversed funding makes the proceeds available again, which would be untrue here.
- Patience with new cards. A payment for one can be `completed` and still end as `failed`, if the card isn't switched on within 10 minutes. TRAZA should confirm the first load only once the card is on.

### Events

Vibed posts JSON with `id`, `type`, `created_at` and `data`. `X-Vibed-Signature` is an HMAC-SHA256 of the raw body, in hex. Without a 2xx answer within 8 seconds, it sends the same `id` again after 1, 5 and 15 minutes, then after 1, 3, 6 and 12 hours. Nothing is documented after that, so a longer outage needs a catch-up from `GET /payments/{id}` and `GET /cards/{id}/transactions`.

| Vibed event | TRAZA event | Gap |
| --- | --- | --- |
| `payment.completed` | `funding.confirmed` | None for a top-up. For a new card, wait until it is on |
| `payment.expired` | `funding.failed` | Only once TRAZA has checked that nothing was paid |
| `payment.failed`, `payment.underpaid` | None | The money is in TRAZA's API balance. Waits for the policy above |
| `topup.completed`, `topup.failed` | None | Only used if TRAZA pays |
| `card.transaction` | `purchase.completed`, `purchase.declined` or `refund.completed` | **The fields of `data` aren't documented.** Nor is a link from a refund to its purchase, or the original currency |
| `card.issued` | None | New card states |
| `card.failed` | `funding.reversed`, if the first load was confirmed | The price and the top-ups are in TRAZA's API balance. Waits for the policy too |
| `card.otp` | None | Its body holds a one-time code, so it must be neither stored nor logged |
| `balance.low`, `test.ping` | None | An operator alert, and a plain 200 |

The webhook route has to read the raw body, check the signature in constant time, and keep sandbox and live apart by `livemode`, because both arrive at the same address. No timestamp is documented for the signature, but a replay does nothing: TRAZA applies each event `id` once.

## Interface extensions, in one list

| Where | Change |
| --- | --- |
| `TradingProvider.getQuote`, `Quote` | Add the wallet address, a dollar amount for buys, and the trading fee |
| `Preparation`, table `trade_preparations`, `submit` | Carry the provider's fingerprint from `prepare` to `submit` |
| `TradingProvider.getStatus` | Add the signature |
| `src/server/solana/rpc.ts` | Add a transaction's status, all of a wallet's token accounts, its SOL balance, and whether a blockhash is still valid |
| `CardSnapshot`, table `cards` | Allow unknown last 4 digits and balance. Add "switching on" and "failed" |
| `CardsProvider` | Add issuing a card, showing its details and adding it to a phone wallet |
| `CardsProvider.quoteFunding` | Add the card |
| `CardsProvider.fund`, `FundingState` | Return payment instructions. Add "waiting for payment" and "underpaid" |
| `src/app/api/webhooks/vibed/route.ts` | New |
| `src/components/trade/trade-desk.tsx` | Ask the wallet for the signature |

## Decisions needed first

Nothing here has been changed. The first three touch the accounting and verification rules that Phase 1 protects.

1. **Recognise 0x as an exchange.** Vibed's website names 0x as the router for its own swaps and terminal. The API's documentation doesn't name one. TRAZA verifies only sales through programs in `src/server/solana/programs.ts`, and 0x isn't one. Of 24 real USDC sales through 0x, today's rules verify 1. With 0x added they would verify all 24. **Until 0x is added, TRAZA would refuse most of them before asking the wallet to sign.** See the [proposal](0X_VERIFICATION_PROPOSAL.md).
2. **Who holds the money when a card load fails**, and how it gets back to the user. See the [accounting proposal](CARDS_SANDBOX_PLAN.md#accounting-proposal).
3. **Bank fees.** For Vibed's own cards, the fee page lists small amounts the bank takes from the card balance, such as $0.30 on a purchase under $50 and $0.10 for a declined payment. TRAZA's ledger has no entry for them. If they apply to API cards too, its card balance would drift from Vibed's.
4. **Who pays for the card.** $20.10 before the first dollar is spent.
5. **Buying tokens on Live.** TRAZA has no checks for a purchase, so it refuses to offer one for signing.

## Questions for Vibed

**Terminal**
1. Is there a test mode?
2. Which programs can a `/build` transaction call, and in which order? Which transaction version is it, and can we choose?
3. How long is a quote valid, and what slippage does it use? Can we set it?
4. Which errors from `/submit` mean the transaction was definitely not sent? How do we ask about a trade when the answer is lost?
5. What happens when Phantom adds its safety checks to the transaction?
6. What are the rate limits, and do they count per key or per address? All of TRAZA's users would share one server.

**Cards and payments**
7. Can a `failed` or `underpaid` payment go back to the wallet that paid?
8. Does a repeated `POST /payments` with the same `Idempotency-Key` return the first payment?
9. Can every card return a `details_url`, so card numbers never pass through TRAZA?

**Events**
10. What are the exact fields of `card.transaction`? How do we tell a purchase, a refund, a decline and a top-up apart? Are its ids the ones `GET /cards/{id}/transactions` returns?
11. Does a refund name its purchase? Can a settled amount change later?
12. Do purchases in other currencies carry the original amount?
13. Do the bank fees apply to API cards, and do they appear as transactions of their own?

## Order of work

1. A free sandbox key. Its webhooks have the live shapes, so capturing `card.transaction` events should settle much of questions 10 to 13.
2. The decisions above, 0x first.
3. The webhook route and the Cards adapter against the sandbox, registered for Sandbox only.
4. Wallet signing in the browser, then the Terminal adapter.
5. One small real sale, supervised, before Live is opened to anyone.
