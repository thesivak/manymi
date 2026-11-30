"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { authClient } from "@/lib/auth-client";
import { DeleteAccountForm } from "./DeleteAccountForm";

export function LegalAcceptForm({ version }: { version: string }) {
  const router = useRouter();
  const [accepted, setAccepted] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onAccept() {
    setPending(true);
    setError(null);
    const res = await fetch("/api/legal/accept", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ version }),
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      setError(data.error ?? "Souhlas se nepodařilo uložit.");
      setPending(false);
      return;
    }
    router.replace("/");
    router.refresh();
  }

  return (
    <div className="auth-form">
      <label className="auth-consent">
        <input type="checkbox" checked={accepted} onChange={(e) => setAccepted(e.target.checked)} />
        <span>
          Souhlasím s <Link href="/podminky" target="_blank">obchodními podmínkami</Link> a{" "}
          <Link href="/zpracovatelska-smlouva" target="_blank">zpracovatelskou smlouvou</Link>,
          potvrzuji, že službu užívám jako podnikatel, a beru na vědomí{" "}
          <Link href="/ochrana-osobnich-udaju" target="_blank">zásady ochrany osobních údajů</Link>.
        </span>
      </label>
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <Button type="button" className="w-full" disabled={!accepted || pending} onClick={onAccept}>
        {pending ? "Ukládám…" : "Pokračovat"}
      </Button>
      <p className="auth-links">
        Nesouhlasíte?{" "}
        <button
          type="button"
          className="link-button"
          onClick={async () => {
            await authClient.signOut();
            router.replace("/sign-in");
          }}
        >
          Odhlásit se
        </button>
      </p>
      <details className="auth-hint">
        <summary style={{ cursor: "pointer" }}>Chci účet rovnou zrušit</summary>
        <div style={{ marginTop: 12 }}>
          <DeleteAccountForm />
        </div>
      </details>
    </div>
  );
}
