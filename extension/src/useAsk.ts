import { useCallback, useEffect, useRef, useState } from "react";
import type { AssistItem, Snapshot } from "./api/types";
import { apiPost } from "./api/client";
import {
  ASK_MAX_CHARS,
  ASK_TIMEOUT_MS,
  type AskPayload,
  classify,
  clearEnvelope,
  findAnswer,
  loadEnvelope,
  newPayload,
  samePayload,
  saveEnvelope,
} from "./ask";

export type Problem =
  /** An answer may exist: reconciling by request_id, no Retry yet. */
  | { kind: "uncertain"; message: string; payload: AskPayload; seq: number; notBefore: number }
  /** No answer exists: Retry resends the same id and payload. */
  | { kind: "retryable"; message: string; payload: AskPayload; retryAt: number }
  /** Nothing to retry. */
  | { kind: "notice"; message: string };

const forget = (user: string) => void clearEnvelope(user).catch(() => {});

/**
 * Asks for one meeting over REST, with no automatic retries. An ask whose
 * outcome is unknown (timeout, network, busy, the panel closed mid-request) is
 * kept as an envelope in session storage and reconciled against the snapshot
 * by request_id before a Retry is offered. Retry reuses the id and payload, so
 * a saved answer is replayed by the server instead of paid for twice.
 */
