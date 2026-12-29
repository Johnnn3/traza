import { loadSampleHistory } from "@/server/demo/simulate";
import { route } from "@/server/http/route";

export const POST = route({ limit: { name: "demo.reset", max: 10, windowSeconds: 60 } }, ({ session }) => loadSampleHistory(session));
