import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/lib/cn";

interface PageHeaderProps {
  title: ReactNode;
  description?: ReactNode;
  /** Buttons shown on the right. */
  actions?: ReactNode;
  /** Link back to the parent page, shown above the title. */
  back?: { href: string; label: string };
  /** Shown before the title, e.g. a contact's avatar. */
  leading?: ReactNode;
  className?: string;
}

export function PageHeader({ title, description, actions, back, leading, className }: PageHeaderProps) {
  return (
    <header className={cn("space-y-3", className)}>
      {back && (
        <Link
          href={back.href}
          className="inline-flex items-center gap-1.5 text-body text-fg-muted transition-colors duration-state hover:text-fg"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden />
          {back.label}
        </Link>
      )}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex min-w-0 items-start gap-4">
          {leading}
          <div className="min-w-0">
            <h1 className="break-words font-serif text-title text-fg">{title}</h1>
            {description && <div className="mt-1 text-body text-fg-muted">{description}</div>}
          </div>
        </div>
        {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
      </div>
    </header>
  );
}
