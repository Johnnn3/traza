import { syncFunding } from "@/server/cards/service";
import { route } from "@/server/http/route";
import { scopeOf } from "@/server/money-trail/ledger";

export const POST = route({ limit: { name: "sync", max: 240, windowSeconds: 60 } }, async ({ session, params }) => ({ funding: await syncFunding(scopeOf(session), params.id!) }));
