# TRAZA

### Every spend has a story.

**TRAZA connects Solana token sales to real-world spending and turns the journey into an evidence-based, shareable Money Trail.**

Someone sells a Solana token, receives USDC, uses the proceeds to fund a virtual card, and buys something in the real world. TRAZA connects those events, says what evidence stands behind each one, and turns them into a receipt worth sharing.

> **Status:** Phase 1 is a complete, tested demo that runs on sample data. Live trading and cards aren't connected. See [Current development status](#current-development-status).

## The problem

Crypto trading and everyday spending live in separate worlds. A trader can sell a token, load a card and pay for something online, but nothing shows how those events relate, or how much of the story can actually be proven.

TRAZA makes that journey visible, and is honest about the parts it can't prove.

## The user journey

```mermaid
flowchart LR
  A[Sell a token] --> B[Net USDC recorded]
  B --> C[Fund a card]
  C --> D[Buy something]
  D --> E[Money Trail]
  E --> F[Public receipt]
  D -. refund .-> C
```

1. **Trade.** Sell a Solana token for USDC.
2. **Verify.** Record the net USDC actually received, never the quote. A live sale has to be verified on Solana first.
3. **Fund.** Move USDC to a virtual card. TRAZA checks what the wallet really holds before it attributes anything.
4. **Spend.** Record purchases, refunds and reversals.
5. **Attribute.** Connect sale proceeds to card funding and purchases.
6. **Share.** Choose what to disclose, then publish a receipt.

In the demo, every step is simulated and labelled **Sample**.

## How the Money Trail works

The Money Trail is accounting, not coin tracing. USDC is interchangeable, so TRAZA never claims that particular units travelled from a sale to a shop. It applies fixed rules to recorded events and keeps every step in an append-only ledger.

- **FIFO attribution.** The earliest sale's proceeds are used first, and so is the earliest card credit. Anything that can't be matched is shown as unattributed.
- **Real balances.** USDC that has left the wallet stops counting. If the balance can't be confirmed, new funding isn't attributed to sales.
- **Refunds and reversals.** A refund goes back to the same card credit, and the same sale, that paid for the purchase. New entries record it, and the original ones never change.
- **Late events.** A purchase reported before its funding is confirmed waits as Pending, then settles at the time it really happened.
- **Missing prices.** TRAZA never invents an exchange rate. A purchase without a USD figure is marked as such, and the credit it may have used is set aside.

When something is unclear, TRAZA attributes less rather than more. The full rules are in [Money Trail and Accounting Rules](docs/MONEY_TRAIL.md).

## Solana transaction verification

Losing a token and gaining USDC in one transaction doesn't prove a sale. A live sale is verified only when TRAZA's own Solana connection shows that:

- the transaction is finalized and succeeded;
- the user's wallet signed it;
- it contains a swap on a supported exchange: Jupiter, Raydium, Orca or Meteora;
- the token left through that swap, USDC came back through it, and the amounts match the wallet's balances.

Anything less gets an explicit outcome such as *ambiguous* or *incomplete*, and never the verified label. The rules were tried on real mainnet transactions. They apply to Live only: demo sales aren't on Solana and aren't checked there.

## Evidence classifications

| Label | Meaning |
| --- | --- |
| **Verified on Solana** | TRAZA checked the on-chain transaction itself |
| **Confirmed by Vibed** | The card provider confirmed the operation, such as a card load |
| **Reported by Vibed** | The provider reported it, such as a purchase |
| **Pending** | Waiting for confirmation |
| **Unable to verify** | Not enough reliable evidence |
| **Sandbox/Test** | A provider's test activity |
| **Sample** | Simulated demo activity |

Today the demo shows **Sample** only. The Solana and Vibed labels are reserved for Live. The database refuses sample evidence on live records, and the reverse.

## Privacy and public receipts

A receipt starts as a private draft, and its owner decides what to show. Withheld details are left out of the public response entirely, not hidden on the page. By default the wallet address, transaction signatures, token amounts, fees and exact times are withheld. A receipt can be taken down at any time.

TRAZA never stores private keys, recovery phrases, full card numbers, security codes or one-time codes.

## Current development status

**Phase 1: demo foundation, complete.**

| Area | Status |
| --- | --- |
| Money Trail ledger, FIFO attribution, refunds and reversals | Working in the demo |
| Balance checks, late events and unpriced purchases | Working in the demo |
| Receipts and privacy controls | Working in the demo |
| Background worker with retries and alerts | Working. Has to be started or scheduled |
| Wallet sign-in | Built and tested. Belongs to Live, which is off by default |
| Solana sale verification and live balance reading | Built and tested. Not used until live trading exists |
| Vibed Cards API, sandbox only | Built from Vibed's public documentation. **Not tried against Vibed yet**, and off until a test key is set |
| Live trading, card issuance, funding and purchases | **Not connected.** Needs a Vibed account, credentials and approval |

Only the demo is enabled by default. The remaining work, including an independent security review, is in [Integration Readiness](docs/INTEGRATION_READINESS.md) and [Security Model](docs/SECURITY.md).

## Run the demo

You need Node.js 22 or newer. You don't need Docker, a PostgreSQL install or a wallet.

```bash
git clone https://github.com/Johnnn3/traza.git
cd traza
npm install
cp .env.example .env
npm run db:start      # leave this running, and use a second terminal for the rest
npm run db:migrate
npm run dev
```

Open http://localhost:3000 and choose **Open with activity** for a week of sample history, or **Start from zero** to walk the whole journey yourself.

The [Installation and Demo Guide](docs/README.md) covers configuration, tests, background checks and a full walkthrough.

## Technology

| Layer | Tools |
| --- | --- |
| App | Next.js, React, TypeScript, Tailwind CSS |
| Data | PostgreSQL, Drizzle ORM |
| Solana | Wallet Standard, server-side JSON-RPC verification |
| Testing | Vitest, Playwright |

## Documentation

- [Installation and Demo Guide](docs/README.md)
- [Architecture](docs/ARCHITECTURE.md)
- [Money Trail and Accounting Rules](docs/MONEY_TRAIL.md)
- [Integration Readiness](docs/INTEGRATION_READINESS.md)
- [Cards API Sandbox](docs/CARDS_SANDBOX_PLAN.md)
- [Security Model](docs/SECURITY.md)

---

Built for the Vibed Hackathon. **Built on Solana. Designed to show what crypto pays for.**
