import { useCallback, useEffect, useState, useRef } from "react";
import { createRoot } from "react-dom/client";
import { IDENTITY, request, type Account } from "./messages";
import type { Snapshot } from "./api/types";
import { ApiError, describe } from "./api/client";
import { connectionLabel, loadSelection, saveSelection } from "./discovery";
import { MeetingPicker } from "./picker";
import { MEETING_UNAVAILABLE, loadMeeting } from "./viewer";
import "./styles.css";

// Mounted per account and meeting (keyed by both), so nothing from a previous
// selection can render here; unmounting aborts its read.
function MeetingView({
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
  const [meeting, setMeeting] = useState<Snapshot | null>(null);
  const [message, setMessage] = useState("");
  const [loading, setLoading] = useState(false);
  const current = useRef<AbortController>();
  const gone = useRef(onGone);
  gone.current = onGone;
  const load = useCallback(async () => {
    current.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    setLoading(true);
    try {
      const data = await loadMeeting(id, user, controller.signal);
      if (!controller.signal.aborted) {
        setMeeting(data);
        setMessage("");
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      // Not this account's, or no longer visible: forget the selection.
      if (error instanceof ApiError && [403, 404].includes(error.status))
        return gone.current(MEETING_UNAVAILABLE);
      setMessage(
        error instanceof ApiError
          ? describe(error, MEETING_UNAVAILABLE)
          : error instanceof Error
            ? error.message
            : "Could not load this meeting.",
      );
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [id, user]);
  useEffect(() => {
    void load();
    return () => current.current?.abort();
  }, [load]);

  const visible = meeting?.items.filter((item) => !item.dismissed) ?? [];
  return (
    <section>
      <div className="bar">
        <button onClick={onLeave}>All meetings</button>
        <button disabled={loading} onClick={() => void load()}>
          {loading ? "Loading…" : "Refresh"}
        </button>
      </div>
      {message && <p role="alert">{message}</p>}
      {meeting && (
        <>
          <h2>{meeting.meeting.title || "Untitled meeting"}</h2>
          <p className="meta">
            {meeting.meeting.status === "recording"
              ? connectionLabel({
                  ...meeting.meeting,
                  capture_attached: meeting.capture_attached,
                })
              : "This meeting has ended."}
          </p>
          {visible.map((item) => (
            <article key={item.id}>
              <h3>{item.title}</h3>
              <p>{item.body}</p>
            </article>
          ))}
          {!visible.length && (
            <p>
              {meeting.items.length
                ? "All saved cards have been dismissed."
                : "No saved cards yet."}
            </p>
          )}
        </>
      )}
    </section>
  );
}

// One account's choice of meeting in this window. Joining is always explicit;
// a remembered selection is revalidated by the meeting read itself.
function Session({ account }: { account: Account }) {
  const [selected, setSelected] = useState<string | null>();
  const [notice, setNotice] = useState("");
  const saving = useRef<Promise<void>>(Promise.resolve());
  useEffect(() => {
    let live = true;
    loadSelection(account.id).then(
      (id) => live && setSelected(id),
      () => live && setSelected(null),
    );
    return () => {
      live = false;
    };
  }, [account.id]);
  const choose = useCallback(
    (id: string | null, reason = "") => {
      setNotice(reason);
      setSelected(id);
      // Chained so a quick leave-then-join cannot store out of order.
      saving.current = saving.current
        .then(() => saveSelection(account.id, id))
        .catch(() => {});
    },
    [account.id],
  );
  if (selected === undefined) return <p role="status">Loading…</p>;
  return selected ? (
    <MeetingView
      key={account.id + ":" + selected}
      user={account.id}
      id={selected}
      onLeave={() => choose(null)}
      onGone={(reason) => choose(null, reason)}
    />
  ) : (
    <MeetingPicker user={account.id} notice={notice} onJoin={(id) => choose(id)} />
  );
}

type Action = "status" | "login" | "logout";
const BUSY_LABEL: Record<Action, string> = {
  status: "Checking account…",
  login: "Waiting for Google sign-in…",
  logout: "Signing out…",
};

function Panel() {
  const [account, setAccount] = useState<Account | null>(null);
  const [busy, setBusy] = useState<Action | null>("status");
  const [message, setMessage] = useState("");
  const generation = useRef(0);
  async function update(type: Action) {
    const version = ++generation.current;
    setBusy(type);
    setMessage("");
    if (type === "logout") setAccount(null);
    try {
      const value = await request({ type });
      if (generation.current === version) setAccount(value);
    } catch (error) {
      if (generation.current === version)
        setMessage(
          error instanceof Error
            ? error.message
            : "Could not complete the account request. Please try again.",
        );
    } finally {
      if (generation.current === version) setBusy(null);
    }
  }
  useEffect(() => {
    function changed(changes: Record<string, chrome.storage.StorageChange>) {
      if (IDENTITY in changes) {
        ++generation.current;
        setAccount(changes[IDENTITY].newValue ?? null);
        setMessage("");
        setBusy(null);
      }
    }
    chrome.storage.session.onChanged.addListener(changed);
    void update("status");
    return () => {
      ++generation.current;
      chrome.storage.session.onChanged.removeListener(changed);
    };
  }, []);
  return (
    <>
      <header>
        <img src="icons/felix.png" width="32" height="32" alt="" />
        <h1>Felix Live Assist</h1>
      </header>
      {account ? (
        <>
          <div className="account">
            <strong>{account.email}</strong>
            <button onClick={() => void update("logout")}>Sign out</button>
          </div>
          <Session key={account.id} account={account} />
        </>
      ) : (
        <>
          <p>Sign in with your Felix account to view meeting cards.</p>
          <button disabled={busy !== null} onClick={() => void update("login")}>
            {busy ? BUSY_LABEL[busy] : "Sign in with Google"}
          </button>
        </>
      )}
      {message && <p role="alert">{message}</p>}
    </>
  );
}

createRoot(document.getElementById("root")!).render(<Panel />);
