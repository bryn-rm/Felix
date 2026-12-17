"use client";

import { usePathname } from "next/navigation";
import Link from "next/link";
import {
  Home,
  Inbox,
  Mic,
  Calendar,
  Clock,
  Target,
  Users,
  FileText,
  Folder,
  Briefcase,
  Radio,
  Settings,
  Bell,
} from "lucide-react";
import useSWR from "swr";
import { api } from "@/lib/api";
import type { Settings as UserSettings } from "@/lib/types";
import { cn } from "@/lib/cn";
import { Sidebar } from "@/components/layout/Sidebar";
import { GoogleDisconnectedBanner } from "@/components/layout/GoogleDisconnectedBanner";
import { VoiceProvider, useVoiceContext } from "@/components/felix/VoiceContext";
import { VoiceModal } from "@/components/felix/VoiceModal";
import { FloatingVoiceFab } from "@/components/felix/FloatingVoiceFab";

interface AppShellProps {
  userEmail: string;
  displayName: string | null;
  children: React.ReactNode;
}

const PAGE_TITLES: Record<string, string> = {
  "/home": "Home",
  "/dashboard": "Dashboard",
  "/inbox": "Inbox",
  "/calendar": "Calendar",
  "/follow-ups": "Follow-ups",
  "/commitments": "Commitments",
  "/projects": "Projects",
  "/jobs": "Jobs",
  "/meetings": "Meetings",
  "/contacts": "Contacts",
  "/templates": "Templates",
  "/settings": "Settings",
  "/briefing": "Briefing",
};

const MOBILE_NAV = [
  { href: "/home", icon: Home, label: "Home" },
  { href: "/inbox", icon: Inbox, label: "Inbox" },
  { href: "/briefing", icon: Mic, label: "Briefing" },
  { href: "/calendar", icon: Calendar, label: "Calendar" },
  { href: "/follow-ups", icon: Clock, label: "Follow-ups" },
  { href: "/commitments", icon: Target, label: "Commitments" },
  { href: "/projects", icon: Folder, label: "Projects" },
  { href: "/contacts", icon: Users, label: "Contacts" },
  { href: "/templates", icon: FileText, label: "Templates" },
  { href: "/settings", icon: Settings, label: "Settings" },
];

// The page frame AppShell puts around every route. Pages never set their own
// outer width or padding. `fill` gives the page a fixed height for layouts that
// scroll internally (chat, split panes, the calendar grid, the live meeting).
type PageFrame = { width: "reading" | "list" | "full"; fill?: boolean };

const PAGE_FRAMES: Array<[RegExp, PageFrame]> = [
  [/^\/home$/, { width: "reading", fill: true }],
  [/^\/inbox(\/|$)/, { width: "list", fill: true }],
  [/^\/calendar$/, { width: "full", fill: true }],
  [/^\/meetings\/live\//, { width: "full", fill: true }],
  [/^\/jobs$/, { width: "full", fill: true }],
  [/^\/(briefing|settings)$/, { width: "reading" }],
  [/^\/(meetings|jobs)\/[^/]+$/, { width: "reading" }],
];

const FRAME_WIDTHS = { reading: "max-w-reading", list: "max-w-list", full: "" } as const;

export function getPageFrame(pathname: string): PageFrame {
  return PAGE_FRAMES.find(([pattern]) => pattern.test(pathname))?.[1] ?? { width: "list" };
}

function getPageTitle(pathname: string): string {
  for (const [prefix, title] of Object.entries(PAGE_TITLES)) {
    if (pathname === prefix || pathname.startsWith(prefix + "/")) {
      return title;
    }
  }
  return "Felix";
}

function initials(displayName: string | null, email: string): string {
  if (displayName) {
    const parts = displayName.trim().split(/\s+/);
    if (parts.length >= 2) {
      return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
    }
    return parts[0].slice(0, 2).toUpperCase();
  }
  return email.slice(0, 2).toUpperCase();
}

/**
 * Inner shell — runs inside the VoiceProvider so it can read modal state.
 */
function ShellInner({ userEmail, displayName, children }: AppShellProps) {
  const pathname = usePathname();
  const { modalOpen } = useVoiceContext();
  // Fail closed: Jobs / Meetings appear in the mobile nav only when their
  // per-user mode is explicitly enabled. Match the desktop order after Projects.
  const { data: settings } = useSWR<UserSettings>("/settings", (url: string) =>
    api.get<UserSettings>(url),
  );
  const mobileNav = [
    ...MOBILE_NAV.slice(0, 7),
    ...(settings?.job_search_mode
      ? [{ href: "/jobs", icon: Briefcase, label: "Jobs" }]
      : []),
    ...(settings?.meeting_capture_mode
      ? [{ href: "/meetings", icon: Radio, label: "Meetings" }]
      : []),
    ...MOBILE_NAV.slice(7),
  ];

  const title = getPageTitle(pathname);
  const frame = getPageFrame(pathname);
  const avatarText = initials(displayName, userEmail);

  return (
    <div className="flex h-screen overflow-hidden bg-felix-deep text-slate-100">
      {/* Desktop collapsible sidebar */}
      <Sidebar userEmail={userEmail} displayName={displayName} />

      {/* Main area */}
      <div className="flex flex-1 flex-col overflow-hidden">
        <header className="flex h-14 shrink-0 items-center justify-between border-b border-white/[0.04] bg-felix-deep px-4">
          <div className="flex items-center gap-3">
            <p className="text-base font-semibold text-slate-100">{title}</p>
          </div>

          <div className="flex items-center gap-3">
            <button
              aria-label="Notifications"
              className="rounded p-1.5 text-slate-400 transition-colors hover:bg-slate-700 hover:text-slate-100"
            >
              <Bell className="h-5 w-5" />
            </button>

            <div
              className="flex h-8 w-8 items-center justify-center rounded-full bg-felix-accent text-xs font-bold text-white"
              title={displayName ?? userEmail}
            >
              {avatarText}
            </div>
          </div>
        </header>

        <GoogleDisconnectedBanner />

        {/* Page content — extra bottom padding on mobile so the bottom nav doesn't overlap */}
        <main className="flex-1 overflow-y-auto pb-20 md:pb-0">
          <div
            className={cn(
              "mx-auto flex w-full flex-col p-4 md:p-6",
              FRAME_WIDTHS[frame.width],
              frame.fill ? "h-full" : "min-h-full",
            )}
          >
            {children}
          </div>
        </main>
      </div>

      {/* Mobile bottom nav bar — icons only, scrolls horizontally if cramped */}
      <nav
        className="fixed bottom-0 left-0 right-0 z-30 flex items-center justify-around overflow-x-auto border-t border-white/[0.04] bg-felix-panel py-2 md:hidden"
        aria-label="Mobile navigation"
      >
        {mobileNav.map(({ href, icon: Icon, label }) => {
          const active = pathname === href || pathname.startsWith(href + "/");
          return (
            <Link
              key={href}
              href={href}
              className={[
                "flex shrink-0 flex-col items-center justify-center px-3 py-1 transition-colors",
                active ? "text-felix-accent-light" : "text-slate-500",
              ].join(" ")}
              aria-label={label}
            >
              <Icon className="h-5 w-5" />
            </Link>
          );
        })}
      </nav>

      {/* Floating Voice Orb FAB — present on every page */}
      <FloatingVoiceFab />

      {/* Full-screen Voice Modal — shared session via context */}
      {modalOpen && <VoiceModal />}
    </div>
  );
}

export function AppShell(props: AppShellProps) {
  return (
    <VoiceProvider>
      <ShellInner {...props} />
    </VoiceProvider>
  );
}
