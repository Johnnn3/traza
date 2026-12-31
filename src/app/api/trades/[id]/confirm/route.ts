import { z } from "zod";
import { route } from "@/server/http/route";
import { MAX_TRANSACTION_TEXT } from "@/server/solana/wire";
import { confirmTrade } from "@/server/trading/service";

export const POST = route(
  {
    limit: { name: "trades.confirm", max: 30, windowSeconds: 60 },
    body: z.strictObject({ signedTransaction: z.string().max(MAX_TRANSACTION_TEXT).optional(), simulate: z.enum(["success", "fail"]).optional() }),
  },
  ({ session, params, body }) => confirmTrade(session, params.id!, body),
);
