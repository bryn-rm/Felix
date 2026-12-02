import { afterEach, expect, it, vi } from "vitest";
import type { AssistItem, Snapshot } from "../src/api/types";
import { ApiError, apiPost } from "../src/api/client";
import {
  ENVELOPE_TTL_MS,
  classify,
  findAnswer,
  loadEnvelope,
  mergeItems,
  newPayload,
  remainingAsks,
  samePayload,
  saveEnvelope,
} from "../src/ask";
import { fakeChrome } from "./fakeChrome";

afterEach(() => vi.unstubAllGlobals());

const item = (over: Partial<AssistItem>): AssistItem => ({
  id: "i",
  kind: "answer",
  source: "ask",
  question: "Q?",
  title: "T",
  body: "B",
  transcript_ts: null,
  dismissed: false,
  request_id: null,
  answer_type: null,
  depth: null,
  parent_item_id: null,
  expansion_options: [],
  created_at: "",
  ...over,
});

it.each([
  ["ask_busy", "uncertain"],
  ["ask_failed", "retryable"],
  ["ask_cooldown", "retryable"],
  ["ask_limit", "closed"],
  ["ai_budget", "closed"],
  ["invalid_request", "rejected"],
  [undefined, "retryable"], // an older server without codes
])("maps 400 %s to %s", (code, kind) => {
  expect(classify(new ApiError(400, code, "msg")).kind).toBe(kind);
});

it("waits before reconciling a busy refusal and before retrying a cooldown", () => {
  expect(classify(new ApiError(400, "ask_busy"))).toMatchObject({ wait: 3000 });
  expect(classify(new ApiError(400, "ask_cooldown"))).toMatchObject({ after: 2000 });
});

it("treats an unknown outcome as uncertain, never as safe to resend", () => {
  for (const error of [
    new DOMException("timed out", "TimeoutError"),
    new TypeError("Failed to fetch"),
    new ApiError(500),
    new ApiError(502),
    new ApiError(404), // the meeting ended; an earlier attempt may be saved
  ])
    expect(classify(error).kind).toBe("uncertain");
  // Refused before any work: nothing can exist.
  expect(classify(new ApiError(429)).kind).toBe("retryable");
  expect(classify(new ApiError(422)).kind).toBe("rejected");
});

it("mints one id per logical ask and treats any edit as a new ask", () => {
  const a = newPayload("  What did we agree?  ");
  const b = newPayload("What did we agree?");
  expect(a.question).toBe("What did we agree?");
  expect(a.request_id).not.toBe(b.request_id);
  expect(samePayload(a, b)).toBe(true);
  expect(samePayload(a, newPayload("What did we agree? "))).toBe(true);
  expect(samePayload(a, newPayload("What did they agree?"))).toBe(false);
  const expand = (focus: string) =>
    newPayload("Q", { intent: "expand", parentItemId: "p", focus });
  expect(samePayload(expand("code"), expand("code"))).toBe(true);
  expect(samePayload(expand("code"), expand("scale"))).toBe(false);
  expect(samePayload(expand("code"), newPayload("Q"))).toBe(false);
});

it("reconciles against dismissed answers too, so they are not asked again", () => {
  const snapshot = {
    items: [item({ id: "x", request_id: "r-1", dismissed: true })],
  } as Snapshot;
  expect(findAnswer(snapshot, "r-1")?.id).toBe("x");
  expect(findAnswer(snapshot, "r-2")).toBeNull();
});

it("counts only asks against the meeting allowance", () => {
  expect(
    remainingAsks([
      item({ source: "ask" }),
      item({ source: "ask", dismissed: true }),
      item({ source: "proactive" }),
    ]),
  ).toBe(18);
  expect(remainingAsks(Array(25).fill(item({})))).toBe(0);
});

it("lets server rows win, fills the gap with local answers, then filters", () => {
  const merged = mergeItems(
    [item({ id: "a" }), item({ id: "b", dismissed: true }), item({ id: "c" })],
    [item({ id: "b" }), item({ id: "d" })],
    new Set(["c"]),
  );
  // b's server row is dismissed, so the local copy cannot resurrect it.
  expect(merged.map((i) => i.id)).toEqual(["a", "d"]);
});

it("keeps one envelope per user and window, scoped to the meeting and expiry", async () => {
  const { chrome, values } = fakeChrome();
  const payload = newPayload("Q?");
  await saveEnvelope("u", "m-1", payload, 1_000);
  expect(values["felix.ask.u.7"]).toMatchObject({ meeting: "m-1", payload });
  expect(await loadEnvelope("u", "m-1", 2_000)).toMatchObject({ payload });
  expect(await loadEnvelope("other", "m-1", 2_000)).toBeNull();

  chrome.windows.getCurrent.mockResolvedValue({ id: 8 });
  expect(await loadEnvelope("u", "m-1", 2_000)).toBeNull();
  chrome.windows.getCurrent.mockResolvedValue({ id: 7 });

  // A different meeting in this window: the old ask is forgotten.
  expect(await loadEnvelope("u", "m-2", 2_000)).toBeNull();
  expect(values["felix.ask.u.7"]).toBeUndefined();

  await saveEnvelope("u", "m-1", payload, 1_000);
  expect(await loadEnvelope("u", "m-1", 1_000 + ENVELOPE_TTL_MS)).toBeNull();
  expect(values["felix.ask.u.7"]).toBeUndefined();
});

it("posts JSON, resends once after an auth 401, and reads the error envelope", async () => {
  const { chrome } = fakeChrome();
  chrome.runtime.sendMessage.mockResolvedValue({
    ok: true,
    value: { id: "u", token: "t" },
  });
  const http = vi
    .fn()
    .mockResolvedValueOnce(new Response("", { status: 401 }))
    .mockResolvedValueOnce(
      Response.json({ code: "ask_limit", message: "Limit." }, { status: 400 }),
    );
  vi.stubGlobal("fetch", http);

  const error = await apiPost("/x", { a: 1 }, "u", new AbortController().signal).catch(
    (e) => e,
  );

  expect(http).toHaveBeenCalledTimes(2);
  const [url, init] = http.mock.calls[1];
  expect(url).toBe("https://api.example.test/x");
  expect(init).toMatchObject({ method: "POST", body: '{"a":1}' });
  expect(init.headers["Content-Type"]).toBe("application/json");
  expect(error).toMatchObject({ status: 400, code: "ask_limit", detail: "Limit." });
  // The second token request names the rejected one, forcing a refresh.
  expect(chrome.runtime.sendMessage.mock.calls[1][0]).toMatchObject({
    rejected: "t",
  });
});
