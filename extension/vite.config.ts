import { readFileSync } from "node:fs";
import { defineConfig, loadEnv } from "vite";

export default defineConfig(({ mode }) => {
  const env = { ...loadEnv(mode, ".", ""), ...process.env };
  function origin(name: string) {
    const url = new URL(env[name] || "");
    const local = ["localhost", "127.0.0.1"].includes(url.hostname);
    if (
      !(url.protocol === "https:" || (local && url.protocol === "http:")) ||
      url.href !== url.origin + "/"
    )
      throw Error("Expected a bare HTTPS or loopback origin in " + name);
    return url.origin;
  }
  const web = origin("FELIX_WEB_ORIGIN"),
    api = origin("FELIX_API_ORIGIN"),
    auth = origin("SUPABASE_ORIGIN");
  const key = env.SUPABASE_PUBLIC_KEY || "";
  const anon =
    key.split(".").length === 3 &&
    JSON.parse(Buffer.from(key.split(".")[1], "base64url").toString()).role ===
      "anon";
  if (!anon && !/^sb_publishable_[A-Za-z0-9_-]+$/.test(key))
    throw Error("Set SUPABASE_PUBLIC_KEY to a publishable or anon key");
  return {
    define: { __FELIX__: JSON.stringify({ web, api, auth, key }) },
    build: {
      target: "chrome129",
      rollupOptions: {
        input: { background: "src/background.ts", sidepanel: "sidepanel.html" },
        output: { entryFileNames: "[name].js" },
      },
    },
    plugins: [
      {
        name: "felix-manifest",
        generateBundle() {
          this.emitFile({
            type: "asset",
            fileName: "manifest.json",
            source: JSON.stringify(
              {
                manifest_version: 3,
                name: "Felix Live Assist",
                version: "0.1.0",
                minimum_chrome_version: "129",
                ...(mode === "development"
                  ? { key: readFileSync("dev-public-key.txt", "utf8").trim() }
                  : {}),
                permissions: ["sidePanel", "identity", "storage"],
                host_permissions: [...new Set([api, auth])].map(
                  (host) => host + "/*",
                ),
                background: { service_worker: "background.js", type: "module" },
                action: {
                  default_title: "Open Felix Live Assist",
                  default_icon: {
                    16: "icons/felix-16.png",
                    32: "icons/felix-32.png",
                  },
                },
                icons: {
                  16: "icons/felix-16.png",
                  32: "icons/felix-32.png",
                  48: "icons/felix-48.png",
                  128: "icons/felix-128.png",
                },
                side_panel: { default_path: "sidepanel.html" },
                content_security_policy: {
                  extension_pages:
                    "script-src 'self'; object-src 'none'; connect-src " +
                    api +
                    " " +
                    auth,
                },
              },
              null,
              2,
            ),
          });
        },
      },
    ],
  };
});
