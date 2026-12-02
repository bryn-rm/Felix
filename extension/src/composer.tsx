// Adapted from frontend/src/components/meetings/AssistComposer.tsx: Enter
// sends, Shift+Enter adds a line, and a failed send restores the question
// without overwriting a newer draft.
import { useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { ASK_MAX_CHARS } from "./ask";

export function Composer({
  onAsk,
  pending,
  disabledReason,
}: {
  onAsk: (question: string) => Promise<boolean>;
  pending: boolean;
  /** Set when asking is unavailable; shown in place of the send action. */
  disabledReason: string | null;
}) {
  const [question, setQuestion] = useState("");
  // State updates land after a render; this blocks a second Enter before then.
  const sending = useRef(false);
  const blocked = pending || disabledReason !== null;

  async function send() {
    if (blocked || sending.current || !question.trim()) return;
    const submitted = question;
    sending.current = true;
    setQuestion("");
    try {
      if (!(await onAsk(submitted)))
        setQuestion((current) => current || submitted);
    } finally {
      sending.current = false;
    }
  }
  function submit(event: FormEvent) {
    event.preventDefault();
    void send();
  }
  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing)
      return;
    event.preventDefault();
    void send();
  }
  return (
    <form className="composer" onSubmit={submit}>
      {disabledReason && <p className="meta">{disabledReason}</p>}
      <div>
        <textarea
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          onKeyDown={onKeyDown}
          maxLength={ASK_MAX_CHARS}
          rows={2}
          placeholder="Ask Felix…"
          aria-label="Ask Felix a question"
          aria-busy={pending}
          disabled={disabledReason !== null}
        />
        <button disabled={blocked || !question.trim()}>
          {pending ? "Asking…" : "Ask"}
        </button>
      </div>
    </form>
  );
}
