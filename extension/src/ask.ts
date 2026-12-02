import type { AssistItem, Snapshot } from "./api/types";
import { ApiError } from "./api/client";
import { ASK } from "./messages";
import { windowKey } from "./discovery";

// Mirrors backend live_assist_service.MAX_ASKS and ASK_MAX_CHARS; a backend
// test reads these lines, so a drift fails CI.
export const MAX_ASKS = 20;
export const ASK_MAX_CHARS = 6000;
// Above the server's own call deadline, so its correlated error normally wins.
export const ASK_TIMEOUT_MS = 75_000;
// An unresolved ask is remembered this long across panel closes, no longer.
export const ENVELOPE_TTL_MS = 10 * 60_000;
export const COOLDOWN_RETRY_MS = 2_000;
// After ask_busy, give the other (possibly our own) ask time to land first.
export const BUSY_RECONCILE_MS = 3_000;

export interface AskPayload {
  question: string;
  request_id: string;
  intent: "answer" | "expand";
  parent_item_id: string | null;
  focus: string | null;
}

export interface Envelope {
  user: string;
  meeting: string;
  payload: AskPayload;
  expires: number;
}

/**
 * What a failed ask means for the user's next step:
 * - uncertain: an answer may exist; reconcile by request_id before any retry.
 * - retryable: no answer exists; Retry resends the same id and payload.
 * - closed: asking is over for this meeting or month; no Retry.
 * - rejected: the request itself is wrong; keep the draft for editing.
 */
export type Outcome =
  | { kind: "uncertain"; message: string; wait: number }
  | { kind: "retryable"; message: string; after: number }
  | { kind: "closed"; message: string }
  | { kind: "rejected"; message: string };

const MAY_HAVE_COMPLETED =
  "No answer arrived yet. It may still have been answered, so Felix is checking before offering a retry.";

export function classify(error: unknown): Outcome {
  if (!(error instanceof ApiError))
    // Timeout or network: client abort is not proof the server stopped.
    return { kind: "uncertain", message: MAY_HAVE_COMPLETED, wait: 0 };
  const detail = error.detail;
  if (error.status === 400)
    switch (error.code) {
      case "ask_busy":
        return {
          kind: "uncertain",
          message:
            "Felix is already answering a question for this meeting. Checking whether it was this one…",
          wait: BUSY_RECONCILE_MS,
        };
      case "ask_cooldown":
        return {
          kind: "retryable",
          message: detail ?? "One question at a time.",
          after: COOLDOWN_RETRY_MS,
        };
      case "ask_limit":
      case "ai_budget":
        return { kind: "closed", message: detail ?? "Asking is unavailable." };
      case "invalid_request":
        return {
          kind: "rejected",
          message: detail ?? "Felix can't answer that request.",
        };
      default:
        // ask_failed, or an older server without codes: nothing was saved.
        return {
          kind: "retryable",
          message: detail ?? "Couldn't answer that just now.",
          after: 0,
        };
    }
  // Refused by request validation before any work was done.
  if (error.status === 422)
    return { kind: "rejected", message: "Felix can't answer that request." };
  // Refused by the route's rate limit or auth before any work was done.
  if (error.status === 429)
    return {
      kind: "retryable",
      message: "Too many questions at once. Wait a moment, then retry.",
      after: COOLDOWN_RETRY_MS,
    };
  if (error.status === 401)
    return { kind: "retryable", message: "Sign in again to continue.", after: 0 };
  // 404 (meeting ended or unavailable) and 5xx: an earlier attempt with this
  // id may still have been saved, so reconcile from the snapshot.
  return { kind: "uncertain", message: MAY_HAVE_COMPLETED, wait: 0 };
}

export function newPayload(
  question: string,
  options: { intent?: "answer" | "expand"; parentItemId?: string; focus?: string } = {},
): AskPayload {
  return {
    question: question.trim(),
    request_id: crypto.randomUUID(),
    intent: options.intent ?? "answer",
    parent_item_id: options.parentItemId ?? null,
    focus: options.focus ?? null,
  };
}

// One id per logical ask: any change to what is asked is a different ask.
export function samePayload(a: AskPayload, b: AskPayload) {
  return (
    a.question === b.question &&
    a.intent === b.intent &&
    a.parent_item_id === b.parent_item_id &&
    a.focus === b.focus
  );
}

// Dismissed rows count: an answer the user already dismissed was still given.
export function findAnswer(snapshot: Snapshot, requestId: string) {
  return snapshot.items.find((item) => item.request_id === requestId) ?? null;
}

export function remainingAsks(items: AssistItem[]) {
  return Math.max(0, MAX_ASKS - items.filter((i) => i.source === "ask").length);
}

export async function loadEnvelope(user: string, meeting: string, now = Date.now()) {
  const key = await windowKey(ASK, user);
  const value: Envelope | undefined = (await chrome.storage.session.get(key))[key];
  if (!value) return null;
  // Expired, or left over from another meeting in this window: forget it.
  if (value.user !== user || value.meeting !== meeting || value.expires <= now) {
    await chrome.storage.session.remove(key);
    return null;
  }
  return value;
}

export async function saveEnvelope(
  user: string,
  meeting: string,
  payload: AskPayload,
  now = Date.now(),
) {
  const envelope: Envelope = { user, meeting, payload, expires: now + ENVELOPE_TTL_MS };
  await chrome.storage.session.set({ [await windowKey(ASK, user)]: envelope });
}

export async function clearEnvelope(user: string) {
  await chrome.storage.session.remove(await windowKey(ASK, user));
}

/**
 * Server rows are authoritative by id, dismissed ones included, so a poll
 * overrides a local copy. A local answer only fills the gap before its first
 * snapshot. Then dismissed and optimistically hidden cards are dropped.
 */
export function mergeItems(
  server: AssistItem[],
  local: AssistItem[],
  hidden: Set<string>,
) {
  const merged = new Map<string, AssistItem>();
  for (const item of server) merged.set(item.id, item);
  for (const item of local) if (!merged.has(item.id)) merged.set(item.id, item);
  return [...merged.values()].filter(
    (item) => !item.dismissed && !hidden.has(item.id),
  );
}
