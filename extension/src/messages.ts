export const SESSION = "felix.auth";
export const IDENTITY = "felix.identity";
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

export async function request(
  command: Command,
): Promise<Grant | Account | null> {
  const reply = await chrome.runtime.sendMessage(command);
  if (!reply?.ok) throw Error(reply?.error || "Felix sign-in is unavailable.");
  return reply.value;
}
