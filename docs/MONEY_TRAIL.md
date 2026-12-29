# Money Trail

The Money Trail answers one question: how much of this purchase can be attributed to recorded token sales? It is an accounting attribution. USDC is fungible, and TRAZA never claims that particular units moved from a sale to a shop.

The engine is `src/server/money-trail/engine.ts`. The ledger is `ledger.ts` in the same folder.

## Sale proceeds

A sale is recorded only after its trade is finalized, using the net USDC actually received. A quote is never used. These are **sale proceeds**, not profit, because TRAZA doesn't know the cost basis.

Each sale is a lot. Its net proceeds are always split across six buckets:

| Bucket | Meaning |
| --- | --- |
| Available | Can fund a card |
| Reserved | Held for a funding in progress |
| Allocated | On the card, unspent |
| Consumed | Spent by purchases |
| Fees | Paid as funding fees |
| Redeployed | Spent buying tokens |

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

Buckets change only in the transaction that appends the entry. `reconcile()` replays the ledger and reports any difference.

## FIFO allocation

When a funding begins, lots are used in order of sale time, earliest first. A lot is eligible only if:

- it belongs to the same wallet and environment;
- the sale happened strictly before the funding;
- it has available proceeds;
- its evidence is `verified_solana` in Live, `sandbox_test` in Sandbox or `sample` in Demo.

The card credit is covered first, then the fee. Any shortfall becomes a slice marked "no recorded sale".

## Reservations

| Provider's answer | What happens |
| --- | --- |
| Confirmed | Slices are committed up to the confirmed credit and fee. Any excess is released |
| Definitely failed | Everything reserved is released |
| Unknown or timed out | Nothing is released until the provider gives an answer |
| Never received, after 2 minutes | Treated as failed |

If more is credited than was reserved, the extra has no recorded sale.

## Purchases

A completed purchase uses credit from fundings confirmed at or before it, on the same card, oldest first. Within a funding, slices are used in the order they were allocated.

| Attribution | Meaning |
| --- | --- |
| Fully attributed | All of the USD amount traces to recorded sales |
| Partly attributed | Some of it does |
| Not attributed | None of it does |
| Can't attribute | No USD equivalent was supplied. No proceeds are used |

Pending and declined purchases use nothing.

## Refunds and reversals

A **refund** comes from the merchant, in whole or in part. A **reversal** is the provider undoing a purchase or a card load. Neither edits the original entries.

- Refunds restore in consumption order: the first slice spent is the first restored, to the same sale and the same funding.
- A refund returns money to the **card**, not to available proceeds.
- Refunds can't exceed what is left of the purchase. A trigger also caps each reversing entry at the original amount.
- A purchase can be reversed once. It restores whatever refunds haven't.
- A reversed card load returns only unspent credit, newest slice first. That does become available again. Fees stay spent.
- A refund without a USD figure is recorded and restores nothing.

## Concurrency and idempotency

Each operation locks the wallet's row first, so work on one wallet is strictly serial. Repeating a funding key, provider reference or event returns the first result.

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
3. **Transfers out of the wallet aren't seen.** USDC sent elsewhere stays "available" in TRAZA. Live needs a balance check or transfer monitoring.
4. **A purchase that arrives before its funding is confirmed isn't matched later.**
5. **A purchase without a USD figure lowers the card balance but uses no credit.** Attributed credit can then exceed the balance until the card is topped up. Later top-ups could let that older credit be attributed to purchases it didn't fund, so this needs a provider answer before launch.
6. **Displayed amounts round down to the cent.** Parts can appear one cent short of their total. The ledger is exact.
