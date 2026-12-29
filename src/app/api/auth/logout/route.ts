import { endSession } from "@/server/auth/service";
import { clearCookie, sessionCookie } from "@/server/http/cookies";
import { json, route } from "@/server/http/route";

export const POST = route({ auth: false }, async ({ session }) => {
  if (session) await endSession(session);
  return json({ ok: true }, { headers: { "set-cookie": clearCookie(sessionCookie()) } });
});
