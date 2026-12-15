"use client";

import clsx from "clsx";
import {
  ChartColumn,
  Hourglass,
  House,
  User,
  Wallet,
  type LucideIcon,
} from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Suspense, type ReactNode } from "react";
import { Logo } from "./logo";

const TABS: {
  href: string;
  label: string;
  icon: LucideIcon;
  match: (p: string) => boolean;
}[] = [
  {
    href: "/",
    label: "Home",
    icon: House,
    match: (p) =>
      p === "/" || p.startsWith("/activity") || p.startsWith("/withdraw"),
  },
  {
    href: "/analytics",
    label: "Analytics",
    icon: ChartColumn,
    match: (p) => p.startsWith("/analytics"),
  },
  {
    href: "/payouts",
    label: "Payouts",
    icon: Hourglass,
    match: (p) => p.startsWith("/payouts"),
  },
  {
    href: "/wallets",
    label: "Wallets",
    icon: Wallet,
    match: (p) => p.startsWith("/wallets"),
  },
  {
    href: "/profile",
    label: "Profile",
    icon: User,
    match: (p) => p.startsWith("/profile") || p.startsWith("/statements"),
  },
];

/**
 * The active tab comes from the URL path. On a page whose path has a part only
 * known per request (/statements/2026-11), reading it suspends, so each nav
 * renders its links unhighlighted until the path is known.
 */
function WithPath({
  render,
}: {
  render: (pathname: string | null) => ReactNode;
}) {
  return (
    <Suspense fallback={render(null)}>
      <PathReader render={render} />
    </Suspense>
  );
}

function PathReader({ render }: { render: (pathname: string) => ReactNode }) {
  return render(usePathname());
}

/** Desktop: a quiet sidebar. Mobile: the bottom tab bar from the mockups. */
export function Sidebar({ footer }: { footer: ReactNode }) {
  return (
    <aside className="sticky top-0 hidden h-dvh w-64 shrink-0 flex-col border-r border-line/70 bg-white/60 px-5 py-6 backdrop-blur lg:flex print:hidden">
      <Logo className="mb-8 px-2" />
      <WithPath render={(pathname) => <SidebarLinks pathname={pathname} />} />
      <div className="mt-auto">{footer}</div>
    </aside>
  );
}

function SidebarLinks({ pathname }: { pathname: string | null }) {
  return (
    <nav aria-label="Main" className="flex flex-col gap-1">
      {TABS.map(({ href, label, icon: Icon, match }) => {
        const active = pathname !== null && match(pathname);
        return (
          <Link
            key={href}
            href={href}
            aria-current={active ? "page" : undefined}
            className={clsx(
              "flex items-center gap-3 rounded-2xl px-3 py-2.5 text-sm font-semibold transition-colors",
              active
                ? "bg-brand-800 text-white shadow-sm"
                : "text-muted hover:bg-brand-50 hover:text-ink",
            )}
          >
            <Icon className="size-[18px]" aria-hidden strokeWidth={2.2} />
            {label}
          </Link>
        );
      })}
    </nav>
  );
}

export function BottomTabs() {
  return (
    <WithPath render={(pathname) => <BottomTabLinks pathname={pathname} />} />
  );
}

function BottomTabLinks({ pathname }: { pathname: string | null }) {
  return (
    <nav
      aria-label="Main"
      className="fixed inset-x-0 bottom-0 z-30 border-t border-line/80 bg-white/90 pb-[env(safe-area-inset-bottom)] backdrop-blur lg:hidden print:hidden"
    >
      <ul className="mx-auto flex max-w-md justify-between px-4">
        {TABS.map(({ href, label, icon: Icon, match }) => {
          const active = pathname !== null && match(pathname);
          return (
            <li key={href} className="flex-1">
              <Link
                href={href}
                aria-current={active ? "page" : undefined}
                className={clsx(
                  "flex flex-col items-center gap-1 py-2.5 text-[11px] font-semibold",
                  active ? "text-brand-700" : "text-subtle",
                )}
              >
                <span
                  className={clsx(
                    "grid h-7 w-12 place-items-center rounded-full transition-colors",
                    active && "bg-brand-100",
                  )}
                >
                  <Icon
                    className="size-5"
                    aria-hidden
                    strokeWidth={active ? 2.5 : 2}
                  />
                </span>
                {label}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
