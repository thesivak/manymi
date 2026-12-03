import crypto from "node:crypto";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { db, ensureDatabaseReady } from "@/db";
import { companies, invoiceItems, invoices, payments, paymentAllocations, type Company } from "@/db/schema";
import { POST as derive } from "@/app/api/invoices/[id]/actions/route";
import { POST as create } from "@/app/api/invoices/route";
import { PATCH as patch } from "@/app/api/invoices/[id]/route";
import detailPage from "@/app/(app)/faktury/[id]/page";
import type { RelatedInvoice } from "../advance-invoices";

const auth = vi.hoisted(() => ({ ctx: null as { activeCompany: Company } | null }));
vi.mock("@/lib/auth", () => ({ getAuthContext: async () => auth.ctx }));

// A production DATABASE_URL can never opt into these write tests.
const testUrl = process.env.BANK_TEST_DATABASE_URL;
if (testUrl) {
  const parsed = new URL(testUrl);
  if (!["localhost", "127.0.0.1"].includes(parsed.hostname) || parsed.pathname !== "/manymi_bank_test" || process.env.DATABASE_URL !== testUrl) {
    throw new Error("Advance tests require an explicit matching localhost /manymi_bank_test DATABASE_URL.");
  }
}

const request = (body: unknown, method = "POST") => new Request("http://localhost/api/invoices", {
  method, headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});
const params = (id: string) => ({ params: Promise.resolve({ id }) });

