import { z } from "zod";
import { startFunding } from "@/server/cards/service";
import { route, unitString } from "@/server/http/route";

export const POST = route(
  {
    limit: { name: "fundings.start", max: 30, windowSeconds: 60 },
    body: z.strictObject({
      amountMicro: unitString,
      expectedFeeMicro: z.string().regex(/^\d{1,18}$/).transform(BigInt),
      expectedAttributedMicro: z.string().regex(/^\d{1,18}$/).transform(BigInt).optional(),
      idempotencyKey: z.uuid(),
      simulate: z.enum(["success", "fail", "uncertain"]).optional(),
    }),
  },
  async ({ session, body }) => ({ funding: await startFunding(session, body) }),
);
