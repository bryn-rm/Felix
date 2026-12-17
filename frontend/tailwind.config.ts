import type { Config } from "tailwindcss";

const role = (name: string) => `rgb(var(--felix-${name}-rgb) / <alpha-value>)`;

const config: Config = {
  content: ["./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        felix: {
          deep: "var(--felix-bg-deep)",
          panel: "var(--felix-bg-panel)",
          accent: "rgb(var(--felix-indigo-rgb) / <alpha-value>)",
          "accent-dim": "rgb(var(--felix-indigo-hover-rgb) / <alpha-value>)",
          "accent-light": "rgb(var(--felix-periwinkle-rgb) / <alpha-value>)",
          warm: "rgb(var(--felix-amber-rgb) / <alpha-value>)",
          bright: "var(--felix-text-bright)",
          heading: "var(--felix-text-heading)",
          muted: "var(--felix-text-muted)",
          dim: "var(--felix-text-dim)",
          ghost: "var(--felix-text-ghost)",
          footer: "var(--felix-text-footer)",
        },
        // Role colours: the only colours new app code should use.
        surface: {
          DEFAULT: role("surface"),
          raised: role("surface-raised"),
        },
        line: {
          DEFAULT: role("line"),
          strong: role("line-strong"),
        },
        fg: {
          DEFAULT: role("fg"),
          muted: role("fg-muted"),
        },
        accent: {
          DEFAULT: role("indigo"),
          light: role("periwinkle"), // accent as text on dark surfaces
        },
        warn: role("amber"),
        danger: role("danger"),
        success: role("success"),
      },
      maxWidth: {
        reading: "720px", // AppShell content widths
        list: "1040px",
      },
      borderRadius: {
        element: "8px", // controls
        container: "12px", // cards and panels; pills and avatars use rounded-full
      },
      fontSize: {
        display: ["1.75rem", { lineHeight: "2.25rem", fontWeight: "400" }], // pair with font-serif
        title: ["1.25rem", { lineHeight: "1.75rem", fontWeight: "600" }],
        section: ["1rem", { lineHeight: "1.5rem", fontWeight: "600" }],
        body: ["0.875rem", { lineHeight: "1.25rem" }],
        supporting: ["0.75rem", { lineHeight: "1rem" }],
      },
      transitionDuration: {
        state: "175ms",
        enter: "410ms",
      },
      transitionTimingFunction: {
        standard: "cubic-bezier(0.16, 1, 0.3, 1)",
      },
      fontFamily: {
        serif: ["'Instrument Serif'", "serif"],
        sans: ["'DM Sans'", "system-ui", "-apple-system", "sans-serif"],
      },
    },
  },
  plugins: [],
};

export default config;
