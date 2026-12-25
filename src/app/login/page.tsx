"use client";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense, useState } from "react";
import { api } from "@/lib/client/api";
import { Wordmark } from "@/components/app-shell";
import { ErrorNote, useAction } from "@/components/ui";

function safeNext(raw: string): string {
  if (typeof window === "undefined") return "/dashboard";
  try {
    const u = new URL(raw, window.location.origin);
    return u.origin === window.location.origin ? u.pathname + u.search : "/dashboard";
  } catch {
    return "/dashboard";
  }
}

function LoginForm() {
  const params = useSearchParams();
  const raw = params.get("next") ?? "/dashboard";
  // Only same-origin destinations: resolve like the browser would, then compare origins
  // (prefix checks miss inputs such as "/\t/evil.example").
  const next = safeNext(raw);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const act = useAction();

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    void act.run("login", async () => {
      await api("/api/auth/login", { method: "POST", body: { email, password } });
      window.location.assign(next); // full reload so the session is picked up everywhere
    });
  };

  return (
    <form onSubmit={submit} className="card w-full max-w-sm space-y-4 p-6">
      <div>
        <Wordmark />
        <h1 className="mt-4 text-base font-medium">Sign in</h1>
        <p className="text-muted">Access is limited to members on the workspace allowlist. There is no public sign-up.</p>
      </div>
      <ErrorNote error={act.error} />
      <div>
        <label className="field-label" htmlFor="email">
          Work email
        </label>
        <input id="email" className="input w-full" type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} data-testid="login-email" />
      </div>
      <div>
        <label className="field-label" htmlFor="password">
          Password
        </label>
        <input id="password" className="input w-full" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} data-testid="login-password" />
      </div>
      <button type="submit" className="btn btn-primary w-full" disabled={act.busy !== null} data-testid="login-submit">
        {act.busy ? "Signing in" : "Sign in"}
      </button>
      <p className="text-muted">
        The demo workspace can be <Link href="/dashboard">browsed read-only</Link> without signing in
      </p>
    </form>
  );
}

export default function LoginPage() {
  return (
    <main className="flex min-h-screen items-center justify-center p-4">
      <Suspense>
        <LoginForm />
      </Suspense>
    </main>
  );
}
