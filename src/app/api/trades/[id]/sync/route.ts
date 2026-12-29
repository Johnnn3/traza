import { route } from "@/server/http/route";
import { scopeOf } from "@/server/money-trail/ledger";
import { syncTrade } from "@/server/trading/service";

export const POST = route({ limit: { name: "sync", max: 240, windowSeconds: 60 } }, async ({ session, params }) => ({ trade: await syncTrade(scopeOf(session), params.id!) }));
