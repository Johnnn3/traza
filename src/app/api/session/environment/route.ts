import { z } from "zod";
import { ENVIRONMENTS } from "@/lib/evidence";
import { switchEnvironment } from "@/server/auth/service";
import { route } from "@/server/http/route";

export const POST = route(
  { limit: { name: "environment", max: 20, windowSeconds: 60 }, body: z.strictObject({ environment: z.enum(ENVIRONMENTS) }) },
  ({ session, body }) => switchEnvironment(session, body.environment),
);
