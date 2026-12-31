# Cards API sandbox: pre-integration review

What has to change before TRAZA can use Vibed's Cards API sandbox, what it would do to the accounting, and what is still unknown. Reviewed on 31 December 2026 at commit `5c84f7c`.

**Nothing on this page is built.** It waits for sandbox credentials. Facts about Vibed come from its public documentation, which hadn't changed since the [mapping](VIBED_INTEGRATION.md) was written.

## Starting point

| Check | Result |
| --- | --- |
| Branch and commit | `phase-2/readiness` at `5c84f7c`, clean, identical to GitHub |
| Migrations | Five, `0000` to `0004`. Drizzle finds no difference between them and the schema |
| Database | 30 tables |
| Vibed credentials | **None set** |

## What the sandbox can and can't show

| Step | Vibed's sandbox |
| --- | --- |
| Issue a card, switch it on | Yes. It switches on about 30 seconds after the first top-up, or on request |
| Create a payment and mark it paid | Yes, by a sandbox call. **No USDC moves and nothing appears on Solana** |
| An approved or a declined purchase | Yes, with a webhook |
| A refund, a reversal, a failed or an underpaid payment, a cancelled card | **No documented way to produce one** |
| A token sale | No. The Terminal has no documented test mode |

So **a sandbox purchase can be matched to a card load, but not to a token sale**. TRAZA will show it as unattributed, which is correct. Joining the two would need an invented sale. We recommend covering the join in automated tests only.

## Decisions needed

