// GET /meetings/{id}/live-view. The route contract is pinned in test_meetings_api.py.
export interface AssistItem {
  id: string;
  kind: "context" | "answer" | "fact" | "contradiction" | "follow_up";
  source: "proactive" | "ask";
  question: string | null;
  title: string;
  body: string;
  transcript_ts: number | null;
  dismissed: boolean;
  request_id: string | null;
  answer_type: "coding" | "system_design" | "behavioral" | "general" | null;
  depth: "concise" | "expanded" | null;
  parent_item_id: string | null;
  expansion_options: (
    | "code"
    | "walkthrough"
    | "edge_cases"
    | "architecture"
    | "scale"
    | "tradeoffs"
  )[];
  created_at: string;
}

export interface Snapshot {
  meeting: {
    id: string;
    title: string | null;
    status: "recording" | "processing" | "done" | "error";
    template: string | null;
    source: string;
    meeting_type: "general" | "interview" | null;
    user_role: "candidate" | "interviewer" | null;
    started_at: string | null;
    ended_at: string | null;
  };
  items: AssistItem[];
  capture_attached: boolean | null;
}