export function useAsk({
  meeting,
  user,
  snapshot,
  seq,
  refresh,
}: {
  meeting: string;
  user: string;
  snapshot: Snapshot | null;
  seq: number;
  refresh: () => void;
}) {
  const [sending, setSending] = useState<AskPayload | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [closed, setClosed] = useState<string | null>(null);
  const [answers, setAnswers] = useState<AssistItem[]>([]);
  // Bumped when a delayed Retry becomes available, to re-render.
  const [, setTick] = useState(0);
  const inFlight = useRef<AbortController | null>(null);
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  const seqRef = useRef(seq);
  seqRef.current = seq;

  const later = useCallback((fn: () => void, ms: number) => {
    const timer = setTimeout(() => {
      timers.current.delete(timer);
      fn();
    }, ms);
    timers.current.add(timer);
  }, []);

  // Unmounting (a selection or account change, or the panel closing) drops
  // any result still on its way: it belongs to a view that no longer exists.
  useEffect(
    () => () => {
      inFlight.current?.abort();
      for (const timer of timers.current) clearTimeout(timer);
    },
    [],
  );

  // Reopened: an ask the closed panel left unresolved is reconciled first.
  useEffect(() => {
    let live = true;
    loadEnvelope(user, meeting).then((envelope) => {
      if (!live || !envelope || inFlight.current) return;
      setProblem({
        kind: "uncertain",
        message:
          "Your last question may have been answered while this panel was closed. Checking…",
        payload: envelope.payload,
        seq: seqRef.current,
        notBefore: 0,
      });
      refresh();
    }, () => {});
    return () => {
      live = false;
    };
  }, [user, meeting, refresh]);

  // Reconcile an uncertain ask against each new snapshot. Two snapshots after
  // the failure guarantees one read started after it; the poller allows only
  // one in flight.
  useEffect(() => {
    if (!snapshot || problem?.kind !== "uncertain") return;
    if (findAnswer(snapshot, problem.payload.request_id)) {
      setProblem(null);
      forget(user);
    } else if (snapshot.meeting.status !== "recording") {
      setProblem({
        kind: "notice",
        message: "The meeting ended before an answer to your question was saved.",
      });
      forget(user);
    } else if (seq >= problem.seq + 2 && Date.now() >= problem.notBefore) {
      setProblem({
        kind: "retryable",
        message: "No answer was saved for your question.",
        payload: problem.payload,
        retryAt: 0,
      });
      forget(user);
    }
  }, [snapshot, seq, problem, user]);

  // Re-render when a delayed Retry becomes available.
  useEffect(() => {
    if (problem?.kind !== "retryable" || problem.retryAt <= Date.now()) return;
    later(() => setTick((n) => n + 1), problem.retryAt - Date.now());
  }, [problem, later]);

  const send = useCallback(
    async (payload: AskPayload) => {
      if (inFlight.current) return false;
      const controller = new AbortController();
      inFlight.current = controller;
      setSending(payload);
      setProblem(null);
      try {
        // Saved before sending, so a panel closed mid-request can reconcile.
        await saveEnvelope(user, meeting, payload).catch(() => {});
        const { item } = await apiPost<{ item: AssistItem }>(
          "/meetings/" + meeting + "/assist/ask",
          payload,
          user,
          controller.signal,
          ASK_TIMEOUT_MS,
        );
        if (controller.signal.aborted) return false;
        setAnswers((current) =>
          current.some((existing) => existing.id === item.id)
            ? current
            : [...current, item],
        );
        forget(user);
        refresh();
        return true;
      } catch (error) {
        if (controller.signal.aborted) return false;
        const outcome = classify(error);
        if (outcome.kind === "uncertain") {
          setProblem({
            kind: "uncertain",
            message: outcome.message,
            payload,
            seq: seqRef.current,
            notBefore: Date.now() + outcome.wait,
          });
          if (outcome.wait) later(refresh, outcome.wait);
          else refresh();
        } else {
          forget(user);
          if (outcome.kind === "retryable")
            setProblem({
              kind: "retryable",
              message: outcome.message,
              payload,
              retryAt: Date.now() + outcome.after,
            });
          else if (outcome.kind === "closed") setClosed(outcome.message);
          else setProblem({ kind: "notice", message: outcome.message });
        }
        return false;
      } finally {
        if (inFlight.current === controller) {
          inFlight.current = null;
          setSending(null);
        }
      }
    },
    [meeting, user, refresh, later],
  );

  const ask = useCallback(
    (
      question: string,
      options?: { intent?: "answer" | "expand"; parentItemId?: string; focus?: string },
    ) => {
      const fresh = newPayload(question, options);
      if (!fresh.question || fresh.question.length > ASK_MAX_CHARS)
        return Promise.resolve(false);
      // Asking the same thing again keeps the unresolved ask's id, so the
      // server replays a saved answer instead of answering twice.
      const prior = problem && "payload" in problem ? problem.payload : null;
      return send(prior && samePayload(prior, fresh) ? prior : fresh);
    },
    [problem, send],
  );

  const canRetry =
    problem?.kind === "retryable" && problem.retryAt <= Date.now() && !sending;
  const retry = useCallback(() => {
    if (problem?.kind === "retryable") void send(problem.payload);
  }, [problem, send]);

  return {
    ask,
    retry,
    canRetry,
    pending: sending !== null,
    problem,
    closed,
    answers,
  };
}

/** Optimistic, shared dismissal: restored with an error if the server refuses. */
export function useDismiss(meeting: string, user: string, refresh: () => void) {
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [error, setError] = useState("");
  const controllers = useRef(new Set<AbortController>());
  useEffect(() => {
    const all = controllers.current;
    return () => all.forEach((c) => c.abort());
  }, []);
  const dismiss = useCallback(
    async (itemId: string) => {
      const controller = new AbortController();
      controllers.current.add(controller);
      setHidden((prev) => new Set(prev).add(itemId));
      setError("");
      try {
        await apiPost(
          "/meetings/" + meeting + "/assist/" + encodeURIComponent(itemId) + "/dismiss",
          {},
          user,
          controller.signal,
        );
        refresh();
      } catch {
        if (controller.signal.aborted) return;
        setHidden((prev) => {
          const next = new Set(prev);
          next.delete(itemId);
          return next;
        });
        setError("Couldn't dismiss that card, so it's back. Try again.");
      } finally {
        controllers.current.delete(controller);
      }
    },
    [meeting, user, refresh],
  );
  return { hidden, dismiss, error };
}
