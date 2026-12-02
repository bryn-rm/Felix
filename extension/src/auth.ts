import { AuthClient, type Session } from "@supabase/auth-js";
import { ASK, SESSION, IDENTITY, SELECTION, type Command } from "./messages";

const PENDING = "felix.login";
const VERIFIER = SESSION + "-code-verifier";
const LOGIN_TTL = 15 * 60_000;

// Thrown with text that is safe and useful to show in the panel.
export class AuthError extends Error {}

export function createBroker(authOrigin: string, publicKey: string) {
  const area = chrome.storage.session;
  const storage = {
    async getItem(key: string) {
      return (await area.get(key))[key] ?? null;
    },
    async setItem(key: string, value: string) {
      if (key === SESSION) {
        const session: Session = JSON.parse(value);
        // Google provider tokens are unnecessary for the Felix API.
        delete session.provider_token;
        delete session.provider_refresh_token;
        await area.set({
          [key]: JSON.stringify(session),
          [IDENTITY]: account(session),
        });
      } else await area.set({ [key]: value });
    },
    async removeItem(key: string) {
      await area.remove(key === SESSION ? [key, IDENTITY] : key);
    },
  };
  const auth = new AuthClient({
    url: authOrigin + "/auth/v1",
    headers: { apikey: publicKey },
    storageKey: SESSION,
    storage,
    persistSession: true,
    flowType: "pkce",
    autoRefreshToken: false,
    detectSessionInUrl: false,
    fetch: (url, init) =>
      fetch(url, {
        ...init,
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      }),
  });

  // Serialize SDK reads too: getSession() can rotate an expiring refresh token.
  // A queued 401 reuses the replacement if another panel already refreshed it.
  // A new worker cannot receive a callback owned by an old worker.
  let tail: Promise<unknown> = area.remove([PENDING, VERIFIER]);
  let login: Promise<ReturnType<typeof account> | null> | undefined;
  function serialize<T>(task: () => Promise<T>) {
    const result = tail.then(task);
    tail = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  // The consent window can stay open for minutes, so it runs outside the
  // queue; other panels' status, token and logout requests keep flowing. Only
  // the code exchange is queued, and it first re-checks the pending attempt, so
  // a logout while consent was open cancels the login.
  async function signIn() {
    const redirect = chrome.identity.getRedirectURL();
    const attempt = crypto.randomUUID();
    await area.set({ [PENDING]: { attempt, expires: Date.now() + LOGIN_TTL } });
    try {
      const start = await auth.signInWithOAuth({
        provider: "google",
        options: { redirectTo: redirect, skipBrowserRedirect: true },
      });
      if (start.error || !start.data.url)
        throw new AuthError("Could not start Google sign-in.");
      let timer: ReturnType<typeof setTimeout> | undefined;
      const result = await Promise.race([
        chrome.identity.launchWebAuthFlow({
          interactive: true,
          url: start.data.url,
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new AuthError("Sign-in expired.")),
            LOGIN_TTL,
          );
        }),
      ])
        .catch((error) => {
          throw error instanceof AuthError
            ? error
            : new AuthError("Sign-in expired or was cancelled.");
        })
        .finally(() => clearTimeout(timer));
      const callback = result && new URL(result);
      if (
        !callback ||
        callback.origin + callback.pathname !== redirect ||
        callback.username ||
        callback.password ||
        callback.hash ||
        callback.searchParams.has("error") ||
        callback.searchParams.getAll("code").length !== 1 ||
        !callback.searchParams.get("code")
      )
        throw new AuthError("Sign-in expired or was cancelled.");
      const code = callback.searchParams.get("code")!;
      return await serialize(async () => {
        const pending = (await area.get(PENDING))[PENDING];
        if (pending?.attempt !== attempt || pending.expires <= Date.now())
          throw new AuthError("Sign-in expired or was cancelled.");
        await area.remove(PENDING);
        const exchange = await auth.exchangeCodeForSession(code);
        if (exchange.error || !exchange.data.session)
          throw new AuthError("Google sign-in could not be completed.");
        return account(exchange.data.session);
      });
    } finally {
      await area.remove([PENDING, VERIFIER]);
    }
  }

  function account(session: Session) {
    return {
      id: session.user.id,
      email: session.user.email || session.user.id,
    };
  }
  async function handle(command: Exclude<Command, { type: "login" }>) {
    if (command.type === "logout") {
      try {
        await auth.signOut({ scope: "local" });
      } finally {
        const joined = Object.keys(await area.get(null)).filter(
          (key) => key.startsWith(SELECTION) || key.startsWith(ASK),
        );
        await area.remove([
          SESSION,
          IDENTITY,
          PENDING,
          VERIFIER,
          SESSION + "-user",
          ...joined,
        ]);
      }
      return null;
    }
    const current = await auth.getSession();
    if (current.error && (await storage.getItem(SESSION)))
      throw new AuthError("Could not check your session. Try again.");
    let session = current.data.session;
    if (!session) return null;
    if (command.type !== "token") return account(session);
    if (session.user.id !== command.user) return null;
    if (
      session.access_token === command.rejected ||
      (session.expires_at || 0) * 1000 <= Date.now() + 60_000
    ) {
      const refresh = await auth.refreshSession();
      session = refresh.data.session;
      if (refresh.error && (await storage.getItem(SESSION)))
        throw new AuthError("Could not refresh your session. Try again.");
    }
    if (!session || session.user.id !== command.user) return null;
    return { ...account(session), token: session.access_token };
  }
  return (command: Command) => {
    if (command.type !== "login") return serialize(() => handle(command));
    login ??= serialize(() => handle({ type: "status" }))
      .then((existing) => existing ?? signIn())
      .finally(() => {
        login = undefined;
      });
    return login;
  };
}
