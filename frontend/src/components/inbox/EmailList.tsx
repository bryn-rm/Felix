"use client";

import { Inbox } from "lucide-react";
import { EmailCard } from "@/components/inbox/EmailCard";
import { useEmails } from "@/hooks/useEmails";
import { Button, EmptyState, Skeleton } from "@/components/ui";

interface EmailListProps {
  category?: string;
  search?: string;
}

// Emails render as divided rows inside one surface, not a stack of cards.
const LIST = "divide-y divide-line/60 overflow-hidden rounded-container border border-line/60 bg-surface-raised";

function SkeletonRow() {
  return (
    <div className="flex items-start gap-3 px-4 py-3">
      <Skeleton className="h-9 w-9 shrink-0 rounded-full" />
      <div className="flex-1 space-y-2 py-0.5">
        <Skeleton className="h-3 w-1/3" />
        <Skeleton className="h-3 w-2/3" />
        <Skeleton className="h-2.5 w-1/2" />
      </div>
      <Skeleton className="h-4 w-12" />
    </div>
  );
}

export function EmailList({ category, search = "" }: EmailListProps) {
  const { emails, isLoading, error, hasMore, loadMore } = useEmails({
    category,
    search,
    limit: 25,
  });
  const needle = search.trim();

  if (isLoading) {
    return (
      <div className={LIST}>
        {Array.from({ length: 5 }).map((_, i) => (
          <SkeletonRow key={i} />
        ))}
      </div>
    );
  }

  if (error) {
    return (
      <EmptyState
        title="Could not load emails."
        action={<Button onClick={() => window.location.reload()}>Retry</Button>}
      />
    );
  }

  if (emails.length === 0) {
    return (
      <EmptyState
        icon={Inbox}
        title={needle ? "No emails match your search." : "No emails in this category."}
      />
    );
  }

  return (
    <div className="space-y-3">
      <div className={LIST}>
        {emails.map((email) => (
          <EmailCard key={email.id} email={email} />
        ))}
      </div>

      {hasMore && (
        <div className="text-center">
          <Button variant="secondary" onClick={loadMore}>
            Load more
          </Button>
        </div>
      )}
    </div>
  );
}
