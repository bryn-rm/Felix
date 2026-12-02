import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import type { ActiveMeetings } from "./api/types";
import { ApiError, describe } from "./api/client";
import {
  NOT_ENABLED,
  connectionLabel,
  listActiveMeetings,
  orderMeetings,
  startedLabel,
} from "./discovery";
import { meetingId } from "./viewer";

// Discovery refreshes on entry, on Refresh, on becoming visible, and on this
// interval while visible. It stops once a meeting is joined (unmounted).
const DISCOVERY_POLL_MS = 30_000;

export function MeetingPicker({
  user,
  notice,
  onJoin,
}: {
  user: string;
  notice: string;
  onJoin: (id: string) => void;
}) {
  const [list, setList] = useState<ActiveMeetings | null>(null);
  const [message, setMessage] = useState("");
  const [loading, setLoading] = useState(false);
  const inFlight = useRef<AbortController>();
  const refresh = useCallback(async () => {
    if (inFlight.current) return;
    const controller = new AbortController();
    inFlight.current = controller;
    setLoading(true);
    try {
      const data = await listActiveMeetings(user, controller.signal);
      if (!controller.signal.aborted) {
        setList(data);
        setMessage("");
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      // Not enabled hides the list; anything else keeps the last good one.
      if (error instanceof ApiError && [403, 404].includes(error.status))
        setList(null);
      setMessage(describe(error, NOT_ENABLED));
    } finally {
      if (inFlight.current === controller) inFlight.current = undefined;
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [user]);
  useEffect(() => {
    const visible = () => {
      if (!document.hidden) void refresh();
    };
    visible();
    const timer = setInterval(visible, DISCOVERY_POLL_MS);
    document.addEventListener("visibilitychange", visible);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", visible);
      inFlight.current?.abort();
    };
  }, [refresh]);

  return (
    <section aria-labelledby="picker-title">
      <div className="bar">
        <h2 id="picker-title">Open meetings</h2>
        <button disabled={loading} onClick={() => void refresh()}>
          {loading ? "Refreshing…" : "Refresh"}
        </button>
      </div>
      {(notice || message) && (
        <p role="alert">{[notice, message].filter(Boolean).join(" ")}</p>
      )}
      {list &&
        (list.meetings.length ? (
          <ul className="meetings">
            {orderMeetings(list.meetings).map((m) => {
              const title = m.title || "Untitled meeting";
              return (
                <li key={m.id}>
                  <div>
                    <strong>{title}</strong>
                    <span>
                      {startedLabel(m.started_at)} · {connectionLabel(m)}
                    </span>
                  </div>
                  <button aria-label={"Join " + title} onClick={() => onJoin(m.id)}>
                    Join
                  </button>
                </li>
              );
            })}
          </ul>
        ) : (
          <p>No open meetings. Start one in Felix, then refresh.</p>
        ))}
      {list?.has_more && (
        <p>
          Showing the {list.meetings.length} most recent open meetings. Use a
          viewer link for an older one.
        </p>
      )}
      <LinkForm onJoin={onJoin} />
    </section>
  );
}

function LinkForm({ onJoin }: { onJoin: (id: string) => void }) {
  const [link, setLink] = useState("");
  const [message, setMessage] = useState("");
  function submit(event: FormEvent) {
    event.preventDefault();
    try {
      onJoin(meetingId(link.trim(), __FELIX__.web));
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Invalid link.");
    }
  }
  return (
    <details>
      <summary>Join with a viewer link</summary>
      <form onSubmit={submit}>
        <label htmlFor="viewer">Felix meeting viewer link</label>
        <input
          id="viewer"
          type="url"
          required
          value={link}
          onChange={(e) => {
            setLink(e.target.value);
            setMessage("");
          }}
        />
        <button>Open meeting</button>
        {message && <p role="alert">{message}</p>}
      </form>
    </details>
  );
}
