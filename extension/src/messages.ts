export const SESSION = "felix.auth";
export const IDENTITY = "felix.identity";
// Joined meeting per user and window: SELECTION + user + "." + windowId.
export const SELECTION = "felix.selection.";
// Unresolved ask per user and window: ASK + user + "." + windowId.
export const ASK = "felix.ask.";
// Hide-content preference, shared by every panel in this browser session.
export const HIDE_CONTENT = "felix.hide-content";
export type Account = { id: string; email: string };
export type Grant = Account & { token: string };
export type Command =
  | { type: "status" | "login" | "logout" }
  | { type: "token"; user: string; rejected?: string };

export function isCommand(value: unknown): value is Command {
  if (!value || typeof value !== "object" || !("type" in value)) return false;
  if (value.type === "token")
    return (
      "user" in value &&
      typeof value.user === "string" &&
      (!("rejected" in value) || typeof value.rejected === "string")
    );
  return (
    typeof value.type === "string" &&
    ["status", "login", "logout"].includes(value.type)
  );
}

// A failure the worker reported, with text safe to show in the panel.
export class BrokerError extends Error {}

export async function request(
  command: Command,
): Promise<Grant | Account | null> {
  const reply = await chrome.runtime.sendMessage(command);
  if (!reply?.ok) throw new BrokerError(reply?.error || "Felix sign-in is unavailable.");
  return reply.value;
}
