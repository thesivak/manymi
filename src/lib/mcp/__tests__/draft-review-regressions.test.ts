import crypto from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { and, asc, desc, eq } from "drizzle-orm";
import { db, ensureDatabaseReady } from "@/db";
import {
  bankAccounts,
  companies,
  contacts,
  documentAuditEvents,
  invoiceItems,
  invoices,
  numberSequences,
  type Company,
} from "@/db/schema";
import { todayIso } from "@/lib/domain/czech";
import {
  chooseDocumentBankAccount,
  effectiveBankAccountSource,
  findAccountForSnapshot,
} from "@/lib/domain/bank-account-choice";
import { normalizeCurrencyCode, resolveDocumentCurrency } from "@/lib/domain/currencies";
import { DocumentDomainError, updateOrIssueDraft } from "@/lib/domain/documents";
import { PATCH } from "@/app/api/invoices/[id]/route";
import { localTestDbEnabled } from "@/__tests__/helpers/local-test-db";
import { callMcpTool, handleMcpJsonRpc } from "../server";

/**
 * Regresní testy k review PR #44: audit úprav konceptu, původ volby účtu, zachování kurzu a ID
 * položek, vazba na kontakt, sjednocená měna a podporované měny.
 */

// Kurz ČNB bez sítě; `fail` simuluje dočasný výpadek ČNB.
const cnb = vi.hoisted(() => ({ fail: false }));
vi.mock("@/lib/domain/cnb", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/domain/cnb")>()),
  resolveCnbQuoteForDate: async (currency: string, date: string) => {
    if (cnb.fail) throw new Error("ČNB nedostupná");
    return { currency, amount: 1, rate: "24.490", rateNumeric: 24.49, perUnit: 24.49, publishedDate: date, listNumber: "1" };
  },
}));

// PATCH /api/invoices/:id (cesta editoru v aplikaci) s přihlášeným vlastníkem testovací firmy.
const auth = vi.hoisted(() => ({ company: null as unknown }));
vi.mock("@/lib/auth", () => ({
  getAuthContext: async () => ({
    userId: "user-owner",
    userEmail: "owner@example.test",
    role: "owner",
    activeCompany: auth.company,
  }),
}));

type Acc = { id: string; label: string; accountNumber: string; bankCode: string; iban: string; swift: string; currency: string; isDefault: boolean; createdAt: string };
const ACCOUNTS: Acc[] = [
  { id: "kb", label: "KB", accountNumber: "123-4128040237", bankCode: "0100", iban: "CZ5801000001234128040237", swift: "KOMBCZPP", currency: "CZK", isDefault: false, createdAt: "2026-01-01T00:00:00.000Z" },
  { id: "cs-czk", label: "ČS", accountNumber: "6755816339", bankCode: "0800", iban: "CZ2808000000006755816339", swift: "GIBACZPX", currency: "CZK", isDefault: true, createdAt: "2026-01-03T00:00:00.000Z" },
  { id: "cs-eur", label: "ČS EUR", accountNumber: "2217426263", bankCode: "0800", iban: "CZ3108000000002217426263", swift: "GIBACZPX", currency: "EUR", isDefault: false, createdAt: "2026-01-04T00:00:00.000Z" },
];

