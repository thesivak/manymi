"use client";

import { useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { authClient } from "@/lib/auth-client";

export function OAuthConsentForm({
  clientName,
  clientHost,
  redirectTarget,
  companyName,
  companyId,
  scopes,
}: {
  clientName: string;
  clientHost: string | null;
  redirectTarget: string | null;
  companyName: string;
  companyId: string;
  scopes: Array<{ id: string; label: string }>;
}) {
  const [pending, setPending] = useState<"accept" | "deny" | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function decide(accept: boolean) {
    setPending(accept ? "accept" : "deny");
    setError(null);
    if (accept) {
      // Výběr firmy se mohl mezitím změnit v jiné záložce: povolit jen zobrazenou firmu.
      const check = await fetch(`/api/oauth/company?expected=${encodeURIComponent(companyId)}`);
      if (!check.ok) {
        setError("Výběr firmy se mezitím změnil. Spusťte připojení v asistentovi znovu.");
        setPending(null);
        return;
      }
    }
    const { data, error: err } = await authClient.oauth2.consent({ accept });
    if (err) {
      setError(err.message ?? "Rozhodnutí se nepodařilo uložit. Spusťte připojení v asistentovi znovu.");
      setPending(null);
      return;
    }
    const url = (data as { url?: string } | null)?.url;
    if (url) window.location.href = url;
  }

  return (
    <div className="auth-form">
      <p className="oauth-consent__who">
        <strong>{clientName}</strong>
        {clientHost ? (
          <span className="muted"> (ověřeno: {clientHost})</span>
        ) : (
          <span className="muted"> (neověřená aplikace)</span>
        )}{" "}
        žádá o přístup k firmě{" "}
        <strong>{companyName}</strong>. Aplikace bude moct:
      </p>
      <ul className="oauth-consent__scopes">
        {scopes.map((scope) => (
          <li key={scope.id}>{scope.label}</li>
        ))}
      </ul>
      {redirectTarget && (
        <p className="small">
          Po povolení vás přesměrujeme na: <strong style={{ overflowWrap: "anywhere" }}>{redirectTarget}</strong>
        </p>
      )}

      <p className="small muted">
        {clientHost ? "" : "Název uvádí aplikace sama, Manymi ho neověřuje — rozhodující je adresa přesměrování výše. "}Přístup můžete kdykoli zrušit v Manymi → Nastavení → MCP & API. Povolujte jen aplikace,
        kterým věříte.
      </p>
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <Button type="button" className="w-full" disabled={pending !== null} onClick={() => decide(true)}>
        {pending === "accept" ? "Povoluji…" : "Povolit přístup"}
      </Button>
      <Button type="button" variant="outline" className="w-full" disabled={pending !== null} onClick={() => decide(false)}>
        {pending === "deny" ? "Odmítám…" : "Odmítnout"}
      </Button>
    </div>
  );
}
