import Link from "next/link";
import { LEGAL_LINKS, OPERATOR } from "@/lib/legal/config";

export function LegalFooter() {
  return (
    <footer className="footer no-print">
      <div className="container footer__in">
        <span>
          {OPERATOR.serviceName} provozuje {OPERATOR.name}, IČO {OPERATOR.ico},{" "}
          {OPERATOR.address}
        </span>
        <nav aria-label="Právní informace" className="legal-links">
          {LEGAL_LINKS.map((l) => (
            <Link key={l.href} href={l.href}>
              {l.label}
            </Link>
          ))}
          <a href={`mailto:${OPERATOR.supportEmail}`}>{OPERATOR.supportEmail}</a>
        </nav>
      </div>
    </footer>
  );
}
