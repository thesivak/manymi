import Link from "next/link";
import { BrandMark, BrandWord } from "@/components/Brand";
import { LegalFooter } from "@/components/LegalFooter";

export function AuthShell({
  eyebrow,
  title,
  children,
}: {
  eyebrow: string;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <>
      <main className="auth-wrap">
        <div style={{ marginBottom: 32 }}>
          <Link href="/" className="brand" style={{ marginBottom: 24 }} aria-label="Manymi">
            <BrandMark />
            <BrandWord />
          </Link>
          <p className="eyebrow" style={{ marginTop: 20 }}>
            {eyebrow}
          </p>
          <h1 className="display h2">{title}</h1>
        </div>
        {children}
      </main>
      <LegalFooter />
    </>
  );
}

/** Povolí jen relativní cesty v rámci aplikace (ochrana proti open redirectu). */
export function safeNextPath(next: string | undefined): string {
  if (typeof next !== "string" || !next.startsWith("/") || next.startsWith("//")) return "/";
  // Zpětná lomítka a řídicí znaky prohlížeče normalizují různě (open redirect).
  if (/[\\\u0000-\u001f\u007f]/.test(next)) return "/";
  try {
    const base = "https://app.invalid";
    const url = new URL(next, base);
    if (url.origin !== base) return "/";
    const result = `${url.pathname}${url.search}${url.hash}`;
    // Normalizace může vytvořit "//host" — výsledný řetězec musí zůstat relativní cestou.
    return result.startsWith("/") && !result.startsWith("//") ? result : "/";
  } catch {
    return "/";
  }
}
