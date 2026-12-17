import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

// Teach tailwind-merge the custom token names from tailwind.config.ts, so that
// e.g. `text-title` (size) and `text-fg` (colour) are not treated as conflicts.
const twMerge = extendTailwindMerge({
  extend: {
    classGroups: {
      "font-size": [{ text: ["display", "title", "section", "body", "supporting"] }],
      rounded: [{ rounded: ["element", "container"] }],
      duration: [{ duration: ["state", "enter"] }],
      ease: [{ ease: ["standard"] }],
      "max-w": [{ "max-w": ["reading", "list", "bubble"] }],
      "max-h": [{ "max-h": ["dialog"] }],
    },
  },
});

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
