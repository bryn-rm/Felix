// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AssistItem, Snapshot } from "../src/api/types";
import type { Envelope } from "../src/ask";
import { useAsk, useDismiss } from "../src/useAsk";
import { fakeChrome } from "./fakeChrome";

const MEETING = "ee59d0f4-1234-1234-1234-123456789abc";
const answer = (requestId: string, over: Partial<AssistItem> = {}): AssistItem => ({
  id: "item-" + requestId,
  kind: "answer",
  source: "ask",
  question: "Q?",
  title: "Answer",
  body: "Body",
  transcript_ts: null,
  dismissed: false,
  request_id: requestId,
  answer_type: null,
  depth: null,
  parent_item_id: null,
  expansion_options: [],
  created_at: "",
  ...over,
});
const snap = (
  items: AssistItem[] = [],
  status: Snapshot["meeting"]["status"] = "recording",
) =>
  ({
    meeting: { id: MEETING, status, source: "browser_capture" },
    items,
    capture_attached: true,
  }) as Snapshot;
const fail = (code: string, message = "msg", status = 400) =>
  Response.json({ code, message }, { status });

let fake: ReturnType<typeof fakeChrome>;
let http: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fake = fakeChrome();
  fake.chrome.runtime.sendMessage.mockResolvedValue({
    ok: true,
    value: { id: "u", token: "t" },
  });
  http = vi.fn();
  vi.stubGlobal("fetch", http);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function mount(snapshot: Snapshot | null = snap()) {
  const refresh = vi.fn();
  const props = { meeting: MEETING, user: "u", snapshot, seq: 1, refresh };
  const hook = renderHook((p) => useAsk(p), { initialProps: props });
  return {
    ...hook,
    refresh,
    // Simulate the poller delivering a newer snapshot.
    poll: (next: Snapshot) => {
      props.seq++;
      props.snapshot = next;
      hook.rerender({ ...props });
    },
  };
}
const body = (call = 0) => JSON.parse(http.mock.calls[call][1].body);
const envelope = () => fake.values["felix.ask.u.7"] as Envelope | undefined;
const flush = () => act(async () => {});

it("sends the full payload once, adds the answer, clears the envelope and refreshes", async () => {
  http.mockImplementation(async (_url, init) =>
    Response.json({ item: answer(JSON.parse(init.body).request_id) }),
  );
  const h = mount();
  await flush();
  let results: boolean[] = [];
  await act(async () => {
    // A double submit sends one request.
    results = await Promise.all([
      h.result.current.ask("  What did we agree?  "),
      h.result.current.ask("What did we agree?"),
    ]);
  });
  expect(results).toEqual([true, false]);
  expect(http).toHaveBeenCalledTimes(1);
  expect(http.mock.calls[0][0]).toBe(
    "https://api.example.test/meetings/" + MEETING + "/assist/ask",
  );
  expect(body()).toEqual({
    question: "What did we agree?",
    request_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
    intent: "answer",
    parent_item_id: null,
    focus: null,
  });
  expect(h.result.current.answers).toHaveLength(1);
  expect(h.result.current.problem).toBeNull();
  expect(envelope()).toBeUndefined();
  expect(h.refresh).toHaveBeenCalled();
});

it("on a timeout keeps the ask, offers no retry, and resolves from a saved answer", async () => {
  http.mockRejectedValue(new DOMException("timed out", "TimeoutError"));
  const h = mount();
  await flush();
  await act(async () => void (await h.result.current.ask("Q?")));
  const id = body().request_id;
  expect(h.result.current.problem).toMatchObject({ kind: "uncertain" });
  expect(h.result.current.canRetry).toBe(false);
  expect(envelope()).toMatchObject({ meeting: MEETING, payload: { request_id: id } });

  // The answer had been saved after all (here already dismissed elsewhere).
  h.poll(snap([answer(id, { dismissed: true })]));
  expect(h.result.current.problem).toBeNull();
  await flush();
  expect(envelope()).toBeUndefined();
  expect(http).toHaveBeenCalledTimes(1);
});

it("offers Retry with the same id only after a later read finds no answer", async () => {
  http.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  const h = mount();
  await flush();
  await act(async () => void (await h.result.current.ask("Q?")));
  const id = body().request_id;

  h.poll(snap()); // may have started before the failure: not proof
  expect(h.result.current.problem?.kind).toBe("uncertain");
  h.poll(snap());
  expect(h.result.current.problem?.kind).toBe("retryable");
  expect(h.result.current.canRetry).toBe(true);

  http.mockResolvedValueOnce(Response.json({ item: answer(id) }));
  await act(async () => h.result.current.retry());
  await flush();
  expect(body(1)).toEqual(body(0)); // same id, same payload
  expect(h.result.current.problem).toBeNull();
});

it("reuses the id when the same question is sent again and mints one when it changes", async () => {
  http.mockResolvedValue(fail("ask_failed"));
  const h = mount();
  await flush();
  await act(async () => void (await h.result.current.ask("Q?")));
  expect(h.result.current.problem?.kind).toBe("retryable");
  await act(async () => void (await h.result.current.ask("Q?")));
  expect(body(1).request_id).toBe(body(0).request_id);
  await act(async () => void (await h.result.current.ask("Q, but shorter?")));
  expect(body(2).request_id).not.toBe(body(0).request_id);
  // Expansion is its own ask, with only the card's focus.
  await act(
    async () =>
      void (await h.result.current.ask("Q?", {
        intent: "expand",
        parentItemId: "p-1",
        focus: "code",
      })),
  );
  expect(body(3)).toMatchObject({ intent: "expand", parent_item_id: "p-1", focus: "code" });
  expect(body(3).request_id).not.toBe(body(0).request_id);
});

