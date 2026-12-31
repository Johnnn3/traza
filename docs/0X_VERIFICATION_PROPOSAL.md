# Proposal: recognising 0x in the sale check

For review. **Nothing here is built, and 0x is still not a supported venue.** Evidence was read from Solana mainnet on 31 December 2026.

## Summary

- We looked at 160 real 0x transactions. In 44 the signer ended with more USDC. **24 were real sales and 20 weren't sales at all**, mostly bots trading USDC → token → USDC.
- With 0x recognised, and no other change, TRAZA's rules accept all 24 sales and refuse all 20 others.
- Today they accept 1 of the 24, and **wrongly accept 3 of the 20**. That is a weakness in the current rules, whatever we decide about 0x. See [A gap to close first](#a-gap-to-close-first).
- We recommend closing that gap, then adding 0x under the limits below, once 0x or Vibed confirms the instruction format.

This corrects an earlier figure. We had said that 11 of 18 real 0x sales would verify. Seven of those 18 weren't sales, so the right figure for that sample is 11 of 11.

## Program addresses

| Address | What it is | Source |
| --- | --- | --- |
| `Sett1erwx2eqT5A8uvu8GBxDFT2W5TNnhirL7hLmb8m` | 0x Settler, the program to recognise | [0x's own example code](https://github.com/0xProject/0x-examples/tree/main/solana) |
| `9euj8wLfhHwoF1DUhFRgoc1D7ugYueSVcCMT6bPymsdd` | Its program data | Solana |
| `ppPD9K2cD4et1qrpSBm3cHzemc1TzmykwE8hUsFgivq` | Can replace the program's code. A program-controlled address, not an ordinary key | Solana |

**0x can change this program at any time**, and last did about two weeks before our check. We found no published source code, interface description or audit for the Solana program. 0x's documentation says its Settler contracts can move to a new address, though that passage isn't specific to Solana.

We assume Vibed's Terminal uses this program, because its website names 0x. Its API documentation doesn't say so.

## Instruction patterns

0x doesn't publish the format. This is what the transactions show.

| First byte | Seen | Contents |
| --- | --- | --- |
| `01` | 140 times, including all 24 sales | Unreadable after the first byte. **The minimum the user accepts can't be read from it** |
| `00` | 38 times, never in a sale | Readable: amount in at byte 13 and minimum out at byte 21 |

All 24 sales had one 0x instruction, called directly by the transaction and not through another program. Inside it:

1. For native SOL, 0x wraps the user's SOL into the user's own account.
2. 0x calls one or more exchanges, 17 different ones in our sample.
3. The exchange takes the token, on the user's authority, and pays USDC into the user's account.
4. In 11 of 24, 0x then moves a fee from the user's account to someone else.

USDC never arrived from a direct 0x transfer. It always came from an exchange that 0x had called.

0x can also log a summary of the swap. TRAZA shouldn't rely on it: 0x says that nodes may cut it off and that it is written before the minimum is checked.

## Balance changes

| | Rule | Result in 24 sales |
| --- | --- | --- |
| Token | Leaves the user's account inside the 0x instruction, on the user's authority, and is no more than ordered | 24 |
| USDC | What exchanges paid in, less fees taken from the user's accounts | Equals the user's real balance change to the last unit in 24 |
| Other tokens | None spent. Tokens passed through on the way are allowed | 24 |

## What could be verified

| Sale | Recommendation | Evidence |
| --- | --- | --- |
| One token for USDC | Accept | 14 of 14 |
| Native SOL for USDC | Accept, after closing the gap below | 10 of 10 |
| Token-2022 tokens | **Not yet** | None in the sample |
| Any purchase, or a swap that doesn't end in USDC | No | Outside the rules |
| Two 0x instructions, or 0x called by another program | No | Never seen in a sale |
| Instructions that start with `00` | No | Never seen in a sale |

## A gap to close first

For a sale of SOL, today's rules don't check that the user ended up with less SOL. Three bots bought SOL through 0x, which TRAZA ignores, and sold it at once through Raydium, which it recognises. TRAZA would call each one a sale of SOL.

| Transaction | SOL "sold" | SOL really given up | USDC counted |
| --- | --- | --- | --- |
| `67BRf7vj…` | 0.370818922 | 0.000010322 | 0.000886 |
| `4ywetSgM…` | 0.174927478 | 0.000008633 | 0.001685 |
| `4Cdi9nsK…` | 0.568676586 | 0.000003541 | 0.001605 |

The USDC was right, so no money would be invented. The claim that it came from selling SOL is false.

**Can it happen today? Not in practice.** Live trading is off, only transactions TRAZA prepared are checked, and the order's minimum USDC would have to be met before signing.

**Proposed fix:** the wallet's SOL and wrapped SOL together must fall by at least the amount sold. In a trial outside the project, this refused all three and accepted all 10 real SOL sales. It makes the rule stricter and changes no stored record. It does touch protected verification logic, so it needs your approval.

## Proposed change

1. Close the gap above.
2. Add 0x to `src/server/solana/programs.ts`, for first byte `01` only.
3. For 0x alone, also require exactly one 0x instruction, called directly by the transaction, and USDC that comes from an exchange 0x called.
4. Alert operators when the program's code changes, so that the samples can be checked again.

Rules for other venues, the FIFO engine and stored records stay as they are.

## Signing stays strict

Recognising 0x wouldn't make every 0x transaction acceptable for signing. Outside the swap itself, the 24 sales also contained:

| Extra | Transactions | TRAZA's signing check today |
| --- | --- | --- |
| A SOL transfer, often a tip or an app's fee | 18 | Refused, unless it wraps the user's own SOL |
| Lighthouse checks, which wallets such as Phantom add | 3 | Refused |
| A memo | 1 | Refused |

**We propose no exceptions.** Whether Vibed's transactions contain any of these can only be known from Vibed or from a real one.

Because the minimum in `01` instructions can't be read, TRAZA can't confirm which minimum 0x will enforce after signing. It can only check the simulated result and, afterwards, the finalized one.

## Tests

**Already tried**, outside the project, on altered copies of all 24 sales:

| Altered so that | Result |
| --- | --- |
| Nothing was changed | 24 accepted |
| It failed on Solana | 24 refused |
| The wallet didn't sign | 24 refused |
| The swap is missing but the balances look right | 24 refused |
| The list of inner calls is missing | 24 refused |
| More was sold than ordered | 24 refused |
| The USDC balance is off by one unit | 24 refused |
| It is older than the order | 24 refused |
| The token moved on someone else's authority | 23 refused. The change couldn't be made to one |
| The order was for BONK | 23 refused. The other really was a BONK sale |
| Another program poses as 0x | 23 refused. The other also swaps through exchanges TRAZA already recognises |

**To add with the change:**

- Accept: token and SOL sales, versions 0 and 1, one and several exchanges, with and without a fee, and a route through another token. Use real transactions.
- Refuse: the three bots above, a `00` instruction, two 0x instructions, 0x called by another program, USDC sent by a plain transfer inside 0x, a Token-2022 token, an unknown first byte, and 0x's address with no swap inside.
- Keep: every existing test for other venues, unchanged.

## Limits of this evidence

- 24 sales is a small sample, from about a day and a half, and none is known to come from Vibed.
- Someone could trade with an exchange pool they control. That is also true of the venues TRAZA accepts today. The transaction would be a real swap at a poor or odd price.

## Decisions needed

1. Close the SOL gap now, separately from 0x?
2. Add 0x under the limits above?
3. Do you accept that 0x hasn't published its instruction format? TRAZA's own rule is to add a venue only from its published program address and instruction names. We suggest asking Vibed or 0x to confirm the format first.
