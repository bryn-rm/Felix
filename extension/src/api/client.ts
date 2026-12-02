import { BrokerError, request } from "../messages";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    /** The `{code, message}` error envelope, when the server sent one. */
    readonly code?: string,
    readonly detail?: string,
  ) {
    super("Felix API returned " + status);
  }
}

const READ_TIMEOUT_MS = 15_000;

// One request to the configured Felix API as `user`. A 401 asks the worker for
// a refreshed token and resends once: the server rejected it before doing any
// work, so this is safe even for an ask. Nothing else is retried here.
async function apiRequest<T>(
  method: "GET" | "POST",
  path: string,
  user: string,
  signal: AbortSignal,
  { body, timeoutMs = READ_TIMEOUT_MS }: { body?: unknown; timeoutMs?: number } = {},
): Promise<T> {
  let rejected: string | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    const grant = await request({ type: "token", user, rejected });
    signal.throwIfAborted();
    if (!grant || grant.id !== user || !("token" in grant))
      throw new ApiError(401);
    const headers: Record<string, string> = {
      Authorization: "Bearer " + grant.token,
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await fetch(__FELIX__.api + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
    });
    if (response.status === 401) {
      rejected = grant.token;
      continue;
    }
    if (!response.ok) {
      const envelope = await response.json().catch(() => null);
      throw new ApiError(
        response.status,
        typeof envelope?.code === "string" ? envelope.code : undefined,
        typeof envelope?.message === "string" ? envelope.message : undefined,
      );
    }
    return await response.json();
  }
  throw new ApiError(401);
}

export function apiGet<T>(path: string, user: string, signal: AbortSignal) {
  return apiRequest<T>("GET", path, user, signal);
}

export function apiPost<T>(
  path: string,
  body: unknown,
  user: string,
  signal: AbortSignal,
  timeoutMs?: number,
) {
  return apiRequest<T>("POST", path, user, signal, { body, timeoutMs });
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
