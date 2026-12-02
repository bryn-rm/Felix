// Run with CHROME_BIN pointing at desktop Chromium. All accounts and replies
// belong to this disposable loopback fixture; no deployed services are used.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { chromium } from "playwright-core";

const consentDelay = process.argv.includes("--slow-consent") ? 305_000 : 0;
const id = "12345678-1234-1234-1234-123456789abc";
const other = "87654321-4321-4321-4321-cba987654321";
const user = { id: "user-1", email: "pilot@example.test" };
let challenge,
  redirect,
  rotations = 0,
  reads = [],
  signedOut = false,
  meetingStatus = "recording";
const card = (n, body = "Pick a launch date.") => ({
  id: String(n),
  kind: "context",
  source: "proactive",
  title: n === 1 ? "Next decision" : "Card " + n,
  body,
  transcript_ts: n * 10,
  dismissed: false,
});
const items = [card(1)];
const fixture = createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  let body = "";
  for await (const chunk of req) body += chunk;
  const payload = body ? JSON.parse(body) : {};
  res.setHeader("Content-Type", "application/json");
  if (url.pathname === "/auth/v1/authorize") {
    challenge = url.searchParams.get("code_challenge");
    redirect = new URL(url.searchParams.get("redirect_to"));
    redirect.searchParams.set("code", "fixture-code");
    if (consentDelay) {
      res.setHeader("Content-Type", "text/html");
      res.end(
        "<title>Test consent</title><script>setTimeout(() => location.replace(" +
          JSON.stringify(redirect.href) +
          ")," +
          consentDelay +
          ")</script>",
      );
    } else res.writeHead(302, { Location: redirect.href }).end();
  } else if (url.pathname === "/auth/v1/token") {
    if (url.searchParams.get("grant_type") === "pkce") {
      assert.equal(payload.auth_code, "fixture-code");
      assert.equal(
        createHash("sha256").update(payload.code_verifier).digest("base64url"),
        challenge,
      );
    } else {
      assert.equal(payload.refresh_token, "refresh-0");
      rotations++;
    }
    res.end(
      JSON.stringify({
        user,
        access_token: "access-" + rotations,
        refresh_token: "refresh-" + rotations,
        expires_in: 3600,
        token_type: "bearer",
      }),
    );
  } else if (url.pathname.startsWith("/meetings/")) {
    reads.push(req.method + " " + url.pathname);
    if (req.headers.authorization !== "Bearer access-1")
      res.writeHead(401).end("{}");
    else if (url.pathname === "/meetings/active-assist")
      res.end(
        JSON.stringify({
          meetings: [
            {
              id,
              title: "Design review",
              status: "recording",
              source: "browser_capture",
              started_at: new Date().toISOString(),
              capture_attached: true,
            },
          ],
          has_more: false,
        }),
      );
    else if (url.pathname === "/meetings/" + id + "/live-view")
      res.end(
        JSON.stringify({
          meeting: {
            id,
            title: "Design review",
            status: meetingStatus,
            source: "browser_capture",
          },
          items,
          capture_attached: meetingStatus === "recording",
        }),
      );
    else res.writeHead(404).end("{}");
  } else if (url.pathname === "/auth/v1/logout") {
    assert.equal(url.searchParams.get("scope"), "local");
    signedOut = true;
    res.end("{}");
  } else res.writeHead(404).end("{}");
});
const temp = await mkdtemp(join(tmpdir(), "felix-panel-"));
let browser;
try {
  fixture.listen(0, "127.0.0.1");
  await once(fixture, "listening");
  const origin = "http://127.0.0.1:" + fixture.address().port;
  const dist = join(temp, "dist");
  execFileSync(
    "npm",
    ["run", "build", "--", "--mode", "development", "--outDir", dist],
    {
      env: {
        ...process.env,
        FELIX_WEB_ORIGIN: origin,
        FELIX_API_ORIGIN: origin,
        SUPABASE_ORIGIN: origin,
        SUPABASE_PUBLIC_KEY: "sb_publishable_fixture",
      },
    },
  );
  browser = await chromium.launchPersistentContext(join(temp, "profile"), {
    executablePath: process.env.CHROME_BIN,
    headless: false,
    args: [
      "--headless=new",
      "--disable-extensions-except=" + dist,
      "--load-extension=" + dist,
    ],
  });
  const worker =
    browser.serviceWorkers()[0] ??
    (await browser.waitForEvent("serviceworker", { timeout: 10000 }));
  const page = await browser.newPage();
  const panel = new URL("/sidepanel.html", worker.url()).href;
  await page.goto(panel);
  await page.getByRole("button", { name: "Sign in with Google" }).click();
  await page.getByText(user.email).waitFor({ timeout: consentDelay + 30000 });
  // Sign-in lands on the picker. The fixture refuses its first token (401),
  // so the list also proves one refresh-and-retry.
  const joinButton = page.getByRole("button", { name: "Join Design review" });
  await joinButton.waitFor();
  await page.getByText("Recording in Felix").waitFor();
  assert.equal(rotations, 1);
  const client = await browser.newCDPSession(page);
  await client.send("ServiceWorker.enable");
  await client.send("ServiceWorker.stopAllWorkers");
  await joinButton.click();
  await page.getByText("Pick a launch date.").waitFor();
  assert.equal(rotations, 1);
  await page.getByText("Live · recording in your Felix tab").waitFor();
  await page.getByRole("button", { name: "Got it" }).click();

  // Live polling at side-panel width: new cards arrive without a reload, and a
  // reader at the newest edge is followed without a New cards prompt.
  await page.setViewportSize({ width: 360, height: 640 });
  const long = "A long card body that wraps. ".repeat(12);
  for (let n = 2; n <= 8; n++) items.push(card(n, long));
  await page.getByText("Card 8", { exact: true }).waitFor({ timeout: 15000 });
  assert.equal(await page.getByRole("button", { name: "New cards ↓" }).count(), 0);
  // A reader scrolled up is not moved; a New cards control appears instead.
  await page.evaluate(() => {
    document.querySelector(".stream").scrollTop = 0;
  });
  await page.waitForTimeout(200);
  items.push(card(9, "Fresh card body."));
  const newCards = page.getByRole("button", { name: "New cards ↓" });
  await newCards.waitFor({ timeout: 15000 });
  assert.equal(await page.evaluate(() => document.querySelector(".stream").scrollTop), 0);
  await newCards.click();
  await page.waitForTimeout(200);
  const newestVisible = await page.evaluate(() => {
    const stream = document.querySelector(".stream").getBoundingClientRect();
    const title = [...document.querySelectorAll(".card h3")].at(-1).getBoundingClientRect();
    return title.top >= stream.top && title.bottom <= stream.bottom;
  });
  assert.ok(newestVisible);
  assert.equal(await newCards.count(), 0);

  // Hide content removes every card from the rendered page and keeps polling.
  await page.getByRole("button", { name: "Hide content" }).click();
  assert.equal(await page.getByText("Fresh card body.").isVisible(), false);
  assert.equal(await page.getByText("Design review").isVisible(), false);
  await page.getByText("Content hidden").waitFor();
  await page.getByRole("button", { name: "Show content" }).click();
  await page.getByText("Fresh card body.").waitFor();
  // Reopening the panel in the same window restores the joined meeting.
  await page.reload();
  await page.getByText("Pick a launch date.").waitFor();
  assert.equal(await joinButton.count(), 0);
  await page.getByRole("button", { name: "All meetings" }).click();
  await joinButton.waitFor();
  await page.reload();
  await joinButton.waitFor();

  const second = await browser.newPage();
  await second.goto(panel);
  await second.getByText(user.email).waitFor();
  await second.getByText("Join with a viewer link").click();
  await second
    .getByLabel("Felix meeting viewer link")
    .fill(origin + "/meetings/live/" + other + "/viewer");
  await second.getByRole("button", { name: "Open meeting" }).click();
  await second.getByText("This meeting is not available for this account.").waitFor();
  await second.getByText("Join with a viewer link").click();
  await second
    .getByLabel("Felix meeting viewer link")
    .fill(origin + "/meetings/live/" + id + "/viewer");
  await second.getByRole("button", { name: "Open meeting" }).click();
  await second.getByText("Pick a launch date.").waitFor();

  // Ending the meeting makes the panel read-only and stops live polling.
  meetingStatus = "done";
  await second.getByText("Meeting ended", { exact: true }).waitFor({ timeout: 15000 });
  await second.getByRole("button", { name: "Open the meeting in Felix" }).waitFor();
  const liveReads = () => reads.filter((r) => r.endsWith("/live-view")).length;
  const afterEnd = liveReads();
  await second.waitForTimeout(12000);
  assert.equal(liveReads(), afterEnd);

  await page.getByRole("button", { name: "Sign out" }).click();
  await second.getByRole("button", { name: "Sign in with Google" }).waitFor();
  assert.equal(await second.getByText("Pick a launch date.").count(), 0);
  assert.ok(signedOut);
  assert.equal(rotations, 1);
  // Read-only client: every Felix API request was a GET of a read route.
  assert.ok(reads.every((r) => /^GET \/meetings\/(active-assist|[0-9a-f-]{36}\/live-view)$/.test(r)));
  console.log(
    "Unpacked Chromium: PKCE, 401 rotation, picker join after worker restart, live polling, reader follow and New cards, hide content, remembered selection, link join, unavailable meeting, read-only end with polling stopped, GET-only reads, and two-panel logout passed.",
  );
} finally {
  await browser?.close();
  fixture.close();
  await rm(temp, { recursive: true, force: true });
}
