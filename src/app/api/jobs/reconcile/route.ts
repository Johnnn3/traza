import { createHash, timingSafeEqual } from "node:crypto";
import { config } from "@/server/config";
import { AppError } from "@/server/errors";
import { errorResponse, json } from "@/server/http/route";
import { getJobHealth, runBackgroundChecks } from "@/server/jobs/background";

export const maxDuration = 60;

/** Schedulers and uptime monitors have no session or Origin header, so this doesn't go through `route()`. */
function authorize(req: Request) {
  const { jobSecret } = config();
  if (!jobSecret) throw new AppError("not_found", "We couldn't find that.");
  const digest = (value: string) => createHash("sha256").update(value).digest();
  if (!timingSafeEqual(digest(req.headers.get("authorization") ?? ""), digest(`Bearer ${jobSecret}`))) {
    throw new AppError("unauthenticated", "This request needs the job secret.");
  }
}

const handle = (run: () => Promise<Response>) => async (req: Request) => {
  try {
    authorize(req);
    return await run();
  } catch (error) {
    return errorResponse(error);
  }
};

/** One round of background checks, for a scheduler to call every minute or so instead of running the worker. */
export const POST = handle(async () => json(await runBackgroundChecks()));

/** 200 while background checks are running, 503 when they have stopped or keep failing. */
export const GET = handle(async () => {
  const health = await getJobHealth();
  return json(health, { status: health.healthy ? 200 : 503 });
});
