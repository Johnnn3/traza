export class ApiError extends Error {
  constructor(readonly code: string, message: string, readonly fields: Record<string, string> = {}) {
    super(message);
  }
}

/** Calls our own API. Errors always carry a message that can be shown as is. */
export async function api<T = unknown>(path: string, body?: unknown, method = "POST"): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError("network", "We couldn't reach TRAZA. Check your connection and try again.");
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- a full load drops cached private pages
    if (res.status === 401 && !path.startsWith("/api/auth/")) window.location.assign("/sign-in?ended=1");
    throw new ApiError(data?.error?.code ?? "internal", data?.error?.message ?? "Something went wrong. Try again.", data?.error?.fields);
  }
  return data as T;
}

export const errorMessage = (e: unknown) => (e instanceof ApiError ? e.message : "Something went wrong. Try again.");
