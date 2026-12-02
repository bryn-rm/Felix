// Adapted from frontend/src/components/meetings/AssistMarkdown.tsx and
// AssistCard.tsx. Keep the parsing identical (tests/cards.test.tsx mirrors
// frontend/src/__tests__/AssistMarkdown.test.tsx): no links, no raw HTML.
// Styling is plain CSS here instead of Tailwind.
import { Fragment, type ReactNode } from "react";
import type { AssistItem } from "./api/types";

function inline(text: string): ReactNode[] {
  return text
    .split(/(`[^`]+`|\*\*[^*]+\*\*)/g)
    .filter(Boolean)
    .map((part, index) => {
      if (part.startsWith("`") && part.endsWith("`"))
        return <code key={index}>{part.slice(1, -1)}</code>;
      if (part.startsWith("**") && part.endsWith("**"))
        return <strong key={index}>{part.slice(2, -2)}</strong>;
      return <Fragment key={index}>{part}</Fragment>;
    });
}

/** Small, deliberately HTML-free Markdown renderer for live-assist cards. */
export function AssistMarkdown({ body }: { body: string }) {
  // The trailing alternative catches a fence the model never closed (a cut-off
  // answer), so the remainder keeps its indentation as code.
  const blocks = body.split(/(```[\s\S]*?```|```[\s\S]*$)/g).filter(Boolean);
  return (
    <div className="md">
      {blocks.map((block, blockIndex) => {
        if (block.startsWith("```")) {
          const closed = block.length > 3 && block.endsWith("```");
          const raw = closed ? block.slice(3, -3) : block.slice(3);
          const newline = raw.indexOf("\n");
          const language = newline >= 0 ? raw.slice(0, newline).trim() : "";
          // Strip surrounding blank lines only; trimming would eat the first
          // line's indentation.
          const code = (newline >= 0 ? raw.slice(newline + 1) : raw)
            .replace(/^\n+/, "")
            .replace(/\s+$/, "");
          if (!code) return null;
          return (
            <div key={blockIndex} className="code">
              {language && <div className="lang">{language}</div>}
              <pre tabIndex={0}>
                <code>{code}</code>
              </pre>
            </div>
          );
        }
        return block.split("\n").map((line, lineIndex) => {
          const trimmed = line.trim();
          const key = blockIndex + "-" + lineIndex;
          if (!trimmed) return null;
          const heading = /^(#{1,3})\s+(.+)$/.exec(trimmed);
          if (heading)
            return (
              <p key={key} className="heading">
                {inline(heading[2])}
              </p>
            );
          const bullet = /^[-*]\s+(.+)$/.exec(trimmed);
          const ordered = /^\d+\.\s+(.+)$/.exec(trimmed);
          if (bullet || ordered)
            return (
              <div key={key} className="li">
                <span aria-hidden="true">
                  {ordered ? trimmed.split(".")[0] + "." : "•"}
                </span>
                <span>{inline((bullet ?? ordered)![1])}</span>
              </div>
            );
          return <p key={key}>{inline(trimmed)}</p>;
        });
      })}
    </div>
  );
}

const KIND_LABEL: Record<AssistItem["kind"], string> = {
  context: "Context",
  answer: "Answer",
  fact: "Fact",
  contradiction: "Heads up",
  follow_up: "Follow-up",
};

export function formatTs(ts: number | null): string | null {
  if (ts === null || ts === undefined || !Number.isFinite(ts)) return null;
  const total = Math.max(0, Math.floor(ts));
  return Math.floor(total / 60) + ":" + String(total % 60).padStart(2, "0");
}

// The concise card already carries a simple implementation, so "code" means
// the full one; label the buttons by what they add.
const EXPANSION_LABEL: Record<string, string> = {
  code: "Full solution",
  walkthrough: "Walk through",
  edge_cases: "Edge cases",
  architecture: "Architecture",
  scale: "Scale",
  tradeoffs: "Trade-offs",
};

export function AssistCard({
  item,
  onDismiss,
  onExpand,
  busy = false,
}: {
  item: AssistItem;
  /** Omitted when the meeting has ended or state can't be verified. */
  onDismiss?: (id: string) => void;
  onExpand?: (
    question: string,
    options: { intent: "expand"; parentItemId: string; focus: string },
  ) => void;
  busy?: boolean;
}) {
  const kind = KIND_LABEL[item.kind] ? item.kind : "context";
  const ts = formatTs(item.transcript_ts);
  return (
    <article className="card">
      <div className="card-meta">
        <span className={"kind kind-" + kind}>{KIND_LABEL[kind]}</span>
        {ts && <span>{ts}</span>}
        {item.source === "ask" && <span>Your question</span>}
        {onDismiss && (
          <button
            className="dismiss"
            onClick={() => onDismiss(item.id)}
            aria-label="Dismiss on all your Felix devices"
            title="Dismiss on all your Felix devices"
          >
            ×
          </button>
        )}
      </div>
      {item.question && <p className="question">“{item.question}”</p>}
      <h3>{item.title}</h3>
      <AssistMarkdown body={item.body} />
      {onExpand && !!item.expansion_options?.length && (
        <div className="expand">
          {/* Only the options the card itself offers. */}
          {item.expansion_options.map((focus) => (
            <button
              key={focus}
              type="button"
              disabled={busy}
              onClick={() =>
                onExpand(item.question ?? item.title, {
                  intent: "expand",
                  parentItemId: item.id,
                  focus,
                })
              }
            >
              {EXPANSION_LABEL[focus] ?? focus.replace("_", " ")}
            </button>
          ))}
        </div>
      )}
    </article>
  );
}
