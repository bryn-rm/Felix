import type { Snapshot } from "./api/types";
import { ApiError } from "./api/client";

// Decision 7: proactive cards land at most every 20 s and ask answers arrive
// in the ask response, so 5 s keeps the shared 60/min live-view budget free.
export const POLL_MS = 5_000;
// Triggers (reopen, focus, a mutation) never poll more often than this.
export const MIN_GAP_MS = 2_000;
// The server's 429 carries no Retry-After, so back off on a fixed schedule.
export const BACKOFF_429_MS = [15_000, 30_000, 60_000];
const MAX_BACKOFF_MS = 60_000;

export function backoff(error: unknown, failures: number) {
  if (error instanceof ApiError && error.status === 429)
    return BACKOFF_429_MS[Math.min(failures, BACKOFF_429_MS.length) - 1];
  return Math.min(POLL_MS * 2 ** (failures - 1), MAX_BACKOFF_MS);
}

export interface PollerOptions {
  load: (signal: AbortSignal) => Promise<Snapshot>;
  onSnapshot: (snapshot: Snapshot) => void;
  /** A transient failure: keep what is shown, mark it stale, keep trying. */
  onFailure: (error: unknown) => void;
  /** 401/403/404: the meeting can't be read as this user. Polling has stopped. */
  onAccessLost: (error: ApiError) => void;
  isVisible: () => boolean;
  now?: () => number;
  random?: () => number;
}

/**
 * Polls one meeting's live-view while it is visible and still recording.
 *
 * One read in flight at a time. A trigger during a read is coalesced into one
 * follow-up once it finishes. Polling pauses while hidden (a hidden tick does
 * not re-arm) and stops for good on a non-recording status, lost access, or
 * stop(). Every delay, including backoff, is jittered ±10% so several panels
 * do not poll in lockstep.
 */
export function createPoller(options: PollerOptions) {
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: AbortController | null = null;
  let again = false;
  let stopped = false;
  let failures = 0;
  // Earliest time a trigger may poll: the min gap, or the end of a backoff.
  let earliest = 0;

  function arm(delay: number) {
    clearTimeout(timer);
    timer = setTimeout(run, delay);
  }
  function jitter(delay: number) {
    return Math.round(delay * (0.9 + random() * 0.2));
  }
  function stop() {
    stopped = true;
    clearTimeout(timer);
    inFlight?.abort();
  }

  async function run() {
    timer = undefined;
    if (stopped || inFlight || !options.isVisible()) return;
    const current = new AbortController();
    inFlight = current;
    earliest = now() + MIN_GAP_MS;
    let delay = POLL_MS;
    try {
      const snapshot = await options.load(current.signal);
      if (current.signal.aborted) return;
      failures = 0;
      options.onSnapshot(snapshot);
      if (snapshot.meeting.status !== "recording") return stop();
    } catch (error) {
      if (current.signal.aborted) return;
      if (error instanceof ApiError && [401, 403, 404].includes(error.status)) {
        stop();
        return options.onAccessLost(error);
      }
      failures++;
      delay = backoff(error, failures);
      earliest = now() + delay;
      options.onFailure(error);
    } finally {
      if (inFlight === current) inFlight = null;
    }
    if (again && !failures) {
      again = false;
      arm(Math.max(0, earliest - now()));
    } else {
      again = false;
      arm(jitter(delay));
    }
  }

  return {
    /** Poll as soon as allowed: on open, reopen, focus, or after a mutation. */
    trigger() {
      if (stopped || !options.isVisible()) return;
      if (inFlight) {
        again = true;
        return;
      }
      arm(Math.max(0, earliest - now()));
    },
    stop,
  };
}

export type Tone = "live" | "warn" | "calm" | "ended";

/**
 * What the panel can honestly say about a meeting. A failed poll does not
 * prove capture stopped, and a heartbeat does not prove speech is being
 * transcribed, so neither is claimed.
 */
export function meetingState(snapshot: Snapshot): {
  label: string;
  detail: string;
  tone: Tone;
} {
  const { status, source } = snapshot.meeting;
  if (status === "processing")
    return {
      label: "Meeting ended · summary in progress",
      detail: "No new cards will appear. Felix is writing the summary.",
      tone: "ended",
    };
  if (status === "done")
    return {
      label: "Meeting ended",
      detail: "No new cards will appear. The summary is in Felix.",
      tone: "ended",
    };
  if (status === "error")
    return {
      label: "Meeting ended · summary failed",
      detail: "No new cards will appear. You can retry the summary in Felix.",
      tone: "warn",
    };
  if (source === "manual_notes" || snapshot.capture_attached === null)
    return {
      label: "Live · manual notes · not recording",
      detail: "Cards come from your notes and saved context.",
      tone: "calm",
    };
  if (snapshot.capture_attached === false)
    return {
      label: "Recording device disconnected",
      detail:
        "No new cards until the Felix capture tab reconnects. Saved cards stay here.",
      tone: "warn",
    };
  return {
    label: "Live · recording in your Felix tab",
    detail: "New cards appear here as Felix finds them.",
    tone: "live",
  };
}
