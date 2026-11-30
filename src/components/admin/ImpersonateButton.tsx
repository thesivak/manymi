"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";

export function ImpersonateButton({ userId, email }: { userId: string; email: string }) {
  const [pending, setPending] = useState(false);

  async function start() {
    const reason = window.prompt(`Přihlásit se jako ${email}?\nDůvod (zapíše se do auditu):`, "Podpora na žádost uživatele");
    if (reason === null) return;
    setPending(true);
    const res = await fetch("/api/admin/impersonate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId, reason }),
    });
    if (res.ok) {
      window.location.href = "/";
      return;
    }
    const data = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
    window.alert(data.error ?? data.message ?? "Impersonaci se nepodařilo zahájit.");
    setPending(false);
  }

  return (
    <Button type="button" size="sm" variant="outline" disabled={pending} onClick={start}>
      {pending ? "Přepínám…" : "Přihlásit se jako"}
    </Button>
  );
}
