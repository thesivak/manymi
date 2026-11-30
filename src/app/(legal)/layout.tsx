import Link from "next/link";
import { BrandMark, BrandWord } from "@/components/Brand";
import { LegalFooter } from "@/components/LegalFooter";

export default function LegalLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <header className="legal-header">
        <div className="container">
          <Link
            href="/"
            className="inline-flex items-center gap-2.5 text-foreground no-underline"
            aria-label="Manymi"
          >
            <BrandMark />
            <BrandWord />
          </Link>
          <nav aria-label="Právní informace">
            <Link href="/pravni-informace">Právní informace</Link>
          </nav>
        </div>
      </header>
      {children}
      <LegalFooter />
    </>
  );
}
