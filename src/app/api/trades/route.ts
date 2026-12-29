import { z } from "zod";
import { route, unitString } from "@/server/http/route";
import { quoteTrade } from "@/server/trading/service";

export const POST = route(
  {
    limit: { name: "trades.quote", max: 60, windowSeconds: 60 },
    body: z.strictObject({ side: z.enum(["sell", "buy"]), mint: z.string().min(1).max(64), tokenAmount: unitString }),
  },
  async ({ session, body }) => ({ trade: await quoteTrade(session, body) }),
);
