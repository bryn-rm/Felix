import { useCallback, useEffect, useRef, useState } from "react";
import type { Snapshot } from "./api/types";
import { ApiError, describe } from "./api/client";
import { AssistCard } from "./cards";
import { createPoller, meetingState } from "./live";
import { MEETING_UNAVAILABLE, loadMeeting } from "./viewer";

/** How close to the bottom still counts as "following along", in px. */
const FOLLOW_THRESHOLD_PX = 120;

function useLiveMeeting(id: string, user: string, onGone: (reason: string) => void) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [failure, setFailure] = useState("");
  // False once polling has stopped for good (access lost), so the panel does
  // not promise a retry that will never happen.
  const [retrying, setRetrying] = useState(true);
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const gone = useRef(onGone);
  gone.current = onGone;
  useEffect(() => {
    const poller = createPoller({
      load: (signal) => loadMeeting(id, user, signal),
      onSnapshot(next) {
        setSnapshot(next);
        setFailure("");
        setUpdatedAt(new Date());
      },
      // Transient: keep the saved cards, say they may be out of date.
      onFailure(error) {
        setFailure(
          error instanceof ApiError || !(error instanceof Error)
            ? describe(error, MEETING_UNAVAILABLE)
            : error.message,
        );
      },
      // Access denied clears protected content; a 403/404 also forgets the
      // selection and returns to the picker.
      onAccessLost(error) {
        if (error.status === 401) {
          setSnapshot(null);
          setRetrying(false);
          setFailure(describe(error, MEETING_UNAVAILABLE));
        } else gone.current(MEETING_UNAVAILABLE);
      },
      isVisible: () => !document.hidden,
    });
    // Reopen, minimise/restore and focus all ask for a read; the poller
    // coalesces them and enforces its minimum gap and any backoff.
    const wake = () => poller.trigger();
    poller.trigger();
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("focus", wake);
    window.addEventListener("pagehide", poller.stop);
    return () => {
      poller.stop();
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("focus", wake);
      window.removeEventListener("pagehide", poller.stop);
    };
  }, [id, user]);
  return { snapshot, failure, retrying, updatedAt };
}

// Keeps the reader where they are. A card arriving by itself scrolls into view
// only when the reader is already at the newest edge; otherwise it raises a
// New cards control instead of yanking the card they are reading away.
function useFollow(newestId: string | null) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const newestRef = useRef<HTMLDivElement | null>(null);
  const following = useRef(true);
  const programmatic = useRef<number | null>(null);
  const lastSeen = useRef<string | null>(null);
  const [unseen, setUnseen] = useState(false);

  const scrollToNewest = useCallback(() => {
    const list = listRef.current;
    const newest = newestRef.current;
    if (!list || !newest) return;
    // The top of the newest card, not the end of the list: a long answer
    // should be read from its start.
    const top = Math.max(0, newest.offsetTop);
    programmatic.current = top;
    list.scrollTop = top;
  }, []);

  const onScroll = useCallback(() => {
    const list = listRef.current;
    if (!list) return;
    const target = programmatic.current;
    if (target !== null) {
      programmatic.current = null;
      // Ignore only the event our own scroll produced.
      if (Math.abs(list.scrollTop - target) < 1) return;
    }
    following.current =
      list.scrollHeight - list.scrollTop - list.clientHeight <
      FOLLOW_THRESHOLD_PX;
    if (following.current) setUnseen(false);
  }, []);

  useEffect(() => {
    if (!newestId || lastSeen.current === newestId) return;
    lastSeen.current = newestId;
    if (following.current) scrollToNewest();
    else setUnseen(true);
  }, [newestId, scrollToNewest]);

  const jump = useCallback(() => {
    following.current = true;
    setUnseen(false);
    scrollToNewest();
  }, [scrollToNewest]);

  return { listRef, newestRef, onScroll, unseen, jump };
}

// Mounted per account and meeting (keyed by both), so nothing from a previous
// selection can render here; unmounting stops its polling and aborts its read.
export function MeetingView({
  user,
  id,
  onLeave,
  onGone,
}: {
  user: string;
  id: string;
  onLeave: () => void;
  onGone: (reason: string) => void;
}) {
  const { snapshot, failure, retrying, updatedAt } = useLiveMeeting(
    id,
    user,
    onGone,
  );
  const items = snapshot?.items.filter((item) => !item.dismissed) ?? [];
  const newestId = items.length ? items[items.length - 1].id : null;
  const { listRef, newestRef, onScroll, unseen, jump } = useFollow(newestId);
  const state = snapshot && meetingState(snapshot);
  const live = snapshot?.meeting.status === "recording";

  return (
    <section className="meeting">
      <div className="bar">
        <button onClick={onLeave}>All meetings</button>
      </div>
      {!snapshot ? (
        <p role={failure ? "alert" : "status"}>
          {failure
            ? failure + (retrying ? " Retrying automatically." : "")
            : "Loading meeting…"}
        </p>
      ) : (
        <>
          <div className="meeting-head">
            <h2>{snapshot.meeting.title || "Untitled meeting"}</h2>
            <p className={"state state-" + state!.tone}>{state!.label}</p>
            <p className="meta">{state!.detail}</p>
            {!live && (
              // Opens a tab at the configured Felix origin; the panel itself
              // never navigates away.
              <button
                className="link"
                onClick={() =>
                  void chrome.tabs.create({
                    url: __FELIX__.web + "/meetings/" + id,
                  })
                }
              >
                Open the meeting in Felix
              </button>
            )}
          </div>
          {failure && (
            <p role="alert" className="stale">
              {failure} Showing cards from{" "}
              {updatedAt?.toLocaleTimeString([], {
                hour: "2-digit",
                minute: "2-digit",
              })}
              {live ? "; retrying automatically." : "."}
            </p>
          )}
          <div className="stream" ref={listRef} onScroll={onScroll}>
            {items.map((item) => (
              <div key={item.id} ref={item.id === newestId ? newestRef : undefined}>
                <AssistCard item={item} />
              </div>
            ))}
            {!items.length && (
              <p className="meta empty">
                {snapshot.items.length
                  ? "All saved cards have been dismissed."
                  : live
                    ? "No cards yet. They appear here as Felix finds them."
                    : "No assist cards were kept for this meeting."}
              </p>
            )}
          </div>
          {unseen && (
            <button className="new-cards" onClick={jump}>
              New cards ↓
            </button>
          )}
        </>
      )}
    </section>
  );
}
