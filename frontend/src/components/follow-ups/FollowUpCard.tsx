"use client";

import { useEffect, useRef, useState } from "react";
import {
  Mail,
  X,
  Clock,
  CheckCircle,
  AlertCircle,
} from "lucide-react";
import { api } from "@/lib/api";
import type { FollowUp } from "@/lib/types";
import { Badge, Button } from "@/components/ui";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function daysFromNow(iso: string | null): number | null {
  if (!iso) return null;
  const due = new Date(iso);
  const now = new Date();
  return Math.round((due.getTime() - now.getTime()) / (1000 * 60 * 60 * 24));
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

type ActivePanel = "idle" | "editing" | "confirm-close" | "snooze";
type Pending = "send" | "close" | "snooze" | null;

interface FollowUpCardProps {
  followUp: FollowUp;
  onUpdate: () => void;
}

export function FollowUpCard({ followUp, onUpdate }: FollowUpCardProps) {
  const [panel, setPanel] = useState<ActivePanel>("idle");
  const [pending, setPending] = useState<Pending>(null);
  const [editText, setEditText] = useState(followUp.auto_draft ?? "");
  const [snoozeDate, setSnoozeDate] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  // Track last attempted action for the retry button
  const lastAction = useRef<(() => Promise<void>) | null>(null);

  // Auto-dismiss success message after 3 seconds
  useEffect(() => {
    if (!successMsg) return;
    const timer = setTimeout(() => setSuccessMsg(null), 3000);
    return () => clearTimeout(timer);
  }, [successMsg]);

  const days = daysFromNow(followUp.follow_up_by);
  const overdue = days !== null && days < 0;
  const isClosed = followUp.status === "closed";

  const draftPreview = followUp.auto_draft
    ? followUp.auto_draft.slice(0, 80) +
      (followUp.auto_draft.length > 80 ? "…" : "")
    : null;

  // ---- Actions ----

  async function doSend() {
    setPending("send");
    setError(null);
    try {
      await api.post(`/follow-ups/${followUp.id}/send`, {
        edited_text: editText,
      });
      setSuccessMsg("Sent");
      setPanel("idle");
      onUpdate();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to send");
    } finally {
      setPending(null);
    }
  }

  async function doClose() {
    setPending("close");
    setError(null);
    try {
      await api.post(`/follow-ups/${followUp.id}/close`);
      setSuccessMsg("Closed");
      setPanel("idle");
      onUpdate();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to close");
    } finally {
      setPending(null);
    }
  }

  async function doSnooze() {
    if (!snoozeDate) return;
    setPending("snooze");
    setError(null);
    try {
      await api.patch(`/follow-ups/${followUp.id}`, {
        follow_up_by: snoozeDate,
      });
      setSuccessMsg("Snoozed");
      setPanel("idle");
      onUpdate();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to snooze");
    } finally {
      setPending(null);
    }
  }

  function openPanel(next: ActivePanel, action?: () => Promise<void>) {
    setError(null);
    setSuccessMsg(null);
    setPanel(next);
    if (action) lastAction.current = action;
  }

  // ---- Render ----

  return (
    <div className="p-4">
      {/* Header */}
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className="truncate font-semibold text-fg">
              {followUp.to_email}
            </span>

            {days !== null && !isClosed && (
              <span
                className={`shrink-0 text-xs font-medium ${
                  overdue ? "text-red-400" : "text-fg-muted"
                }`}
              >
                {overdue
                  ? `${Math.abs(days)}d overdue`
                  : days === 0
                    ? "Due today"
                    : `Due in ${days}d`}
              </span>
            )}
          </div>

          {followUp.subject && (
            <p className="mt-0.5 truncate text-sm text-fg-muted">
              {followUp.subject}
            </p>
          )}
          {followUp.topic && (
            <p className="text-xs text-fg-subtle">{followUp.topic}</p>
          )}
        </div>

        {isClosed && (
          <Badge>closed</Badge>
        )}
      </div>

      {/* Draft preview — only in idle state */}
      {draftPreview && panel === "idle" && (
        <p className="mt-2 border-l-2 border-line-strong pl-2 text-xs italic text-fg-subtle">
          {draftPreview}
        </p>
      )}

      {/* ---- Edit & Send panel ---- */}
      {panel === "editing" && (
        <div className="mt-3 space-y-2">
          <textarea
            value={editText}
            onChange={(e) => setEditText(e.target.value)}
            rows={5}
            className="w-full resize-none rounded-lg border border-line-strong bg-surface px-3 py-2 text-sm text-fg focus:border-indigo-500 focus:outline-none"
            placeholder="Edit your message…"
          />
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              onClick={() => {
                lastAction.current = doSend;
                doSend();
              }}
              disabled={!!pending}
              loading={pending === "send"}
            >
              {pending !== "send" && <Mail className="h-3.5 w-3.5" />}
              {pending === "send" ? "Sending…" : "Send"}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => openPanel("idle")} disabled={!!pending}>
              Cancel
            </Button>
          </div>
        </div>
      )}

      {/* ---- Confirm close panel ---- */}
      {panel === "confirm-close" && (
        <div className="mt-3 flex items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2">
          <span className="flex-1 text-sm text-amber-300">
            Close this follow-up?
          </span>
          <Button
            size="sm"
            onClick={() => {
              lastAction.current = doClose;
              doClose();
            }}
            disabled={!!pending}
            loading={pending === "close"}
          >
            {pending !== "close" && <CheckCircle className="h-3.5 w-3.5" />}
            Confirm
          </Button>
          <Button size="sm" variant="ghost" onClick={() => openPanel("idle")} disabled={!!pending}>
            Cancel
          </Button>
        </div>
      )}

      {/* ---- Snooze panel ---- */}
      {panel === "snooze" && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <input
            type="date"
            value={snoozeDate}
            onChange={(e) => setSnoozeDate(e.target.value)}
            min={new Date().toISOString().slice(0, 10)}
            className="rounded-lg border border-line-strong bg-surface px-3 py-1.5 text-sm text-fg focus:border-indigo-500 focus:outline-none"
          />
          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              lastAction.current = doSnooze;
              doSnooze();
            }}
            disabled={!snoozeDate || !!pending}
            loading={pending === "snooze"}
          >
            {pending !== "snooze" && <Clock className="h-3.5 w-3.5" />}
            {pending === "snooze" ? "Saving…" : "Snooze"}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => openPanel("idle")} disabled={!!pending}>
            Cancel
          </Button>
        </div>
      )}

      {/* ---- Error ---- */}
      {error && (
        <div className="mt-2 flex items-center gap-1.5 text-xs text-red-400">
          <AlertCircle className="h-3.5 w-3.5 shrink-0" />
          <span className="flex-1">{error}</span>
          {lastAction.current && (
            <button
              onClick={() => lastAction.current?.()}
              className="underline hover:no-underline"
            >
              Retry
            </button>
          )}
        </div>
      )}

      {/* ---- Success ---- */}
      {successMsg && (
        <p className="mt-2 flex items-center gap-1.5 text-xs text-emerald-400">
          <CheckCircle className="h-3.5 w-3.5" />
          {successMsg}
        </p>
      )}

      {/* ---- Action buttons (idle + not closed) ---- */}
      {panel === "idle" && !isClosed && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              setEditText(followUp.auto_draft ?? "");
              openPanel("editing", doSend);
            }}
          >
            <Mail className="h-3.5 w-3.5" />
            Edit &amp; Send
          </Button>

          <Button size="sm" variant="secondary" onClick={() => openPanel("confirm-close", doClose)}>
            <X className="h-3.5 w-3.5" />
            Close
          </Button>

          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              setSnoozeDate("");
              openPanel("snooze", doSnooze);
            }}
          >
            <Clock className="h-3.5 w-3.5" />
            Snooze
          </Button>
        </div>
      )}
    </div>
  );
}
