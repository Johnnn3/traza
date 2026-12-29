import { z } from "zod";
import { route } from "@/server/http/route";
import { confirmTrade } from "@/server/trading/service";

export const POST = route(
  {
    limit: { name: "trades.confirm", max: 30, windowSeconds: 60 },
    body: z.strictObject({ signedTransaction: z.string().max(4096).optional(), simulate: z.enum(["success", "fail"]).optional() }),
  },
  ({ session, params, body }) => confirmTrade(session, params.id!, body),
);
