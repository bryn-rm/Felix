import { Loader2 } from "lucide-react";
import { cn } from "@/lib/cn";

const SIZES = { sm: "h-3.5 w-3.5", md: "h-5 w-5" } as const;

interface SpinnerProps {
  size?: keyof typeof SIZES;
  /** Announced to screen readers. Omit when the surrounding control already says it is busy. */
  label?: string;
  className?: string;
}

export function Spinner({ size = "sm", label, className }: SpinnerProps) {
  return (
    <Loader2
      className={cn("shrink-0 animate-spin motion-reduce:animate-none", SIZES[size], className)}
      {...(label ? { role: "status", "aria-label": label } : { "aria-hidden": true })}
    />
  );
}
