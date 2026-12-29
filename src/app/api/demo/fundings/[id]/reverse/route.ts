import { z } from "zod";
import { simulateFundingReversal } from "@/server/demo/simulate";
import { route, unitString } from "@/server/http/route";

export const POST = route(
  { limit: { name: "demo", max: 60, windowSeconds: 60 }, body: z.strictObject({ amountMicro: unitString }) },
  ({ session, params, body }) => simulateFundingReversal(session, { fundingId: params.id!, amountMicro: body.amountMicro }),
);
