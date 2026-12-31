import crypto from "node:crypto";
import { APP_URL } from "@/lib/site-urls";

/**
 * Krátkodobý podepsaný přístup k PDF dokladu bez cookie. Token váže firmu, doklad a čas vypršení;
 * podpis je HMAC-SHA256 klíčem odvozeným z BETTER_AUTH_SECRET (oddělený účel, takže token nejde
 * použít nikde jinde).
 *
 * Token se NIKDY neposílá v URL (cesta i query string končí v Runtime Logs a log drainech Vercelu):
 * - programově: `GET /api/invoices/:id/pdf` s hlavičkou `Authorization: Bearer mpdf1.…`,
 * - v prohlížeči: stránka `/stazeni-pdf/:id#mpdf1.…` – fragment za `#` prohlížeč serveru neposílá,
 *   stránka si token přečte a PDF stáhne stejnou hlavičkou.
 */
export const INVOICE_PDF_LINK_TTL_SECONDS = 15 * 60;

const PURPOSE = "manymi:invoice-pdf-link:v1";
/** Prefix tokenu: middleware podle něj pozná hlavičku pro PDF (a nezamění ji s API klíčem). */
export const INVOICE_PDF_TOKEN_PREFIX = "mpdf1.";

function signingKey(): Buffer | null {
  const secret = process.env.BETTER_AUTH_SECRET?.trim() ?? "";
  if (secret.length < 32) return null;
  return crypto.createHmac("sha256", secret).update(PURPOSE).digest();
}

/** `true`, pokud je nastavený tajný klíč a odkazy lze podepisovat. */
export function invoicePdfLinksEnabled(): boolean {
  return signingKey() !== null;
}

function sign(key: Buffer, payload: string): string {
  return crypto.createHmac("sha256", key).update(payload).digest("base64url");
}

export function createInvoicePdfToken(params: {
  companyId: string;
  invoiceId: string;
  ttlSeconds?: number;
  nowMs?: number;
}): { token: string; expiresAt: string } {
  const key = signingKey();
  if (!key) throw new Error("Podepsané odkazy nejsou nakonfigurované (chybí BETTER_AUTH_SECRET).");
  const exp = Math.floor((params.nowMs ?? Date.now()) / 1000) + (params.ttlSeconds ?? INVOICE_PDF_LINK_TTL_SECONDS);
  const payload = Buffer.from(JSON.stringify({ c: params.companyId, i: params.invoiceId, e: exp })).toString("base64url");
  return {
    token: `${INVOICE_PDF_TOKEN_PREFIX}${payload}.${sign(key, payload)}`,
    expiresAt: new Date(exp * 1000).toISOString(),
  };
}

/**
 * Ověří token pro konkrétní doklad. Vrací firmu z tokenu, nebo null (špatný podpis, jiný doklad,
 * vypršení, poškozený formát).
 */
export function verifyInvoicePdfToken(
  token: string,
  invoiceId: string,
  nowMs = Date.now(),
): { companyId: string } | null {
  const key = signingKey();
  if (!key || token.length > 1024 || !token.startsWith(INVOICE_PDF_TOKEN_PREFIX)) return null;
  const parts = token.slice(INVOICE_PDF_TOKEN_PREFIX.length).split(".");
  if (parts.length !== 2) return null;
  const [payload, sig] = parts as [string, string];
  const expected = Buffer.from(sign(key, payload));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return null;
  let data: unknown;
  try {
    data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  const { c, i, e } = (data ?? {}) as { c?: unknown; i?: unknown; e?: unknown };
  if (typeof c !== "string" || typeof i !== "string" || typeof e !== "number") return null;
  if (i !== invoiceId || !c) return null;
  if (Math.floor(nowMs / 1000) >= e) return null;
  return { companyId: c };
}

/** Token z hlavičky `Authorization: Bearer mpdf1.…`, nebo null (jiná / žádná hlavička). */
export function invoicePdfTokenFromAuthorization(header: string | null): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  const token = match?.[1] ?? "";
  return token.startsWith(INVOICE_PDF_TOKEN_PREFIX) ? token : null;
}

export interface InvoicePdfDownload {
  /** Adresa PDF bez tokenu (do URL se token nedává, aby neskončil v logech). */
  url: string;
  method: "GET";
  /** Hlavičky, se kterými se PDF stáhne bez přihlášení. */
  headers: { Authorization: string };
  expiresAt: string;
  /** Hotový příkaz pro stažení do souboru. */
  curl: string;
  /** Odkaz pro člověka v prohlížeči; token je ve fragmentu (#), který se serveru neposílá. */
  browserUrl: string;
}

export function invoicePdfDownload(params: {
  companyId: string;
  invoiceId: string;
  filename: string;
  ttlSeconds?: number;
  nowMs?: number;
}): InvoicePdfDownload {
  const { token, expiresAt } = createInvoicePdfToken(params);
  const id = encodeURIComponent(params.invoiceId);
  const url = `${APP_URL}/api/invoices/${id}/pdf?download=1`;
  const authorization = `Bearer ${token}`;
  const quotedFile = `'${params.filename.replace(/'/g, "")}'`;
  return {
    url,
    method: "GET",
    headers: { Authorization: authorization },
    expiresAt,
    curl: `curl -fsS -H 'Authorization: ${authorization}' -o ${quotedFile} '${url}'`,
    browserUrl: `${APP_URL}/stazeni-pdf/${id}#${token}`,
  };
}
