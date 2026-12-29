import { route } from "@/server/http/route";
import { cancelTrade } from "@/server/trading/service";

export const POST = route({}, async ({ session, params }) => ({ trade: await cancelTrade(session, params.id!) }));
