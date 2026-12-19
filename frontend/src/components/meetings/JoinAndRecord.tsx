"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import useSWR from "swr";
import { Loader2 } from "lucide-react";

import { api } from "@/lib/api";
import { isMeetingCaptureSupported } from "@/lib/capture-support";
import type {
  MeetingType,
  MeetingUserRole,
  Settings as UserSettings,
} from "@/lib/types";
import {
  MEETING_TYPES,
  OptionGrid,
  USER_ROLES,
} from "@/components/meetings/StartCaptureModal";

/**
 * "Join and record" for a calendar event with a Meet link. One click opens the
 * call, creates a capture meeting linked to the event, and moves this tab to
 * that meeting's live page. Chrome still needs one more click there, and the
 * user choosing the Meet tab, before any tab audio can be shared.
 *
 * Clicking the button is the recording-consent confirmation; its label says so.
 * Fails closed: renders nothing unless meeting capture is on and this browser
 * can capture.
 */
export function JoinAndRecord({
  eventId,
  title,
  meetLink,
}: {
  eventId: string;
  title: string;
  meetLink: string;
}) {
  const router = useRouter();
  const { data: settings } = useSWR<UserSettings>("/settings", (url: string) =>
    api.get<UserSettings>(url),
  );
  const [supported] = useState(() => isMeetingCaptureSupported());
  const [meetingType, setMeetingType] = useState<MeetingType>("general");
  const [userRole, setUserRole] = useState<MeetingUserRole | null>(null);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A retry after a failed start must not open a second Meet tab.
  const meetOpenedRef = useRef(false);

  if (settings?.meeting_capture_mode !== true || !supported) return null;

  const blocked = starting || (meetingType === "interview" && userRole === null);

  async function joinAndRecord() {
    if (blocked) return;
    // Before any await: once the click's handler yields, Chrome's popup
    // blocker treats window.open as unprompted and stops it.
    if (!meetOpenedRef.current) {
      window.open(meetLink, "_blank", "noopener,noreferrer");
      meetOpenedRef.current = true;
    }
    setStarting(true);
    setError(null);
    try {
      const { meeting_id } = await api.post<{ meeting_id: string }>(
        "/meetings/start",
        {
          template: meetingType === "interview" ? "interview" : "general",
          title,
          calendar_event_id: eventId,
          meeting_type: meetingType,
          user_role: meetingType === "interview" ? userRole : null,
        },
      );
      router.push(`/meetings/live/${meeting_id}`);
    } catch {
      setError("Meet is open, but Felix couldn't set up the recording. Try again.");
      setStarting(false);
    }
  }

  return (
    <div className="mt-4 space-y-3 rounded-lg border border-line/60 bg-surface/50 p-3">
      <div>
        <p className="text-xs font-semibold uppercase tracking-wider text-fg-muted">
          Meeting type
        </p>
        <OptionGrid
          options={MEETING_TYPES}
          value={meetingType}
          onChange={(value) => {
            if (value === meetingType) return;
            setMeetingType(value);
            setUserRole(null);
          }}
        />
      </div>

      {meetingType === "interview" && (
        <div>
          <p className="text-xs font-semibold uppercase tracking-wider text-fg-muted">
            Your role
          </p>
          <OptionGrid options={USER_ROLES} value={userRole} onChange={setUserRole} />
        </div>
      )}

      <p className="text-xs text-fg-subtle">
        Felix transcribes live and discards the audio. Only the transcript text
        is kept.
      </p>

      {error && (
        <p role="alert" className="text-sm text-red-400">
          {error}
        </p>
      )}

      <button
        type="button"
        onClick={joinAndRecord}
        disabled={blocked}
        className="flex w-full items-center justify-center gap-2 rounded-lg bg-indigo-600 px-3 py-2 text-sm font-medium text-white transition-colors hover:bg-indigo-500 disabled:opacity-50"
      >
        {starting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
        {starting ? "Setting up…" : "I’ll tell attendees: join and record"}
      </button>
    </div>
  );
}
