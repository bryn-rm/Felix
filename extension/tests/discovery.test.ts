import { afterEach, expect, it, vi } from "vitest";
import type { ActiveMeeting } from "../src/api/types";
import { ApiError, describe } from "../src/api/client";
import {
  NOT_ENABLED,
  connectionLabel,
  listActiveMeetings,
  loadSelection,
  orderMeetings,
  saveSelection,
  startedLabel,
} from "../src/discovery";
import { fakeChrome } from "./fakeChrome";

const id = "ee59d0f4-1234-1234-1234-123456789abc";
const row = (over: Partial<ActiveMeeting>): ActiveMeeting => ({
  id,
  title: "Roadmap",
  status: "recording",
  source: "browser_capture",
  template: "general",
  meeting_type: "general",
  user_role: null,
  started_at: null,
  capture_attached: true,
  ...over,
});
afterEach(() => vi.unstubAllGlobals());

it("reads the bounded list from the configured API and reports not-enabled", async () => {
  const { chrome } = fakeChrome();
  chrome.runtime.sendMessage.mockResolvedValue({
    ok: true,
    value: { id: "u", token: "t" },
  });
  const http = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ meetings: [], has_more: false }))
    .mockResolvedValueOnce(new Response("", { status: 404 }));
  vi.stubGlobal("fetch", http);
  const signal = new AbortController().signal;

  expect(await listActiveMeetings("u", signal)).toEqual({
    meetings: [],
    has_more: false,
  });
  expect(http.mock.calls[0][0]).toBe(
    "https://api.example.test/meetings/active-assist",
  );
  const error = await listActiveMeetings("u", signal).catch((e) => e);
  expect(error).toBeInstanceOf(ApiError);
  expect(describe(error, NOT_ENABLED)).toBe(NOT_ENABLED);
});

it("rejects a malformed list", async () => {
  const { chrome } = fakeChrome();
  chrome.runtime.sendMessage.mockResolvedValue({
    ok: true,
    value: { id: "u", token: "t" },
  });
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(Response.json({ meetings: "nope" })),
  );
  await expect(
    listActiveMeetings("u", new AbortController().signal),
  ).rejects.toThrow();
});

it("orders attached capture, then manual, then dropped capture, keeping server order", () => {
  const ordered = orderMeetings([
    row({ id: "dropped", capture_attached: false }),
    row({ id: "manual", source: "manual_notes", capture_attached: null }),
    row({ id: "live-new" }),
    row({ id: "live-old" }),
  ]);
  expect(ordered.map((m) => m.id)).toEqual([
    "live-new",
    "live-old",
    "manual",
    "dropped",
  ]);
});

it("describes only attached capture as recording", () => {
  expect(connectionLabel(row({}))).toBe("Recording in Felix");
  expect(connectionLabel(row({ capture_attached: false }))).not.toMatch(
    /Recording/,
  );
  expect(connectionLabel(row({ capture_attached: null }))).toBe("Manual notes");
});

it("labels the start time, adding the date only when it is not today", () => {
  const now = new Date("2026-12-02T15:00:00");
  expect(startedLabel(null, now)).toBe("Start time unknown");
  expect(startedLabel("2026-12-02T14:05:00", now)).not.toMatch(/Dec/);
  expect(startedLabel("2026-12-01T14:05:00", now)).toMatch(/Dec/);
});

it("remembers the selection per user and window, and ignores a non-UUID", async () => {
  const { chrome, values } = fakeChrome();
  await saveSelection("u", id);
  expect(values["felix.selection.u.7"]).toBe(id);
  expect(await loadSelection("u")).toBe(id);
  expect(await loadSelection("other-user")).toBeNull();

  chrome.windows.getCurrent.mockResolvedValue({ id: 8 });
  expect(await loadSelection("u")).toBeNull();

  values["felix.selection.u.8"] = "../../etc";
  expect(await loadSelection("u")).toBeNull();

  chrome.windows.getCurrent.mockResolvedValue({ id: 7 });
  await saveSelection("u", null);
  expect(values["felix.selection.u.7"]).toBeUndefined();
});
