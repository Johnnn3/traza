import { route } from "@/server/http/route";
import { tradingProvider } from "@/server/providers";

export const GET = route({ limit: { name: "tokens", max: 120, windowSeconds: 60 } }, async ({ req, session }) => ({
  tokens: await tradingProvider(session.environment).searchTokens((new URL(req.url).searchParams.get("q") ?? "").slice(0, 64)),
}));
