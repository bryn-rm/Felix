"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import useSWR from "swr";
import { Radio } from "lucide-react";

import { api } from "@/lib/api";
import { useMeetings } from "@/hooks/useMeetings";
import { MeetingList } from "@/components/meetings/MeetingList";
import { StartCaptureModal } from "@/components/meetings/StartCaptureModal";
import { Button, EmptyState, PageHeader, Skeleton } from "@/components/ui";
import type { Settings as UserSettings, StartMeetingInput } from "@/lib/types";

export default function MeetingsPage() {
  const router = useRouter();
  const { meetings, isLoading, error, startMeeting, deleteMeeting } = useMeetings();
  const [startMode, setStartMode] = useState<"capture" | "manual" | null>(null);

  // Fail closed, the same way the Meetings nav item does for meeting_capture_mode:
  // a manual session's ONLY function is the assistant, so without the flag this
  // button would create a real meeting row that lands on a page offering nothing
  // but "turn on Live assist" — and now needs finishing or deleting.
  const { data: settings } = useSWR<UserSettings>("/settings", (url: string) =>
    api.get<UserSettings>(url),
  );
  const assistEnabled = settings?.live_assist_mode === true;

  async function handleStart(input: StartMeetingInput) {
    const id = await startMeeting(input);
    setStartMode(null);
    router.push(`/meetings/live/${id}`);
  }

  return (
    <div className="flex flex-1 flex-col gap-4">
      <PageHeader
        title="Meetings"
        description={
          assistEnabled
            ? "Record an online call, or open the assistant on its own for manual notes and questions."
            : "Record an online call and Felix writes up the summary."
        }
        actions={
          <>
            {assistEnabled && (
              <Button variant="secondary" onClick={() => setStartMode("manual")}>
                Open assistant
              </Button>
            )}
            <Button onClick={() => setStartMode("capture")}>
              <Radio className="h-4 w-4" />
              Start capture
            </Button>
          </>
        }
      />

      {isLoading && (
        <div className="space-y-3">
          {[1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-16 rounded-container" />
          ))}
        </div>
      )}

      {error && (
        <p className="text-sm text-red-400">
          Failed to load meetings: {error.message}
        </p>
      )}

      {!isLoading && !error && meetings.length === 0 && (
        <EmptyState
          className="flex-1 justify-center"
          title="No meetings yet"
          description={
            assistEnabled
              ? "Start a capture for an online call, or open the assistant for an in-person meeting and take notes yourself."
              : "Start a capture for an online call and Felix takes it from there."
          }
        />
      )}

      {!isLoading && !error && meetings.length > 0 && (
        <MeetingList meetings={meetings} onDelete={deleteMeeting} />
      )}

      <StartCaptureModal
        open={startMode !== null}
        onClose={() => setStartMode(null)}
        onStart={handleStart}
        mode={startMode ?? "capture"}
      />
    </div>
  );
}
