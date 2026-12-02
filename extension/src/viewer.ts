import type { Snapshot } from "./api/types";
import { request } from "./messages";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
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

export async function loadMeeting(
  link: string,
  user: string,
  signal: AbortSignal,
) {
  const id = meetingId(link, __FELIX__.web);
  let rejected: string | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    const grant = await request({ type: "token", user, rejected });
    signal.throwIfAborted();
    if (!grant || grant.id !== user || !("token" in grant))
      throw Error("Sign in again to view this meeting.");
    const response = await fetch(
      __FELIX__.api + "/meetings/" + id + "/live-view",
      {
        headers: { Authorization: "Bearer " + grant.token },
        redirect: "error",
        credentials: "omit",
        cache: "no-store",
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      },
    );
    if (response.status === 401) {
      rejected = grant.token;
      continue;
    }
    if (response.status === 404 || response.status === 403)
      throw Error("This meeting is not available for this account.");
    if (!response.ok) throw Error("Could not load this meeting. Try again.");
    const snapshot: Snapshot = await response.json();
    if (snapshot.meeting?.id !== id || !Array.isArray(snapshot.items))
      throw Error("Unexpected meeting response.");
    return snapshot;
  }
  throw Error("Sign in again to view this meeting.");
}
