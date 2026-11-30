import type { Metadata } from "next";
import { APP_URL } from "@/lib/site-urls";
import { WaitlistForm } from "./WaitlistForm";

export const metadata: Metadata = {
  title: "Waitlist — Manymi",
  description: "Požádejte o přístup do uzavřené bety Manymi, české online fakturace.",
  alternates: { canonical: "/waitlist" },
};

export default function WaitlistPage() {
  return (
    <main className="container lp-waitlist">
      <div className="lp-waitlist__text">
        <p className="eyebrow">Uzavřená beta</p>
        <h1 className="display h-page">Požádejte o přístup.</h1>
        <p className="lead">
          Nechte nám svůj e-mail. Přístupy pouštíme postupně a jakmile na vás přijde řada, přijde
          vám pozvánka. Během bety je Manymi zdarma.
        </p>
        <p className="small muted lp-waitlist__signin">
          Už máte pozvánku?{" "}
          <a className="link link--quiet" href={`${APP_URL}/sign-up`}>
            Dokončit registraci
          </a>{" "}
          nebo{" "}
          <a className="link link--quiet" href={`${APP_URL}/sign-in`}>
            se přihlásit
          </a>
          .
        </p>
      </div>
      <div className="lp-waitlist__form">
        <WaitlistForm />
      </div>
    </main>
  );
}