it("treats busy as possibly this ask: waits, reconciles, then offers Retry", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  http.mockResolvedValueOnce(fail("ask_busy"));
  const h = mount();
  await act(async () => void (await h.result.current.ask("Q?")));
  expect(h.result.current.problem?.kind).toBe("uncertain");
  expect(h.refresh).not.toHaveBeenCalled();
  await act(async () => void (await vi.advanceTimersByTimeAsync(3000)));
  expect(h.refresh).toHaveBeenCalledTimes(1);
  h.poll(snap());
  h.poll(snap());
  // Another device's question held the slot; ours never ran.
  expect(h.result.current.problem?.kind).toBe("retryable");
});

it("offers Retry at once after a failure that saved nothing", async () => {
  http.mockResolvedValueOnce(fail("ask_failed"));
  const h = mount();
  await flush();
  await act(async () => void (await h.result.current.ask("Q?")));
  expect(h.result.current.problem?.kind).toBe("retryable");
  expect(h.result.current.canRetry).toBe(true);
});

it("waits out a cooldown before Retry is available", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  http.mockResolvedValueOnce(fail("ask_cooldown"));
  const h = mount();
  await act(async () => void (await h.result.current.ask("Q?")));
  expect(h.result.current.problem?.kind).toBe("retryable");
  expect(h.result.current.canRetry).toBe(false);
  await act(async () => void (await vi.advanceTimersByTimeAsync(2000)));
  expect(h.result.current.canRetry).toBe(true);
});

it.each(["ask_limit", "ai_budget"])("closes asking on %s with no retry", async (code) => {
  http.mockResolvedValueOnce(fail(code, "No more."));
  const h = mount();
  await flush();
  await act(async () => void (await h.result.current.ask("Q?")));
  expect(h.result.current.closed).toBe("No more.");
  expect(h.result.current.problem).toBeNull();
  expect(envelope()).toBeUndefined();
});

it("keeps the draft and offers no retry for an invalid request", async () => {
  http.mockResolvedValueOnce(fail("invalid_request", "Too long."));
  const h = mount();
  await flush();
  let sent = true;
  await act(async () => void (sent = await h.result.current.ask("Q?")));
  expect(sent).toBe(false); // the composer restores the draft on false
  expect(h.result.current.problem).toEqual({ kind: "notice", message: "Too long." });
});

it("recovers an ask left pending when the panel closed, and drops the late result", async () => {
  let release!: (r: Response) => void;
  http.mockReturnValueOnce(new Promise<Response>((r) => (release = r)));
  const first = mount();
  await flush();
  act(() => void first.result.current.ask("Q?"));
  await flush();
  expect(first.result.current.pending).toBe(true);
  const id = envelope()!.payload.request_id;
  const signal: AbortSignal = http.mock.calls[0][1].signal;

  first.unmount(); // panel closed or selection changed mid-request
  expect(signal.aborted).toBe(true);
  release(Response.json({ item: answer(id) }));
  expect(envelope()).toMatchObject({ payload: { request_id: id } });

  // Reopened on the same meeting: reconcile first, never resend.
  const second = mount(null);
  await flush();
  expect(second.result.current.problem?.kind).toBe("uncertain");
  expect(second.refresh).toHaveBeenCalled();
  expect(second.result.current.answers).toEqual([]);
  second.poll(snap([answer(id)]));
  expect(second.result.current.problem).toBeNull();
  expect(http).toHaveBeenCalledTimes(1);
});

it("recovers a saved answer after the meeting ended, or says none was saved", async () => {
  http.mockRejectedValue(new TypeError("Failed to fetch"));
  const h = mount();
  await flush();
  await act(async () => void (await h.result.current.ask("Q?")));
  const id = body().request_id;
  h.poll(snap([answer(id)], "done"));
  expect(h.result.current.problem).toBeNull();

  await act(async () => void (await h.result.current.ask("Another?")));
  h.poll(snap([answer(id)], "processing"));
  expect(h.result.current.problem).toEqual({
    kind: "notice",
    message: expect.stringMatching(/ended before an answer/),
  });
});

it("forgets an envelope from another meeting in this window", async () => {
  fake.values["felix.ask.u.7"] = {
    user: "u",
    meeting: "some-other-meeting",
    payload: { request_id: "r" },
    expires: Date.now() + 60_000,
  };
  const h = mount();
  await flush();
  expect(h.result.current.problem).toBeNull();
  expect(envelope()).toBeUndefined();
});

it("dismisses optimistically and restores the card with an error on failure", async () => {
  const refresh = vi.fn();
  http.mockResolvedValueOnce(Response.json({ dismissed: true }));
  const h = renderHook(() => useDismiss(MEETING, "u", refresh));
  await act(async () => void (await h.result.current.dismiss("item-1")));
  expect(http.mock.calls[0][0]).toBe(
    "https://api.example.test/meetings/" + MEETING + "/assist/item-1/dismiss",
  );
  expect(h.result.current.hidden.has("item-1")).toBe(true);
  expect(refresh).toHaveBeenCalled();

  http.mockResolvedValueOnce(new Response("", { status: 500 }));
  await act(async () => void (await h.result.current.dismiss("item-2")));
  expect(h.result.current.hidden.has("item-2")).toBe(false);
  expect(h.result.current.error).toMatch(/back/);
});
