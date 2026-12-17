import { notFound } from "next/navigation";
import { Inbox, RefreshCw, Trash2 } from "lucide-react";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  IconButton,
  PageHeader,
  SectionLabel,
  Skeleton,
  Spinner,
  StatusDot,
  TONES,
} from "@/components/ui";

// Development-only showcase of every components/ui variant.
const VARIANTS = ["primary", "secondary", "ghost", "danger"] as const;
const SIZES = ["sm", "md"] as const;

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="space-y-3">
      <SectionLabel>{title}</SectionLabel>
      {children}
    </section>
  );
}

export default function UiShowcasePage() {
  if (process.env.NODE_ENV === "production") notFound();

  return (
    <div className="mx-auto max-w-4xl space-y-10 p-6">
      <PageHeader
        title="UI components"
        description="Every variant in components/ui. Development builds only."
        actions={<Button size="sm">Primary action</Button>}
      />

      <Section title="Button">
        {SIZES.map((size) => (
          <div key={size} className="flex flex-wrap items-center gap-3">
            {VARIANTS.map((variant) => (
              <Button key={variant} variant={variant} size={size}>
                {variant} {size}
              </Button>
            ))}
            <Button size={size} loading>
              Saving
            </Button>
            <Button size={size} variant="secondary" disabled>
              Disabled
            </Button>
          </div>
        ))}
      </Section>

      <Section title="IconButton">
        {SIZES.map((size) => (
          <div key={size} className="flex items-center gap-3">
            {VARIANTS.map((variant) => (
              <IconButton
                key={variant}
                variant={variant}
                size={size}
                label={`Refresh (${variant} ${size})`}
                icon={<RefreshCw className="h-4 w-4" />}
              />
            ))}
            <IconButton size={size} variant="danger" label="Delete" icon={<Trash2 className="h-4 w-4" />} disabled />
          </div>
        ))}
      </Section>

      <Section title="Badge and StatusDot">
        <div className="flex flex-wrap items-center gap-3">
          {TONES.map((tone) => (
            <Badge key={tone} tone={tone}>
              {tone}
            </Badge>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-4 text-body text-fg-muted">
          {TONES.map((tone) => (
            <span key={tone} className="inline-flex items-center gap-2">
              <StatusDot tone={tone} label={tone} /> {tone}
            </span>
          ))}
        </div>
      </Section>

      <Section title="Card">
        <Card>
          <p className="text-section text-fg">Card title</p>
          <p className="mt-1 text-body text-fg-muted">Cards hold one discrete item, like the briefing or Next up.</p>
        </Card>
      </Section>

      <Section title="Type scale">
        <p className="font-serif text-display text-fg">Display, serif</p>
        <p className="text-title text-fg">Page title</p>
        <p className="text-section text-fg">Section title</p>
        <p className="text-body text-fg">Body text</p>
        <p className="text-supporting text-fg-muted">Supporting text</p>
      </Section>

      <Section title="Loading">
        <div className="flex items-center gap-4 text-fg-muted">
          <Spinner />
          <Spinner size="md" label="Loading" />
        </div>
        <div className="space-y-2">
          <Skeleton className="h-4 w-48" />
          <Skeleton className="h-4 w-72" />
          <Skeleton className="h-24 w-full rounded-container" />
        </div>
      </Section>

      <Section title="EmptyState">
        <Card className="p-0">
          <EmptyState
            icon={Inbox}
            title="No commitments yet"
            description="Commitments from meetings and emails appear here."
            action={<Button variant="secondary" size="sm">Scan inbox</Button>}
          />
        </Card>
      </Section>
    </div>
  );
}
