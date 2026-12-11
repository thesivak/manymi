/**
 * Přílohy dokladů (`document_attachments`): společné limity, ukládání a výpis pro web i MCP.
 * Obsah je uložený v databázi (base64), metadata se vracejí bez něj.
 */
import crypto from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { db } from "@/db";
import { documentAttachments } from "@/db/schema";
import { DocumentDomainError } from "./documents";
import type { DbTransaction } from "./numbering";

export const MAX_ATTACHMENTS_PER_DOCUMENT = 5;
export const MAX_ATTACHMENT_BYTES = 2 * 1024 * 1024; // 2 MB (parita s iDoklad limitem 5 × 2 MB)

export type AttachmentOwnerType = "invoice" | "purchase";

export interface AttachmentFile {
  filename: string;
  mimeType: string;
  content: Buffer;
}

export async function listDocumentAttachments(
  companyId: string,
  ownerType: AttachmentOwnerType,
  ownerId: string,
) {
  return db
    .select({
      id: documentAttachments.id,
      filename: documentAttachments.filename,
      mimeType: documentAttachments.mimeType,
      sizeBytes: documentAttachments.sizeBytes,
      createdAt: documentAttachments.createdAt,
    })
    .from(documentAttachments)
    .where(
      and(
        eq(documentAttachments.companyId, companyId),
        eq(documentAttachments.ownerType, ownerType),
        eq(documentAttachments.ownerId, ownerId),
      ),
    )
    .orderBy(desc(documentAttachments.createdAt));
}

/** Uloží přílohu k dokladu. Volající předem ověří, že doklad patří firmě, a limity velikosti a počtu. */
export async function insertDocumentAttachment(
  tx: DbTransaction | typeof db,
  params: {
    companyId: string;
    ownerType: AttachmentOwnerType;
    ownerId: string;
    file: AttachmentFile;
    now: string;
  },
) {
  const id = crypto.randomUUID();
  const { filename, mimeType, content } = params.file;
  await tx.insert(documentAttachments).values({
    id,
    companyId: params.companyId,
    ownerType: params.ownerType,
    ownerId: params.ownerId,
    filename,
    mimeType,
    sizeBytes: content.length,
    contentBase64: content.toString("base64"),
    createdAt: params.now,
  });
  return { id, filename, sizeBytes: content.length, createdAt: params.now };
}

/**
 * Levná kontrola struktury bez parseru: hlavička s verzí, odkaz na kořen dokumentu (`/Root` je
 * nekomprimovaný v traileru i v xref streamu) a závěr `startxref … %%EOF`, který useknutému souboru chybí.
 */
export function looksLikeCompletePdf(content: Buffer): boolean {
  if (!/^%PDF-\d\.\d/.test(content.subarray(0, 8).toString("latin1"))) return false;
  // Za %%EOF bývá v praxi pár bajtů navíc, proto hledáme v posledních 2 kB.
  const tail = content.subarray(-2048).toString("latin1");
  const xrefOffset = Number(/startxref\s+(\d+)\s+%%EOF(?![\s\S]*startxref)/.exec(tail)?.[1] ?? 0);
  return xrefOffset > 0 && xrefOffset < content.length && content.includes("/Root");
}

/** Převede PDF zaslané v JSON (base64) na soubor; ověří typ, obsah a limit velikosti. */
export function decodePdfAttachment(input: {
  filename: string;
  contentBase64: string;
  mimeType?: string;
}): AttachmentFile {
  const mimeType = (input.mimeType ?? "application/pdf").trim().toLowerCase();
  if (mimeType !== "application/pdf") {
    throw new DocumentDomainError("Příloha musí být PDF (mimeType application/pdf).");
  }
  // Jen název souboru bez cesty a řídicích znaků.
  const filename = (input.filename.split(/[\\/]/).pop() ?? "").replace(/\p{Cc}/gu, "").trim();
  if (!filename || filename.length > 200) {
    throw new DocumentDomainError("Název přílohy (filename) musí mít 1 až 200 znaků.");
  }
  const base64 = input.contentBase64.replace(/\s+/g, "");
  // Velikost hlídáme ještě před dekódováním (4 znaky base64 = 3 bajty).
  if ((base64.length / 4) * 3 > MAX_ATTACHMENT_BYTES + 2) {
    throw new DocumentDomainError("Maximální velikost jedné přílohy je 2 MB.");
  }
  if (!base64 || base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
    throw new DocumentDomainError("Obsah přílohy (contentBase64) není platný base64.");
  }
  const content = Buffer.from(base64, "base64");
  if (content.length > MAX_ATTACHMENT_BYTES) {
    throw new DocumentDomainError("Maximální velikost jedné přílohy je 2 MB.");
  }
  if (!looksLikeCompletePdf(content)) {
    throw new DocumentDomainError("Příloha není platné PDF (soubor je poškozený, neúplný, nebo jiného typu).");
  }
  return { filename, mimeType, content };
}
