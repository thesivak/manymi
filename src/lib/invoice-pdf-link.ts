import crypto from "node:crypto";
import { APP_URL } from "@/lib/site-urls";

/**
 * Krátkodobý podepsaný odkaz na PDF dokladu (`/api/invoices/:id/pdf?token=…`), který funguje
 * bez cookie. Token váže firmu, doklad a čas vypršení; podpis je HMAC-SHA256 klíčem odvozeným
 * z BETTER_AUTH_SECRET (oddělený účel, takže token nejde použít nikde jinde).
 */
export const INVOICE_PDF_LINK_TTL_SECONDS = 15 * 60;

const PURPOSE = "manymi:invoice-pdf-link:v1";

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
  return { token: `${payload}.${sign(key, payload)}`, expiresAt: new Date(exp * 1000).toISOString() };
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
  if (!key || token.length > 1024) return null;
  const parts = token.split(".");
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

export function invoicePdfDownloadUrl(params: {
  companyId: string;
  invoiceId: string;
  ttlSeconds?: number;
  nowMs?: number;
}): { url: string; expiresAt: string } {
  const { token, expiresAt } = createInvoicePdfToken(params);
  const url = `${APP_URL}/api/invoices/${encodeURIComponent(params.invoiceId)}/pdf?download=1&token=${encodeURIComponent(token)}`;
  return { url, expiresAt };
}
