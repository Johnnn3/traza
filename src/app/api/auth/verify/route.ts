import { z } from "zod";
import { SESSION_TTL_MS, verifySignIn } from "@/server/auth/service";
import { challengeCookie, clearCookie, readCookie, sessionCookie, setCookie } from "@/server/http/cookies";
import { json, route } from "@/server/http/route";

export const POST = route(
  {
    auth: false,
    limit: { name: "auth.verify", max: 60, windowSeconds: 60 },
    body: z.strictObject({ nonce: z.string().max(64), address: z.string().max(64), signature: z.string().max(120) }),
  },
  async ({ req, body, session }) => {
    const { token } = await verifySignIn({ ...body, browserToken: readCookie(req, challengeCookie()), replaces: session });
    const headers = new Headers();
    headers.append("set-cookie", setCookie(sessionCookie(), token, SESSION_TTL_MS / 1000));
    headers.append("set-cookie", clearCookie(challengeCookie()));
    return json({ ok: true }, { headers });
  },
);
