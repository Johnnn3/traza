# Money Trail

The Money Trail answers one question: how much of this purchase can be attributed to recorded token sales? It is an accounting attribution. USDC is fungible, and TRAZA never claims that particular units moved from a sale to a shop.

The engine is `src/server/money-trail/engine.ts`. In the same folder, `ledger.ts` is the ledger and `settle.ts` matches purchases with card credit.

## Sale proceeds

A sale is recorded only after its trade is finalized, using the net USDC actually received. A quote is never used. These are **sale proceeds**, not profit, because TRAZA doesn't know the cost basis.

Each sale is a lot. Its net proceeds are always split across nine buckets:

| Bucket | Meaning |
| --- | --- |
| Available | Recorded and not used. Whether the wallet still holds it is a separate question: see *Wallet balance checks* |
| Reserved | Held for a funding in progress |
| Allocated | On the card, unspent |
| Consumed | Spent by purchases |
| Fees | Paid as funding fees |
| Redeployed | Spent buying tokens |
| Withdrawn | Left the wallet outside TRAZA |
| Set aside | On the card, but possibly spent by a purchase with no USD figure |
| Unresolved | Received by the card provider, but never credited to the card. See [Money the provider holds](#money-the-provider-holds) |

## Ledger entries

| Entry | Moves proceeds | Reverses |
| --- | --- | --- |
| `proceeds_recorded` | into Available | |
| `reserve` | Available to Reserved | |
| `release` | Reserved to Available | `reserve` |
| `commit` | Reserved to Allocated | |
| `fee_spent` | Reserved to Fees | |
| `redeploy` | Available to Redeployed | |
| `consume` | Allocated to Consumed | |
| `restore` | Consumed to Allocated | `consume` |
| `return` | Allocated to Available | `commit` |
| `withdraw` | Available to Withdrawn | |
| `set_aside` | Allocated to Set aside | |
| `put_back` | Set aside to Allocated | `set_aside` |
| `strand` | Reserved to Unresolved | |
| `unstrand` | Unresolved to Reserved | `strand` |

Buckets change only in the transaction that appends the entry. `reconcile()` replays the ledger and reports any difference.

## Verifying a live sale

A provider's word isn't enough in Live. TRAZA reads the finalized transaction from Solana, and `evaluateSale` in `src/server/verification/solana.ts` gives one outcome:

| Outcome | Meaning | Effect |
| --- | --- | --- |
| `verified` | A recognised swap of this token for USDC by this wallet | Proceeds are recorded as Verified on Solana |
| `rejected` | It failed, or contradicts the sale | A failed transaction fails the trade. Otherwise, as for `ambiguous` |
| `ambiguous` | It can't be shown to be a sale | Recorded as Unable to verify, never attributed |
| `incomplete` | Solana's answer lacks something needed | Asked again |
| `unavailable` | Solana couldn't be asked, or doesn't have it yet | Asked again |

To be verified, a transaction must have succeeded and be finalized. The wallet must have signed it. It must contain a swap instruction from the list below, and the transfers inside that instruction must take the token from the wallet's own accounts and bring USDC back to them. What the wallet's balances show must match those transfers. Any other USDC movement in the transaction is refused, not netted off. Proceeds are the wallet's net USDC change.

For a sale of SOL, the SOL in the wallet and in its own token accounts must also have fallen by at least the amount sold. SOL that was bought or received in the same transaction and passed on is `rejected`.

| Exchange | Covered |
| --- | --- |
| Jupiter | Aggregator v6 routes. The two exact-output routes added with `route_v2` aren't covered |
| Raydium | AMM v4, CPMM and CLMM pools. Swaps sent through its router count when they reach one of these pools |
| Orca | Whirlpools |
| Meteora | DLMM, DAMM v1 and DAMM v2 |

The exact programs and instructions are in `src/server/solana/programs.ts`. **Any other venue can't be verified**, so a real sale there is recorded without attribution.

Multi-hop routes, wrapped SOL, Token-2022, and accounts created or closed in the transaction are handled. So are all three transaction formats: legacy, version 0 with address lookup tables, and version 1. A newer format is reported as `incomplete`, never guessed at. The rules were tried on 436 real mainnet transactions, and the tests use fixtures derived from real ones with their addresses replaced.

## Wallet balance checks

Recorded proceeds say what was earned, not what is still there. Before any card funding, TRAZA compares the wallet's real USDC with its unused proceeds (`src/server/wallet/reconcile.ts`). It also checks after each settlement, on request, and in the background.

1. Read the balance and every outgoing USDC movement since the last check. Live reads Solana. Demo reads its own sample wallet.
2. Match each outflow to a card funding or token purchase, by reference or by exact amount and time.
3. Anything unmatched left outside TRAZA. It is taken from unused proceeds, **oldest sale first**, with a `withdraw` entry linked to the check.
4. If the wallet still holds less than its unused proceeds, the difference is withdrawn too.

| Result | New fundings attributed to sales |
| --- | --- |
| `reconciled` | Up to the unused proceeds the wallet really holds |
| `shortfall` | None. Returned money may still be on its way |
| `incomplete` | None. More history to read, or an outflow might belong to an operation in progress |
| `unavailable` | None. The balance couldn't be read |

Later deposits never turn back into proceeds. When a result blocks attribution, the user can still fund the card, with no recorded sale behind it, and sees that before confirming. If less can be attributed than they reviewed, nothing starts.

## FIFO allocation

When a funding begins, lots are used in order of sale time, earliest first. A lot is eligible only if:

- it belongs to the same wallet and environment;
- the sale happened strictly before the funding;
- it has available proceeds, and a balance check has just confirmed them;
- its evidence is `verified_solana` in Live, `sandbox_test` in Sandbox or `sample` in Demo.

Which sale pays is fixed when the funding starts. While an earlier funding has no outcome, the proceeds reserved for it can't be used.

The card credit is covered first, then the fee. Any shortfall becomes a slice marked "no recorded sale".

## Reservations

| Provider's answer | What happens |
| --- | --- |
| Nobody has paid yet | Everything stays reserved until the payment is made or expires |
| Confirmed | Slices are committed up to the confirmed credit and fee. Any excess is released |
| Definitely failed, and the provider never received the money or has sent it back | Everything reserved is released |
| Failed or underpaid, and the provider has the money | What it received becomes unresolved. The rest is released |
| Unknown or timed out | Nothing is released until the provider gives an answer |
| Never received, after 2 minutes | Treated as failed |

If more is credited than was reserved, the extra has no recorded sale.

A first load can include the price of the card. It is part of the fee, but it is stored and shown on its own.

### Money the provider holds

A customer can pay for a card load that then fails, or send too little. Vibed keeps that money in TRAZA's API balance. It has left the wallet and it isn't on the card, so it gets a status and a bucket of its own: **unresolved**.

- **It is never shown or used as available.** It can't fund a card, pay for a purchase, be set aside, or count as a transfer out of the wallet. No entry leads from Unresolved to Available. The database also refuses to release any amount that was ever stranded, even if the engine is bypassed.
- **Which part is unresolved.** What the provider received, card credit before the fee and earliest sale first. If it doesn't say how much, all of it counts. Whatever it didn't receive never left the wallet, so it is released.
- **Later purchases stop waiting for it.** They use the next load that reaches the card.
- **The only way out is onto the card.** If the provider confirms later that it credited the card, `unstrand` and the usual `commit` and `fee_spent` are posted together, for the confirmed amounts only. The credit counts from that moment.
- **A refund to the wallet isn't recorded yet**, because no refund policy is confirmed. That will need an entry of its own.

An operator is alerted each time. TRAZA records what is owed, but doesn't pay it back.

## Purchases

A completed purchase uses credit from fundings confirmed at or before it, on the same card, oldest first. Within a funding, slices are used in the order they were allocated.

| Attribution | Meaning |
| --- | --- |
| Fully attributed | All of the USD amount traces to recorded sales |
| Partly attributed | Some of it does |
| Not attributed | None of it does |
| Can't attribute | No USD equivalent was supplied. No proceeds are used |

Pending and declined purchases use nothing.

### Events that arrive late or out of order

Matching follows when things happened, not when they were reported.

- **A purchase before its funding is confirmed** uses the credit that was certainly there and stays **Pending** for the rest. When the funding is confirmed or fails, it is settled at the purchase's own time. Credit that reached the card after the purchase is never used.
- **Links never move.** New credit fills only what is missing. A purchase can use only what a slice held from that moment on, so an old purchase reported late can't take credit a newer one already used.
- **Repeats change nothing.** What a purchase still needs is worked out from the ledger, under the wallet's lock.
- **Refunds reported early** are given back once the credit is matched.

Every change of attribution is in the audit log as `purchase.attribution_settled`, with what triggered it. A receipt can't be created while attribution is pending.

### Purchases without a USD figure

TRAZA never estimates a rate. The purchase is marked **Can't attribute**, and all credit it could have used at that time is **set aside**. Later purchases can't use that credit, and a later top-up is never attributed to the older purchase.

If the provider supplies the figure later (`purchase.priced`, or a repeat of the purchase that carries it), the credit is put back, the real cost is attributed at the purchase's own time, and later purchases that came up short are matched again. The figure, its source and rate are kept in `purchase_conversions`. A second, different figure is ignored and alerts an operator. Reversing the purchase also releases the credit.

## Refunds and reversals

A **refund** comes from the merchant, in whole or in part. A **reversal** is the provider undoing a purchase or a card load. Neither edits the original entries.

- Refunds restore in consumption order: the first slice spent is the first restored, to the same sale and the same funding.
- A refund returns money to the **card**, not to available proceeds.
- Refunds can't exceed what is left of the purchase. A trigger also caps each reversing entry at the original amount.
- A purchase can be reversed once. It restores whatever refunds haven't.
- A reversed card load returns only unspent credit, newest slice first. That does become available again. Fees stay spent.
- A refund without a USD figure is recorded and restores nothing.

## Concurrency and idempotency

Each operation locks the wallet's row first, so work on one wallet is strictly serial. Repeating a funding key, provider reference or event returns the first result. A repeat that contradicts it is stored as ignored, and alerts an operator.

## Evidence

| Label | Used when |
| --- | --- |
| Verified on Solana | TRAZA checked the finalized transaction itself |
| Confirmed by Vibed | Vibed confirmed completion, such as a card load |
| Reported by Vibed | Vibed's records show it, such as a card purchase |
| Pending | Not confirmed yet |
| Unable to verify | Not enough reliable information |
| Sandbox/Test | From a provider's test environment |
| Sample | Made up for the demo |

Evidence says how well an event is known. Attribution says how it links to sales. They are separate on purpose.

## Assumptions to confirm

1. **1 USDC counts as 1 USD** when card credit is compared with proceeds. The provider's confirmed credit is what's recorded.
2. **Buying tokens uses proceeds before untracked USDC.** This can understate attribution but never overstates it.
3. **Proceeds leave the wallet before other USDC,** oldest sale first. This can understate attribution but never overstates it.
4. **A debit is recognised by its reference or exact amount.** If a provider supplies neither, TRAZA counts it as an outside transfer. That understates too.
5. **Setting aside all usable credit for an unpriced purchase is deliberately cautious.** Purchases that follow may show as unattributed until the figure arrives.
6. **An operation whose outcome stays unknown can block attribution** for that wallet until it is settled.
7. **Published receipts are live views.** A later refund or late USD figure changes them.
8. **Displayed amounts round down to the cent.** Parts can appear one cent short of their total. The ledger is exact.
