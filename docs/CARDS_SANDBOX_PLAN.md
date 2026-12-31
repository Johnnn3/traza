# Cards API sandbox

How TRAZA uses Vibed's Cards API sandbox, how to connect it, and what only a real test can settle.

**It is built, but it has never talked to Vibed.** No key is set, so no request has been sent. The automated tests use a stand-in written from Vibed's [public documentation](VIBED_INTEGRATION.md). They show that TRAZA does the right thing if that documentation is right. They don't show that it works with the real sandbox.

## The first real test

Only a key is needed. Webhooks, and the public address they require, can wait.

1. Create a **test** key at [vibed.cards/developers](https://vibed.cards/developers). It is free and starts with `vbd_test_`.
2. Put it in `.env` as `VIBED_SANDBOX_API_KEY`. Git ignores that file. Never put the key in a chat, an issue or the code.
3. Run `npm run vibed:check`. It only reads. It shows what Vibed charges at the moment, and whether TRAZA understands the answers.
4. Run `npm run vibed:check -- --card online`. It makes, loads, uses and freezes one made-up card in Vibed's sandbox. TRAZA's own database isn't touched.
5. Set `ENABLED_ENVIRONMENTS=demo,sandbox`. Start the database, run `npm run db:migrate`, then start the app, as in [Run it locally](README.md#run-it-locally). Sign in with a wallet and choose **Get a test card**.

A line marked `WRONG` says what Vibed did differently. The output leaves out ids, addresses, links and card details, so it can be shared to find the cause.

## Settings

| Variable | Needed for | Rule |
| --- | --- | --- |
| `VIBED_SANDBOX_API_KEY` | Everything here | Must start with `vbd_test_`. With any other value the server doesn't start |
| `VIBED_SANDBOX_WEBHOOK_SECRET` | Webhooks only | Vibed shows it once, when a webhook address is first saved. Needs the key as well |
| `ENABLED_ENVIRONMENTS` | The app | Must list `sandbox` |

**There is no setting for a live Vibed key**, and Vibed's address is fixed in the code. No setting can make this integration move real money.

## What the sandbox can show

| Step | Vibed's sandbox |
| --- | --- |
| Get a card, load it, switch it on | Yes. **No USDC moves and nothing appears on Solana** |
| An approved or a declined purchase | Yes |
| A refund, a reversal, a failed or an underpaid payment, a cancelled card | **No documented way to produce one** |
| A token sale | No. The Terminal has no documented test mode |

So a sandbox purchase is always shown as unattributed, which is correct: no sale stands behind it. The full journey from sale to purchase can be seen in the demo and in the automated tests.

## How it works

1. **Review.** The person chooses an online or a standard card, and an amount. TRAZA reads Vibed's price list at that moment and shows the price of the card and the fee for the load separately. No price is written in the code.
2. **Open a payment.** Vibed answers with the exact price, which can include a fee set in the Vibed account. If it differs from what was reviewed, the person has to confirm again.
3. **Pay.** **Simulate payment** asks Vibed to pretend that the USDC arrived. The payment's address, QR code and checkout link are dropped on arrival, so nobody can send real USDC to a test.
4. **Switch on.** The load counts once the payment is completed and a new card is switched on. Before that, Vibed can still cancel the card and keep the money.
5. **Use.** **Simulate a purchase** asks Vibed for an approved or a declined one. TRAZA then reads the card's transactions.

A purchase is recorded only if Vibed's list gives an id, a description, a date with its time zone, an amount in whole cents and a final outcome. Everything else is noted in `provider_events` and changes nothing. That includes refunds and top-ups: Vibed doesn't document how to tell them apart, or which purchase a refund belongs to.

A standard card needs a mobile number. TRAZA passes it to Vibed and doesn't store or log it. In the sandbox, the form suggests the example number from Vibed's documentation.

## Webhooks

`POST /api/webhooks/vibed` answers 404 until the sandbox is on and its secret is set.

**Is it from Vibed?**

1. At most 64 KB is read, as raw bytes.
2. The HMAC-SHA256 of exactly those bytes must equal `X-Vibed-Signature`, compared in constant time. If not, the answer is 401, and nothing is parsed, stored or logged.
3. `livemode` must be `false`. Vibed has one webhook address per account, so live events could arrive here too. They are acknowledged, nothing is done with them, and an operator is alerted.
4. An event dated more than 3 days ago is refused. Vibed's own repeats end within a day.

**What does it do?**

5. **A webhook only says where to look.** TRAZA asks Vibed's API about that payment or card and records that answer. Amounts and states in the webhook are never used.
6. Nine kinds of event are acted on: four about payments, two about top-ups, and `card.issued`, `card.failed` and `card.transaction`. Any other is acknowledged and nothing of it is kept, above all `card.otp`, which holds a one-time code.
7. Only the ids of the event and of its payment or card are stored.

**What if it arrives twice, or never?**

8. Each event id is stored once, and a finished one isn't acted on again. One that failed halfway gets an error answer, so Vibed sends it again.
9. Recording Vibed's answer is safe to repeat by itself: the wallet is locked, and every payment, purchase and ledger entry has a unique key.
10. [Background checks](ARCHITECTURE.md#background-checks) ask Vibed anyway, so a lost webhook only means a delay.

There is no rate limit. A request without a valid signature costs one hash and never reaches the database.

## Keeping sandbox and live apart

- An answer from Vibed that doesn't say `"livemode": false` is refused. The price list is the one exception, because it is about no account.
- The provider can be registered for the sandbox only. Registering it for live stops the server.
- Sandbox records can hold only `sandbox_test` evidence, which PostgreSQL enforces.
- Pages say "Sandbox", and purchases are labelled Sandbox/Test.

## Accounting

FIFO order and the meaning of existing ledger entries haven't changed.

- **A payment nobody has made yet** keeps its proceeds reserved until Vibed says that it was paid or has expired, after 24 hours.
- **The price of a card** is part of the fee of the first load. It is stored and shown on its own. Sale proceeds used for it count as spent on fees.
- **Money that Vibed holds** after a failed, underpaid or late payment is *unresolved* and never available. See [Money the provider holds](MONEY_TRAIL.md#money-the-provider-holds).

This needs migrations `0005` and `0006`: see [Upgrading the database](DEPLOYMENT.md#upgrading-the-database).

## Limits

1. **A load counts from when Vibed told TRAZA**, because a payment carries no completion time. A purchase made in the moments before that can't use it.
2. **An unpaid payment can't be cancelled.** Vibed documents no way to. In live use, it would keep proceeds reserved and hold up wallet balance checks for a day.
3. **Purchases are in US dollars.** Vibed's field is called `amount_usd`, and the shop's own currency isn't given. The purchase page says so.
4. **Signing in to the sandbox isn't signing in to live.** Someone who has only used the sandbox has to sign in again.

## Unknown until the first real test

`npm run vibed:check -- --card online` shows most of this:

1. Whether every answer says `livemode`, and whether every date has a time zone. TRAZA refuses answers that don't.
2. Whether reading a payment returns `purpose`, `amount_usd` and `pay_amount`, as opening one does.
3. Whether repeating `POST /payments` with the same `Idempotency-Key` returns the first payment.
4. How top-ups look in a card's transactions, and which words `status` uses.

Webhooks need a public address, so these come later:

5. Where `livemode` sits in an event, and whether `test.ping` has it.
6. Whether `data` names the payment as `payment.id` and the card as `card_id`.

## Must be settled with Vibed before live

1. Can a failed or underpaid payment go back to the wallet that paid?
2. What happens to an overpayment, or to a payment that arrives after the link expired?
3. **Does a payment say which wallet paid?** Anyone can pay a one-time address. If someone else did, attributing it to this user's sales would be false. TRAZA must then see the transfer leave this user's wallet.
4. Can a payment be cancelled? Is `pay_amount` ever recalculated?
5. Does a refund name its purchase? **Without that, refunds are recorded but not applied.**
6. Do the bank's card fees apply to API cards, and are they listed as transactions?

Two decisions are TRAZA's own: whether to collect the mobile number a standard card needs, which is personal data, and how a customer gets unresolved money back.
