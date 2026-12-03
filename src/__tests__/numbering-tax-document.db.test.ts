/**
 * Regresní testy MAN-9 nad skutečnou PostgreSQL databází: import runner, vystavení konceptu,
 * daňový doklad k platbě, nastavení řad a historie plateb na detailu dokladu.
 *
 * Běží jen proti lokální testovací databázi (TEST_DATABASE_URL na localhost/127.0.0.1),
 * nikdy proti DATABASE_URL z .env — ta míří na produkci. Bez ní se testy přeskočí:
 *   TEST_DATABASE_URL=postgres://test@127.0.0.1:55432/manymi_test pnpm vitest run src/__tests__/numbering-tax-document.db.test.ts
 */
import crypto from "node:crypto";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const env = vi.hoisted(() => {
  const url = process.env.TEST_DATABASE_URL ?? "";
  const isLocal = /^postgres(ql)?:\/\/[^@]*@(localhost|127\.0\.0\.1)(:\d+)?\//.test(url);
  if (isLocal) process.env.DATABASE_URL = url;
  return { enabled: isLocal, ctx: { current: null as unknown } };
});

vi.mock("@/lib/auth", () => ({ getAuthContext: async () => env.ctx.current }));

import { and, eq } from "drizzle-orm";
import { db, ensureDatabaseReady } from "@/db";
import {
  companies,
  companyMemberships,
  invoiceItems,
  invoices,
  numberSequences,
  paymentAllocations,
  payments,
  type Company,
} from "@/db/schema";
import { deterministicImportUuid, manymiImportBundleSchema } from "@/lib/import/bundle";
import { executeImportBundle } from "@/lib/import/runner";
import { loadPaymentHistory } from "@/lib/payment-history";
import { PaymentHistoryList } from "@/components/PaymentHistoryList";
import { PATCH as patchInvoice } from "@/app/api/invoices/[id]/route";
import { POST as invoiceAction } from "@/app/api/invoices/[id]/actions/route";
import { POST as settingsPost } from "@/app/api/settings/route";

const suite = env.enabled ? describe : describe.skip;
const NOW = "2026-12-03T12:00:00.000Z";
const USER = `test-user-${crypto.randomUUID()}`;
let company: Company;

function uid(p: string) {
  return `${p}-${crypto.randomUUID()}`;
}

