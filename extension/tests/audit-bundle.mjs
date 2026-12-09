// Audits a production build (default dist/) before it is loaded or shipped:
// the manifest asks for nothing beyond the plan's permissions and origins, every
// script is packaged locally, and no capture or dynamic-code API is bundled.
// Run after `npm run build` with the same FELIX_*/SUPABASE_* settings.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { loadEnv } from "vite";

const dist = process.argv[2] || "dist";
const env = { ...loadEnv("production", ".", ""), ...process.env };
const origin = (name) => new URL(env[name]).origin;
const api = origin("FELIX_API_ORIGIN");
const auth = origin("SUPABASE_ORIGIN");

const manifest = JSON.parse(readFileSync(join(dist, "manifest.json"), "utf8"));
assert.equal(manifest.manifest_version, 3);
assert.deepEqual([...manifest.permissions].sort(), ["identity", "sidePanel", "storage"]);
assert.deepEqual(
  [...manifest.host_permissions].sort(),
  [...new Set([api, auth])].map((host) => host + "/*").sort(),
);
assert.equal(
  manifest.content_security_policy.extension_pages,
  `script-src 'self'; object-src 'none'; connect-src ${api} ${auth}`,
);
for (const key of [
  "key", // the development ID key belongs only in `--mode development` builds
  "content_scripts",
  "optional_permissions",
  "optional_host_permissions",
  "externally_connectable",
  "web_accessible_resources",
])
  assert.ok(!(key in manifest), "manifest must not declare " + key);

const files = readdirSync(dist, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile())
  .map((entry) => join(entry.parentPath, entry.name));

// Capture belongs to the Felix tab; the panel never records, streams or runs
// fetched code.
const forbidden = [
  "getUserMedia",
  "getDisplayMedia",
  "tabCapture",
  "desktopCapture",
  "MediaRecorder",
  "AudioContext",
  "WebSocket",
  "importScripts",
  "chrome.scripting",
  "new Function",
  "eval(",
];
for (const file of files) {
  const name = relative(dist, file);
  if (file.endsWith(".html"))
    for (const [, url] of readFileSync(file, "utf8").matchAll(/(?:src|href)="([^"]*)"/g))
      assert.match(url, /^\.?\//, `${name} loads ${url}; package it locally`);
  if (!file.endsWith(".js")) continue;
  const code = readFileSync(file, "utf8");
  for (const token of forbidden)
    assert.ok(!code.includes(token), `${name} contains ${token}`);
  assert.ok(!/import\(\s*["'`]https?:/.test(code), `${name} imports remote code`);
  // The one outbound link opens a new tab at the configured Felix origin.
  for (const [use] of code.matchAll(/chrome\.tabs\.\w+/g))
    assert.equal(use, "chrome.tabs.create", `${name} uses ${use}`);
}

console.log(`Bundle audit passed: ${files.length} files in ${dist}`);
