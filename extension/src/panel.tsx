import { useCallback, useEffect, useState, useRef } from "react";
import { createRoot } from "react-dom/client";
import { HIDE_CONTENT, IDENTITY, request, type Account } from "./messages";
import { loadSelection, saveSelection } from "./discovery";
import { MeetingView } from "./meeting";
import { MeetingPicker } from "./picker";
import "./styles.css";

// A preference, not a credential, so it may outlive the browser session.
const ONBOARDED = "felix.onboarded";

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

function Onboarding({ onDone }: { onDone: () => void }) {
  return (
    <aside className="note" aria-label="About this panel">
      <p>
        Recording stays in your Felix tab. This panel only shows the meeting’s
        cards, and closing it does not stop or change the recording.
      </p>
      <p>
        If you share your screen or this window, other people can see this
        panel. Use <strong>Hide content</strong> before sharing.
      </p>
      <button onClick={onDone}>Got it</button>
    </aside>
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
  // null until read: content stays hidden rather than flashing on reopen.
  const [hidden, setHidden] = useState<boolean | null>(null);
  const [onboarded, setOnboarded] = useState(true);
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
      // Hiding in one window hides every panel.
      if (HIDE_CONTENT in changes)
        setHidden(changes[HIDE_CONTENT].newValue === true);
    }
    chrome.storage.session.onChanged.addListener(changed);
    void update("status");
    chrome.storage.session.get(HIDE_CONTENT).then(
      (values) => setHidden(values[HIDE_CONTENT] === true),
      () => setHidden(false),
    );
    chrome.storage.local.get(ONBOARDED).then(
      (values) => setOnboarded(values[ONBOARDED] === true),
      () => setOnboarded(false),
    );
    return () => {
      ++generation.current;
      chrome.storage.session.onChanged.removeListener(changed);
    };
  }, []);
  function toggleHidden() {
    const next = !hidden;
    setHidden(next);
    void chrome.storage.session.set({ [HIDE_CONTENT]: next });
  }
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
            <span className="actions">
              <button
                aria-pressed={hidden === true}
                disabled={hidden === null}
                onClick={toggleHidden}
              >
                {hidden ? "Show content" : "Hide content"}
              </button>
              <button onClick={() => void update("logout")}>Sign out</button>
            </span>
          </div>
          {!onboarded && (
            <Onboarding
              onDone={() => {
                setOnboarded(true);
                void chrome.storage.local.set({ [ONBOARDED]: true });
              }}
            />
          )}
          {hidden !== false && (
            <p className="meta" role="status">
              {hidden === null
                ? "Loading…"
                : "Content hidden. Felix is still following this meeting."}
            </p>
          )}
          {/* Stays mounted while hidden so polling and the selection persist;
              `hidden` removes it from the rendered (and shared) page. */}
          <div className="session" hidden={hidden !== false}>
            <Session key={account.id} account={account} />
          </div>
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
