"use client";

import { useState } from "react";
import { useFollowUps, type FollowUpFilter } from "@/hooks/useFollowUps";
import { FollowUpCard } from "@/components/follow-ups/FollowUpCard";
import { EmptyState, PageHeader, Skeleton } from "@/components/ui";

const TABS: { label: string; value: FollowUpFilter }[] = [
  { label: "All", value: "all" },
  { label: "Overdue", value: "overdue" },
  { label: "Waiting", value: "waiting" },
  { label: "Closed", value: "closed" },
];

export default function FollowUpsPage() {
  const [filter, setFilter] = useState<FollowUpFilter>("all");
  const { followUps, counts, isLoading, error, mutate } = useFollowUps(filter);

  return (
    <div className="flex flex-1 flex-col gap-4">
      <PageHeader title="Follow-ups" />

      {/* Filter tabs */}
      <div className="flex w-fit gap-1 rounded-lg border border-line/60 bg-surface-raised p-1">
        {TABS.map(({ label, value }) => {
          const count = counts[value];
          const active = filter === value;
          return (
            <button
              key={value}
              onClick={() => setFilter(value)}
              className={[
                "flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium transition-colors",
                active
                  ? "bg-line text-fg"
                  : "text-fg-muted hover:text-fg",
              ].join(" ")}
            >
              {label}
              {count > 0 && (
                <span
                  className={[
                    "rounded-full px-1.5 py-0.5 text-xs font-semibold leading-none",
                    value === "overdue"
                      ? "bg-red-500 text-white"
                      : "bg-line-strong text-fg-muted",
                  ].join(" ")}
                >
                  {count}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {/* Loading skeletons */}
      {isLoading && (
        <div className="space-y-3">
          {[1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-28 rounded-container" />
          ))}
        </div>
      )}

      {/* Error */}
      {error && (
        <p className="text-sm text-red-400">
          Failed to load follow-ups: {error.message}
        </p>
      )}

      {/* Empty state */}
      {!isLoading && !error && followUps.length === 0 && (
        <EmptyState
          className="flex-1 justify-center"
          title="No follow-ups"
          description={
            filter !== "all"
              ? `No ${filter} follow-ups right now.`
              : "Emails you send that are still waiting on a reply appear here."
          }
        />
      )}

      {/* List */}
      {!isLoading && !error && followUps.length > 0 && (
        <div className="divide-y divide-line/60 rounded-container border border-line/60 bg-surface-raised">
          {followUps.map((fu) => (
            <FollowUpCard key={fu.id} followUp={fu} onUpdate={mutate} />
          ))}
        </div>
      )}
    </div>
  );
}
