import { vi } from "vitest";

export function fakeChrome() {
  const values: Record<string, unknown> = {};
  const id = "a".repeat(32);
  const redirect = "https://" + id + ".chromiumapp.org/";
  const chrome = {
    runtime: {
      id,
      getURL: (path: string) => "chrome-extension://" + id + "/" + path,
      sendMessage: vi.fn(),
      onInstalled: { addListener: vi.fn() },
      onMessage: { addListener: vi.fn() },
    },
    windows: { getCurrent: vi.fn(async () => ({ id: 7 })) },
    identity: { getRedirectURL: () => redirect, launchWebAuthFlow: vi.fn() },
    storage: {
      session: {
        get: async (k: string | null) =>
          k === null ? { ...values } : { [k]: values[k] },
        set: async (update: Record<string, unknown>) =>
          Object.assign(values, update),
        remove: async (keys: string | string[]) => {
          for (const k of [keys].flat()) delete values[k];
        },
      },
    },
  };
  vi.stubGlobal("chrome", chrome);
  vi.stubGlobal("__FELIX__", {
    api: "https://api.example.test",
    web: "https://felix.example.test",
  });
  return { chrome, values, redirect };
}
