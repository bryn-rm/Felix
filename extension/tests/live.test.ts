import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Snapshot } from "../src/api/types";
import { ApiError } from "../src/api/client";
import { POLL_MS, createPoller, meetingState } from "../src/live";

const snap = (
  status: Snapshot["meeting"]["status"] = "recording",
  extra: Partial<Snapshot> = {},
): Snapshot =>
  ({
    meeting: { id: "m", status, source: "browser_capture" },
    items: [],
    capture_attached: true,
    ...extra,
  }) as Snapshot;

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function setup(load: (signal: AbortSignal) => Promise<Snapshot>) {
  let visible = true;
  const calls = vi.fn(load);
  const events = {
    onSnapshot: vi.fn(),
    onFailure: vi.fn(),
    onAccessLost: vi.fn(),
  };
  const poller = createPoller({
    load: calls,
    ...events,
    isVisible: () => visible,
    now: () => Date.now(),
    random: () => 0.5, // no jitter
  });
  return {
    poller,
    calls,
    ...events,
    setVisible: (v: boolean) => (visible = v),
  };
}

it("polls every five seconds with one read in flight", async () => {
  let release!: () => void;
  const t = setup(
    () => new Promise<Snapshot>((r) => (release = () => r(snap()))),
  );
  t.poller.trigger();
  await vi.advanceTimersByTimeAsync(0);
  expect(t.calls).toHaveBeenCalledTimes(1);
  // A slow read is never overlapped, however long it takes.
  await vi.advanceTimersByTimeAsync(30_000);
  expect(t.calls).toHaveBeenCalledTimes(1);
  release();
  await vi.advanceTimersByTimeAsync(POLL_MS - 1);
  expect(t.calls).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(t.calls).toHaveBeenCalledTimes(2);
  t.poller.stop();
});

it("coalesces triggers during a read into one prompt follow-up", async () => {
  let release!: () => void;
  const t = setup(
    () => new Promise<Snapshot>((r) => (release = () => r(snap()))),
  );
  t.poller.trigger();
  await vi.advanceTimersByTimeAsync(0);
  t.poller.trigger();
  t.poller.trigger();
  await vi.advanceTimersByTimeAsync(2_500);
  release();
  await vi.advanceTimersByTimeAsync(0);
  expect(t.calls).toHaveBeenCalledTimes(2);
  t.poller.stop();
});

it("enforces a minimum gap between triggered reads", async () => {
  const t = setup(async () => snap());
  t.poller.trigger();
  await vi.advanceTimersByTimeAsync(0);
  t.poller.trigger(); // e.g. focus right after opening
  await vi.advanceTimersByTimeAsync(1_999);
  expect(t.calls).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(t.calls).toHaveBeenCalledTimes(2);
  t.poller.stop();
});

it("backs off 15/30/60 s on 429 and triggers cannot cut the wait short", async () => {
  const t = setup(async () => {
    throw new ApiError(429);
  });
  t.poller.trigger();
  await vi.advanceTimersByTimeAsync(0);
  for (const wait of [15_000, 30_000, 60_000, 60_000]) {
    const before = t.calls.mock.calls.length;
    t.poller.trigger();
    await vi.advanceTimersByTimeAsync(wait - 1);
    expect(t.calls.mock.calls.length).toBe(before);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.calls.mock.calls.length).toBe(before + 1);
  }
  expect(t.onFailure).toHaveBeenCalledTimes(5);
  t.poller.stop();
});

it("keeps polling with growing backoff on network failure, then recovers", async () => {
  let fail = true;
  const t = setup(async () => {
    if (fail) throw new TypeError("Failed to fetch");
    return snap();
  });
  t.poller.trigger();
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(5_000);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(t.calls).toHaveBeenCalledTimes(3);
  fail = false;
  await vi.advanceTimersByTimeAsync(20_000);
  expect(t.onSnapshot).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(POLL_MS);
  expect(t.calls).toHaveBeenCalledTimes(5);
  t.poller.stop();
});

it.each(["processing", "done", "error"] as const)(
  "stops polling once the meeting is %s",
  async (status) => {
    const t = setup(async () => snap(status));
    t.poller.trigger();
    await vi.advanceTimersByTimeAsync(60_000);
    t.poller.trigger();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.calls).toHaveBeenCalledTimes(1);
    expect(t.onSnapshot).toHaveBeenCalledTimes(1);
  },
);

it.each([401, 403, 404])("stops and reports lost access on %i", async (status) => {
  const t = setup(async () => {
    throw new ApiError(status);
  });
  t.poller.trigger();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(t.calls).toHaveBeenCalledTimes(1);
  expect(t.onAccessLost).toHaveBeenCalledWith(expect.objectContaining({ status }));
  expect(t.onFailure).not.toHaveBeenCalled();
});

it("pauses while hidden and reads immediately when shown again", async () => {
  const t = setup(async () => snap());
  t.poller.trigger();
  await vi.advanceTimersByTimeAsync(0);
  t.setVisible(false);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(t.calls).toHaveBeenCalledTimes(1);
  t.setVisible(true);
  t.poller.trigger();
  await vi.advanceTimersByTimeAsync(0);
  expect(t.calls).toHaveBeenCalledTimes(2);
  t.poller.stop();
});

it("stop aborts the read in flight and discards its result", async () => {
  let signal!: AbortSignal;
  let release!: () => void;
  const t = setup((s) => {
    signal = s;
    return new Promise<Snapshot>((r) => (release = () => r(snap())));
  });
  t.poller.trigger();
  await vi.advanceTimersByTimeAsync(0);
  t.poller.stop();
  expect(signal.aborted).toBe(true);
  release();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(t.onSnapshot).not.toHaveBeenCalled();
  expect(t.calls).toHaveBeenCalledTimes(1);
});

it("jitters the interval within ±10%", async () => {
  const delays: number[] = [];
  for (const random of [0, 1]) {
    const load = vi.fn(async () => snap());
    const poller = createPoller({
      load,
      onSnapshot: vi.fn(),
      onFailure: vi.fn(),
      onAccessLost: vi.fn(),
      isVisible: () => true,
      random: () => random,
    });
    poller.trigger();
    await vi.advanceTimersByTimeAsync(0);
    const start = Date.now();
    while (load.mock.calls.length < 2) await vi.advanceTimersByTimeAsync(10);
    delays.push(Date.now() - start);
    poller.stop();
  }
  expect(delays[0]).toBeGreaterThanOrEqual(POLL_MS * 0.9);
  expect(delays[0]).toBeLessThan(POLL_MS);
  expect(delays[1]).toBeGreaterThan(POLL_MS);
  expect(delays[1]).toBeLessThanOrEqual(POLL_MS * 1.1 + 10);
});

it("labels each state without overclaiming", () => {
  expect(meetingState(snap()).tone).toBe("live");
  const dropped = meetingState(snap("recording", { capture_attached: false }));
  expect(dropped.label).toBe("Recording device disconnected");
  const manual = meetingState(
    snap("recording", {
      capture_attached: null,
      meeting: { id: "m", status: "recording", source: "manual_notes" } as Snapshot["meeting"],
    }),
  );
  expect(manual.label).toMatch(/not recording/);
  expect(meetingState(snap("processing")).label).toMatch(/summary in progress/);
  expect(meetingState(snap("done")).label).toBe("Meeting ended");
  expect(meetingState(snap("error")).label).toMatch(/summary failed/);
  // An ended meeting is never described as live, whatever the heartbeat says.
  for (const status of ["processing", "done", "error"] as const)
    expect(meetingState(snap(status)).label).not.toMatch(/Live/);
});
