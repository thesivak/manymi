import crypto from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import { expect } from "vitest";
import { db, ensureDatabaseReady } from "@/db";
import { bankAccounts, companies, companyMemberships, contacts, invoiceItems, invoices, numberSequences, type Company, type Invoice } from "@/db/schema";
import { todayIso } from "@/lib/domain/czech";
import { manymiImportBundleSchema } from "@/lib/import/bundle";
import { executeImportBundle } from "@/lib/import/runner";
import { callMcpTool } from "@/lib/mcp/server";
import { buildStoredInvoicePdf } from "@/lib/pdf/invoice-pdf-loader";

/** Společná data regresních testů dokladů proti izolovanému PostgreSQL. */
export const YEAR = Number(todayIso().slice(0, 4));
export const OWNER = { userId: "user-owner", userEmail: "owner@example.test", role: "owner" };

const created: string[] = [];
export async function removeCompanies() {
  for (const id of created.splice(0)) await db.delete(companies).where(eq(companies.id, id));
}

export async function newCompany(extra: Partial<Company> = {}) {
  await ensureDatabaseReady();
  const now = new Date().toISOString();
  const id = `review4-${crypto.randomUUID()}`;
  created.push(id);
  await db.insert(companies).values({
    id, name: "Review 4", ico: "08765430", dic: "CZ08765430", street: "Karlínské náměstí 12", city: "Praha", zip: "186 00",
    registryNote: "Zapsána v OR u Městského soudu v Praze, oddíl C, vložka 123456", vatPayer: true, createdAt: now, updatedAt: now, ...extra,
  });
  await db.insert(companyMemberships).values({ id: crypto.randomUUID(), companyId: id, userId: OWNER.userId, role: "owner", createdAt: now });
  const sequenceId = crypto.randomUUID();
  await db.insert(numberSequences).values({
    id: sequenceId, companyId: id, docType: "invoice", name: "Faktury", prefix: "", separator: "-", year: YEAR,
    nextNumber: 2, padding: 4, isDefault: true, createdAt: now,
  });
  const base = { companyId: id, bankCode: "0800", swift: "GIBACZPX" };
  const acc = { czk: crypto.randomUUID(), eur: crypto.randomUUID() };
  await db.insert(bankAccounts).values([
    { ...base, id: acc.czk, label: "ČS", accountNumber: "6755816339", iban: "CZ2808000000006755816339", currency: "CZK", isDefault: true, createdAt: "2026-01-01" },
    { ...base, id: acc.eur, label: "ČS EUR", accountNumber: "2217426263", iban: "CZ3108000000002217426263", currency: "EUR", isDefault: false, createdAt: "2026-01-02" },
  ]);
  const [company] = await db.select().from(companies).where(eq(companies.id, id));
  return { company: company!, acc, sequenceId };
}

export async function addContact(company: Company, values: Partial<typeof contacts.$inferInsert> & { name: string }) {
  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  await db.insert(contacts).values({ id, companyId: company.id, createdAt: now, updatedAt: now, street: "Ulice 1", city: "Praha", zip: "110 00", ...values });
  return id;
}

export async function mcp(company: Company, name: string, args: Record<string, unknown>) {
  const res = await callMcpTool(company, name, args);
  expect(res.isError, res.content[0].text).toBeFalsy();
  return JSON.parse(res.content[0].text ?? "{}");
}
export async function mcpError(company: Company, name: string, args: Record<string, unknown>): Promise<string> {
  const res = await callMcpTool(company, name, args);
  expect(res.isError, res.content[0].text).toBe(true);
  return res.content[0].text ?? "";
}

export const invoiceRow = async (id: string): Promise<Invoice> => (await db.select().from(invoices).where(eq(invoices.id, id)))[0]!;
export const itemRows = (id: string) =>
  db.select().from(invoiceItems).where(eq(invoiceItems.invoiceId, id)).orderBy(asc(invoiceItems.position));
export const nextNumber = async (company: Company, docType = "invoice") =>
  (await db.select().from(numberSequences).where(and(eq(numberSequences.companyId, company.id), eq(numberSequences.docType, docType))))[0]!.nextNumber;

export async function readPdf(bytes: Uint8Array): Promise<string> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: true, disableFontFace: true });
  const doc = await task.promise;
  const pages: string[] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    pages.push((await (await doc.getPage(i)).getTextContent()).items.map((it) => ("str" in it ? it.str : "")).join(" "));
  }
  await task.destroy();
  return pages.join(" ").replace(/\s+/g, " ");
}
export const storedPdf = async (company: Company, id: string) => readPdf(await buildStoredInvoicePdf(company.id, await invoiceRow(id)));

/** Import přes skutečný executeImportBundle (jako v aplikaci). */
export async function importInvoice(company: Company, invoice: Record<string, unknown>): Promise<Invoice> {
  const number = (invoice.number as string) ?? "IMP-1";
  await executeImportBundle({
    bundle: manymiImportBundleSchema.parse({
      version: 1, source: "idoklad_api_v3", exportedAt: new Date().toISOString(),
      company: { externalId: "c", name: company.name, vatPayer: true },
      sequences: [],
      invoices: [{
        externalId: `inv-${number}`, number, status: "draft", issueDate: `${YEAR}-06-15`, duzp: `${YEAR}-06-15`, dueDate: `${YEAR}-06-29`,
        customer: { name: "Odběratel", street: "Ulice 1", city: "Praha" }, ...invoice,
      }],
    }),
    userId: OWNER.userId,
    userEmail: OWNER.userEmail,
    options: { targetMode: "existing_company", existingCompanyId: company.id } as Parameters<typeof executeImportBundle>[0]["options"],
  });
  const [inv] = await db.select().from(invoices).where(eq(invoices.companyId, company.id));
  expect(inv, "import doklad nezaložil").toBeTruthy();
  return inv!;
}
