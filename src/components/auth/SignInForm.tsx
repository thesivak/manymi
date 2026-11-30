"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { authClient } from "@/lib/auth-client";
import { GoogleButton, OrDivider } from "./GoogleButton";
import { authErrorMessage } from "./messages";

export function SignInForm({
  next,
  googleEnabled,
  registrationOpen,
  notice,
}: {
  next: string;
  googleEnabled: boolean;
  registrationOpen: boolean;
  notice?: string;
}) {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setPending(true);
    setError(null);
    const { data, error: err } = await authClient.signIn.email({
      email: email.trim(),
      password,
      callbackURL: next,
    });
    if (err) {
      setError(authErrorMessage(err));
      setPending(false);
      return;
    }
    // Přihlášení uprostřed připojování AI asistenta (OAuth): pokračujeme v autorizaci.
    const oauthRedirect = (data as { redirect?: boolean; url?: string } | null)?.url;
    if (oauthRedirect && new URLSearchParams(window.location.search).has("sig")) {
      window.location.href = oauthRedirect;
      return;
    }
    router.replace(next);
    router.refresh();
  }

  return (
    <div className="auth-form">
      {notice && (
        <Alert>
          <AlertDescription>{notice}</AlertDescription>
        </Alert>
      )}
      {googleEnabled && (
        <>
          <GoogleButton callbackURL={next} label="Pokračovat přes Google" />
          <OrDivider />
        </>
      )}
      <form onSubmit={onSubmit} className="auth-form">
        <div className="auth-field">
          <Label htmlFor="email">E-mail</Label>
          <Input
            id="email"
            type="email"
            autoComplete="email"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </div>
        <div className="auth-field">
          <Label htmlFor="password">Heslo</Label>
          <Input
            id="password"
            type="password"
            autoComplete="current-password"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </div>
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        <Button type="submit" className="w-full" disabled={pending}>
          {pending ? "Přihlašuji…" : "Přihlásit se"}
        </Button>
      </form>
      <p className="auth-links">
        <Link href="/zapomenute-heslo">Zapomenuté heslo</Link>
        {registrationOpen && (
          <>
            {" · "}
            <Link href="/sign-up">Založit účet</Link>
          </>
        )}
      </p>
    </div>
  );
}
