import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Snapshot } from "./api/types";
import { ApiError, describe } from "./api/client";
import { MAX_ASKS, mergeItems, remainingAsks } from "./ask";
import { AssistCard } from "./cards";
import { Composer } from "./composer";
import { useAsk, useDismiss } from "./useAsk";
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
  // Counts snapshots, so an ask can wait for a read that began after it failed.
  const [seq, setSeq] = useState(0);
  const gone = useRef(onGone);
  gone.current = onGone;
  const trigger = useRef<() => void>(() => {});
  // Stable: a read as soon as the poller allows (after a mutation, say).
  const refresh = useCallback(() => trigger.current(), []);
  useEffect(() => {
    const poller = createPoller({
      load: (signal) => loadMeeting(id, user, signal),
      onSnapshot(next) {
        setSnapshot(next);
        setFailure("");
        setUpdatedAt(new Date());
        setSeq((n) => n + 1);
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
    trigger.current = wake;
    poller.trigger();
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("focus", wake);
    window.addEventListener("pagehide", poller.stop);
    return () => {
      trigger.current = () => {};
      poller.stop();
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("focus", wake);
      window.removeEventListener("pagehide", poller.stop);
    };
  }, [id, user]);
  return { snapshot, failure, retrying, updatedAt, seq, refresh };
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

  // An explicit ask is intent to see what happens next: show its pending row
  // at the end of the stream and follow the answer that replaces it.
  const reveal = useCallback(() => {
    const list = listRef.current;
    if (!list) return;
    following.current = true;
    setUnseen(false);
    programmatic.current = list.scrollHeight - list.clientHeight;
    list.scrollTop = list.scrollHeight;
  }, []);

  return { listRef, newestRef, onScroll, unseen, jump, reveal };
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
  const { snapshot, failure, retrying, updatedAt, seq, refresh } =
    useLiveMeeting(id, user, onGone);
  const asking = useAsk({ meeting: id, user, snapshot, seq, refresh });
  const dismissal = useDismiss(id, user, refresh);
  const items = useMemo(
    () => mergeItems(snapshot?.items ?? [], asking.answers, dismissal.hidden),
    [snapshot?.items, asking.answers, dismissal.hidden],
  );
  const newestId = items.length ? items[items.length - 1].id : null;
  const { listRef, newestRef, onScroll, unseen, jump, reveal } =
    useFollow(newestId);
  const state = snapshot && meetingState(snapshot);
  const live = snapshot?.meeting.status === "recording";
  // Mutations need a fresh, verified view: never on an ended or stale one.
  const canMutate = live && !failure;
  // Every saved ask counts, dismissed or not, plus answers not yet polled.
  const server = snapshot?.items ?? [];
  const remaining = remainingAsks([
    ...server,
    ...asking.answers.filter((a) => !server.some((item) => item.id === a.id)),
  ]);
  const askBlocked = !canMutate
    ? "Reconnecting to Felix. Asking resumes when cards are up to date."
    : asking.closed ??
      (remaining === 0 ? "No questions left for this meeting." : null);

  useEffect(() => {
    if (asking.pending) reveal();
  }, [asking.pending, reveal]);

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
          <div className="stream-wrap">
            <div className="stream" ref={listRef} onScroll={onScroll}>
              {items.map((item) => (
                <div key={item.id} ref={item.id === newestId ? newestRef : undefined}>
                  <AssistCard
                    item={item}
                    onDismiss={canMutate ? dismissal.dismiss : undefined}
                    onExpand={
                      canMutate && !askBlocked
                        ? (question, options) => void asking.ask(question, options)
                        : undefined
                    }
                    busy={asking.pending}
                  />
                </div>
              ))}
              {!items.length && !asking.pending && (
                <p className="meta empty">
                  {snapshot.items.length
                    ? "All saved cards have been dismissed."
                    : live
                      ? "No cards yet. Ask a question, or wait for one to appear."
                      : "No assist cards were kept for this meeting."}
                </p>
              )}
              {asking.pending && (
                <p className="pending" role="status">
                  Felix is working on your question…
                </p>
              )}
            </div>
            {unseen && (
              <button className="new-cards" onClick={jump}>
                New cards ↓
              </button>
            )}
          </div>
          {dismissal.error && (
            <p role="alert" className="stale">
              {dismissal.error}
            </p>
          )}
          {/* Outside the live block: an ask still being reconciled when the
              meeting ends must be able to say no answer was saved. */}
          {asking.problem && (
            <div role="alert" className="problem">
              <p>{asking.problem.message}</p>
              {live && asking.problem.kind === "retryable" && (
                <button disabled={!asking.canRetry} onClick={asking.retry}>
                  Retry
                </button>
              )}
            </div>
          )}
          {live && (
            <>
              {remaining <= 5 && remaining > 0 && (
                <p className="meta">
                  {remaining} of {MAX_ASKS} questions left for this meeting,
                  shared with your Felix tab and phone.
                </p>
              )}
              <Composer
                onAsk={(question) => asking.ask(question)}
                pending={asking.pending}
                disabledReason={askBlocked}
              />
            </>
          )}
        </>
      )}
    </section>
  );
}
