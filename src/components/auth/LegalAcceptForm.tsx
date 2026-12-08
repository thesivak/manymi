"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { ChevronDown } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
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
        <Checkbox className="mt-[3px]" checked={accepted} onCheckedChange={(c) => setAccepted(c === true)} />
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
        <Button
          type="button"
          variant="link"
          className="align-baseline"
          onClick={async () => {
            await authClient.signOut();
            router.replace("/sign-in");
          }}
        >
          Odhlásit se
        </Button>
      </p>
      <Collapsible className="auth-hint">
        <CollapsibleTrigger className="group inline-flex cursor-pointer items-center gap-1">
          Chci účet rovnou zrušit
          <ChevronDown className="size-3.5 transition-transform group-data-[state=open]:rotate-180" aria-hidden="true" />
        </CollapsibleTrigger>
        <CollapsibleContent>
          <div style={{ marginTop: 12 }}>
            <DeleteAccountForm />
          </div>
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
}
