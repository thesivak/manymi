"use client";

import { useState } from "react";

/** Výrazný pruh během impersonace: superadmin vždy ví, za koho právě jedná. */
export function ImpersonationBanner({ email }: { email: string }) {
  const [pending, setPending] = useState(false);

  async function stop() {
    setPending(true);
    await fetch("/api/admin/impersonate/stop", { method: "POST" });
    window.location.href = "/admin";
  }

  return (
    <div className="impersonation-banner" role="status">
      <div className="container impersonation-banner__in">
        <span>
          Jste přihlášen jako <strong>{email}</strong> (impersonace, nejdéle 30 minut).
        </span>
        <button type="button" onClick={stop} disabled={pending}>
          {pending ? "Ukončuji…" : "Ukončit a vrátit se"}
        </button>
      </div>
    </div>
  );
}
