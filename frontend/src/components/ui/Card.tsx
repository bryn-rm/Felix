import type { HTMLAttributes } from "react";
import { cn } from "@/lib/cn";

/** A discrete item (briefing, Next up, a project tile). Lists of items render as divided rows instead. */
export function Card({ className, ...rest }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn("rounded-container border border-line/60 bg-surface-raised p-4", className)}
      {...rest}
    />
  );
}
