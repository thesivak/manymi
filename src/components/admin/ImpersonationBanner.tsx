"use client";

import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";

/** Výrazný pruh během impersonace: superadmin vždy ví, za koho právě jedná. */
export function ImpersonationBanner({ email }: { email: string | null }) {
  const [pending, setPending] = useState(false);

  async function stop() {
    setPending(true);
    const res = await fetch("/api/admin/impersonate/stop", { method: "POST" }).catch(() => null);
    if (!res?.ok) {
      toast.error("Impersonaci se nepodařilo ukončit. Odhlaste se a přihlaste znovu.");
      setPending(false);
      return;
    }
    window.location.href = "/admin";
  }

  return (
    <div className="impersonation-banner" role="status">
      <div className="container impersonation-banner__in">
        <span>
          {email ? (
            <>
              Jste přihlášen jako <strong>{email}</strong> (impersonace jen pro čtení, nejdéle 30 minut).
            </>
          ) : (
            "Impersonace vypršela. Pro návrat k úpravám ji ukončete."
          )}
        </span>
        <Button type="button" variant="outline" size="sm" onClick={stop} disabled={pending}>
          {pending ? "Ukončuji…" : "Ukončit a vrátit se"}
        </Button>
      </div>
    </div>
  );
}
