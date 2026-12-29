import { randomUUID } from "node:crypto";
import { z } from "zod";
import { getSession, type Session } from "../auth/service";
import { config } from "../config";
import { AppError } from "../errors";
import { clientKey, enforceLimit, type Limit } from "./rate-limit";
import { readCookie, sessionCookie } from "./cookies";

type Args<B, A extends boolean> = {
  req: Request;
  body: B;
  params: Record<string, string>;
  session: A extends true ? Session : Session | null;
};
type Options<S extends z.ZodType, A extends boolean> = {
  auth?: A;
  body?: S;
  limit?: Omit<Limit, "name"> & { name: string };
};

const MAX_BODY = 16 * 1024;

export const json = (data: unknown, init: ResponseInit = {}) => {
  const headers = new Headers(init.headers);
  headers.set("content-type", "application/json; charset=utf-8");
  if (!headers.has("cache-control")) headers.set("cache-control", "private, no-store");
  // Money leaves the server as decimal strings, never as JavaScript numbers.
  return new Response(JSON.stringify(data, (_, v) => (typeof v === "bigint" ? v.toString() : v)), { ...init, headers });
};

/** SameSite=Lax cookies plus an exact Origin match. Browsers send Origin on every non-GET request. */
function assertSameOrigin(req: Request) {
  if (req.headers.get("origin") !== config().origin) throw new AppError("forbidden", "This request came from an unexpected origin.");
}

/** Authentication, CSRF, rate limiting, validation and error shaping for every API route. */
export function route<S extends z.ZodType = z.ZodUndefined, A extends boolean = true>(
  options: Options<S, A>,
  handler: (args: Args<z.output<S>, A>) => Promise<Response | object | void>,
) {
  return async (req: Request, ctx: { params: Promise<Record<string, string> | undefined> }): Promise<Response> => {
    try {
      const mutation = req.method !== "GET" && req.method !== "HEAD";
      if (mutation) assertSameOrigin(req);
      const session = await getSession(readCookie(req, sessionCookie()));
      if (options.auth !== false && !session) throw new AppError("unauthenticated", "Your session ended. Sign in again to continue.");
      if (options.limit) await enforceLimit(options.limit, session?.id ?? clientKey(req));

      const params = (await ctx.params) ?? {}; // undefined on routes with no dynamic segment
      for (const [key, value] of Object.entries(params)) {
        if (key === "id" && !z.uuid().safeParse(value).success) throw new AppError("not_found", "We couldn't find that.");
      }
      let body: unknown;
      if (options.body) {
        if (!req.headers.get("content-type")?.startsWith("application/json")) throw new AppError("bad_request", "Send this request as JSON.");
        const text = await req.text();
        if (text.length > MAX_BODY) throw new AppError("bad_request", "This request is too large.");
        try {
          body = JSON.parse(text);
        } catch {
          throw new AppError("bad_request", "This request isn't valid JSON.");
        }
        const parsed = options.body.safeParse(body);
        if (!parsed.success) {
          const fields: Record<string, string> = {};
          for (const issue of parsed.error.issues) fields[issue.path.join(".") || "form"] ??= issue.message;
          throw new AppError("validation", Object.values(fields)[0] ?? "Check the form and try again.", fields);
        }
        body = parsed.data;
      }
      const result = await handler({ req, params, body, session } as Args<z.output<S>, A>);
      return result instanceof Response ? result : json(result ?? { ok: true });
    } catch (error) {
      return errorResponse(error);
    }
  };
}

export function errorResponse(error: unknown) {
  if (error instanceof AppError) {
    return json({ error: { code: error.code, message: error.message, fields: error.fields } }, { status: error.status });
  }
  // Log the type, a reference and where it happened. Messages are left out because they can hold query parameters.
  const frames = ((error as Error)?.stack ?? "").split("\n").filter((l) => /^\s+at /.test(l)).slice(0, 6).join("\n");
  const reference = randomUUID().slice(0, 8);
  const cause = (error as { cause?: { code?: string } })?.cause?.code;
  console.error(`Unhandled error ${reference}: ${(error as Error)?.name ?? "unknown"}${cause ? ` (${cause})` : ""}\n${frames}`);
  if (process.env.NODE_ENV === "development") console.error(error);
  return json({ error: { code: "internal", message: `Something went wrong on our side. Try again. Reference: ${reference}` } }, { status: 500 });
}

/** A decimal string that parses to a positive integer amount. */
export const unitString = z.string().regex(/^\d{1,39}$/, "Enter a valid amount.").transform((v) => BigInt(v)).refine((v) => v > 0n, "Enter an amount greater than zero.");
