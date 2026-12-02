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
// Ask fixture: "answer" replies at once, "hold" parks the request (the panel
// closes mid-ask), "limit" refuses with the meeting's ask cap.
let askMode = "answer",
  held = null;
const posts = [];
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
    else if (req.method === "POST" && url.pathname === "/meetings/" + id + "/assist/ask") {
      posts.push(payload);
      if (askMode === "limit")
        res
          .writeHead(400)
          .end(JSON.stringify({ code: "ask_limit", message: "Ask limit reached for this meeting." }));
      else if (askMode === "hold") held = { payload, res };
      else {
        const answer = {
          id: "a-" + posts.length,
          kind: "answer",
          source: "ask",
          question: payload.question,
          title: "Answer: " + payload.question,
          body: payload.intent === "expand" ? "Expanded body." : "Answer body.",
          dismissed: false,
          request_id: payload.request_id,
          expansion_options: payload.intent === "expand" ? [] : ["code"],
        };
        items.push(answer);
        res.end(JSON.stringify({ item: answer }));
      }
    } else if (req.method === "POST" && /\/assist\/[^/]+\/dismiss$/.test(url.pathname)) {
      const itemId = url.pathname.split("/").at(-2);
      if (itemId === "2") res.writeHead(500).end("{}");
      else {
        items.find((i) => i.id === itemId).dismissed = true;
        res.end(JSON.stringify({ dismissed: true }));
      }
    } else if (url.pathname === "/meetings/" + id + "/live-view")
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

  // Ask: Enter sends the full payload once and the answer appears.
  const box = page.getByLabel("Ask Felix a question");
  await box.fill("What did we agree?");
  await box.press("Enter");
  await page.getByText("Answer: What did we agree?").waitFor();
  assert.equal(posts.length, 1);
  assert.deepEqual(Object.keys(posts[0]).sort(), [
    "focus", "intent", "parent_item_id", "question", "request_id",
  ]);
  assert.equal(posts[0].intent, "answer");
  // Expansion uses the card's own option and is a separate ask.
  await page.getByRole("button", { name: "Full solution" }).click();
  await page.getByText("Expanded body.").waitFor();
  assert.equal(posts[1].intent, "expand");
  assert.equal(posts[1].parent_item_id, "a-1");
  assert.equal(posts[1].focus, "code");
  assert.notEqual(posts[1].request_id, posts[0].request_id);

  // Dismissal is shared and optimistic; a refusal brings the card back.
  const dismissOn = (title) =>
    page
      .locator(".card", { has: page.getByRole("heading", { name: title, exact: true }) })
      .getByRole("button", { name: "Dismiss on all your Felix devices" });
  await dismissOn("Card 3").click();
  await page.getByRole("heading", { name: "Card 3", exact: true }).waitFor({ state: "detached" });
  await dismissOn("Card 2").click();
  await page.getByText("Couldn't dismiss that card").waitFor();
  await page.getByRole("heading", { name: "Card 2", exact: true }).waitFor();

  // The panel closes (here: reloads) mid-ask. The answer is saved anyway, and
  // the reopened panel reconciles it from the snapshot instead of resending.
  askMode = "hold";
  await box.fill("Held question?");
  await box.press("Enter");
  await page.getByText("Felix is working on your question…").waitFor();
  while (!held) await page.waitForTimeout(50);
  await page.reload();
  items.push({
    id: "a-held",
    kind: "answer",
    source: "ask",
    question: held.payload.question,
    title: "Answer: Held question?",
    body: "Saved while the panel was closed.",
    dismissed: false,
    request_id: held.payload.request_id,
  });
  held.res.destroy();
  await page.getByText("Saved while the panel was closed.").waitFor({ timeout: 15000 });
  assert.equal(posts.length, 3);
  assert.equal(await page.getByRole("button", { name: "Retry" }).count(), 0);

  // The meeting's ask cap closes asking with no Retry.
  askMode = "limit";
  await box.fill("One more?");
  await box.press("Enter");
  await page.getByText("Ask limit reached for this meeting.").waitFor();
  assert.ok(await box.isDisabled());
  assert.equal(await page.getByRole("button", { name: "Retry" }).count(), 0);
  askMode = "answer";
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
  // Read-only once ended: no asking, expansion or dismissal.
  assert.equal(await second.getByLabel("Ask Felix a question").count(), 0);
  assert.equal(
    await second.getByRole("button", { name: "Dismiss on all your Felix devices" }).count(),
    0,
  );
  assert.equal(await second.getByRole("button", { name: "Full solution" }).count(), 0);
  const liveReads = () => reads.filter((r) => r.endsWith("/live-view")).length;
  const afterEnd = liveReads();
  await second.waitForTimeout(12000);
  assert.equal(liveReads(), afterEnd);

  await page.getByRole("button", { name: "Sign out" }).click();
  await second.getByRole("button", { name: "Sign in with Google" }).waitFor();
  assert.equal(await second.getByText("Pick a launch date.").count(), 0);
  assert.ok(signedOut);
  assert.equal(rotations, 1);
  // Only the read routes plus ask and dismiss: never capture, notes or end.
  assert.ok(
    reads.every((r) =>
      /^(GET \/meetings\/(active-assist|[0-9a-f-]{36}\/live-view)|POST \/meetings\/[0-9a-f-]{36}\/assist\/(ask|[^/]+\/dismiss))$/.test(r),
    ),
  );
  console.log(
    "Unpacked Chromium: PKCE, 401 rotation, picker join after worker restart, live polling, reader follow and New cards, hide content, ask and expand, dismiss and rollback, mid-ask reload reconciled without resend, ask cap, remembered selection, link join, unavailable meeting, read-only end with polling stopped, only read, ask and dismiss requests, and two-panel logout passed.",
  );
} finally {
  await browser?.close();
  fixture.close();
  await rm(temp, { recursive: true, force: true });
}
