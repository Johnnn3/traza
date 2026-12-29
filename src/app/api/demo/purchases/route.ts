import { z } from "zod";
import { simulatePurchase } from "@/server/demo/simulate";
import { route, unitString } from "@/server/http/route";

export const POST = route(
  { limit: { name: "demo", max: 60, windowSeconds: 60 }, body: z.strictObject({ merchantId: z.string().max(40), amountMinor: unitString }) },
  ({ session, body }) => simulatePurchase(session, body),
);
