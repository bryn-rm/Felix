import "@testing-library/jest-dom";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import useSWR from "swr";

import { JoinAndRecord } from "@/components/meetings/JoinAndRecord";
import { api } from "@/lib/api";
import { isMeetingCaptureSupported } from "@/lib/capture-support";

const push = jest.fn();
jest.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));
jest.mock("swr", () => ({ __esModule: true, default: jest.fn() }));
jest.mock("@/lib/capture-support", () => ({ isMeetingCaptureSupported: jest.fn() }));
jest.mock("@/lib/api", () => ({ api: { get: jest.fn(), post: jest.fn() } }));

const mockSWR = useSWR as jest.Mock;
const mockSupported = isMeetingCaptureSupported as jest.Mock;
const mockPost = api.post as jest.Mock;
const JOIN = { name: /join and record/i };
const MEET = "https://meet.google.com/abc-defg-hij";

let open: jest.SpyInstance;

function renderJoin() {
  render(<JoinAndRecord eventId="evt-1" title="Roadmap sync" meetLink={MEET} />);
}

beforeEach(() => {
  push.mockReset();
  mockPost.mockReset();
  mockSupported.mockReturnValue(true);
  mockSWR.mockReturnValue({ data: { meeting_capture_mode: true } });
  open = jest.spyOn(window, "open").mockReturnValue(null);
});

afterEach(() => open.mockRestore());

describe("JoinAndRecord", () => {
  it.each([
    ["capture mode is off", { meeting_capture_mode: false }, true],
    ["settings are still loading", undefined, true],
    ["the browser cannot capture", { meeting_capture_mode: true }, false],
  ])("renders nothing when %s", (_label, settings, supported) => {
    mockSWR.mockReturnValue({ data: settings });
    mockSupported.mockReturnValue(supported);
    renderJoin();
    expect(screen.queryByRole("button", JOIN)).not.toBeInTheDocument();
  });

  it("opens Meet in the click, starts a linked meeting and goes to its live page", async () => {
    let resolveStart: (v: { meeting_id: string }) => void = () => {};
    mockPost.mockReturnValue(new Promise((r) => { resolveStart = r; }));
    renderJoin();

    fireEvent.click(screen.getByRole("button", JOIN));

    // Opened synchronously, before the start request settles, so the popup
    // blocker sees it as part of the click.
    expect(open).toHaveBeenCalledWith(MEET, "_blank", "noopener,noreferrer");
    expect(mockPost).toHaveBeenCalledWith("/meetings/start", {
      template: "general",
      title: "Roadmap sync",
      calendar_event_id: "evt-1",
      meeting_type: "general",
      user_role: null,
    });
    expect(push).not.toHaveBeenCalled();

    resolveStart({ meeting_id: "m-42" });
    await waitFor(() => expect(push).toHaveBeenCalledWith("/meetings/live/m-42"));
  });

  it("requires a role for interviews and sends it", async () => {
    mockPost.mockResolvedValue({ meeting_id: "m-7" });
    renderJoin();

    fireEvent.click(screen.getByRole("button", { name: /interview/i }));
    expect(screen.getByRole("button", JOIN)).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: /candidate/i }));
    fireEvent.click(screen.getByRole("button", JOIN));

    await waitFor(() => expect(push).toHaveBeenCalledWith("/meetings/live/m-7"));
    expect(mockPost).toHaveBeenCalledWith("/meetings/start", expect.objectContaining({
      template: "interview",
      meeting_type: "interview",
      user_role: "candidate",
    }));
  });

  it("shows an error on a failed start and retries without opening Meet again", async () => {
    mockPost.mockRejectedValueOnce(new Error("429")).mockResolvedValueOnce({ meeting_id: "m-9" });
    renderJoin();

    fireEvent.click(screen.getByRole("button", JOIN));
    expect(await screen.findByRole("alert")).toHaveTextContent(/couldn't set up the recording/i);
    expect(push).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", JOIN));
    await waitFor(() => expect(push).toHaveBeenCalledWith("/meetings/live/m-9"));
    expect(open).toHaveBeenCalledTimes(1);
  });
});
