"use client";

import { useState, useRef, useEffect } from "react";
import { useRouter } from "next/navigation";
import { ThumbsDown } from "lucide-react";
import { api } from "@/lib/api";
import type { Email } from "@/lib/types";
import { Badge, StatusDot, type Tone } from "@/components/ui";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function formatTime(iso: string): string {
  const date = new Date(iso);
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const minutes = Math.floor(diffMs / 60_000);
  const hours = Math.floor(diffMs / 3_600_000);
  const days = Math.floor(diffMs / 86_400_000);
  if (minutes < 60) return `${minutes}m`;
  if (hours < 24) return `${hours}h`;
  if (days < 7) return date.toLocaleDateString("en", { weekday: "short" });
  return date.toLocaleDateString("en", { month: "short", day: "numeric" });
}

function avatarColor(email: string): string {
  const palette = [
    "bg-rose-600",
    "bg-orange-600",
    "bg-amber-600",
    "bg-emerald-600",
    "bg-teal-600",
    "bg-cyan-600",
    "bg-blue-600",
    "bg-violet-600",
    "bg-fuchsia-600",
  ];
  let hash = 0;
  for (const ch of email) hash = ((hash * 31) + ch.charCodeAt(0)) & 0xffff;
  return palette[hash % palette.length];
}

function senderInitials(name: string | null, email: string): string {
  if (name) {
    const parts = name.trim().split(/\s+/);
    if (parts.length >= 2)
      return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
    return parts[0].slice(0, 2).toUpperCase();
  }
  return email.slice(0, 2).toUpperCase();
}

// ---------------------------------------------------------------------------
// Badge + dot configs
// ---------------------------------------------------------------------------

const URGENCY_TONE: Record<string, Tone> = {
  critical: "danger",
  high: "warn",
  medium: "accent",
  low: "neutral",
};

const CATEGORY_BADGE: Record<string, { tone: Tone; label: string }> = {
  action_required: { tone: "danger", label: "Action Required" },
  fyi:             { tone: "neutral", label: "FYI" },
  waiting_on:      { tone: "accent", label: "Waiting On" },
  newsletter:      { tone: "neutral", label: "Newsletter" },
  automated:       { tone: "neutral", label: "Automated" },
  vip:             { tone: "warn", label: "VIP" },
};

// ---------------------------------------------------------------------------
// Category correction popover
// ---------------------------------------------------------------------------

const CATEGORIES = [
  "action_required",
  "fyi",
  "waiting_on",
  "newsletter",
  "automated",
] as const;

type Category = (typeof CATEGORIES)[number];

function CorrectionPopover({
  emailId,
  onClose,
}: {
  emailId: string;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [submitting, setSubmitting] = useState<string | null>(null);

  // Close on outside click
  useEffect(() => {
    function handle(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    }
    document.addEventListener("mousedown", handle);
    return () => document.removeEventListener("mousedown", handle);
  }, [onClose]);

  async function handleSelect(correction: Category) {
    setSubmitting(correction);
    try {
      await api.post("/eval/feedback", {
        ai_call_id: emailId,
        feature: "triage",
        rating: 1,
        correction,
        notes: null,
      });
    } catch {
      // Best-effort — don't surface errors for feedback
    } finally {
      onClose();
    }
  }

  return (
    <div
      ref={ref}
      className="absolute right-0 top-6 z-50 w-44 rounded-lg border border-line-strong bg-surface-overlay py-1 shadow-xl"
    >
      <p className="px-3 py-1.5 text-xs font-medium text-fg-muted">
        Correct category
      </p>
      {CATEGORIES.map((cat) => (
        <button
          key={cat}
          disabled={submitting === cat}
          onClick={() => handleSelect(cat)}
          className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm text-fg transition-colors hover:bg-line disabled:opacity-50"
        >
          <span
            className={`h-2 w-2 shrink-0 rounded-full ${
              ({ action_required: "bg-red-400", fyi: "bg-fg-subtle", waiting_on: "bg-blue-400", newsletter: "bg-purple-400", automated: "bg-fg-subtle" } as Record<string, string>)[cat] ?? "bg-fg-subtle"
            }`}
          />
          {cat.replace(/_/g, " ")}
        </button>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// EmailCard
// ---------------------------------------------------------------------------

interface EmailCardProps {
  email: Email;
}

export function EmailCard({ email }: EmailCardProps) {
  const router = useRouter();
  const [showCorrection, setShowCorrection] = useState(false);
  const [hovered, setHovered] = useState(false);

  const bgColor = avatarColor(email.from_email);
  const initials = senderInitials(email.from_name, email.from_email);
  const urgencyTone =
    email.urgency ? (URGENCY_TONE[email.urgency] ?? URGENCY_TONE.low) : null;
  const categoryBadge = email.category ? CATEGORY_BADGE[email.category] ?? null : null;

  return (
    <div
      className="group relative flex cursor-pointer items-start gap-3 px-4 py-3 transition-colors duration-state hover:bg-line/30"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => { setHovered(false); }}
      onClick={() => router.push(`/inbox/${email.id}`)}
    >
      {/* Sender avatar */}
      <div
        className={`mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-xs font-bold text-white ${bgColor}`}
      >
        {initials}
      </div>

      {/* Main content */}
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <span className="truncate text-sm font-semibold text-fg">
            {email.from_name ?? email.from_email}
          </span>
          {email.from_name && (
            <span className="hidden truncate text-xs text-fg-subtle sm:block">
              {email.from_email}
            </span>
          )}
        </div>
        <p className="truncate text-sm text-fg-muted">
          {email.subject ?? "(no subject)"}
        </p>
        {email.snippet && (
          <p className="mt-0.5 truncate text-xs text-fg-subtle">{email.snippet}</p>
        )}
      </div>

      {/* Right metadata */}
      <div className="flex shrink-0 flex-col items-end gap-1.5">
        <div className="flex items-center gap-1.5">
          {urgencyTone && (
            <StatusDot tone={urgencyTone} label={`${email.urgency} urgency`} />
          )}
          <span className="text-xs text-fg-subtle">
            {formatTime(email.received_at)}
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          {categoryBadge && <Badge tone={categoryBadge.tone}>{categoryBadge.label}</Badge>}
          {/* Thumbs-down feedback trigger — visible on hover */}
          <div className="relative">
            <button
              onClick={(e) => {
                e.stopPropagation();
                setShowCorrection((v) => !v);
              }}
              aria-label="Correct category"
              className={`rounded p-0.5 text-fg-subtle transition-all hover:text-fg-muted ${
                hovered || showCorrection ? "opacity-100" : "opacity-0"
              }`}
            >
              <ThumbsDown className="h-3.5 w-3.5" />
            </button>
            {showCorrection && (
              <CorrectionPopover
                emailId={email.id}
                onClose={() => setShowCorrection(false)}
              />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
