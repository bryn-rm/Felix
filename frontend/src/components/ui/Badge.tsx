import type { ReactNode } from "react";
import { cn } from "@/lib/cn";

export const TONES = ["neutral", "accent", "warn", "danger", "success"] as const;
export type Tone = (typeof TONES)[number];

const BADGE_TONES: Record<Tone, string> = {
  neutral: "bg-line/60 text-fg-muted",
  accent: "bg-accent/15 text-accent-light",
  warn: "bg-warn/15 text-warn",
  danger: "bg-danger/15 text-danger",
  success: "bg-success/15 text-success",
};

interface BadgeProps {
  tone?: Tone;
  className?: string;
  children: ReactNode;
}

/** For counts and enumerated states (e.g. triage category) only. */
export function Badge({ tone = "neutral", className, children }: BadgeProps) {
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-full px-2 py-0.5 text-supporting font-medium",
        BADGE_TONES[tone],
        className,
      )}
    >
      {children}
    </span>
  );
}