describe("měna a původ účtu (bez DB)", () => {
  it("podporované měny: CZK a kurzovní lístek ČNB; „ZZZ“ ani tvar ISO bez kurzu neprojde", () => {
    expect(normalizeCurrencyCode(" eur ")).toBe("EUR");
    expect(normalizeCurrencyCode("ZZZ")).toBeNull();
    expect(normalizeCurrencyCode("XDR")).toBeNull();
    expect(normalizeCurrencyCode("EURO")).toBeNull();
  });

  it("měna nového dokladu: výslovná > odběratele > firmy > CZK (UI, editor i MCP)", () => {
    expect(resolveDocumentCurrency({ explicit: "usd", contactDefault: "EUR", companyDefault: "CZK" })).toEqual({ currency: "USD", source: "explicit" });
    expect(resolveDocumentCurrency({ contactDefault: "EUR", companyDefault: "CZK" })).toEqual({ currency: "EUR", source: "contact" });
    expect(resolveDocumentCurrency({ contactDefault: null, companyDefault: "EUR" })).toEqual({ currency: "EUR", source: "company" });
    expect(resolveDocumentCurrency({ contactDefault: "ZZZ", companyDefault: "" })).toEqual({ currency: "CZK", source: "fallback" });
  });

  it("CZK doklad při eurovém výchozím účtu dostane CZK účet (ne výchozí EUR)", () => {
    const eurDefault = ACCOUNTS.map((a) => ({ ...a, isDefault: a.id === "cs-eur" }));
    expect(chooseDocumentBankAccount(eurDefault, { currency: "CZK" })).toMatchObject({ account: { id: "cs-czk" }, selection: "currency" });
    expect(chooseDocumentBankAccount(eurDefault, { currency: "EUR" })).toMatchObject({ account: { id: "cs-eur" }, selection: "default" });
    expect(chooseDocumentBankAccount(ACCOUNTS, { currency: "CZK" })).toMatchObject({ account: { id: "cs-czk" }, selection: "default" });
  });

  it("původ účtu: uložený platí; u starších dokladů automatický jen při shodě s pravidlem", () => {
    const base = { currency: "CZK", contactDefaultBankAccountId: null };
    expect(effectiveBankAccountSource(ACCOUNTS, { ...base, stored: "explicit", currentAccountId: "cs-czk" })).toBe("explicit");
    expect(effectiveBankAccountSource(ACCOUNTS, { ...base, stored: "currency", currentAccountId: "kb" })).toBe("currency");
    expect(effectiveBankAccountSource(ACCOUNTS, { ...base, stored: null, currentAccountId: "cs-czk" })).toBe("default");
    expect(effectiveBankAccountSource(ACCOUNTS, { ...base, stored: null, currentAccountId: "kb" })).toBe("explicit");
    expect(effectiveBankAccountSource(ACCOUNTS, { ...base, stored: "nesmysl", currentAccountId: null })).toBe("explicit");
  });

  it("účet ze snapshotu dokladu podle IBAN i formátovaného čísla", () => {
    expect(findAccountForSnapshot(ACCOUNTS, { accountNumber: "x", iban: "CZ31 0800 0000 0022 1742 6263" })?.id).toBe("cs-eur");
    expect(findAccountForSnapshot(ACCOUNTS, { accountNumber: "2217426263/0800", iban: "" })?.id).toBe("cs-eur");
    expect(findAccountForSnapshot(ACCOUNTS, { accountNumber: "1/0100", iban: "" })).toBeNull();
  });
});

