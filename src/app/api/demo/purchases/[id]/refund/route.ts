import { z } from "zod";
import { simulateRefund } from "@/server/demo/simulate";
import { route, unitString } from "@/server/http/route";

export const POST = route(
  { limit: { name: "demo", max: 60, windowSeconds: 60 }, body: z.strictObject({ amountMinor: unitString }) },
  ({ session, params, body }) => simulateRefund(session, { purchaseId: params.id!, amountMinor: body.amountMinor }),
);
