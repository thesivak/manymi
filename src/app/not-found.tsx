import type { Metadata } from "next";
import Link from "next/link";
import { BrandMark, BrandWord } from "@/components/Brand";
import { LegalFooter } from "@/components/LegalFooter";
import { OPERATOR } from "@/lib/legal/config";

export const metadata: Metadata = {
  title: "Stránka nenalezena — Manymi",
  robots: { index: false },
};

// Globální 404 pro neexistující adresy i pro notFound() v aplikaci.
export default function NotFound() {
  return (
    <>
      <main className="nf">
        <Link href="/" className="brand" aria-label="Manymi">
          <BrandMark />
          <BrandWord />
        </Link>

        <div className="nf__body">
          <p className="nf__code display" aria-hidden="true">
            404<span className="nf__dot" />
          </p>
          <p className="eyebrow">Chyba 404 · stránka nenalezena</p>
          <h1 className="display h2">Tahle stránka tu není.</h1>
          <p className="lead nf__lead">
            Odkaz je možná starý nebo v&nbsp;adrese chybí kousek. Vaše faktury i&nbsp;data jsou v&nbsp;pořádku, jen
            jsme tuhle stránku nenašli.
          </p>
          <div className="actions nf__actions">
            <Link href="/" className="btn btn--primary btn--lg">
              Zpět na přehled
            </Link>
            <a href={`mailto:${OPERATOR.supportEmail}`} className="link link--quiet">
              Napsat podpoře
            </a>
          </div>
        </div>
      </main>
      <LegalFooter />
    </>
  );
}
