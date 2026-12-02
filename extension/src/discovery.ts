import type { ActiveMeeting, ActiveMeetings } from "./api/types";
import { apiGet } from "./api/client";
import { SELECTION } from "./messages";
import { uuid } from "./viewer";

export const NOT_ENABLED = "Live Assist isn't enabled for this Felix account.";

export async function listActiveMeetings(user: string, signal: AbortSignal) {
  const body = await apiGet<ActiveMeetings>(
    "/meetings/active-assist",
    user,
    signal,
  );
  if (!Array.isArray(body.meetings) || typeof body.has_more !== "boolean")
    throw Error("Unexpected meeting list.");
  return body;
}

// Attached capture first, then manual sessions, then capture that has dropped;
// the server's newest-first order is kept within each group.
const RANK = (m: ActiveMeeting) =>
  m.capture_attached === true ? 0 : m.capture_attached === null ? 1 : 2;
export function orderMeetings(meetings: ActiveMeeting[]) {
  return [...meetings].sort((a, b) => RANK(a) - RANK(b));
}

// Only an attached capture is described as recording: an open row whose
// capture dropped still has saved context, but nothing new is being heard.
export function connectionLabel(m: ActiveMeeting) {
  if (m.capture_attached === null) return "Manual notes";
  return m.capture_attached
    ? "Recording in Felix"
    : "Capture disconnected · saved context only";
}

export function startedLabel(startedAt: string | null, now = new Date()) {
  if (!startedAt) return "Start time unknown";
  const started = new Date(startedAt);
  const time = started.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
  return started.toDateString() === now.toDateString()
    ? "Started " + time
    : "Started " +
        started.toLocaleDateString([], { day: "numeric", month: "short" }) +
        ", " +
        time;
}

// The joined meeting is remembered per Felix user and Chrome window in trusted
// session storage, so it survives closing the panel but not a browser restart.
async function selectionKey(user: string) {
  const current = await chrome.windows.getCurrent();
  return SELECTION + user + "." + current.id;
}

export async function loadSelection(user: string) {
  const key = await selectionKey(user);
  const value = (await chrome.storage.session.get(key))[key];
  return typeof value === "string" && uuid.test(value) ? value : null;
}

export async function saveSelection(user: string, id: string | null) {
  const key = await selectionKey(user);
  if (id) await chrome.storage.session.set({ [key]: id });
  else await chrome.storage.session.remove(key);
}
