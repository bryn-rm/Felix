"use client";

import { useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { ArrowLeft, Archive, MailOpen } from "lucide-react";
import { api } from "@/lib/api";
import type { Email } from "@/lib/types";
import { AddToProject } from "@/components/projects/AddToProject";

interface EmailDetailProps {
  email: Email;
}

function formatDateTime(iso: string): string {
  return new Date(iso).toLocaleString("en", {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

/** Detect whether a string looks like HTML. */
export function isHtml(body: string): boolean {
  return /<[a-z][\s\S]*>/i.test(body);
}

/** Inline component that sanitises and injects HTML using DOMPurify. */
export function SafeHtmlBody({ html }: { html: string }) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // DOMPurify is browser-only — import dynamically
    import("dompurify")
      .then(({ default: DOMPurify }) => {
        const clean = DOMPurify.sanitize(html, {
          USE_PROFILES: { html: true },
          FORBID_ATTR: ["style"],
          FORBID_TAGS: ["script", "style", "iframe", "object", "embed", "form"],
        });
        if (ref.current) {
          ref.current.innerHTML = clean;
        }
      })
      .catch(() => {
        // Fallback: render as plain text if DOMPurify fails to load
        if (ref.current) {
          ref.current.textContent = html;
        }
      });
  }, [html]);

  return (
    <div
      ref={ref}
      className="prose prose-invert prose-sm max-w-none text-fg-muted [&_a]:text-indigo-400 [&_a:hover]:text-indigo-300"
    />
  );
}

export function EmailDetail({ email }: EmailDetailProps) {
  const router = useRouter();

  async function markRead() {
    try {
      await api.patch(`/emails/${email.id}`, { read: true });
    } catch {
      // best-effort
    }
  }

  async function archive() {
    try {
      await api.patch(`/emails/${email.id}`, { archived: true });
      router.push("/inbox");
    } catch {
      // best-effort
    }
  }

  const body = email.body ?? email.snippet ?? "";

  return (
    <div className="flex h-full flex-col overflow-hidden rounded-xl border border-line/60 bg-surface-raised">
      {/* ── Top action bar ── */}
      <div className="flex shrink-0 items-center justify-between border-b border-line/60 px-5 py-3">
        <button
          onClick={() => router.push("/inbox")}
          className="flex items-center gap-1.5 text-sm text-fg-muted transition-colors hover:text-fg"
        >
          <ArrowLeft className="h-4 w-4" />
          Back
        </button>
        <div className="flex flex-wrap items-center justify-end gap-2">
          {email.thread_id && <AddToProject kind="email_thread" sourceId={email.thread_id} />}
          <button
            onClick={markRead}
            className="flex items-center gap-1.5 rounded-md border border-line-strong px-3 py-1.5 text-xs font-medium text-fg-muted transition-colors hover:border-line-strong hover:text-fg"
          >
            <MailOpen className="h-3.5 w-3.5" />
            Mark read
          </button>
          <button
            onClick={archive}
            className="flex items-center gap-1.5 rounded-md border border-line-strong px-3 py-1.5 text-xs font-medium text-fg-muted transition-colors hover:border-line-strong hover:text-fg"
          >
            <Archive className="h-3.5 w-3.5" />
            Archive
          </button>
        </div>
      </div>

      {/* ── Scrollable email content ── */}
      <div className="flex-1 overflow-y-auto px-6 py-5">
        {/* Subject */}
        <h1 className="mb-4 text-lg font-semibold leading-snug text-fg">
          {email.subject ?? "(no subject)"}
        </h1>

        {/* Header metadata */}
        <div className="mb-6 space-y-1 text-sm">
          <div className="flex items-baseline gap-2">
            <span className="w-8 shrink-0 text-xs font-medium uppercase tracking-wide text-fg-subtle">
              From
            </span>
            <span className="text-fg">
              {email.from_name ? (
                <>
                  <span className="font-medium">{email.from_name}</span>
                  <span className="ml-1.5 text-fg-muted">
                    &lt;{email.from_email}&gt;
                  </span>
                </>
              ) : (
                <span className="font-medium">{email.from_email}</span>
              )}
            </span>
          </div>
          <div className="flex items-baseline gap-2">
            <span className="w-8 shrink-0 text-xs font-medium uppercase tracking-wide text-fg-subtle">
              Date
            </span>
            <span className="text-fg-muted">{formatDateTime(email.received_at)}</span>
          </div>
          {email.category && (
            <div className="flex items-baseline gap-2">
              <span className="w-8 shrink-0 text-xs font-medium uppercase tracking-wide text-fg-subtle">
                Tag
              </span>
              <span className="rounded bg-line px-1.5 py-0.5 text-xs text-fg-muted">
                {email.category.replace(/_/g, " ")}
              </span>
            </div>
          )}
        </div>

        <hr className="mb-5 border-line/60" />

        {/* Body */}
        {body ? (
          isHtml(body) ? (
            <SafeHtmlBody html={body} />
          ) : (
            <pre className="whitespace-pre-wrap font-sans text-sm leading-relaxed text-fg-muted">
              {body}
            </pre>
          )
        ) : (
          <p className="text-sm text-fg-subtle">(No message body)</p>
        )}
      </div>
    </div>
  );
}
