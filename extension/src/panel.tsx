import { useEffect, useState, useRef, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import { IDENTITY, request, type Account } from "./messages";
import type { Snapshot } from "./api/types";
import { loadMeeting } from "./viewer";
import "./styles.css";

function Viewer({ account }: { account: Account }) {
  const [link, setLink] = useState("");
  const [meeting, setMeeting] = useState<Snapshot | null>(null);
  const [message, setMessage] = useState("");
  const current = useRef<AbortController>();
  useEffect(() => () => current.current?.abort(), []);
  async function open(event: FormEvent) {
    event.preventDefault();
    current.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    setMeeting(null);
    setMessage("Loading meeting…");
    try {
      const data = await loadMeeting(
        link.trim(),
        account.id,
        controller.signal,
      );
      if (!controller.signal.aborted) {
        setMeeting(data);
        setMessage("");
      }
    } catch (error) {
      if (!controller.signal.aborted)
        setMessage(
          error instanceof Error ? error.message : "Could not load meeting.",
        );
    }
  }
  return (
    <>
      <form onSubmit={open}>
        <label htmlFor="viewer">Felix meeting viewer link</label>
        <input
          id="viewer"
          type="url"
          required
          value={link}
          onChange={(e) => setLink(e.target.value)}
        />
        <button>Open meeting</button>
      </form>
      <p role="status">{message}</p>
      {meeting && (
        <section>
          <h2>{meeting.meeting.title || "Untitled meeting"}</h2>
          {meeting.items
            .filter((item) => !item.dismissed)
            .map((item) => (
              <article key={item.id}>
                <h3>{item.title}</h3>
                <p>{item.body}</p>
              </article>
            ))}
          {meeting.items.every((item) => item.dismissed) && (
            <p>
              {meeting.items.length
                ? "All saved cards have been dismissed."
                : "No saved cards yet."}
            </p>
          )}
        </section>
      )}
    </>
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
          <Viewer key={account.id} account={account} />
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
