import { cn } from "@/lib/cn";

/** Placeholder block for a loading layout; size it with className (e.g. "h-4 w-32"). */
export function Skeleton({ className }: { className?: string }) {
  return (
    <div
      aria-hidden
      className={cn("animate-pulse rounded-element bg-line/50 motion-reduce:animate-none", className)}
    />
  );
}
