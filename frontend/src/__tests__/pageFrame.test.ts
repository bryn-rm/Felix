/**
 * AppShell owns each route's content width; pages never set their own.
 */
import { getPageFrame } from "@/components/layout/AppShell";

jest.mock("@/lib/api", () => ({ api: { get: jest.fn() } }));

describe("getPageFrame", () => {
  it.each([
    ["/home", { width: "reading", fill: true }],
    ["/inbox", { width: "list", fill: true }],
    ["/inbox/abc", { width: "list", fill: true }],
    ["/calendar", { width: "full", fill: true }],
    ["/meetings/live/abc", { width: "full", fill: true }],
    ["/meetings/live/abc/viewer", { width: "full", fill: true }],
    ["/jobs", { width: "full", fill: true }],
    ["/jobs/abc", { width: "reading" }],
    ["/meetings/abc", { width: "reading" }],
    ["/briefing", { width: "reading" }],
    ["/settings", { width: "reading" }],
    ["/meetings", { width: "list" }],
    ["/contacts/a@b.com", { width: "list" }],
    ["/projects/abc", { width: "list" }],
    ["/somewhere-new", { width: "list" }],
  ])("%s", (path, frame) => {
    expect(getPageFrame(path)).toEqual(frame);
  });
});
