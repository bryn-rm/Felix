import { BrokerError, request } from "../messages";

export class ApiError extends Error {
  constructor(readonly status: number) {
    super("Felix API returned " + status);
  }
}

// GET from the configured Felix API as `user`. One 401 asks the worker for a
// refreshed token and retries once; nothing else is retried here.
export async function apiGet<T>(
  path: string,
  user: string,
  signal: AbortSignal,
): Promise<T> {
  let rejected: string | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    const grant = await request({ type: "token", user, rejected });
    signal.throwIfAborted();
    if (!grant || grant.id !== user || !("token" in grant))
      throw new ApiError(401);
    const response = await fetch(__FELIX__.api + path, {
      headers: { Authorization: "Bearer " + grant.token },
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    });
    if (response.status === 401) {
      rejected = grant.token;
      continue;
    }
    if (!response.ok) throw new ApiError(response.status);
    return await response.json();
  }
  throw new ApiError(401);
}

// User-facing text for a failed read; `notFound` names what a 403/404 means.
export function describe(error: unknown, notFound: string) {
  if (error instanceof BrokerError) return error.message;
  if (!(error instanceof ApiError)) return "Could not reach Felix. Try again.";
  if (error.status === 401) return "Sign in again to continue.";
  if (error.status === 403 || error.status === 404) return notFound;
  if (error.status === 429) return "Felix is busy. Wait a moment and try again.";
  return "Felix could not complete that request. Try again.";
}
