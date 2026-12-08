"use client";

import Link from "next/link";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

type Status = "idle" | "sending" | "done" | "error";

export function WaitlistForm() {
  const [status, setStatus] = useState<Status>("idle");
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setStatus("sending");
    setError(null);
    const form = new FormData(event.currentTarget);
    const res = await fetch("/api/waitlist", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(Object.fromEntries(form.entries())),
    }).catch(() => null);
    if (res?.ok) {
      setStatus("done");
      return;
    }
    const data = (await res?.json().catch(() => ({}))) as { error?: string } | undefined;
    setError(data?.error ?? "Přihlášku se nepodařilo odeslat. Zkuste to prosím znovu.");
    setStatus("error");
  }

  if (status === "done") {
    return (
      <div className="lp-form lp-form--done" role="status">
        <p className="lp-form__title">
          <span className="lp-dot" aria-hidden="true" /> Jste na seznamu.
        </p>
        <p className="lp-form__note">
          Jakmile na vás přijde řada, pošleme vám pozvánku e-mailem. Do té doby nic dalšího dělat
          nemusíte.
        </p>
      </div>
    );
  }

  return (
    <form className="lp-form" onSubmit={onSubmit} noValidate={false}>
      <label className="lp-field">
        <span>E-mail</span>
        <Input type="email" name="email" required autoComplete="email" placeholder="vy@firma.cz" />
      </label>
      <label className="lp-field">
        <span>
          Jméno <em>— volitelné</em>
        </span>
        <Input type="text" name="name" autoComplete="name" maxLength={120} />
      </label>
      <label className="lp-field">
        <span>
          Firma nebo IČO <em>— volitelné</em>
        </span>
        <Input type="text" name="company" autoComplete="organization" maxLength={160} />
      </label>
      <label className="lp-hp" aria-hidden="true">
        Web
        <input type="text" name="website" tabIndex={-1} autoComplete="off" />
      </label>
      {error && (
        <p className="lp-form__error" role="alert">
          {error}
        </p>
      )}
      <Button className="lp-form__submit" size="lg" type="submit" disabled={status === "sending"}>
        {status === "sending" ? "Odesílám…" : "Připojit se na waitlist"}
      </Button>
      <p className="lp-form__note">
        E-mail použijeme jen k pozvání do bety. Podrobnosti v{" "}
        <Link href="/ochrana-osobnich-udaju">zásadách ochrany osobních údajů</Link>.
      </p>
    </form>
  );
}
