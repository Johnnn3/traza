import { z } from "zod";
import { parseMicro, unitsToDecimal, USDC_DECIMALS } from "@/lib/money";
import { config } from "../config";
import { AppError, type ErrorCode } from "../errors";
import { readCapped } from "../http/read";

/** From Vibed's API documentation. It isn't a setting, so TRAZA can't be pointed at something that only looks like Vibed. */
const BASE_URL = "https://vibed.cards/api/v1";
const TIMEOUT_MS = 10_000;
const MAX_ANSWER_BYTES = 1024 * 1024;

type Meaning = { code: ErrorCode; message: string; field?: string };
const phone = (message: string): Meaning => ({ code: "validation", message, field: "phone" });
const busy: Meaning = { code: "provider_unavailable", message: "Vibed is busy at the moment. Wait a minute, then try again." };
const refused: Meaning = { code: "provider_unavailable", message: "Vibed doesn't accept this server's sandbox key. Whoever runs this server has to check it." };
const wrongPhone = phone("Enter a mobile number with its country code, such as +14155550123.");

/** Vibed's documented error codes that need words of their own. */
const MEANING: Record<string, Meaning> = {
  PHONE_REQUIRED: wrongPhone,
  BAD_PHONE: wrongPhone,
  CARDHOLDER_REJECTED: phone("The card issuer didn't accept this number. Check it, or use another one."),
  BAD_AMOUNT: { code: "validation", message: "Vibed doesn't accept this amount.", field: "amount" },
  CARD_NOT_READY: { code: "conflict", message: "Vibed says that this card isn't ready yet." },
  CARD_NOT_ACTIVE: { code: "conflict", message: "Vibed says that this card isn't switched on yet." },
  CARD_RETIRED: { code: "conflict", message: "Vibed no longer adds funds to this card." },
  RATE_LIMITED: busy,
  RETRY_SHORTLY: busy,
  UNAVAILABLE: busy,
  PROVIDER_BUSY: busy,
  UNAUTHORIZED: refused,
  ACCOUNT_PAUSED: refused,
};

/**
 * Vibed refused a request, or gave no answer that TRAZA can use. `reason` is
 * Vibed's error code or one of ours. The request, the key and Vibed's own text
 * are left out on purpose, so this can be logged and shown.
 */
export class VibedError extends AppError {
  constructor(readonly reason: string) {
    const { code, message, field } = MEANING[reason] ?? { code: "provider_unavailable", message: "We couldn't get an answer from Vibed that TRAZA can use. Try again in a moment." };
    super(code, message, field ? { [field]: message } : undefined);
    this.name = "VibedError";
  }
}

const errorAnswer = z.object({ error: z.object({ code: z.string().regex(/^[A-Z][A-Z0-9_]{0,59}$/) }) });
const testAnswer = z.object({ livemode: z.literal(false) });

type Request = { method: "GET"; path: string } | { method: "POST"; path: string; body?: object; /** The same key again never charges twice. */ idempotencyKey: string };

/** One request to Vibed's sandbox, answered as plain JSON. For everything but the connection check, use `vibed`. */
export async function vibedJson(request: Request): Promise<{ status: number; body: unknown; at: Date }> {
  const settings = config().vibedSandbox;
  if (!settings) throw new VibedError("NOT_CONFIGURED");
  const post = request.method === "POST" ? request : null;
  let res: Response;
  let raw: Buffer | null;
  try {
    res = await fetch(BASE_URL + request.path, {
      method: request.method,
      headers: {
        authorization: `Bearer ${settings.apiKey}`,
        ...(post ? { "content-type": "application/json", "idempotency-key": post.idempotencyKey } : {}),
      },
      ...(post ? { body: JSON.stringify(post.body ?? {}) } : {}),
      signal: AbortSignal.timeout(TIMEOUT_MS),
      cache: "no-store",
      // The key must never follow a redirect to another address.
      redirect: "error",
    });
    raw = await readCapped(res.body, MAX_ANSWER_BYTES);
  } catch (e) {
    throw new VibedError((e as Error).name === "TimeoutError" ? "TIMEOUT" : "UNREACHABLE");
  }
  let body: unknown;
  try {
    body = JSON.parse(raw!.toString("utf8"));
  } catch {
    throw new VibedError(res.ok ? "UNREADABLE_ANSWER" : `HTTP_${res.status}`);
  }
  if (!res.ok) {
    const error = errorAnswer.safeParse(body);
    throw new VibedError(error.success ? error.data.error.code : `HTTP_${res.status}`);
  }
  // The time on Vibed's own clock, which is also what it dates purchases with.
  const date = Date.parse(res.headers.get("date") ?? "");
  return { status: res.status, body, at: Number.isNaN(date) ? new Date() : new Date(date) };
}

/**
 * Asks Vibed's sandbox and checks the answer. Only the fields in `schema` get
 * through. Anything that doesn't say `"livemode": false`, as every sandbox
 * answer is documented to, is refused.
 */
export async function vibed<S extends z.ZodType>(request: Request, schema: S, { sameInLive = false } = {}): Promise<{ answer: z.output<S>; at: Date }> {
  const { body, at } = await vibedJson(request);
  if (!sameInLive && !testAnswer.safeParse(body).success) throw new VibedError("NOT_A_SANDBOX_ANSWER");
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    // Names of fields only. What was in them stays out of the log.
    const fields = parsed.error.issues.map((i) => i.path.join(".") || "the whole answer").join(", ");
    console.error(`Vibed's answer to ${request.method} /${request.path.split("/")[1]} isn't what its documentation describes: ${fields}`);
    throw new VibedError("UNEXPECTED_ANSWER");
  }
  return { answer: parsed.data, at };
}

/* ---------- values ---------- */

/** One of Vibed's ids. */
export const vibedRef = z.string().min(1).max(200);
export const vibedTime = z.iso.datetime({ offset: true });

/** A dollar amount from JSON, in millionths. It is read through its decimal text, so nothing is rounded. */
export const dollars = z.number().transform((value, ctx) => {
  const text = String(value);
  const micro = parseMicro(text.replace("-", ""));
  if (micro === null) {
    ctx.addIssue({ code: "custom", message: "isn't an amount with up to six decimals" });
    return z.NEVER;
  }
  return text.startsWith("-") ? -micro : micro;
});

/** The JSON number that reads back as exactly this amount. */
export function toDollars(micro: bigint): number {
  const text = unitsToDecimal(micro, USDC_DECIMALS);
  const value = Number(text);
  if (String(value) !== text) throw new RangeError("This amount can't be sent as a JSON number");
  return value;
}
