import { cn } from "@/lib/cn";
import type { Tone } from "./Badge";

const DOT_TONES: Record<Tone, string> = {
  neutral: "bg-fg-muted",
  accent: "bg-accent-light",
  warn: "bg-warn",
  danger: "bg-danger",
  success: "bg-success",
};

interface StatusDotProps {
  tone: Tone;
  /** What the colour means ("Urgent"); read by screen readers and shown on hover. */
  label: string;
  className?: string;
}

export function StatusDot({ tone, label, className }: StatusDotProps) {
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      className={cn("inline-block h-2 w-2 shrink-0 rounded-full", DOT_TONES[tone], className)}
    />
  );
}
