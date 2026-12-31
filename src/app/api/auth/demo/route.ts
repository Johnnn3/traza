import { z } from "zod";
import { getSession, SESSION_TTL_MS, startDemoSession } from "@/server/auth/service";
import { loadSampleHistory } from "@/server/demo/simulate";
import { sessionCookie, setCookie } from "@/server/http/cookies";
import { json, route } from "@/server/http/route";

export const POST = route(
  { auth: false, limit: { name: "auth.demo", max: 60, windowSeconds: 60 }, body: z.strictObject({ withHistory: z.boolean() }) },
  async ({ body, session }) => {
    const { token } = await startDemoSession(session);
    if (body.withHistory) await loadSampleHistory((await getSession(token))!);
    return json({ ok: true }, { headers: { "set-cookie": setCookie(sessionCookie(), token, SESSION_TTL_MS / 1000) } });
  },
);