1. **How money that is stuck at Vibed is recorded.** See [Accounting proposal](#accounting-proposal).
2. **Who pays the $20.10 card price.** If the customer does, we suggest recording it as part of the fee on the first load. Sale proceeds would then be shown as spent on it.
3. **How sandbox webhooks reach TRAZA.** Vibed needs a public address and nothing may be deployed yet. A temporary tunnel to a development computer would do. Vibed keeps one webhook address per account, so test and live events arrive together.

## Accounting proposal

Not built. It adds to the ledger and changes no existing entry.

### The problem

When a payment fails or arrives short, Vibed keeps the money in TRAZA's API balance. Today's only outcomes for a card load are:

| Outcome | What it would say |
| --- | --- |
| `failed` | The proceeds are available again. **Untrue: the USDC has left the wallet** |
| `confirmed` | The card was credited. **Untrue** |
| `unknown` | Still being worked out. True at first, but it never ends, and it holds back the matching of every later purchase on that card |

### The proposal

A new status, `unresolved`, and a new ledger entry, `strand`. It moves the money from "reserved" to a bucket of its own.

| Affected | Change |
| --- | --- |
| `funding_status` | Add `awaiting_payment` and `unresolved` |
| `ledger_entry_type` | Add `strand`: reserved → unresolved |
| `sale_proceeds`, `allocations` | Add `unresolved_micro`, default 0. Both "buckets must add up" checks include it |
| Ledger replay and money summary | Include the new bucket and show it as "Held by Vibed, unresolved" |
| Wallet balance check | Treat an unresolved load as money that left the wallet, using the amount Vibed received |

### Rules

- **Failed after full payment.** The whole reserved amount is stranded.
- **Underpaid.** Only what Vibed received is stranded, card credit first and then the fee. The rest never left the wallet, so it is released as usual.
- **There is no way out of the bucket** until a refund policy is confirmed. Nothing returns to "available" on an assumption.
- **A load that never reached the card can't pay for a purchase.** Later purchases no longer wait for it.

### Consequences

- **FIFO order doesn't change**, and neither does the meaning of any existing entry. No existing row moves.
- **New cards.** TRAZA confirms the first load only once the card is on. A card cancelled before that strands the money. One cancelled later would need a second new entry, from "on the card" to "unresolved".
- Stranded proceeds can't fund another card load, so a user can have less available than they expect. That is accurate.
- **TRAZA owes that money to the user.** The bucket records the amount. It doesn't pay it back, and holding it may have legal consequences.

### Regression tests

1. All current accounting tests pass unchanged.
2. A mixed history gives the same allocations with and without an unresolved load beside it.
3. Buckets add up, and replaying the ledger agrees, after failed, underpaid and repeated events.
4. A purchase after an unresolved load uses the next confirmed load.
5. No sequence of events moves stranded money back to "available".
6. A late `payment.completed` for an unresolved load is kept as a contradiction and raises an alert.

## Changes needed

### Code

| Area | Change |
| --- | --- |
| New `src/server/vibed/` | HTTP client, response checks, `CardsProvider` for Sandbox, webhook signature check and event translation |
| `src/server/cards/provider.ts` | Issue a card. Return payment instructions. Add card states and unknown last 4 digits and balance |
| `src/server/cards/service.ts` | Issue flow, first load, and handling of the new states |
| `src/server/auth/service.ts` | Create a Sandbox workspace for someone who signed in with a wallet. Today switching to Sandbox is refused |
| `src/server/jobs/background.ts` | A payment link stays open for 24 hours, but checks stop after about an hour and raise an alert. Waiting for payment needs a schedule of its own |
| `src/server/providers.ts`, `config.ts` | Register for Sandbox only, and only when its settings are present |
| New `/api/webhooks/vibed` | Outside the usual route wrapper, which demands TRAZA's own `Origin`. It needs the raw body, a size limit and its own rate limit |
| Card pages | "Issuing", "switching on", "failed", "waiting for payment" and "unresolved" |

**The interface must never show a sandbox payment address, QR code or checkout link.** Someone could send real USDC to it. Sandbox offers a clearly labelled "Simulate payment" button instead.

### Database

One additive migration, with no production run without approval:

| Table | Change |
| --- | --- |
| `cards` | `provider_ref`, `last4`, `balance_micro` and `balance_as_of` may be empty. States `issuing`, `activating` and `failed`. A card that can be used must still have its last 4 digits |
| `card_payments` (new) | Vibed's payment id, purpose, exact amount, amount received, expiry and status, for one card load |
| `provider_events` | A hash of the raw body, to notice an event id reused with different contents |
| Accounting | The columns and states [above](#accounting-proposal) |

`cards.provider_ref` has to be optional because the customer pays before the card exists. PostgreSQL can't use a new enum value in the transaction that adds it, and Drizzle runs pending migrations in one. The checks must compare as text, which a test on a fresh database will confirm.

### Settings

| Variable | Rule |
| --- | --- |
| `VIBED_SANDBOX_API_KEY` | Must start with `vbd_test_`. A `vbd_live_` key stops the server |
| `VIBED_SANDBOX_WEBHOOK_SECRET` | Required with the key |
| `ENABLED_ENVIRONMENTS` | `sandbox` has to be added. Wallet sign-in currently also needs `live` |

There will be **no setting for a live Vibed key** in this step, so live card operations can't be switched on by mistake.

### Keeping Sandbox and Live apart

- The adapter refuses any answer whose `livemode` isn't `false`.
- A signed event with `livemode: true` is refused and raises an alert.
- Sandbox records can hold only `sandbox_test` evidence. The database already enforces that.

### Webhooks

1. Read the raw bytes, up to 64 KB, and compare the HMAC-SHA256 in constant time before parsing.
2. **Drop `card.otp` at once.** Store its id only.
3. Check the rest against an exact shape. Store TRAZA's own event, never Vibed's raw body.
4. Apply each event id once. The same id with other contents raises an alert.
5. Refuse an event whose signed `created_at` is more than 3 days old. Vibed's retries end within a day.
6. After a payment event, ask Vibed for the payment and act on that answer.

## Unknown until Vibed answers

**Blocks a part of the sandbox integration**

1. The fields of `card.transaction`, and how its types are told apart. Real sandbox events should show this for purchases and declines.
2. Whether a refund names its purchase. **Without that, refunds are recorded but not applied.**
3. Whether `POST /payments` for a new card returns the card's id, and when.
4. Whether repeating `POST /payments` with the same `Idempotency-Key` returns the first payment.
5. Whether `id` in a webhook matches the id in the card's transaction list.

**Must be settled before Live**

6. Can a failed or underpaid payment go back to the wallet that paid?
7. What happens to an overpayment, or a payment that arrives after the link expired?
8. **Does a payment say which wallet paid?** Anyone can pay a one-time address. If someone else did, attributing it to this user's sales would be false, so TRAZA must see the transfer leave this user's wallet.
9. Can a payment link be cancelled? If not, an abandoned load keeps its proceeds reserved for 24 hours. It can also hold up wallet balance checks for that long.
10. Is `pay_amount` ever recalculated after the payment is created?
11. Do the bank's card fees apply to API cards, and are they listed as transactions?

## Assumptions we would make

Each needs either a confirmation or a check in the code.

- `amount_usd` is in US dollars because its name says so. The original currency isn't given, so TRAZA will say that it is unknown.
- `description` is the merchant's name. TRAZA keeps rejecting values that look like a card number.
- The credited amount is `amount_usd`, and the fee is `pay_amount` minus `amount_usd`.

## Order of work

1. The accounting decision, and the credentials.
2. Client, settings and the separation of Sandbox and Live.
3. The migration, on a throwaway database.
4. Issuing, payments and activation.
5. The webhook endpoint, tested with events captured from the sandbox. Personal and secret values are removed first.
6. Purchases, once their fields are known. Refunds only if they name their purchase.