describe.skipIf(!localTestDbEnabled())("review PR #44 proti izolovanému PostgreSQL", () => {
  const year = Number(todayIso().slice(0, 4));
  const created: string[] = [];

  async function newCompany(ico: string, extra: Partial<Company> = {}): Promise<{ company: Company; acc: Record<string, string> }> {
    await ensureDatabaseReady();
    const now = new Date().toISOString();
    const id = `review-${crypto.randomUUID()}`;
    created.push(id);
    await db.insert(companies).values({
      id, name: `Review ${ico}`, ico, dic: `CZ${ico}`, street: "Karlínské náměstí 12", city: "Praha", zip: "186 00",
      registryNote: "Zapsána v OR u MS v Praze, oddíl C, vložka 123456", vatPayer: true, createdAt: now, updatedAt: now,
      ...extra,
    });
    await db.insert(numberSequences).values({
      id: crypto.randomUUID(), companyId: id, docType: "invoice", name: "Faktury", prefix: "RV-", year,
      nextNumber: 1, padding: 4, isDefault: true, createdAt: now,
    });
    const accIds: Record<string, string> = {};
    for (const a of ACCOUNTS) {
      accIds[a.id] = crypto.randomUUID();
      await db.insert(bankAccounts).values({ ...a, id: accIds[a.id]!, companyId: id });
    }
    const [company] = await db.select().from(companies).where(eq(companies.id, id));
    return { company: company!, acc: accIds };
  }
  const ok = async (company: Company, name: string, args: Record<string, unknown>) => {
    const res = await callMcpTool(company, name, args);
    expect(res.isError, res.content[0].text).toBeFalsy();
    return JSON.parse(res.content[0].text ?? "{}");
  };
  const fail = async (company: Company, name: string, args: Record<string, unknown>) => {
    const res = await callMcpTool(company, name, args);
    expect(res.isError, res.content[0].text).toBe(true);
    return res.content[0].text ?? "";
  };
  const row = async (id: string) => (await db.select().from(invoices).where(eq(invoices.id, id)))[0]!;
  const audits = (documentId: string) =>
    db.select().from(documentAuditEvents).where(eq(documentAuditEvents.documentId, documentId)).orderBy(asc(documentAuditEvents.createdAt));
  const items = (id: string) => db.select().from(invoiceItems).where(eq(invoiceItems.invoiceId, id)).orderBy(asc(invoiceItems.position));
  const draft = (company: Company, extra: Record<string, unknown> = {}) =>
    ok(company, "create_invoice", {
      customerName: "Odběratel s.r.o.",
      customerStreet: "Jankovcova 1522/53",
      customerCity: "Praha 7",
      items: [
        { description: "Konzultace", quantity: 2, unitPrice: 1000 },
        { description: "Licence", quantity: 1, unitPrice: 500 },
      ],
      ...extra,
    });

  afterAll(async () => {
    cnb.fail = false;
    for (const id of created) await db.delete(companies).where(eq(companies.id, id));
  });

  it("audit: úprava konceptu přes MCP zapíše změněná pole, platební údaje před/po a ID API klíče", async () => {
    const { company } = await newCompany("08765430");
    const d = await draft(company);
    expect(await audits(d.id)).toHaveLength(0);

    const res = await handleMcpJsonRpc(
      company,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "update_invoice_draft", arguments: { invoiceId: d.id, bankAccount: "2217426263/0800", variableSymbol: "777", noteAfter: "Tajná poznámka" } },
      },
      { context: { apiKeyId: "api-key-123" } },
    );
    expect((res?.result as { isError?: boolean }).isError).toBeFalsy();
    const [ev] = await audits(d.id);
    expect(ev).toMatchObject({ action: "draft_updated", actorLabel: "mcp", actorUserId: null, companyId: company.id });
    const detail = JSON.parse(ev!.detailJson);
    expect(detail.apiKeyId).toBe("api-key-123");
    expect(detail.changedFields).toEqual(expect.arrayContaining(["bankAccount", "bankAccountSource", "variableSymbol", "noteAfter"]));
    expect(detail.changes.bankAccount).toEqual({
      from: { accountNumber: "6755816339/0800", iban: "CZ2808000000006755816339", swift: "GIBACZPX" },
      to: { accountNumber: "2217426263/0800", iban: "CZ3108000000002217426263", swift: "GIBACZPX" },
    });
    expect(detail.changes.variableSymbol).toEqual({ from: "", to: "777" });
    expect(detail.changes.bankAccountSource).toEqual({ from: "default", to: "explicit" });
    // Text poznámky se do auditu neukládá, jen fakt změny.
    expect(ev!.detailJson).not.toContain("Tajná poznámka");

    // Úprava bez skutečné změny audit nezapíše.
    await ok(company, "update_invoice_draft", { invoiceId: d.id, variableSymbol: "777" });
    expect(await audits(d.id)).toHaveLength(1);

    // Cesta aplikace (doména jako PATCH) zapíše stejnou událost s uživatelem.
    await updateOrIssueDraft({ company, existing: await row(d.id), actorUserId: "user-1", actorLabel: "owner@example.test", action: "update", discountPercent: 10 });
    const last = (await audits(d.id)).at(-1)!;
    expect(last).toMatchObject({ action: "draft_updated", actorUserId: "user-1", actorLabel: "owner@example.test" });
    // 2 500 Kč + 21 % DPH = 3 025 Kč, se slevou 10 % 2 722,50 Kč
    expect(JSON.parse(last.detailJson).changes.totalMinor).toEqual({ from: 302500, to: 272250 });
  }, 60000);

  it("změna měny konceptu: automatický účet se vybere znovu, výslovně zvolený zůstane (MCP i starší doklady)", async () => {
    const { company, acc } = await newCompany("25596641");

    // Automatický účet (výchozí CZK) → po změně na EUR eurový účet.
    const auto = await draft(company);
    expect((await row(auto.id)).bankAccountSource).toBe("default");
    const autoEur = await ok(company, "update_invoice_draft", { invoiceId: auto.id, currency: "EUR" });
    expect(autoEur).toMatchObject({ bankAccountSelection: "currency", bankAccount: { id: acc["cs-eur"] }, bankAccountSource: "currency" });
    expect(autoEur.spaydString).toContain("CZ3108000000002217426263");

    // Výslovně zvolený CZK účet → zůstane i pro EUR, s varováním.
    const explicit = await draft(company, { bankAccount: "123-4128040237/0100" });
    expect((await row(explicit.id)).bankAccountSource).toBe("explicit");
    const kept = await ok(company, "update_invoice_draft", { invoiceId: explicit.id, currency: "EUR" });
    expect(kept).toMatchObject({ bankAccountSelection: "kept", bankAccountSource: "explicit", bank: { iban: "CZ5801000001234128040237" } });
    expect(kept.warnings.join(" ")).toMatch(/zvolen výslovně\)\. Zůstává beze změny/);
    expect(kept).not.toHaveProperty("bankAccount");

    // Koncept z doby před uložením původu (NULL): automatický jen, pokud účet odpovídá pravidlu.
    const legacyAuto = await draft(company);
    const legacyExplicit = await draft(company, { bankAccount: acc.kb });
    await db.update(invoices).set({ bankAccountSource: null }).where(eq(invoices.id, legacyAuto.id));
    await db.update(invoices).set({ bankAccountSource: null }).where(eq(invoices.id, legacyExplicit.id));
    expect((await ok(company, "update_invoice_draft", { invoiceId: legacyAuto.id, currency: "EUR" })).bank.iban).toBe("CZ3108000000002217426263");
    expect((await ok(company, "update_invoice_draft", { invoiceId: legacyExplicit.id, currency: "EUR" })).bank.iban).toBe("CZ5801000001234128040237");

    // Editor v aplikaci posílá původ s uložením (PATCH): ruční výběr = explicit.
    auth.company = company;
    const res = await PATCH(
      new Request(`https://app.manymi.cz/api/invoices/${auto.id}`, {
        method: "PATCH",
        body: JSON.stringify({ action: "update", bankAccountId: acc.kb, bankAccountSource: "explicit" }),
      }),
      { params: Promise.resolve({ id: auto.id }) },
    );
    expect(res.status).toBe(200);
    expect((await row(auto.id)).bankAccountSource).toBe("explicit");
    const keptAfterUi = await ok(company, "update_invoice_draft", { invoiceId: auto.id, currency: "CZK" });
    expect(keptAfterUi.bank.iban).toBe("CZ5801000001234128040237");
  }, 60000);

  it("úzká úprava ponechá uložený kurz (i importovaný a při výpadku ČNB) a ID položek; položky podle id", async () => {
    const { company } = await newCompany("45274649");
    const d = await draft(company, { currency: "EUR" });
    const itemIds = (await items(d.id)).map((i) => i.id);

    // Kurz, který se liší od dnešního ČNB (importovaný koncept)
    await db.update(invoices).set({ exchangeRate: "25.100", exchangeRateMilli: 25100, exchangeRateSource: "import" }).where(eq(invoices.id, d.id));
    const note = await ok(company, "update_invoice_draft", { invoiceId: d.id, noteAfter: "Díky" });
    expect(note).toMatchObject({ exchangeRate: "25.100", warnings: [] });
    expect((await row(d.id)).exchangeRateSource).toBe("import");
    expect((await items(d.id)).map((i) => i.id)).toEqual(itemIds);

    // Výpadek ČNB při úpravě poznámky kurz nevynuluje.
    cnb.fail = true;
    try {
      const during = await ok(company, "update_invoice_draft", { invoiceId: d.id, noteBefore: "Úvod" });
      expect(during).toMatchObject({ exchangeRate: "25.100", warnings: [] });
      // Změna měny při výpadku: koncept se uloží s varováním (ne chyba vstupu).
      const usd = await ok(company, "update_invoice_draft", { invoiceId: d.id, currency: "USD" });
      expect(usd.warnings.join(" ")).toMatch(/dočasný výpadek ČNB/);
      expect(usd.exchangeRate).toBe("0");
    } finally {
      cnb.fail = false;
    }
    // Nepodporovaná měna je chyba vstupu, nic se nezmění.
    expect(await fail(company, "update_invoice_draft", { invoiceId: d.id, currency: "ZZZ" })).toMatch(/Měna ZZZ není podporovaná/);
    expect((await row(d.id)).currency).toBe("USD");

    // Položka podle stabilního id; ostatní ID i hodnoty zůstanou.
    const detail = await ok(company, "get_invoice", { invoiceId: d.id });
    expect(detail.items.map((i: { id: string }) => i.id)).toEqual(itemIds);
    const byId = await ok(company, "update_invoice_draft", {
      invoiceId: d.id,
      expectedUpdatedAt: detail.updatedAt,
      items: [{ id: itemIds[1], unitPrice: 750 }],
    });
    expect(byId.items).toMatchObject([
      { id: itemIds[0], description: "Konzultace", unitPrice: 1000 },
      { id: itemIds[1], description: "Licence", unitPrice: 750 },
    ]);
    // Zastaralá revize, neznámé id, id i index zároveň → chyba, nic se nezmění.
    expect(await fail(company, "update_invoice_draft", { invoiceId: d.id, expectedUpdatedAt: detail.updatedAt, noteAfter: "x" })).toMatch(/mezitím změnil/);
    expect(await fail(company, "update_invoice_draft", { invoiceId: d.id, items: [{ id: "cizi", unit: "h" }] })).toMatch(/s id cizi na konceptu není/);
    expect(await fail(company, "update_invoice_draft", { invoiceId: d.id, items: [{ id: itemIds[0], index: 0, unit: "h" }] })).toMatch(/právě jedno z id/);
    expect((await row(d.id)).noteAfter).toBe("Díky");
  }, 60000);

  it("souběh: úprava rozpracovaná nad konceptem, který se mezitím vystavil, skončí konfliktem", async () => {
    const { company } = await newCompany("27082440");
    const d = await draft(company);
    const stale = await row(d.id);
    const issued = await updateOrIssueDraft({ company, existing: stale, action: "issue" });
    expect(issued.status).toBe("issued");
    await expect(
      updateOrIssueDraft({ company, existing: stale, action: "update", noteAfter: "pozdě" }),
    ).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/mezitím změnil/) });
    const after = await row(d.id);
    expect(after.status).toBe("issued");
    expect(after.noteAfter).not.toBe("pozdě");
    expect((await audits(d.id)).map((e) => e.action)).toEqual(["issued"]);
  }, 60000);

  it("vazba konceptu na kontakt: PATCH ji uloží se snapshotem, cizí kontakt odmítne", async () => {
    const { company } = await newCompany("63999617");
    const { company: other } = await newCompany("26168685");
    const now = new Date().toISOString();
    const own = crypto.randomUUID();
    const foreign = crypto.randomUUID();
    await db.insert(contacts).values([
      { id: own, companyId: company.id, name: "Nový odběratel a.s.", ico: "27082440", createdAt: now, updatedAt: now },
      { id: foreign, companyId: other.id, name: "Cizí", createdAt: now, updatedAt: now },
    ]);
    const d = await draft(company);
    auth.company = company;
    const patch = (body: unknown) =>
      PATCH(new Request(`https://app.manymi.cz/api/invoices/${d.id}`, { method: "PATCH", body: JSON.stringify(body) }), {
        params: Promise.resolve({ id: d.id }),
      });

    const res = await patch({ action: "update", contactId: own, customer: { name: "Nový odběratel a.s.", ico: "27082440" } });
    expect(res.status).toBe(200);
    const saved = await row(d.id);
    expect(saved.contactId).toBe(own);
    expect(JSON.parse(saved.customerSnapshotJson)).toMatchObject({ name: "Nový odběratel a.s.", ico: "27082440" });

    const bad = await patch({ action: "update", contactId: foreign, customer: { name: "Cizí" } });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toMatch(/nepatří do aktivní firmy/);
    expect((await row(d.id)).contactId).toBe(own);
    expect(JSON.parse((await row(d.id)).customerSnapshotJson).name).toBe("Nový odběratel a.s.");

    // Nepodporovaná měna v PATCH = 400 se stejnou hláškou jako MCP.
    const zzz = await patch({ action: "update", currency: "ZZZ" });
    expect(zzz.status).toBe(400);
    expect((await zzz.json()).error).toMatch(/Měna ZZZ není podporovaná/);

    // Bez vazby (null) se vazba zruší.
    expect((await patch({ action: "update", contactId: null })).status).toBe(200);
    expect((await row(d.id)).contactId).toBeNull();
  }, 60000);

  it("create_invoice: rozpor contactId / IČO / DIČ odmítne; bez měny vezme měnu firmy", async () => {
    const { company } = await newCompany("08765430", { defaultCurrency: "EUR" });
    const now = new Date().toISOString();
    const contactId = crypto.randomUUID();
    await db.insert(contacts).values({
      id: contactId, companyId: company.id, name: "Zapfloor Next generation", ico: "", dic: "BE0552588214",
      email: "billing@zapfloor.test", defaultCurrency: null, createdAt: now, updatedAt: now,
    });
    const item = [{ description: "Consulting", unitPrice: 100, vatRate: 0 }];

    expect(await fail(company, "create_invoice", { contactId, customerDic: "CZ12345678", items: item })).toMatch(/DIČ CZ12345678 nepatří ke kontaktu/);
    const before = await db.select({ id: invoices.id }).from(invoices).where(eq(invoices.companyId, company.id));

    // Kontakt s IČO: shoda podle IČO s jiným DIČ → rozpor.
    const icoContact = crypto.randomUUID();
    await db.insert(contacts).values({ id: icoContact, companyId: company.id, name: "Ateliér", ico: "27082440", dic: "CZ27082440", createdAt: now, updatedAt: now });
    expect(await fail(company, "create_invoice", { customerName: "Ateliér", customerIco: "27082440", customerDic: "CZ99999999", items: item })).toMatch(/DIČ CZ99999999 nepatří/);
    expect(await fail(company, "create_invoice", { contactId: icoContact, customerIco: "12345679", items: item })).toMatch(/IČO 12345679 nepatří/);
    expect(await db.select({ id: invoices.id }).from(invoices).where(eq(invoices.companyId, company.id))).toHaveLength(before.length);

    // Shodné identifikátory projdou; měna bez preference = výchozí měna firmy (EUR).
    const okInv = await ok(company, "create_invoice", { contactId, customerDic: "BE 0552588214", items: item });
    expect(okInv).toMatchObject({ currency: "EUR", currencySource: "default", contactId });
    const [saved] = await db.select().from(invoices).where(and(eq(invoices.companyId, company.id), eq(invoices.id, okInv.id))).orderBy(desc(invoices.createdAt));
    expect(JSON.parse(saved!.customerSnapshotJson).email).toBe("billing@zapfloor.test");

    // Nepodporovaná výchozí měna kontaktu se nedá uložit.
    expect(await fail(company, "update_contact", { contactId, defaultCurrency: "ZZZ" })).toMatch(/Měna ZZZ není podporovaná/);
  }, 60000);

  it("neznámá měna u nové faktury se odmítne už v MCP (ne nulovým kurzem)", async () => {
    const { company } = await newCompany("45274649");
    expect(await fail(company, "create_invoice", { customerName: "X", currency: "ZZZ", items: [{ description: "A", unitPrice: 1 }] })).toMatch(/Měna ZZZ není podporovaná/);
  });

  it("DocumentDomainError pro nepodporovanou měnu i v doméně (REST, import)", async () => {
    const { company } = await newCompany("25596641");
    const d = await draft(company);
    await expect(updateOrIssueDraft({ company, existing: await row(d.id), action: "update", currency: "ZZZ" })).rejects.toBeInstanceOf(DocumentDomainError);
  });
});
