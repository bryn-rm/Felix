import type { ReactNode } from "react";
import { cn } from "@/lib/cn";

interface SectionLabelProps {
  as?: "h2" | "h3" | "p";
  className?: string;
  children: ReactNode;
}

/** Quiet sentence-case heading above a group. Replaces the uppercase eyebrows. */
export function SectionLabel({ as: Tag = "h2", className, children }: SectionLabelProps) {
  return <Tag className={cn("text-supporting font-medium text-fg-muted", className)}>{children}</Tag>;
}
