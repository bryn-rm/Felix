"use client";

import { Suspense, useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Check, Clock, X } from "lucide-react";

import { useCommitments, type CommitmentDirection, type CommitmentStatus } from "@/hooks/useCommitments";
import type { Commitment } from "@/lib/types";
import { AddToProject } from "@/components/projects/AddToProject";
import { Badge, Button, EmptyState, PageHeader, Skeleton } from "@/components/ui";

const TABS: { label: string; value: CommitmentDirection }[] = [
  { label: "I owe", value: "owed_by_user" },
  { label: "They owe", value: "owed_to_user" },
  { label: "All", value: "all" },
];

function deadlineLabel(c: Commitment): { label: string; tone: "overdue" | "soon" | "later" | "none" } {
  if (!c.deadline) return { label: "no deadline", tone: "none" };
  const due = new Date(c.deadline);
  const now = new Date();
  const ms = due.getTime() - now.getTime();
  const hours = ms / (1000 * 60 * 60);
  const days = Math.round(hours / 24);
  if (ms < 0) return { label: `overdue · ${due.toLocaleDateString()}`, tone: "overdue" };
  if (hours < 48) return { label: `due ${due.toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" })}`, tone: "soon" };
  return { label: `due in ${days} day${days === 1 ? "" : "s"}`, tone: "later" };
}

function counterpartyLabel(c: Commitment): string {
  return c.counterparty_name || (c.counterparty_email || "").split("@")[0] || "unknown";
}

function CommitmentCard({
  c,
  onResolve,
}: {
  c: Commitment;
  onResolve: (id: string, status: "done" | "dropped") => Promise<void>;
}) {
  const [busy, setBusy] = useState<null | "done" | "dropped">(null);
  const dl = deadlineLabel(c);
  const verb = c.direction === "owed_by_user" ? "you owe" : "they owe you";
  const toneClass =
    dl.tone === "overdue"
      ? "text-red-400"
      : dl.tone === "soon"
        ? "text-amber-400"
        : "text-fg-muted";

  async function handle(status: "done" | "dropped") {
    setBusy(status);
    try {
      await onResolve(c.id, status);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div id={`commitment-${c.id}`} className="p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <p className="text-supporting text-fg-subtle">
            {verb} <span className="text-fg-muted">{counterpartyLabel(c)}</span>
          </p>
          <p className="mt-1 text-sm text-fg">{c.text}</p>
          {c.source_quote && (
            <p className="mt-2 line-clamp-2 text-xs italic text-fg-subtle">
              “{c.source_quote}”
            </p>
          )}
          <div className="mt-2 flex items-center gap-3">
            <span className={`flex items-center gap-1 text-xs ${toneClass}`}>
              <Clock className="h-3 w-3" />
              {dl.label}
            </span>
            <span className="text-xs text-fg-subtle">
              confidence {Math.round((c.confidence ?? 0) * 100)}%
            </span>
          </div>
        </div>
        <div className="flex shrink-0 flex-col gap-2">
          <AddToProject kind="commitment" sourceId={c.id} />
          {c.status === "open" && <Button
            size="sm"
            variant="secondary"
            onClick={() => handle("done")}
            disabled={busy !== null}
            aria-label="Mark done"
          >
            <Check className="h-3.5 w-3.5" />
            Done
          </Button>}
          {c.status === "open" && <Button
            size="sm"
            variant="ghost"
            onClick={() => handle("dropped")}
            disabled={busy !== null}
            aria-label="Drop"
          >
            <X className="h-3.5 w-3.5" />
            Drop
          </Button>}
          {c.status !== "open" && <Badge className="capitalize">{c.status}</Badge>}
        </div>
      </div>
    </div>
  );
}

function CommitmentsContent() {
  const params = useSearchParams();
  const [tab, setTab] = useState<CommitmentDirection>("owed_by_user");
  const [status, setStatus] = useState<CommitmentStatus>("open");
  useEffect(() => {
    const direction = params.get("direction");
    if (direction === "all" || direction === "owed_by_user" || direction === "owed_to_user") setTab(direction);
    const value = params.get("status");
    if (value === "open" || value === "done" || value === "dropped" || value === "rescued") setStatus(value);
  }, [params]);
  const { commitments, isLoading, error, resolve } = useCommitments(tab, status);
  const scrolledToHash = useRef(false);
  useEffect(() => {
    if (scrolledToHash.current || isLoading) return;
    if (!window.location.hash.startsWith("#commitment-")) return;
    const target = document.getElementById(window.location.hash.slice(1));
    if (!target) return;
    target.scrollIntoView?.({ block: "center" });
    scrolledToHash.current = true;
  }, [isLoading, commitments]);

  return (
    <div className="flex flex-1 flex-col gap-4">
      <PageHeader
        title="Commitments"
        description="Promises captured from your email, in both directions. Felix surfaces these in your morning briefing as deadlines approach."
      />

      <label className="text-sm text-fg-muted">Status
        <select value={status} onChange={(e) => setStatus(e.target.value as CommitmentStatus)} className="ml-2 rounded border border-line-strong bg-surface-overlay px-2 py-1 text-fg">
          <option value="open">Open</option><option value="done">Done</option><option value="dropped">Dropped</option><option value="rescued">Rescued</option>
        </select>
      </label>
      <div className="flex w-fit gap-1 rounded-lg border border-line/60 bg-surface-raised p-1">
        {TABS.map(({ label, value }) => {
          const active = tab === value;
          return (
            <button
              key={value}
              onClick={() => setTab(value)}
              className={[
                "rounded-md px-3 py-1.5 text-sm font-medium transition-colors",
                active
                  ? "bg-line text-fg"
                  : "text-fg-muted hover:text-fg",
              ].join(" ")}
            >
              {label}
            </button>
          );
        })}
      </div>

      {isLoading && (
        <div className="space-y-3">
          {[1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-20 rounded-container" />
          ))}
        </div>
      )}

      {error && (
        <p className="text-sm text-red-400">
          Failed to load commitments: {error.message}
        </p>
      )}

      {!isLoading && !error && commitments.length === 0 && (
        <EmptyState
          className="flex-1 justify-center"
          title="No commitments"
          description={status !== "open" ? "No commitments with this status." : tab === "owed_by_user"
            ? "Promises you make in email or meetings appear here."
            : tab === "owed_to_user"
              ? "Promises other people make to you appear here."
              : "Promises from your email and meetings appear here."}
        />
      )}

      {!isLoading && !error && commitments.length > 0 && (
        <div className="divide-y divide-line/60 rounded-container border border-line/60 bg-surface-raised">
          {commitments.map((c) => (
            <CommitmentCard key={c.id} c={c} onResolve={resolve} />
          ))}
        </div>
      )}
    </div>
  );
}

export default function CommitmentsPage() {
  return <Suspense fallback={<p className="text-fg-muted">Loading commitments…</p>}><CommitmentsContent /></Suspense>;
}
