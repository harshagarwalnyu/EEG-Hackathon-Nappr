"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Suspense, type ReactNode } from "react";
import type { MatchesResponse, MeResponse } from "@/types/api";
import { api, useApi } from "@/lib/client/api";
import { ErrorNote, Loading, MeContext } from "./ui";

const NAV = [
  { href: "/dashboard", label: "Dashboard" },
  { href: "/opportunities", label: "Opportunities" },
  { href: "/matches", label: "Matches" },
  { href: "/competitors", label: "Competitors" },
  { href: "/outreach", label: "Outreach" },
  { href: "/runs", label: "Runs" },
];

const CAP_TONE = { "live configured": "chip-ok", fixture: "chip-synthetic", "not configured": "chip-err" } as const;

export function Wordmark() {
  return (
    <span className="text-base leading-none text-ink">
      <span className="font-semibold">Nappr</span> <span className="text-body">Intelligence</span>
    </span>
  );
}

export function AppShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const me = useApi<MeResponse>("/api/me");
  // Refetched on navigation so the pending-match count stays current.
  const matches = useApi<MatchesResponse>(me.data ? "/api/matches" : null, pathname);
  const pending = matches.data?.matches.length ?? 0;
  const m = me.data;

  const signOut = async () => {
    await api("/api/auth/logout", { method: "POST" }).catch(() => {});
    window.location.assign(m?.workspace.mode === "demo" ? "/dashboard" : "/login");
  };

  return (
    <MeContext.Provider value={m}>
      <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:z-50 focus:bg-surface focus:p-2">
        Skip to content
      </a>
      <div className="flex min-h-screen flex-col md:flex-row">
        <aside className="shrink-0 border-b border-hairline bg-raised md:sticky md:top-0 md:h-screen md:w-60 md:border-b-0 md:border-r">
          <div className="flex h-full flex-col gap-4 p-4">
            <Link href="/dashboard" className="flex h-8 items-center px-2 hover:no-underline">
              <Wordmark />
            </Link>
            <nav aria-label="Primary" className="flex gap-1 overflow-x-auto md:flex-col md:overflow-visible">
              {NAV.map((n) => {
                const active = pathname === n.href || pathname.startsWith(n.href + "/") || (n.href === "/opportunities" && pathname.startsWith("/hotels"));
                return (
                  <Link
                    key={n.href}
                    href={n.href}
                    aria-current={active ? "page" : undefined}
                    className={`flex h-8 items-center justify-between gap-2 whitespace-nowrap rounded-lg px-2 font-medium transition-colors hover:no-underline ${
                      active ? "bg-surface text-ink shadow-[0_1px_2px_rgba(0,0,0,0.05)]" : "text-body hover:bg-surface/60"
                    }`}
                  >
                    {n.label}
                    {n.href === "/matches" && pending > 0 ? (
                      <span className="meta" aria-label={`${pending} pending review`} data-testid="nav-pending-matches">
                        {pending}
                      </span>
                    ) : null}
                  </Link>
                );
              })}
            </nav>
            <div className="mt-auto hidden text-[13px] md:block">
              <SessionBox me={m} onSignOut={signOut} />
            </div>
          </div>
        </aside>

        <div className="min-w-0 flex-1">
          {m ? (
            <div
              className="flex min-h-10 flex-wrap items-center gap-x-4 gap-y-1 border-b border-hairline bg-surface px-6 py-2 text-[13px]"
              data-testid="mode-banner"
              data-mode={m.workspace.mode}
            >
              <span className={`chip ${m.workspace.mode === "demo" ? "chip-synthetic" : "chip-plain"}`}>{m.workspace.mode === "demo" ? "Demo workspace" : "Private workspace"}</span>
              <span className="text-ink">
                {m.workspace.mode === "demo" ? "Demo workspace — synthetic data, clearly labeled" : "Confidential Nappr data — do not screenshot or share"}
              </span>
              <span className={`chip ${CAP_TONE[m.capabilities.research.status]}`} title={m.capabilities.research.detail} data-testid="research-capability">
                Research: {m.capabilities.research.status}
              </span>
              {!m.canWrite ? (
                <span data-testid="read-only-note">
                  Read-only, {m.user ? "viewer role" : "sign in to make changes"}
                  {!m.user ? (
                    <>
                      {" · "}
                      <Link href={`/login?next=${encodeURIComponent(pathname)}`}>Sign in</Link>
                    </>
                  ) : null}
                </span>
              ) : null}
              <span className="ml-auto md:hidden">
                <SessionBox me={m} onSignOut={signOut} inline />
              </span>
            </div>
          ) : null}
          <main id="main" className="mx-auto max-w-[1440px] p-6">
            {me.error ? <ErrorNote error={me.error} onRetry={me.reload} /> : null}
            {!m && !me.error ? <Loading label="Loading workspace" /> : null}
            {m ? <Suspense fallback={<Loading />}>{children}</Suspense> : null}
          </main>
        </div>
      </div>
    </MeContext.Provider>
  );
}

function SessionBox({ me, onSignOut, inline }: { me: MeResponse | null; onSignOut: () => void; inline?: boolean }) {
  const pathname = usePathname();
  if (!me) return null;
  return (
    <div className={inline ? "inline-flex items-center gap-2" : "space-y-2 border-t border-hairline px-2 pt-4"}>
      {!inline ? <p className="font-medium text-ink">{me.workspace.name}</p> : null}
      {me.user ? (
        <>
          <span className={inline ? "" : "block truncate text-muted"} title={me.user.email}>
            {me.user.email} · {me.user.role}
          </span>
          <button type="button" className="btn" onClick={onSignOut} data-testid="sign-out">
            Sign out
          </button>
        </>
      ) : (
        <Link className="btn" href={`/login?next=${encodeURIComponent(pathname)}`} data-testid="sign-in">
          Sign in
        </Link>
      )}
    </div>
  );
}
