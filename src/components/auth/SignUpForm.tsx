"use client";

import Link from "next/link";
import { useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { authClient } from "@/lib/auth-client";
import { GoogleButton, OrDivider } from "./GoogleButton";
import { authErrorMessage } from "./messages";

export function SignUpForm({
  legalVersion,
  googleEnabled,
}: {
  legalVersion: string;
  googleEnabled: boolean;
}) {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [accepted, setAccepted] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [done, setDone] = useState(false);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!accepted) {
      setError("Pro registraci je nutné souhlasit s podmínkami a zpracovatelskou smlouvou.");
      return;
    }
    setPending(true);
    setError(null);
    const { error: err } = await authClient.signUp.email({
      name: name.trim(),
      email: email.trim(),
      password,
      callbackURL: "/",
      acceptedLegalVersion: legalVersion,
    } as Parameters<typeof authClient.signUp.email>[0]);
    setPending(false);
    if (err) {
      setError(authErrorMessage(err));
      return;
    }
    setDone(true);
  }

  if (done) {
    return (
      <Alert>
        <AlertTitle>Zkontrolujte e-mail</AlertTitle>
        <AlertDescription>
          Na adresu <strong>{email.trim()}</strong> jsme poslali odkaz pro potvrzení účtu. Po
          kliknutí budete rovnou přihlášeni.
        </AlertDescription>
      </Alert>
    );
  }

  const legalConsent = (
    <>
      Souhlasím s <Link href="/podminky" target="_blank">obchodními podmínkami</Link> a{" "}
      <Link href="/zpracovatelska-smlouva" target="_blank">zpracovatelskou smlouvou</Link>,
      potvrzuji, že službu užívám jako podnikatel, a beru na vědomí{" "}
      <Link href="/ochrana-osobnich-udaju" target="_blank">zásady ochrany osobních údajů</Link>.
    </>
  );

  return (
    <div className="auth-form">
      {googleEnabled && (
        <>
          <GoogleButton callbackURL="/" label="Registrovat přes Google" />
          <p className="auth-hint">
            Při registraci přes Google vás po prvním přihlášení požádáme o souhlas s podmínkami.
          </p>
          <OrDivider />
        </>
      )}
      <form onSubmit={onSubmit} className="auth-form">
        <div className="auth-field">
          <Label htmlFor="name">Jméno a příjmení</Label>
          <Input
            id="name"
            autoComplete="name"
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </div>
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
          <Label htmlFor="password">Heslo (alespoň 10 znaků)</Label>
          <Input
            id="password"
            type="password"
            autoComplete="new-password"
            minLength={10}
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </div>
        <label className="auth-consent">
          <Checkbox
            className="mt-[3px]"
            checked={accepted}
            onCheckedChange={(c) => setAccepted(c === true)}
            required
          />
          <span>{legalConsent}</span>
        </label>
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        <Button type="submit" className="w-full" disabled={pending}>
          {pending ? "Zakládám účet…" : "Založit účet"}
        </Button>
      </form>
      <p className="auth-links">
        Už máte účet? <Link href="/sign-in">Přihlásit se</Link>
      </p>
    </div>
  );
}
