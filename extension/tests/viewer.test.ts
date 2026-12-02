import { afterEach, expect, it, vi } from "vitest";
import { ApiError } from "../src/api/client";
import { loadMeeting, meetingId } from "../src/viewer";
import { fakeChrome } from "./fakeChrome";

const web = "https://felix.example.test",
  id = "ee59d0f4-1234-1234-1234-123456789abc";
const path = "/meetings/live/" + id + "/viewer";
afterEach(() => vi.unstubAllGlobals());
it("accepts only configured viewer URLs and UUIDs", () => {
  expect(meetingId(web + path, web)).toBe(id);
  for (const link of [
    "https://wrong.test" + path,
    web + path + "?q=1",
    web + path + "/x",
    web + path.replace(id, "abc"),
    "https://user@felix.example.test" + path,
  ]) {
    expect(() => meetingId(link, web)).toThrow();
  }
});
it.each([401, 404, 429, 500])(
  "bounds retries and uses the configured API on %i",
  async (status) => {
    const { chrome } = fakeChrome();
    chrome.runtime.sendMessage.mockResolvedValue({
      ok: true,
      value: { id: "u", token: "test" },
    });
    const http = vi.fn().mockResolvedValue(new Response("", { status }));
    vi.stubGlobal("fetch", http);
    const error = await loadMeeting(id, "u", new AbortController().signal).catch(
      (e) => e,
    );
    // The status survives so a 404 can clear a remembered selection.
    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(status);
    expect(http).toHaveBeenCalledTimes(status === 401 ? 2 : 1);
    expect(http.mock.calls[0][0]).toBe(
      "https://api.example.test/meetings/" + id + "/live-view",
    );
  },
);
it("shows the worker's own message when a token cannot be issued", async () => {
  const { chrome } = fakeChrome();
  chrome.runtime.sendMessage.mockResolvedValue({
    ok: false,
    error: "Could not refresh your session. Try again.",
  });
  vi.stubGlobal("fetch", vi.fn());
  await expect(
    loadMeeting(id, "u", new AbortController().signal),
  ).rejects.toThrow("Could not refresh your session. Try again.");
});
it("rejects a snapshot for a different meeting", async () => {
  const { chrome } = fakeChrome();
  chrome.runtime.sendMessage.mockResolvedValue({
    ok: true,
    value: { id: "u", token: "test" },
  });
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(
      Response.json({ meeting: { id: "someone-else" }, items: [] }),
    ),
  );
  await expect(
    loadMeeting(id, "u", new AbortController().signal),
  ).rejects.toThrow("Unexpected meeting response.");
});