function req(body: unknown) {
  return new Request("http://localhost/x", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

const params = (id: string) => ({ params: Promise.resolve({ id }) });

async function insertDoc(values: Partial<typeof invoices.$inferInsert> & { number: string }) {
  const id = uid("inv");
  await db.insert(invoices).values({
    id,
    companyId: company.id,
    docType: "invoice",
    status: "issued",
    issueDate: "2026-12-01",
    duzp: "2026-12-01",
    dueDate: "2026-12-15",
    currency: "CZK",
    supplierSnapshotJson: JSON.stringify({ name: "Dodavatel" }),
    customerSnapshotJson: JSON.stringify({ name: "Odběratel" }),
    bankSnapshotJson: JSON.stringify({ accountNumber: "6755832339/0800", iban: "CZ6608000000006755832339" }),
    createdAt: NOW,
    updatedAt: NOW,
    ...values,
  });
  const total = values.totalMinor ?? 0;
  await db.insert(invoiceItems).values({
    id: uid("item"),
    invoiceId: id,
    position: 0,
    description: "Služby",
    quantityMilli: 1000,
    unit: "ks",
    unitPriceMinor: total,
    vatRate: 0,
    subtotalMinor: total,
    vatMinor: 0,
    totalMinor: total,
  });
  return id;
}

async function pay(invoiceId: string, amountMinor: number, paidAt: string, note = "Platba") {
  const paymentId = uid("pay");
  await db.insert(payments).values({
    id: paymentId,
    companyId: company.id,
    amountMinor,
    paidAt,
    note,
    createdAt: NOW,
  });
  await db.insert(paymentAllocations).values({
    id: uid("alloc"),
    paymentId,
    invoiceId,
    amountMinor,
    createdAt: NOW,
  });
  await db
    .update(invoices)
    .set({ paidMinor: amountMinor, paidAt })
    .where(eq(invoices.id, invoiceId));
  return paymentId;
}

suite("MAN-9 regrese nad databází", () => {
  beforeAll(async () => {
    await ensureDatabaseReady();
    const id = uid("test-co");
    await db.insert(companies).values({
      id,
      name: "Test Číslování s.r.o.",
      ico: "23010282",
      vatPayer: false,
      createdAt: NOW,
      updatedAt: NOW,
    });
    await db.insert(companyMemberships).values({
      id: uid("m"),
      companyId: id,
      userId: USER,
      role: "owner",
      createdAt: NOW,
    });
    [company] = await db.select().from(companies).where(eq(companies.id, id));
    env.ctx.current = {
      userId: USER,
      userEmail: "test@example.invalid",
      userName: "Test",
      activeCompany: company,
      companies: [company],
      role: "owner",
      impersonating: false,
    };
  });

  afterAll(async () => {
    if (company) await db.delete(companies).where(eq(companies.id, company.id));
  });

  describe("import runner — číselné řady", () => {
    const bundle = (sequences: unknown[]) =>
      manymiImportBundleSchema.parse({
        exportedAt: NOW,
        company: { name: "Test Číslování s.r.o." },
        sequences,
      });
    const run = (b: ReturnType<typeof bundle>) =>
      executeImportBundle({
        bundle: b,
        userId: USER,
        userEmail: "test@example.invalid",
        options: { targetMode: "existing_company", existingCompanyId: company.id },
      });

    it("nepoužitá výchozí řada „Vydané faktury“ (2026-NNNN) převezme formát importu RRRRNNNN", async () => {
      const onboardingId = uid("seq");
      await db.insert(numberSequences).values({
        id: onboardingId,
        companyId: company.id,
        docType: "invoice",
        name: "Vydané faktury",
        prefix: "",
        separator: "-",
        year: 2026,
        nextNumber: 1,
        padding: 4,
        isDefault: true,
        createdAt: "2026-11-24T00:00:00.000Z",
      });
      await run(
        bundle([
          { externalId: "s-inv", docType: "invoice", name: "Výchozí", prefix: "", separator: "", year: 2026, nextNumber: 2, padding: 4, isDefault: true },
        ]),
      );
      const rows = await db
        .select()
        .from(numberSequences)
        .where(and(eq(numberSequences.companyId, company.id), eq(numberSequences.docType, "invoice")));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ id: onboardingId, separator: "", nextNumber: 2 });
    });

    it("opakovaný import po úpravě prefixu nespadne na primárním klíči a zachová úpravy i odkazy", async () => {
      const seqDef = { externalId: "s-tax", docType: "tax_document", name: "Řada DD", prefix: "B", separator: "", year: 2026, nextNumber: 3, padding: 4, isDefault: true };
      await run(bundle([seqDef]));
      const seqId = deterministicImportUuid(company.id, "sequence", "tax_document:B:2026");
      // Uživatel řadu přejmenuje v Nastavení a vydá z ní doklad.
      await db.update(numberSequences).set({ prefix: "BB" }).where(eq(numberSequences.id, seqId));
      const docId = await insertDoc({ number: "BB20260003", docType: "tax_document", sequenceId: seqId });

      await expect(run(bundle([{ ...seqDef, nextNumber: 5 }]))).resolves.toBeTruthy();

      const [seq] = await db.select().from(numberSequences).where(eq(numberSequences.id, seqId));
      expect(seq).toMatchObject({ prefix: "BB", nextNumber: 5 });
      const [doc] = await db.select().from(invoices).where(eq(invoices.id, docId));
      expect(doc.sequenceId).toBe(seqId);
      const all = await db
        .select()
        .from(numberSequences)
        .where(and(eq(numberSequences.companyId, company.id), eq(numberSequences.docType, "tax_document")));
      expect(all).toHaveLength(1);
    });
  });

  describe("vystavení konceptu", () => {
    it("koncept s číslem B{2026}{0003 nelze vystavit", async () => {
      const id = await insertDoc({ number: "B{2026}{0003", status: "draft", docType: "tax_document", totalMinor: 10000 });
      const res = await patchInvoice(req({ action: "issue" }), params(id));
      expect(res.status).toBe(400);
      expect((await res.json()).error).toMatch(/nerozvinutou masku/);
      const [doc] = await db.select().from(invoices).where(eq(invoices.id, id));
      expect(doc).toMatchObject({ status: "draft", number: "B{2026}{0003" });
    });

    it("koncept z poškozené řady nelze vystavit ani s ručně opraveným číslem bez opravy řady", async () => {
      const seqId = uid("seq");
      await db.insert(numberSequences).values({
        id: seqId,
        companyId: company.id,
        docType: "proforma",
        name: "Řada proforma",
        prefix: "Z9{",
        separator: "}{",
        year: 2026,
        nextNumber: 2,
        padding: 4,
        isDefault: true,
        createdAt: NOW,
      });
      const id = await insertDoc({ number: "Z920260002", status: "draft", docType: "proforma", sequenceId: seqId, totalMinor: 10000 });
      const res = await patchInvoice(req({ action: "issue" }), params(id));
      expect(res.status).toBe(409);
      expect((await res.json()).error).toMatch(/poškozený formát/);
    });

    it("číslo se složenými závorkami nelze nastavit ani úpravou", async () => {
      const id = await insertDoc({ number: "20269001", status: "draft", totalMinor: 10000 });
      const res = await patchInvoice(req({ number: "{2026}{9001" }), params(id));
      expect(res.status).toBe(400);
    });

    it("platný koncept se vystaví", async () => {
      const id = await insertDoc({ number: "20269002", status: "draft", totalMinor: 10000 });
      const res = await patchInvoice(req({ action: "issue" }), params(id));
      expect(res.status).toBe(200);
    });
  });

  describe("daňový doklad k přijaté platbě", () => {
    it("částečně uhrazenou zálohu odmítne (nevydá „Celkem uhrazeno“ na celou částku)", async () => {
      const pf = await insertDoc({ number: "Z920269101", docType: "proforma", totalMinor: 100000 });
      await pay(pf, 30000, "2026-12-02");
      const res = await invoiceAction(req({ action: "tax_document" }), params(pf));
      expect(res.status).toBe(409);
      expect((await res.json()).error).toMatch(/jen z části/);
    });

    it("zálohu bez zapsané platby odmítne", async () => {
      const pf = await insertDoc({ number: "Z920269102", docType: "proforma", totalMinor: 100000 });
      const res = await invoiceAction(req({ action: "tax_document" }), params(pf));
      expect(res.status).toBe(409);
    });

    it("k plně uhrazené záloze převezme částku a datum přijetí platby, bez QR a výzvy k platbě", async () => {
      const pf = await insertDoc({
        number: "Z920269103",
        docType: "proforma",
        totalMinor: 100000,
        noteBefore: "Zasíláme Vám zálohovou fakturu (výzvu k platbě):",
      });
      await pay(pf, 100000, "2026-12-02");
      const res = await invoiceAction(req({ action: "tax_document" }), params(pf));
      expect(res.status).toBe(201);
      const { id } = await res.json();
      const [doc] = await db.select().from(invoices).where(eq(invoices.id, id));
      expect(doc).toMatchObject({
        docType: "tax_document",
        paidMinor: 100000,
        paidAt: "2026-12-02",
        spaydString: "",
        showQr: false,
        relatedDocumentId: pf,
      });
      // Řada daňových dokladů z předchozího testu importu (prefix BB), formát RRRRNNNN bez závorek.
      expect(doc.number).toMatch(/^BB\d{8}$/);
      expect(doc.noteBefore).not.toMatch(/výzvu k platbě/);
    });
  });

  describe("nastavení číselných řad", () => {
    it("nová řada bez oddělovače dostane formát bez pomlčky", async () => {
      const res = await settingsPost(
        req({ kind: "upsert_sequence", name: "Faktury 2031", prefix: "", year: 2031, nextNumber: 1 }),
      );
      expect(res.status).toBe(201);
      const { id } = await res.json();
      const [seq] = await db.select().from(numberSequences).where(eq(numberSequences.id, id));
      expect(seq.separator).toBe("");
    });

    it("oddělovač „}{“ odmítne a prázdným oddělovačem poškozenou řadu opraví", async () => {
      const id = uid("seq");
      await db.insert(numberSequences).values({
        id,
        companyId: company.id,
        docType: "received_invoice",
        name: "Řada DF",
        prefix: "DF{",
        separator: "}{",
        year: 2026,
        nextNumber: 3,
        padding: 4,
        createdAt: NOW,
      });
      const base = { kind: "upsert_sequence", id, name: "Řada DF", year: 2026, nextNumber: 3, padding: 4 };
      const bad = await settingsPost(req({ ...base, prefix: "DF", separator: "}{" }));
      expect(bad.status).toBe(400);
      const ok = await settingsPost(req({ ...base, prefix: "DF", separator: "" }));
      expect(ok.status).toBe(200);
      const [seq] = await db.select().from(numberSequences).where(eq(numberSequences.id, id));
      expect(seq).toMatchObject({ prefix: "DF", separator: "" });
    });
  });

  describe("historie plateb na detailu dokladu", () => {
    it("vyúčtování ukazuje platbu zálohy (jen ke čtení) i vlastní doplatek (lze odebrat)", async () => {
      const pf = await insertDoc({ number: "Z920269201", docType: "proforma", totalMinor: 100000 });
      await pay(pf, 100000, "2026-12-02", "Záloha");
      const settlement = await insertDoc({
        number: "20269201",
        totalMinor: 20000,
        proformaDeductionMinor: 100000,
        relatedDocumentId: pf,
      });
      const ownPayment = await pay(settlement, 20000, "2026-12-10", "Doplatek");

      const [inv] = await db.select().from(invoices).where(eq(invoices.id, settlement));
      const history = await loadPaymentHistory(company.id, inv);
      expect(history.own.map((p) => p.paymentId)).toEqual([ownPayment]);
      expect(history.source).toMatchObject({ id: pf, number: "Z920269201" });
      expect(history.source?.payments).toHaveLength(1);

      const html = renderToStaticMarkup(
        h(PaymentHistoryList, { history, currency: "CZK", busy: false, onDelete: () => {} }),
      );
      expect(html).toContain("Historie plateb (2)");
      expect(html).toContain("Doplatek");
      expect(html).toContain("Záloha");
      expect(html).toContain(`href="/faktury/${pf}"`);
      // Odebrat jde jen vlastní úhrada.
      expect(html.match(/Odebrat/g)).toHaveLength(1);
    });

    it("daňový doklad ukazuje platbu zálohy; zdroj, který není zálohou, se neukáže", async () => {
      const pf = await insertDoc({ number: "Z920269202", docType: "proforma", totalMinor: 50000 });
      await pay(pf, 50000, "2026-12-02");
      const tax = await insertDoc({ number: "DD20269202", docType: "tax_document", totalMinor: 50000, relatedDocumentId: pf });
      const [taxDoc] = await db.select().from(invoices).where(eq(invoices.id, tax));
      const history = await loadPaymentHistory(company.id, taxDoc);
      expect(history.own).toHaveLength(0);
      expect(history.source?.payments).toHaveLength(1);

      const notProforma = await insertDoc({ number: "20269203", totalMinor: 50000 });
      await pay(notProforma, 50000, "2026-12-02");
      const odd = await insertDoc({ number: "DD20269203", docType: "tax_document", totalMinor: 50000, relatedDocumentId: notProforma });
      const [oddDoc] = await db.select().from(invoices).where(eq(invoices.id, odd));
      expect((await loadPaymentHistory(company.id, oddDoc)).source).toBeNull();
    });
  });
});
