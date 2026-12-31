import { syncCard } from "@/server/cards/service";
import { route } from "@/server/http/route";
import { scopeOf } from "@/server/money-trail/ledger";

/** Asks the card provider what happened since the last look. */
export const POST = route({ limit: { name: "sync", max: 240, windowSeconds: 60 } }, ({ session }) => syncCard(scopeOf(session)));
