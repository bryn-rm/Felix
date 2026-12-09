# Felix Live Assist for Chrome

A signed-in Felix user picks one of their open meetings (or pastes a viewer link) and reads its saved cards in a Chrome side panel. Use the toolbar button to open the panel. Recording runs in the Felix capture tab. Joining is always explicit, and the joined meeting is remembered per window until sign-out or browser restart. While the panel is visible and the meeting is recording, cards refresh every five seconds (with backoff on errors); an ended meeting is shown read-only. **Hide content** hides meeting content in every panel before screen sharing. While the meeting is open you can ask Felix questions, expand interview answers, and dismiss cards (dismissal applies on all your Felix devices). Asks are never retried automatically: if an answer's fate is unknown (a timeout, or the panel closed mid-question), the panel checks the saved cards before offering **Retry**, which resends the same request so a saved answer is not paid for twice.

## Build and load the development extension

Use Node 20.19 or later and Chrome 129 or later. Run these commands from `extension/`.

1. Run `npm ci` and copy `.env.example` to `.env.local`. Set the test deployment’s web, API and Supabase origins and its Supabase **publishable** key or legacy **anon** JWT. Use bare HTTPS origins, or HTTP on localhost for local testing. Each build embeds the public settings and derives the manifest’s host permissions from them.
2. Add the exact development callback `https://dbemffenialhagihjlekikgookkcbkpm.chromiumapp.org/` under the test Supabase project’s **Authentication → URL Configuration → Redirect URLs**. Keep the Google provider’s callback to Supabase configured for that project.
3. Run `npm run build -- --mode development`. Enable Developer mode at `chrome://extensions`, select **Load unpacked**, and choose `extension/dist/`. This build uses the development public key in `dev-public-key.txt` to keep the callback stable across checkouts.
4. Start or open a synthetic meeting with Live Assist enabled in Felix and copy its viewer link. Click the Felix toolbar action, sign in with Google, confirm the displayed email, and choose **Join** on the meeting. To join by link instead, open **Join with a viewer link**, paste it, and choose **Open meeting**.

For a distribution build, run `npm run build` with the target environment’s public settings. The store assigns its own extension ID. Configure its exact callback in the corresponding Supabase project before testing that build.

## Verification

Run `npm run typecheck` and `npm test`. After `npm run build`, run `npm run audit:bundle` with the same settings: it checks the manifest's permissions, origins and CSP, and fails if any script is remote or bundles a capture or dynamic-code API. With a desktop Chromium binary available, run `CHROME_BIN=/path/to/chrome npm run test:browser`. Add `-- --slow-consent` to hold the consent window open for over five minutes. The smoke test creates a temporary build and browser profile and exercises the packaged panel against a loopback PKCE and meeting fixture. It checks the verifier, worker restart, a bearer-authenticated read after token rotation, and logout across two panel documents.

For the deployed account check, use the toolbar workflow above with an authorized test account. Open a second window, sign out of the extension in one panel, and verify both clear their cards while the Felix website retains its session. Try another account’s viewer link and confirm the panel reports that the meeting is unavailable. Record Chrome version, origins, and pass/fail without recording tokens or meeting content.

## Session behavior

The worker uses the pinned Supabase Auth SDK, keeps session data in trusted extension session storage, and serializes token rotation. Only the packaged panel can request an access token. Every meeting read uses the configured API origin. Restarting the browser or reloading the extension clears the session. A revoked refresh token returns the panel to sign-in.
