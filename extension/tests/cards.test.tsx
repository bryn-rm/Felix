import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { AssistItem } from "../src/api/types";
import { AssistCard, AssistMarkdown, formatTs } from "../src/cards";

// Mirrors frontend/src/__tests__/AssistMarkdown.test.tsx.
const render = (body: string) => renderToStaticMarkup(<AssistMarkdown body={body} />);
const code = (html: string) =>
  /<pre[^>]*><code>([\s\S]*?)<\/code><\/pre>/.exec(html)?.[1];

it("preserves indentation on every line of a fenced block", () => {
  expect(code(render("```python\n    if x:\n        return 1\n```"))).toBe(
    "    if x:\n        return 1",
  );
});

it("renders a fence the model never closed as code, not prose", () => {
  const html = render("**Approach** Hash map.\n```python\ndef f():\n    return 1");
  expect(html).toContain("<strong>Approach</strong>");
  expect(code(html)).toBe("def f():\n    return 1");
});

it("renders headings, bullets, and inline code around a block", () => {
  const html = render(
    "## Clarify\n- Sorted input? (assume no)\n\n```js\nlet a = 1;\n```",
  );
  expect(html).toContain("Clarify");
  expect(html).toContain("Sorted input? (assume no)");
  expect(code(html)).toBe("let a = 1;");
});

it("never renders model output as markup or links", () => {
  const html = render(
    '<img src=x onerror=alert(1)> [click](https://evil.test) <a href="x">y</a>',
  );
  expect(html).not.toMatch(/<img|<a /);
  expect(html).toContain("&lt;img");
});

it("shows kind, timestamp, question and title on a card", () => {
  const item: AssistItem = {
    id: "1", kind: "contradiction", source: "ask", question: "Is it Friday?",
    title: "Renewal moved", body: "Now **Monday**.", transcript_ts: 75.9,
    dismissed: false, request_id: "r", answer_type: null, depth: null,
    parent_item_id: null, expansion_options: [], created_at: "",
  };
  const html = renderToStaticMarkup(<AssistCard item={item} />);
  for (const text of ["Heads up", "1:15", "Your question", "Is it Friday?", "Renewal moved"])
    expect(html).toContain(text);
  expect(formatTs(null)).toBeNull();
});
