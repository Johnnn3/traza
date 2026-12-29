import { route } from "@/server/http/route";
import { scopeOf } from "@/server/money-trail/ledger";
import { syncOperations } from "@/server/operations";

export const POST = route({ limit: { name: "sync", max: 240, windowSeconds: 60 } }, async ({ session }) => ({ pending: await syncOperations(scopeOf(session)) }));
