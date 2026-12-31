import type { Summary } from "@/server/money-trail/queries";
import type { Tone } from "./flow";

/** The way to a first receipt, in the order the money moves. */
export const STEPS: readonly { title: string; detail: string; tone: Tone | "receipt"; href: string; action: string }[] = [
  { title: "Sell a token", detail: "Sell some of a token for USDC. What you receive is your sale proceeds.", tone: "sale", href: "/trade", action: "Go to Trade" },
  { title: "Add funds to your card", detail: "Move those proceeds from your wallet to your virtual card.", tone: "funding", href: "/card/fund", action: "Add funds" },
  { title: "Make a purchase", detail: "Pay with the card. TRAZA links the purchase to your sale.", tone: "purchase", href: "/card", action: "Go to My Card" },
  { title: "Create a receipt", detail: "Choose what it shows, then share it or keep it private.", tone: "receipt", href: "/trail", action: "Choose a purchase" },
];
export type StepNumber = 1 | 2 | 3 | 4;

/**
 * The step someone is on, or null once they have a receipt. It follows the
 * money and not past actions: proceeds that left the wallet can't fund a card,
 * so the next step is another sale.
 */
export function currentStep({ sales, receipts }: Pick<Summary, "sales" | "receipts">): StepNumber | null {
  if (receipts.count > 0) return null;
  if (sales.consumed > 0n) return 4;
  if (sales.allocated + sales.setAside > 0n) return 3;
  return sales.unused + sales.reserved > 0n ? 2 : 1;
}
