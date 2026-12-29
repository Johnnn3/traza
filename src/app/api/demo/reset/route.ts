import { resetDemo } from "@/server/demo/workspace";
import { route } from "@/server/http/route";

export const POST = route({ limit: { name: "demo.reset", max: 10, windowSeconds: 60 } }, ({ session }) => resetDemo(session));
