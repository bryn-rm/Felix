import type { Snapshot } from "./api/types";
import { ApiError, apiGet, describe } from "./api/client";

export const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function meetingId(link: string, origin: string) {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    throw Error("Paste a Felix meeting viewer link.");
  }
  const [, meetings, live, id, viewer] = url.pathname.split("/");
  if (
    url.origin !== origin ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    meetings !== "meetings" ||
    live !== "live" ||
    !uuid.test(id || "") ||
    viewer !== "viewer" ||
    url.pathname !== "/meetings/live/" + id + "/viewer"
  )
    throw Error("Paste a Felix meeting viewer link.");
  return id.toLowerCase();
}

export const MEETING_UNAVAILABLE =
  "This meeting is not available for this account.";

// Rejects with an ApiError (status kept, so a 404 can clear the selection) or
// a user-facing Error.
export async function loadMeeting(
  id: string,
  user: string,
  signal: AbortSignal,
) {
  let snapshot: Snapshot;
  try {
    snapshot = await apiGet<Snapshot>(
      "/meetings/" + id + "/live-view",
      user,
      signal,
    );
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw Error(describe(error, MEETING_UNAVAILABLE));
  }
  if (snapshot.meeting?.id !== id || !Array.isArray(snapshot.items))
    throw Error("Unexpected meeting response.");
  return snapshot;
}
