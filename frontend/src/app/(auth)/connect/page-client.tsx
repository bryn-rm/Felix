"use client";

import { useState } from "react";

import { api } from "@/lib/api";

const permissions = [
  {
    title: "Read emails",
    desc: "To triage your inbox and surface what matters",
  },
  {
    title: "Send emails",
    desc: "To send AI-drafted replies on your behalf",
  },
  {
    title: "Read calendar",
    desc: "To show your day and avoid scheduling conflicts",
  },
];

type ConnectPageClientProps = {
  initialError: string | null;
  returnTo: string | null;
};

export function ConnectPageClient({
  initialError,
  returnTo,
}: ConnectPageClientProps) {
  const [loading, setLoading] = useState(false);
  const [requestError, setRequestError] = useState<string | null>(null);

  async function handleConnect() {
    setLoading(true);
    setRequestError(null);
    try {
      const path = returnTo
        ? `/auth/google/connect?next=${encodeURIComponent(returnTo)}`
        : "/auth/google/connect";
      const data = await api.get<{ auth_url: string }>(path);
      window.location.href = data.auth_url;
    } catch (err) {
      setRequestError(err instanceof Error ? err.message : "Something went wrong");
      setLoading(false);
    }
  }

  return (
    <main className="min-h-screen flex items-center justify-center bg-surface px-6 py-12">
      <div className="relative z-10 w-full max-w-md">
        <div className="flex items-center gap-3 mb-8">
          <img
            src="/icon-512.png"
            alt="Felix icon"
            width={36}
            height={36}
            className="rounded-xl flex-shrink-0"
          />
          <span className="text-lg font-bold text-fg tracking-tight">
            Felix
          </span>
        </div>

        <div className="rounded-2xl bg-surface-overlay border border-line/60 shadow-2xl px-8 py-10">
          <div className="mb-6 w-12 h-12 rounded-xl bg-indigo-600/15 border border-indigo-500/25 flex items-center justify-center">
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="#818cf8"
              strokeWidth={1.8}
              strokeLinecap="round"
              strokeLinejoin="round"
              width={22}
              height={22}
              aria-hidden
            >
              <rect width="20" height="16" x="2" y="4" rx="2" />
              <path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7" />
            </svg>
          </div>

          <h1 className="text-xl font-bold text-fg mb-2">
            Connect Gmail &amp; Calendar
          </h1>
          <p className="text-sm text-fg-muted leading-relaxed mb-8">
            Felix needs access to your Gmail and Google Calendar to work as your
            chief of staff.
          </p>

          <ul className="space-y-4 mb-8">
            {permissions.map(({ title, desc }) => (
              <li key={title} className="flex items-start gap-3">
                <span className="mt-0.5 flex-shrink-0 w-5 h-5 rounded-full bg-indigo-600/20 border border-indigo-500/40 flex items-center justify-center">
                  <svg
                    viewBox="0 0 12 12"
                    width={9}
                    height={9}
                    fill="none"
                    stroke="#818cf8"
                    strokeWidth={2}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden
                  >
                    <polyline points="2 6 5 9 10 3" />
                  </svg>
                </span>
                <span className="text-sm leading-snug">
                  <span className="block font-medium text-fg">{title}</span>
                  <span className="block text-fg-subtle">{desc}</span>
                </span>
              </li>
            ))}
          </ul>

          {(requestError || initialError) && (
            <p className="mb-6 rounded-lg bg-red-900/40 border border-red-700/50 px-4 py-3 text-sm text-red-300">
              {requestError ?? initialError}
            </p>
          )}

          <button
            onClick={handleConnect}
            disabled={loading}
            className="flex items-center justify-center gap-2 w-full rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-60 disabled:cursor-wait transition-colors duration-150 px-5 py-3.5 text-sm font-semibold text-white"
          >
            {loading ? (
              <>
                <svg
                  className="animate-spin"
                  width={15}
                  height={15}
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={2.5}
                  aria-hidden
                >
                  <path d="M21 12a9 9 0 1 1-6.219-8.56" />
                </svg>
                Redirecting to Google…
              </>
            ) : (
              "Connect Gmail & Calendar"
            )}
          </button>

          <div className="mt-6 pt-6 border-t border-line/60">
            <p className="text-xs text-fg-subtle text-center leading-relaxed">
              You can revoke access at any time from your Google account
              settings.
            </p>
          </div>
        </div>
      </div>
    </main>
  );
}
