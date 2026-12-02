import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AuthError, createBroker } from "../src/auth";
import { SESSION } from "../src/messages";
import { fakeChrome } from "./fakeChrome";

const auth = "https://auth.example.test";
const account = { id: "user-1", email: "test@example.test" };
const session = {
  user: account,
  token_type: "bearer",
  access_token: "first",
  refresh_token: "private",
  expires_in: 3600,
  provider_token: "unused-google-access",
  provider_refresh_token: "unused-google-refresh",
};
let fake: ReturnType<typeof fakeChrome>;
let http: ReturnType<typeof vi.fn<typeof fetch>>;
beforeEach(() => {
  fake = fakeChrome();
  http = vi
    .fn<typeof fetch>()
    .mockImplementation(async () => Response.json(session));
  vi.stubGlobal("fetch", http);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("keeps the verifier during slow consent and exchanges once for concurrent callers", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  fake.chrome.identity.launchWebAuthFlow.mockImplementation(async ({ url }) => {
    const challenge = new URL(url).searchParams;
    expect(challenge.get("redirect_to")).toBe(fake.redirect);
    expect(challenge.get("code_challenge_method")).toBe("s256");
    expect(challenge.get("provider")).toBe("google");
    vi.setSystemTime(Date.now() + 6 * 60_000);
    return fake.redirect + "?code=one-time";
  });
  const broker = createBroker(auth, "anon");
  expect(
    await Promise.all([broker({ type: "login" }), broker({ type: "login" })]),
  ).toEqual([account, account]);
  expect(http).toHaveBeenCalledTimes(1);
  expect(String(http.mock.calls[0][0])).toContain("grant_type=pkce");
  expect(JSON.parse(String(http.mock.calls[0][1]?.body))).toMatchObject({
    auth_code: "one-time",
    code_verifier: expect.any(String),
  });
  expect(JSON.parse(String(fake.values[SESSION]))).not.toHaveProperty("provider_token");
  expect(JSON.parse(String(fake.values[SESSION]))).not.toHaveProperty("provider_refresh_token");
  expect(fake.values[SESSION + "-code-verifier"]).toBeUndefined();
  expect(fake.values["felix.login"]).toBeUndefined();
});

it.each([
  "cancel",
  "foreign",
  "path",
  "missing",
  "duplicate",
  "late",
  "superseded",
])("rejects %s consent and clears pending state", async (kind) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  fake.chrome.identity.launchWebAuthFlow.mockImplementation(async () => {
    if (kind === "cancel") throw Error("cancelled");
    if (kind === "superseded") delete fake.values["felix.login"];
    if (kind === "late") vi.setSystemTime(Date.now() + 16 * 60_000);
    if (kind === "foreign") return "https://other.example/?code=a";
    return (
      fake.redirect +
      ({ path: "wrong?code=ok", missing: "", duplicate: "?code=a&code=b" }[
        kind
      ] ?? "?code=ok")
    );
  });
  await expect(
    createBroker(auth, "anon")({ type: "login" }),
  ).rejects.toBeInstanceOf(AuthError);
  expect(http).not.toHaveBeenCalled();
  expect(Object.keys(fake.values)).toEqual([]);
});

it("keeps serving other panels while consent is open, and logout cancels the login", async () => {
  let finish!: (url: string) => void;
  fake.chrome.identity.launchWebAuthFlow.mockImplementation(
    () => new Promise<string>((resolve) => (finish = resolve)),
  );
  const broker = createBroker(auth, "anon");
  const login = broker({ type: "login" });
  await vi.waitFor(() => expect(finish).toBeDefined());
  expect(await broker({ type: "status" })).toBeNull();
  expect(await broker({ type: "logout" })).toBeNull();
  finish(fake.redirect + "?code=late");
  await expect(login).rejects.toThrow(/cancelled/);
  expect(http.mock.calls.some(([url]) => String(url).includes("pkce"))).toBe(
    false,
  );
  expect(fake.values[SESSION]).toBeUndefined();
});

it("reconstructs a session, serializes rotation, scopes grants and signs out locally", async () => {
  fake.values[SESSION] = JSON.stringify({
    ...session,
    expires_at: Date.now() / 1000 + 3200,
  });
  const broker = createBroker(auth, "anon");
  expect(await broker({ type: "status" })).toEqual(account);
  expect(await broker({ type: "token", user: "other" })).toBeNull();
  http.mockResolvedValueOnce(
    Response.json({
      ...session,
      access_token: "second",
      refresh_token: "rotated",
    }),
  );
  const cmd = { type: "token", user: account.id, rejected: "first" } as const;
  expect(await Promise.all([broker(cmd), broker(cmd)])).toEqual(
    Array(2).fill({ ...account, token: "second" }),
  );
  expect(http).toHaveBeenCalledTimes(1);
  expect(
    await createBroker(auth, "anon")({ type: "token", user: account.id }),
  ).toEqual({ ...account, token: "second" });
  fake.values["felix.selection.user-1.7"] = "meeting";
  fake.values["unrelated"] = "kept";
  await broker({ type: "logout" });
  expect(String(http.mock.calls.at(-1)?.[0])).toContain("logout?scope=local");
  expect(fake.values["felix.selection.user-1.7"]).toBeUndefined();
  expect(fake.values["unrelated"]).toBe("kept");
  expect(await broker({ type: "status" })).toBeNull();
});

it("clears a revoked session on refresh", async () => {
  fake.values[SESSION] = JSON.stringify({
    ...session,
    expires_at: Date.now() / 1000 - 1,
  });
  http.mockResolvedValue(
    Response.json(
      { message: "refresh revoked", code: "refresh_token_not_found" },
      { status: 400 },
    ),
  );
  expect(
    await createBroker(auth, "anon")({ type: "token", user: account.id }),
  ).toBeNull();
  expect(fake.values[SESSION]).toBeUndefined();
});

it("rejects messages from other extensions and pages", async () => {
  await import("../src/background");
  const handler = fake.chrome.runtime.onMessage.addListener.mock.calls[0][0];
  for (const sender of [
    { id: "other", url: fake.chrome.runtime.getURL("sidepanel.html") },
    { id: fake.chrome.runtime.id, url: "https://felix.example.test/" },
  ]) {
    expect(handler({ type: "token", user: account.id }, sender, vi.fn())).toBe(
      false,
    );
  }
});
