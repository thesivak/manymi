import crypto from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { db, ensureDatabaseReady } from "@/db";
import { closedPeriods, companies, documentAuditEvents, payments, purchases } from "@/db/schema";
import { todayIso } from "@/lib/domain/czech";
import { PATCH, POST } from "@/app/api/purchases/route";
import { localTestDbEnabled } from "./helpers/local-test-db";

// REST /api/purchases sdílí doménovou logiku s MCP nástroji; testy drží jeho chování beze změny.

const auth = vi.hoisted(() => ({ companyId: "", role: "owner" }));
vi.mock("@/lib/auth", () => ({
  getAuthContext: async () => ({
    userId: null,
    userEmail: "owner@example.test",
    role: auth.role,
    activeCompany: { id: auth.companyId },
  }),
}));
vi.mock("@/lib/domain/cnb", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/domain/cnb")>()),
  resolveCnbQuoteForDate: async (currency: string, date: string) => ({
    currency, amount: 1, rate: "24.305", rateNumeric: 24.305, perUnit: 24.305, publishedDate: date, listNumber: "1",
  }),
}));

const send = (handler: typeof POST, method: string, body: unknown) =>
  handler(new Request("https://app.manymi.cz/api/purchases", { method, body: JSON.stringify(body) }));

describe.skipIf(!localTestDbEnabled())("REST /api/purchases proti izolovanému PostgreSQL", () => {
  beforeAll(async () => {
    await ensureDatabaseReady();
  });
  beforeEach(async () => {
    auth.companyId = `purchases-test-${crypto.randomUUID()}`;
    auth.role = "owner";
    const now = new Date().toISOString();
    await db.insert(companies).values({ id: auth.companyId, name: "REST test", createdAt: now, updatedAt: now });
  });
  afterEach(async () => {
    await db.delete(companies).where(eq(companies.id, auth.companyId));
  });
  const load = async (id: string) =>
    (await db.select().from(purchases).where(and(eq(purchases.id, id), eq(purchases.companyId, auth.companyId))))[0];

  it("částku mimo přesný rozsah odmítne srozumitelně a nic nezapíše", async () => {
    const body = { supplier: { name: "X" }, issueDate: "2026-11-02", unitPriceMinor: 80_000_000_000_000, vatRate: 21 };
    const res = await send(POST, "POST", body);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/příliš velké na přesný výpočet/);
    expect(await db.select().from(purchases).where(eq(purchases.companyId, auth.companyId))).toHaveLength(0);
  });

  it("uloží tuzemský doklad z formuláře a bez opakované kontroly dovolí stejné číslo dodavatele", async () => {
    const body = {
      supplier: { name: " Dodavatel s.r.o. ", ico: "27082440", dic: "CZ27082440", street: "U 1", city: "Praha", zip: "17000" },
      externalNumber: " FV-1 ", variableSymbol: " 123 ", description: "Hosting",
      issueDate: "2026-11-02", duzp: "2026-11-03", dueDate: "2026-11-16", unitPriceMinor: 100_000, vatRate: 21, paid: false,
    };
    const res = await send(POST, "POST", body);
    expect(res.status).toBe(201);
    const json = await res.json();
    expect(json).toEqual({ id: expect.any(String), number: "PF-2026-0001" });
    const row = await load(json.id);
    expect(row).toMatchObject({
      docType: "received_invoice", externalNumber: "FV-1", variableSymbol: "123", supplierId: null,
      vatMode: "standard", vatRegime: "domestic", subtotalMinor: 100_000, vatTotalMinor: 21_000, totalMinor: 121_000,
      totalCzkMinor: 121_000, paidMinor: 0, paidAt: null, receivedDate: todayIso(), paymentMethod: "bank_transfer", status: "active",
    });
    expect(JSON.parse(row.supplierSnapshotJson)).toEqual({ ...body.supplier, name: "Dodavatel s.r.o." });
    expect(JSON.parse(row.itemsJson)).toEqual([
      { description: "Hosting", quantityMilli: 1000, unit: "ks", unitPriceMinor: 100_000, vatRate: 21, vatClassification: "40-41" },
    ]);
    const audit = await db.select().from(documentAuditEvents).where(eq(documentAuditEvents.companyId, auth.companyId));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ docKind: "purchase", action: "issued", documentId: json.id, actorLabel: "owner@example.test" });

    const again = await send(POST, "POST", body);
    expect(again.status).toBe(201);
    expect((await again.json()).number).toBe("PF-2026-0002");
  });

  it("uhrazený cizoměnový doklad přepočte kurzem a založí platbu k datu vystavení", async () => {
    const res = await send(POST, "POST", {
      supplier: { name: "Foreign Ltd" }, currency: "eur", vatMode: "reverse_charge", issueDate: "2026-11-30",
      unitPriceMinor: 1_620, paid: true, paymentMethod: "card",
    });
    expect(res.status).toBe(201);
    const { id, number } = await res.json();
    expect(await load(id)).toMatchObject({
      currency: "EUR", exchangeRate: "24.305", exchangeRateSource: "cnb", vatMode: "reverse_charge", vatRegime: "domestic_rc_92a",
      totalMinor: 1_620, vatTotalMinor: 0, totalCzkMinor: 39_374, paidMinor: 1_620, paidAt: "2026-11-30",
    });
    const pays = await db.select().from(payments).where(eq(payments.companyId, auth.companyId));
    expect(pays).toHaveLength(1);
    expect(pays[0]).toMatchObject({
      direction: "out", amountMinor: 1_620, currency: "EUR", paidAt: "2026-11-30", method: "card", purchaseId: id,
      note: `Úhrada nákupu ${number} (Foreign Ltd)`,
    });
  });

  it("vrací stejné chyby: dodavatel, kontakt, režim, kolize čísla, uzávěrka, role", async () => {
    const ok = { supplier: { name: "A" }, unitPriceMinor: 100, issueDate: "2026-11-02" };
    const expectError = async (body: unknown, status: number, text: RegExp) => {
      const res = await send(POST, "POST", body);
      expect(res.status).toBe(status);
      expect((await res.json()).error).toMatch(text);
    };
    await expectError({ ...ok, supplier: {} }, 400, /Vyplňte dodavatele/);
    await expectError({ ...ok, supplierId: "cizi" }, 400, /kontakt neexistuje/);
    await expectError({ ...ok, vatRegime: "x" }, 400, /Neplatný daňový režim/);
    expect((await send(POST, "POST", { ...ok, number: "RUCNI-1" })).status).toBe(201);
    await expectError({ ...ok, number: "RUCNI-1" }, 409, /s tímto číslem už existuje/);
    await expectError(
      { ...ok, paid: true, paymentMethod: "cash", unitPriceMinor: 30_000_000 }, 400, /limit 270 000/,
    );
    await db.insert(closedPeriods).values({
      id: crypto.randomUUID(), companyId: auth.companyId, closedThroughDuzp: "2026-11-30", createdAt: new Date().toISOString(),
    });
    await expectError(ok, 409, /účetně uzavřeno/);
    auth.role = "accountant";
    expect((await send(POST, "POST", ok)).status).toBe(403);
  });

  it("mark_paid zapíše částečnou úhradu i doplatek k dnešku a odmítne přeplatek", async () => {
    const created = await send(POST, "POST", {
      supplier: { name: "A" }, unitPriceMinor: 10_000, vatRate: 0, issueDate: "2026-11-02", variableSymbol: "77",
    });
    const { id, number } = await created.json();
    const pay = (extra: object = {}) => send(PATCH, "PATCH", { id, action: "mark_paid", ...extra });
    expect(await (await pay({ amountMinor: 4_000 })).json()).toEqual({ ok: true, paidMinor: 4_000 });
    const over = await pay({ amountMinor: 6_001 });
    expect(over.status).toBe(400);
    expect((await over.json()).error).toMatch(/převyšuje zbývající/);
    expect(await (await pay()).json()).toEqual({ ok: true, paidMinor: 10_000 });
    expect((await pay()).status).toBe(400);
    const pays = await db.select().from(payments).where(eq(payments.companyId, auth.companyId));
    expect(pays.map((p) => p.amountMinor).sort()).toEqual([4_000, 6_000]);
    expect(pays[0]).toMatchObject({
      paidAt: todayIso(), method: "bank_transfer", variableSymbol: "77", note: `Úhrada přijatého dokladu ${number}`,
    });
    expect((await send(PATCH, "PATCH", { id: "neznam", action: "mark_paid" })).status).toBe(404);
  });
});
