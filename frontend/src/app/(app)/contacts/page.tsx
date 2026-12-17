"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import useSWR from "swr";
import { Search, Star } from "lucide-react";
import { api } from "@/lib/api";
import type { Contact } from "@/lib/types";
import { EmptyState, PageHeader, Skeleton } from "@/components/ui";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type SortKey = "strength" | "last_contacted" | "alpha";

const AVATAR_PALETTE = [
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

function avatarColor(email: string): string {
  let hash = 0;
  for (const ch of email) hash = ((hash * 31) + ch.charCodeAt(0)) & 0xffff;
  return AVATAR_PALETTE[hash % AVATAR_PALETTE.length];
}

function initials(name: string | null, email: string): string {
  if (name) {
    const parts = name.trim().split(/\s+/);
    if (parts.length >= 2)
      return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
    return parts[0].slice(0, 2).toUpperCase();
  }
  return email.slice(0, 2).toUpperCase();
}

function formatDate(iso: string | null): string {
  if (!iso) return "Never";
  return new Date(iso).toLocaleDateString("en", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

function strengthColor(score: number): string {
  if (score >= 0.7) return "bg-emerald-500";
  if (score >= 0.4) return "bg-amber-500";
  return "bg-red-500";
}

// ---------------------------------------------------------------------------
// Contact row
// ---------------------------------------------------------------------------

function ContactRow({ contact }: { contact: Contact }) {
  const bg = avatarColor(contact.email);
  const init = initials(contact.name, contact.email);
  const pct = Math.round(contact.relationship_strength * 100);
  const bar = strengthColor(contact.relationship_strength);

  return (
    <Link
      href={`/contacts/${encodeURIComponent(contact.email)}`}
      className="flex items-center gap-3 px-4 py-3 transition-colors duration-state hover:bg-line/30"
    >
      <div
        className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-xs font-bold text-white ${bg}`}
      >
        {init}
      </div>

      {/* Name / email / company */}
      <div className="min-w-0 flex-1">
        <p className="flex items-center gap-1.5 truncate text-sm font-semibold text-fg">
          {contact.name ?? contact.email}
          {contact.vip && (
            <Star className="h-3.5 w-3.5 shrink-0 fill-amber-400 text-amber-400" aria-label="VIP" />
          )}
        </p>
        <p className="truncate text-xs text-fg-subtle">
          {[contact.name && contact.email, contact.company].filter(Boolean).join(" · ")}
        </p>
      </div>

      {/* Relationship strength */}
      <div className="hidden w-28 shrink-0 space-y-1 sm:block" title="Relationship strength">
        <div className="text-right text-xs font-medium text-fg-muted">{pct}%</div>
        <div className="h-1.5 w-full overflow-hidden rounded-full bg-line">
          <div
            className={`h-full rounded-full transition-all ${bar}`}
            style={{ width: `${pct}%` }}
          />
        </div>
      </div>

      {/* Last contacted */}
      <p className="w-24 shrink-0 text-right text-xs text-fg-subtle">
        {formatDate(contact.last_contacted)}
      </p>
    </Link>
  );
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export default function ContactsPage() {
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<SortKey>("strength");

  const { data, isLoading, error } = useSWR<{ contacts: Contact[]; count: number }>(
    "/contacts",
    (url: string) => api.get<{ contacts: Contact[]; count: number }>(url),
  );

  const contacts = useMemo(() => {
    let list = data?.contacts ?? [];

    if (search.trim()) {
      const q = search.toLowerCase();
      list = list.filter(
        (c) =>
          c.email.toLowerCase().includes(q) ||
          (c.name?.toLowerCase().includes(q) ?? false),
      );
    }

    return [...list].sort((a, b) => {
      if (sort === "strength")
        return b.relationship_strength - a.relationship_strength;
      if (sort === "last_contacted") {
        const at = a.last_contacted ? new Date(a.last_contacted).getTime() : 0;
        const bt = b.last_contacted ? new Date(b.last_contacted).getTime() : 0;
        return bt - at;
      }
      // alpha
      return (a.name ?? a.email)
        .toLowerCase()
        .localeCompare((b.name ?? b.email).toLowerCase());
    });
  }, [data, search, sort]);

  return (
    <div className="flex flex-1 flex-col gap-4">
      <PageHeader
        title="Contacts"
        description={data && `${data.count} contact${data.count !== 1 ? "s" : ""}`}
      />

      {/* Search + sort toolbar */}
      <div className="flex gap-3">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-fg-subtle" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search by name or email…"
            className="w-full rounded-lg border border-line-strong bg-surface-overlay py-2 pl-9 pr-3 text-sm text-fg placeholder:text-fg-subtle focus:border-indigo-500 focus:outline-none"
          />
        </div>

        <select
          value={sort}
          onChange={(e) => setSort(e.target.value as SortKey)}
          className="rounded-lg border border-line-strong bg-surface-overlay px-3 py-2 text-sm text-fg-muted focus:border-indigo-500 focus:outline-none"
        >
          <option value="strength">Relationship Strength</option>
          <option value="last_contacted">Last Contacted</option>
          <option value="alpha">Alphabetical</option>
        </select>
      </div>

      {/* Loading skeletons */}
      {isLoading && (
        <div className="space-y-2">
          {Array.from({ length: 6 }).map((_, i) => (
            <Skeleton key={i} className="h-14" />
          ))}
        </div>
      )}

      {/* Error */}
      {error && (
        <p className="text-sm text-red-400">
          Failed to load contacts: {(error as Error).message}
        </p>
      )}

      {/* Empty */}
      {!isLoading && !error && contacts.length === 0 && (
        <EmptyState
          className="flex-1 justify-center"
          title={search ? "No contacts match your search." : "No contacts yet"}
          description={search ? undefined : "People you email with appear here as Felix reads your inbox."}
        />
      )}

      {/* Grid */}
      {!isLoading && !error && contacts.length > 0 && (
        <div className="divide-y divide-line/60 overflow-hidden rounded-container border border-line/60 bg-surface-raised">
          {contacts.map((c) => (
            <ContactRow key={c.email} contact={c} />
          ))}
        </div>
      )}
    </div>
  );
}
