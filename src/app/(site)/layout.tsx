import Link from "next/link";
import { BrandMark, BrandWord } from "@/components/Brand";
import { APP_URL, SITE_URL, WAITLIST_PATH } from "@/lib/site-urls";
import { LEGAL_LINKS, OPERATOR } from "@/lib/legal/config";
import "./site.css";

// Marketing pages served on manymi.cz: the landing page (/site, shown at "/") and the waitlist.
export default function SiteLayout({ children }: { children: React.ReactNode }) {
  // V produkci je landing na manymi.cz/, lokálně a na preview na "/site" (tam je "/" aplikace).
  // Rozhoduje prostředí, ne hlavička Host: stránka se tak vyrenderuje staticky a servíruje z CDN.
  const landing = process.env.VERCEL_ENV === "production" ? `${SITE_URL}/` : "/site";
  const anchor = (id: string) => `${landing}#${id}`;
  return (
    <div className="lp">
      <header className="lp-top">
        <div className="container lp-top__in">
          <Link href={landing} className="brand" aria-label="Manymi – úvod">
            <BrandMark />
            <BrandWord />
          </Link>
          <nav className="lp-top__nav" aria-label="Hlavní">
            <Link href={anchor("ai")}>AI asistent</Link>
            <Link href={anchor("funkce")}>Funkce</Link>
            <Link href={anchor("cenik")}>Ceník</Link>
            <Link href={anchor("otazky")}>Otázky</Link>
            <a className="lp-top__nav-signin" href={`${APP_URL}/sign-in`}>
              Přihlásit se
            </a>
          </nav>
          <div className="lp-top__actions">
            <a className="link link--quiet" href={`${APP_URL}/sign-in`}>
              Přihlásit se
            </a>
            <Link className="btn btn--outline btn--sm" href={WAITLIST_PATH}>
              <span className="lp-cta-long">Připojit se na waitlist</span>
              <span className="lp-cta-short">Waitlist</span>
            </Link>
          </div>
        </div>
      </header>

      {children}

      <footer className="lp-foot">
        <div className="container">
          <div className="lp-foot__in">
            <Link href={landing} className="brand" aria-label="Manymi – úvod">
              <BrandMark size={20} />
              <BrandWord />
            </Link>
            <nav className="lp-foot__links" aria-label="Patička">
              <Link href={anchor("ai")}>AI asistent</Link>
              <Link href={anchor("funkce")}>Funkce</Link>
              <Link href={anchor("cenik")}>Ceník</Link>
              <Link href={WAITLIST_PATH}>Waitlist</Link>
              <a href={`${APP_URL}/sign-in`}>Přihlásit se</a>
            </nav>
          </div>

          <div className="lp-foot__legal">
            <address className="lp-foot__operator">
              <strong>Provozovatel:</strong> {OPERATOR.name}, IČO {OPERATOR.ico}, {OPERATOR.address},{" "}
              {OPERATOR.registry}. Kontakt:{" "}
              <a href={`mailto:${OPERATOR.supportEmail}`}>{OPERATOR.supportEmail}</a>
            </address>
            <nav className="lp-foot__links" aria-label="Právní informace">
              {LEGAL_LINKS.map((link) => (
                <Link key={link.href} href={link.href}>
                  {link.label}
                </Link>
              ))}
            </nav>
            <p className="lp-foot__copy">© 2026 {OPERATOR.name}</p>
          </div>
        </div>
      </footer>
    </div>
  );
}
