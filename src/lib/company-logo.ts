/** PDFKit umí vložit jen PNG a JPEG, proto jiné formáty (SVG, WebP…) nepřijímáme. */
export type CompanyLogoMime = "image/png" | "image/jpeg";

export const COMPANY_LOGO_MAX_BYTES = 1024 * 1024; // 1 MB
export const COMPANY_LOGO_ACCEPT = "image/png,image/jpeg";

export interface CompanyLogo {
  data: Buffer;
  mimeType: CompanyLogoMime;
}

/** Typ obrázku podle magických bajtů (nevěříme příponě ani Content-Type z prohlížeče). */
export function detectLogoMime(buf: Uint8Array): CompanyLogoMime | null {
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return "image/png";
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  return null;
}

export type LogoValidation =
  | { ok: true; mimeType: CompanyLogoMime }
  | { ok: false; error: string };

export function validateLogoBytes(buf: Uint8Array): LogoValidation {
  if (buf.length === 0) return { ok: false, error: "Soubor je prázdný." };
  if (buf.length > COMPANY_LOGO_MAX_BYTES) {
    return { ok: false, error: "Logo může mít nejvýše 1 MB." };
  }
  const mimeType = detectLogoMime(buf);
  if (!mimeType) {
    return { ok: false, error: "Logo musí být obrázek ve formátu PNG nebo JPG." };
  }
  return { ok: true, mimeType };
}

/** URL loga pro UI; `v` mění URL po každém nahrání, takže prohlížeč může obrázek cachovat. */
export function companyLogoUrl(company: { id: string; logoUpdatedAt?: string | null }): string | null {
  if (!company.logoUpdatedAt) return null;
  return `/api/settings/logo?company=${encodeURIComponent(company.id)}&v=${encodeURIComponent(company.logoUpdatedAt)}`;
}
