"use client";

import { useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { authClient } from "@/lib/auth-client";
import { cn } from "@/lib/utils";

interface CompanyOption {
  id: string;
  name: string;
  ico: string;
}

export function OAuthCompanyForm({
  companies,
  activeCompanyId,
}: {
  companies: CompanyOption[];
  activeCompanyId: string;
}) {
  const [selected, setSelected] = useState(activeCompanyId);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onContinue() {
    setPending(true);
    setError(null);
    const res = await fetch("/api/oauth/company", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ companyId: selected }),
    });
    if (!res.ok) {
      setError("Firmu se nepodařilo vybrat. Zkuste to prosím znovu.");
      setPending(false);
      return;
    }
    const { data, error: err } = await authClient.oauth2.continue({ postLogin: true });
    if (err) {
      setError(err.message ?? "Autorizaci se nepodařilo dokončit. Spusťte připojení v asistentovi znovu.");
      setPending(false);
      return;
    }
    const url = (data as { url?: string } | null)?.url;
    if (url) window.location.href = url;
  }

  return (
    <div className="auth-form">
      <RadioGroup className="oauth-companies" aria-label="Firma" value={selected} onValueChange={setSelected}>
        {companies.map((company) => (
          <label
            key={company.id}
            className={cn(
              "oauth-company",
              // .oauth-company:has(input:checked) nezachytí Radix položku (je to <button>).
              selected === company.id && "border-foreground! shadow-[0_0_0_1px_var(--ink)]",
            )}
          >
            <RadioGroupItem value={company.id} />
            <span>
              <strong>{company.name}</strong>
              {company.ico && <span className="muted num"> · IČO {company.ico}</span>}
            </span>
          </label>
        ))}
      </RadioGroup>
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <Button type="button" className="w-full" disabled={pending || !selected} onClick={onContinue}>
        {pending ? "Pokračuji…" : "Pokračovat"}
      </Button>
    </div>
  );
}