// Opt-in local integration tests exercise real PostgreSQL locking and the API handlers.
describe.skipIf(!testUrl)("advance flow against isolated PostgreSQL", () => {
  const ids: string[] = [];
  beforeAll(async () => { await ensureDatabaseReady(); });
  afterEach(async () => {
    auth.ctx = null;
    for (const id of ids.splice(0)) await db.delete(companies).where(eq(companies.id, id));
  });

  async function company(vatPayer = true) {
    const id = `advance-test-${crypto.randomUUID()}`;
    ids.push(id);
    const now = new Date().toISOString();
    const [row] = await db.insert(companies).values({ id, name: "Advance test", vatPayer, createdAt: now, updatedAt: now }).returning();
    auth.ctx = { activeCompany: row };
    return row;
  }

  async function document(companyId: string, extra: Partial<typeof invoices.$inferInsert> = {}) {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const [row] = await db.insert(invoices).values({
      id, companyId, number: `Z-${id}`, docType: "proforma", status: "issued", totalMinor: 12100,
      paidMinor: 12100, paidAt: "2026-12-01", subtotalMinor: 10000, vatTotalMinor: 2100, vatMode: "standard",
      issueDate: "2026-12-01", duzp: "2026-12-01", dueDate: "2026-12-15",
      variableSymbol: "00099", supplierSnapshotJson: '{"name":"Test","vatPayer":true}',
      customerSnapshotJson: '{"name":"Customer"}', bankSnapshotJson: "{}",
      createdAt: now, updatedAt: now, ...extra,
    }).returning();
    await db.insert(invoiceItems).values({
      id: crypto.randomUUID(), invoiceId: id, position: 0, description: "Service", quantityMilli: 1000,
      unit: "ks", unitPriceMinor: 10000, vatRate: 21, subtotalMinor: 10000, vatMinor: 2100, totalMinor: 12100,
    });
    return row;
  }

  async function derivedDocument(id: string, action: "tax_document" | "convert_to_invoice") {
    const response = await derive(request({ action }), params(id));
    const result = await response.json();
    return { response, result };
  }

  it("uses allocated payment dates, rejects multiple uncovered dates, and reissues cancelled DDKPs", async () => {
    const co = await company();
    const src = await document(co.id, { paidMinor: 5000, paidAt: null });
    async function payment(amountMinor: number, paidAt: string) {
      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      await db.insert(payments).values({ id, companyId: co.id, amountMinor, paidAt, createdAt: now });
      await db.insert(paymentAllocations).values({ id: crypto.randomUUID(), paymentId: id, invoiceId: src.id, amountMinor, createdAt: now });
    }
    await payment(5000, "2026-10-01");
    const first = await derivedDocument(src.id, "tax_document");
    expect(first.response.status).toBe(201);
    const [dd] = await db.select().from(invoices).where(eq(invoices.id, first.result.id));
    expect(dd.issueDate).toBe("2026-10-01");
    expect(dd.duzp).toBe("2026-10-01");
    await db.update(invoices).set({ status: "cancelled" }).where(eq(invoices.id, dd.id));
    expect((await derivedDocument(src.id, "tax_document")).response.status).toBe(201);
    await payment(3000, "2026-10-02");
    await payment(1000, "2026-10-03");
    await db.update(invoices).set({ paidMinor: 9000 }).where(eq(invoices.id, src.id));
    const ambiguous = await derivedDocument(src.id, "tax_document");
    expect(ambiguous.response.status).toBe(400);
    expect(ambiguous.result.error).toMatch(/více dat/);
  });

  it("rejects wrong-source, unpaid and non-VAT-payer DDKPs without writing", async () => {
    const co = await company();
    for (const extra of [{ docType: "invoice" }, { docType: "quote" }, { paidMinor: 0 }]) {
      const src = await document(co.id, extra);
      expect((await derivedDocument(src.id, "tax_document")).response.status).toBe(400);
    }
    const nonVat = await company(false);
    const src = await document(nonVat.id);
    const rejected = await derivedDocument(src.id, "tax_document");
    expect(rejected.response.status).toBe(400);
    expect(rejected.result.error).toMatch(/neplátce.*konečnou fakturou/);
    expect(await db.select().from(invoices).where(eq(invoices.relatedDocumentId, src.id))).toHaveLength(0);
    expect((await derivedDocument(src.id, "convert_to_invoice")).response.status).toBe(201);
  });

  it("creates successive partial DDKPs for only the uncovered paid amount and preserves stored source/DDKPs", async () => {
    const co = await company();
    const src = await document(co.id, { paidMinor: 5001, roundToWhole: true, discountPercent: 10 });
    const first = await derivedDocument(src.id, "tax_document");
    expect(first.response.status).toBe(201);
    const [dd] = await db.select().from(invoices).where(eq(invoices.id, first.result.id));
    expect(dd.totalMinor).toBe(5001);
    expect(dd.discountPercent).toBe(0);
    expect(dd.roundToWhole).toBe(false);
    expect(dd.relatedDocumentId).toBe(src.id);
    expect((await derivedDocument(src.id, "tax_document")).response.status).toBe(409);
    const [unchanged] = await db.select().from(invoices).where(eq(invoices.id, src.id));
    expect(unchanged).toEqual(src);
    await db.update(invoices).set({ paidMinor: 8003 }).where(eq(invoices.id, src.id));
    const second = await derivedDocument(src.id, "tax_document");
    const [dd2] = await db.select().from(invoices).where(eq(invoices.id, second.result.id));
    expect(dd2.totalMinor).toBe(3002);
    const [stillSame] = await db.select().from(invoices).where(eq(invoices.id, dd.id));
    expect(stillSame).toEqual(dd);
  });

  it.each(["tax_document", "convert_to_invoice"] as const)("serializes concurrent %s creation", async (action) => {
    const co = await company();
    const src = await document(co.id);
    const results = await Promise.all([derivedDocument(src.id, action), derivedDocument(src.id, action)]);
    expect(results.map((result) => result.response.status).sort()).toEqual([201, 409]);
    expect(await db.select().from(invoices).where(eq(invoices.relatedDocumentId, src.id))).toHaveLength(1);
  });

  it("keeps partial/unpaid settlement and allows replacing only a cancelled settlement", async () => {
    const co = await company();
    for (const paidMinor of [0, 5000, 12100]) {
      const src = await document(co.id, { paidMinor });
      const created = await derivedDocument(src.id, "convert_to_invoice");
      expect(created.response.status).toBe(201);
      const [final] = await db.select().from(invoices).where(eq(invoices.id, created.result.id));
      expect(final.totalMinor).toBe(12100 - paidMinor);
      expect(final.proformaDeductionMinor).toBe(paidMinor);
      expect((await derivedDocument(src.id, "convert_to_invoice")).response.status).toBe(409);
      await db.update(invoices).set({ status: "cancelled" }).where(eq(invoices.id, final.id));
      expect((await derivedDocument(src.id, "convert_to_invoice")).response.status).toBe(201);
      expect((await patch(request({ action: "restore" }, "PATCH"), params(final.id))).status).toBe(409);
    }
  });

  it("validates VS in both API schemas and preserves custom/legacy values unless explicitly changed", async () => {
    const co = await company();
    const src = await document(co.id, { status: "draft", variableSymbol: "legacy-invalid-VS" });
    const payload = { action: "draft", customer: { name: "Customer" }, issueDate: "2026-12-01", duzp: "2026-12-01", dueDate: "2026-12-15", items: [{ description: "Item", quantityMilli: 1000, unitPriceMinor: 1000, vatRate: 21 }] };
    for (const variableSymbol of ["abc", "12345678901", "12-34"]) {
      const created = await create(request({ ...payload, variableSymbol }));
      expect(created.status).toBe(400);
      expect((await created.json()).error).toMatch(/pouze číslice.*10/);
      const changed = await patch(request({ variableSymbol }, "PATCH"), params(src.id));
      expect(changed.status).toBe(400);
      expect((await changed.json()).error).toMatch(/pouze číslice.*10/);
    }
    expect((await patch(request({ noteAfter: "Note" }, "PATCH"), params(src.id))).status).toBe(200);
    const [legacy] = await db.select().from(invoices).where(eq(invoices.id, src.id));
    expect(legacy.variableSymbol).toBe("legacy-invalid-VS");
    const created = await create(request({ ...payload, variableSymbol: "0001234567" }));
    expect(created.status).toBe(201);
    const result = await created.json();
    const [saved] = await db.select().from(invoices).where(eq(invoices.id, result.id));
    expect(saved.variableSymbol).toBe("0001234567");
    expect((await patch(request({ variableSymbol: "00099" }, "PATCH"), params(src.id))).status).toBe(200);
    const [updated] = await db.select().from(invoices).where(eq(invoices.id, src.id));
    expect(updated.variableSymbol).toBe("00099");
  });

  it("loads both directions of the document chain within the active company only", async () => {
    const co = await company();
    const src = await document(co.id);
    const dd = await document(co.id, { docType: "tax_document", relatedDocumentId: src.id });
    const final = await document(co.id, { docType: "invoice", relatedDocumentId: src.id });
    await document(co.id, { docType: "credit_note", relatedDocumentId: src.id });
    const foreign = await company();
    await document(foreign.id, { docType: "tax_document", relatedDocumentId: src.id });
    auth.ctx = { activeCompany: co };
    const page = await detailPage(params(src.id));
    const props = page!.props as { relatedDocuments: RelatedInvoice[]; vatPayer: boolean };
    expect(props.relatedDocuments.map((doc) => doc.id).sort()).toEqual([dd.id, final.id].sort());
    expect(props.vatPayer).toBe(true);
    for (const child of [dd, final]) {
      const childPage = await detailPage(params(child.id));
      expect((childPage!.props as { relatedDocuments: RelatedInvoice[] }).relatedDocuments.map((doc) => doc.id)).toEqual([src.id]);
    }
    const foreignSource = await document(foreign.id);
    const badLink = await document(co.id, { docType: "invoice", relatedDocumentId: foreignSource.id });
    const badPage = await detailPage(params(badLink.id));
    expect((badPage!.props as { relatedDocuments: RelatedInvoice[] }).relatedDocuments).toEqual([]);
    // Foreign DDKP must not consume this company's paid advance.
    expect((await derivedDocument(src.id, "tax_document")).response.status).toBe(409); // local DDKP already covers it
    const another = await document(co.id);
    await document(foreign.id, { docType: "tax_document", relatedDocumentId: another.id });
    expect((await derivedDocument(another.id, "tax_document")).response.status).toBe(201);
    expect(await db.select().from(invoices).where(and(eq(invoices.companyId, co.id), eq(invoices.relatedDocumentId, another.id)))).toHaveLength(1);
  });
});
