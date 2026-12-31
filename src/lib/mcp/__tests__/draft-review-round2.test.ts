import crypto from "node:crypto";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it, vi } from "vitest";
import { asc, eq } from "drizzle-orm";
import { db, ensureDatabaseReady } from "@/db";
import {
  bankAccounts,
  companies,
  companyMemberships,
  contacts,
  documentAuditEvents,
  invoiceItems,
  invoices,
  numberSequences,
  type Company,
} from "@/db/schema";
import InvoiceDetailPage from "@/app/(app)/faktury/[id]/page";
import { POST } from "@/app/api/invoices/route";
import { PATCH } from "@/app/api/invoices/[id]/route";
import { localTestDbEnabled } from "@/__tests__/helpers/local-test-db";
import type { InvoiceEditorProps } from "@/components/InvoiceEditorClient";
import { chooseDocumentBankAccount, contactAccountCurrency, trustedBankAccountSource } from "@/lib/domain/bank-account-choice";
import { contactIdentityConflict, identifiersConflict } from "@/lib/domain/contact-identity";
import { currencyOptions, resolveDocumentCurrency, SUPPORTED_CURRENCIES } from "@/lib/domain/currencies";
import { isAutomaticVariableSymbol, todayIso } from "@/lib/domain/czech";
import { createCorrectiveDocumentDraft, updateOrIssueDraft } from "@/lib/domain/documents";
import { manymiImportBundleSchema } from "@/lib/import/bundle";
import { executeImportBundle } from "@/lib/import/runner";
import { callMcpTool } from "../server";

/** Regresní testy k druhému kolu review PR #44. */

const cnb = vi.hoisted(() => ({ fail: false }));
vi.mock("@/lib/domain/cnb", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/domain/cnb")>()),
  resolveCnbQuoteForDate: async (currency: string, date: string) => {
    if (cnb.fail) throw new Error("ČNB nedostupná");
    return { currency, amount: 1, rate: "24.490", rateNumeric: 24.49, perUnit: 24.49, publishedDate: date, listNumber: "1" };
  },
}));
const auth = vi.hoisted(() => ({ company: null as unknown }));
vi.mock("@/lib/auth", () => ({
  getAuthContext: async () => ({ userId: "user-owner", userEmail: "owner@example.test", role: "owner", activeCompany: auth.company }),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push() {}, replace() {}, refresh() {} }),
  usePathname: () => "/faktury",
  useSearchParams: () => new URLSearchParams(),
  notFound: () => {
    throw new Error("notFound");
  },
  redirect: () => {
    throw new Error("redirect");
  },
}));

const YEAR = Number(todayIso().slice(0, 4));

describe("sdílená pravidla (bez DB)", () => {
  const A = { id: "a", name: "Alfa s.r.o.", ico: "27082440", dic: "" };
  const B = { id: "b", name: "Beta GmbH", ico: "", dic: "DE123456789" };

  it("VS: automatický je jen prázdný nebo odvozený z čísla téhož dokladu", () => {
    expect(isAutomaticVariableSymbol("", "KONCEPT-AB12")).toBe(true);
    expect(isAutomaticVariableSymbol("20260006", "2026-0006", "invoice")).toBe(true);
    expect(isAutomaticVariableSymbol("777", "KONCEPT-AB12", "invoice")).toBe(false);
    expect(isAutomaticVariableSymbol("777", "2026-0006", "invoice")).toBe(false);
  });

  it("totožnost: cizí IČO / DIČ, křížové identifikátory i jiný subjekt bez společného identifikátoru", () => {
    expect(contactIdentityConflict(A, { name: "Alfa", ico: "270 82 440" }, [A, B])).toBeNull();
    expect(contactIdentityConflict(A, { name: A.name, ico: A.ico, dic: "DE 123456789" }, [A, B])).toMatch(/má ho kontakt Beta/);
    expect(contactIdentityConflict(A, { name: A.name, ico: A.ico, dic: "CZ27082440" }, [A, B])).toBeNull();
    expect(contactIdentityConflict(B, { name: "Alfa s.r.o.", ico: A.ico }, [A, B])).toMatch(/má ho kontakt Alfa/);
    expect(contactIdentityConflict(B, { name: "Někdo jiný" }, [A, B])).toMatch(/neodpovídá kontaktu Beta/);
    expect(identifiersConflict({ ico: A.ico, dic: B.dic }, [A, B])).toMatch(/patří kontaktu Alfa.*kontaktu Beta/);
    // Duplicitní záznam téhož subjektu konflikt není.
    expect(identifiersConflict({ ico: A.ico, dic: B.dic }, [A, B, { ...A, id: "a2", dic: B.dic }])).toBeNull();
  });

  it("měna a účet odběratele: jen účet v EUR určí měnu; výslovná měna účet nezahodí", () => {
    const accounts = [
      { id: "czk", label: "CZK", accountNumber: "1/0800", iban: "", swift: "", currency: "CZK", isDefault: true },
      { id: "eur", label: "EUR", accountNumber: "2/0800", iban: "", swift: "", currency: "EUR", isDefault: false },
    ];
    const accCur = contactAccountCurrency(accounts, "eur");
    expect(resolveDocumentCurrency({ contactAccountCurrency: accCur, companyDefault: "CZK" })).toEqual({ currency: "EUR", source: "contact" });
    expect(resolveDocumentCurrency({ contactDefault: "USD", contactAccountCurrency: accCur })).toMatchObject({ currency: "USD" });
    expect(resolveDocumentCurrency({ explicit: "CZK", contactAccountCurrency: accCur })).toEqual({ currency: "CZK", source: "explicit" });
    expect(chooseDocumentBankAccount(accounts, { currency: "CZK", contactDefaultBankAccountId: "eur" })).toMatchObject({ account: { id: "eur" }, selection: "contact" });
    expect(contactAccountCurrency(accounts, "smazany")).toBeNull();
  });

  it("nabídka měn v UI je stejný seznam jako v MCP", () => {
    expect(currencyOptions().map((c) => c.code)).toEqual([...SUPPORTED_CURRENCIES]);
    expect(currencyOptions("xyz").at(-1)).toEqual({ code: "XYZ", label: "XYZ" });
  });

  it("původ účtu platí jen pro účet, ke kterému se zapsal", () => {
    const bankSnapshotJson = JSON.stringify({ accountNumber: "x", iban: "CZ58 0100 0001 2341 2804 0237" });
    const ref = "CZ5801000001234128040237";
    expect(trustedBankAccountSource({ bankAccountSource: "currency", bankAccountSourceRef: ref, bankSnapshotJson })).toBe("currency");
    expect(trustedBankAccountSource({ bankAccountSource: "currency", bankAccountSourceRef: "CZ00", bankSnapshotJson })).toBe("explicit");
    expect(trustedBankAccountSource({ bankAccountSource: "currency", bankAccountSourceRef: null, bankSnapshotJson })).toBeNull();
    expect(trustedBankAccountSource({ bankAccountSource: "explicit", bankAccountSourceRef: null, bankSnapshotJson })).toBe("explicit");
  });
});

describe.skipIf(!localTestDbEnabled())("review PR #44, druhé kolo, proti izolovanému PostgreSQL", () => {
  const created: string[] = [];
  afterAll(async () => {
    cnb.fail = false;
    for (const id of created) await db.delete(companies).where(eq(companies.id, id));
  });

  async function newCompany(extra: Partial<Company> = {}) {
    await ensureDatabaseReady();
    const now = new Date().toISOString();
    const id = `review2-${crypto.randomUUID()}`;
    created.push(id);
    await db.insert(companies).values({
      id, name: "Review 2", ico: "08765430", dic: "CZ08765430", street: "Karlínské náměstí 12", city: "Praha", zip: "186 00",
      registryNote: "Zapsána v OR u MS v Praze, oddíl C, vložka 123456", vatPayer: true, createdAt: now, updatedAt: now, ...extra,
    });
    await db.insert(companyMemberships).values({ id: crypto.randomUUID(), companyId: id, userId: "user-owner", role: "owner", createdAt: now });
    await db.insert(numberSequences).values({
      id: crypto.randomUUID(), companyId: id, docType: "invoice", name: "Faktury", prefix: "", separator: "", year: YEAR,
      nextNumber: 6, padding: 4, isDefault: true, createdAt: now,
    });
    const base = { companyId: id, bankCode: "0800", swift: "GIBACZPX" };
    const acc = { czk: crypto.randomUUID(), eur: crypto.randomUUID(), kb: crypto.randomUUID() };
    await db.insert(bankAccounts).values([
      { ...base, id: acc.czk, label: "ČS", accountNumber: "6755816339", iban: "CZ2808000000006755816339", currency: "CZK", isDefault: true, createdAt: "2026-01-01" },
      { ...base, id: acc.eur, label: "ČS EUR", accountNumber: "2217426263", iban: "CZ3108000000002217426263", currency: "EUR", isDefault: false, createdAt: "2026-01-02" },
      { ...base, id: acc.kb, label: "KB", accountNumber: "123-4128040237", bankCode: "0100", iban: "CZ5801000001234128040237", swift: "KOMBCZPP", currency: "CZK", isDefault: false, createdAt: "2026-01-03" },
    ]);
    const [company] = await db.select().from(companies).where(eq(companies.id, id));
    auth.company = company;
    return { company: company!, acc };
  }
  const contact = async (company: Company, values: Partial<typeof contacts.$inferInsert> & { name: string }) => {
    const now = new Date().toISOString();
    const id = crypto.randomUUID();
    await db.insert(contacts).values({ id, companyId: company.id, createdAt: now, updatedAt: now, street: "Ulice 1", city: "Praha", ...values });
    return id;
  };
  const call = async (company: Company, name: string, args: Record<string, unknown>) => callMcpTool(company, name, args);
  const ok = async (company: Company, name: string, args: Record<string, unknown>) => {
    const res = await call(company, name, args);
    expect(res.isError, res.content[0].text).toBeFalsy();
    return JSON.parse(res.content[0].text ?? "{}");
  };
  const fail = async (company: Company, name: string, args: Record<string, unknown>) => {
    const res = await call(company, name, args);
    expect(res.isError, res.content[0].text).toBe(true);
    return res.content[0].text ?? "";
  };
  const row = async (id: string) => (await db.select().from(invoices).where(eq(invoices.id, id)))[0]!;
  const itemRows = (id: string) => db.select().from(invoiceItems).where(eq(invoiceItems.invoiceId, id)).orderBy(asc(invoiceItems.position));
  const audits = (id: string) =>
    db.select().from(documentAuditEvents).where(eq(documentAuditEvents.documentId, id)).orderBy(asc(documentAuditEvents.createdAt));
  const lastAudit = async (id: string) => JSON.parse((await audits(id)).at(-1)!.detailJson);
  const draft = (company: Company, extra: Record<string, unknown> = {}) =>
    ok(company, "create_invoice", {
      customerName: "Odběratel s.r.o.", customerStreet: "Jankovcova 1522/53", customerCity: "Praha 7",
      items: [{ description: "Konzultace", quantity: 2, unitPrice: 1000 }], ...extra,
    });
  const patch = async (id: string, body: unknown) => {
    const res = await PATCH(new Request(`https://app.manymi.cz/api/invoices/${id}`, { method: "PATCH", body: JSON.stringify(body) }), {
      params: Promise.resolve({ id }),
    });
    return { status: res.status, body: (await res.json()) as { error?: string; status?: string; number?: string } };
  };
  const post = async (body: unknown) => {
    const res = await POST(new Request("https://app.manymi.cz/api/invoices", { method: "POST", body: JSON.stringify(body) }));
    return { status: res.status, body: (await res.json()) as { id: string; error?: string; warnings?: string[] } };
  };
  /** Otevře koncept přes skutečnou stránku /faktury/[id] a vykreslí skutečný editor. */
  const openEditor = async (id: string) => {
    const element = (await InvoiceDetailPage({ params: Promise.resolve({ id }) })) as ReactElement<InvoiceEditorProps>;
    const html = renderToStaticMarkup(createElement(element.type, element.props));
    const input = (inputId: string) => {
      const tag = new RegExp(`<input[^>]*id="${inputId}"[^>]*>`).exec(html)?.[0] ?? "";
      return /value="([^"]*)"/.exec(tag)?.[1] ?? "";
    };
    return { props: element.props, html, input };
  };
  /** Import přes skutečný executeImportBundle (jako v aplikaci). */
  const importDraft = async (company: Company, invoice: Record<string, unknown>) => {
    await executeImportBundle({
      bundle: manymiImportBundleSchema.parse({
        version: 1, source: "idoklad_api_v3", exportedAt: new Date().toISOString(),
        company: { externalId: "c", name: company.name, vatPayer: true },
        sequences: [],
        invoices: [{
          externalId: "inv-1", number: "IMP-1", status: "draft", issueDate: `${YEAR}-06-15`, duzp: `${YEAR}-06-15`, dueDate: `${YEAR}-06-29`,
          customer: { name: "Odběratel", street: "Ulice 1", city: "Praha" }, ...invoice,
        }],
      }),
      userId: "user-owner",
      userEmail: "owner@example.test",
      options: { targetMode: "existing_company", existingCompanyId: company.id } as Parameters<typeof executeImportBundle>[0]["options"],
    });
    const [inv] = await db.select().from(invoices).where(eq(invoices.companyId, company.id));
    expect(inv, "import nezaložil koncept").toBeTruthy();
    expect(inv!.status).toBe("draft");
    return inv!;
  };

  it("1: VS nastavený přes MCP přežije otevření editoru, uložení i vystavení; automatický se dál odvodí", async () => {
    const { company } = await newCompany();
    const d = await draft(company);
    await ok(company, "update_invoice_draft", { invoiceId: d.id, variableSymbol: "777" });

    const editor = await openEditor(d.id);
    expect(editor.html).toContain(`${YEAR}0006`); // předvyplněné budoucí číslo
    expect(editor.input("pay-vs")).toBe("777");
    const body = { number: `${YEAR}0006`, sequenceId: editor.props.sequences[0]!.id, variableSymbol: editor.input("pay-vs") };
    expect((await patch(d.id, { ...body, action: "update", expectedUpdatedAt: editor.props.updatedAt })).status).toBe(200);
    const reopened = await openEditor(d.id);
    expect(reopened.input("pay-vs")).toBe("777");
    expect((await patch(d.id, { ...body, action: "issue", expectedUpdatedAt: reopened.props.updatedAt })).status).toBe(200);
    expect(await row(d.id)).toMatchObject({ status: "issued", variableSymbol: "777", number: `${YEAR}0006` });

    const { company: other } = await newCompany();
    const auto = await openEditor((await draft(other)).id);
    expect(auto.input("pay-vs")).toBe(`${YEAR}0006`);
  }, 60000);

  it("2: editor nad starší revizí skončí 409 při uložení i vystavení a nic nepřepíše", async () => {
    const { company } = await newCompany();
    const d = await draft(company);
    const editor = await openEditor(d.id);
    await ok(company, "update_invoice_draft", { invoiceId: d.id, noteAfter: "Změna přes MCP" });
    for (const action of ["update", "issue"]) {
      const res = await patch(d.id, { action, noteAfter: "Starý editor", expectedUpdatedAt: editor.props.updatedAt });
      expect(res.status).toBe(409);
      expect(res.body.error).toMatch(/mezitím změnil/);
    }
    expect(await row(d.id)).toMatchObject({ status: "draft", noteAfter: "Změna přes MCP" });
    // Porovnává se pod zámkem: i s čerstvě načteným řádkem rozhoduje revize volajícího.
    const fresh = await row(d.id);
    await expect(
      updateOrIssueDraft({ company, existing: fresh, expectedUpdatedAt: editor.props.updatedAt, action: "issue" }),
    ).rejects.toMatchObject({ status: 409 });
    // Dvě souběžná uložení téže revize: projde právě jedno (revize roste i v téže milisekundě).
    const results = await Promise.all(["A", "B"].map((n) => patch(d.id, { action: "update", noteAfter: n, expectedUpdatedAt: fresh.updatedAt })));
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await patch(d.id, { action: "issue", expectedUpdatedAt: (await row(d.id)).updatedAt })).status).toBe(200);
  }, 60000);

  it("3: poznámka, účet ani VS nezmění částky importovaného konceptu; QR má uloženou částku", async () => {
    const { company, acc } = await newCompany();
    const inv = await importDraft(company, {
      items: [{ description: "Práce", quantityMilli: 3000, unitPriceMinor: 3333, vatRate: 0, subtotalMinor: 10000, vatMinor: 0, totalMinor: 10000 }],
      subtotalMinor: 10000, vatTotalMinor: 0, totalMinor: 10000,
    });
    expect(inv.totalMinor).toBe(10000);
    const itemsBefore = await itemRows(inv.id);
    const amounts = (r: Awaited<ReturnType<typeof row>>) => [r.subtotalMinor, r.vatTotalMinor, r.roundingMinor, r.totalMinor, r.totalCzkMinor, r.vatBreakdownJson, r.vatRegime, r.vatClause];
    const before = amounts(inv);

    await ok(company, "update_invoice_draft", { invoiceId: inv.id, noteAfter: "Díky" });
    expect(amounts(await row(inv.id))).toEqual(before);
    expect(await itemRows(inv.id)).toEqual(itemsBefore);
    expect((await lastAudit(inv.id)).changedFields).toEqual(["noteAfter"]);

    const bank = await ok(company, "update_invoice_draft", { invoiceId: inv.id, bankAccount: acc.kb, variableSymbol: "42", showQr: true });
    expect(bank.total).toBe(100);
    expect(bank.spaydString).toContain("AM:100.00");
    expect(bank.spaydString).toContain("X-VS:42");
    expect(amounts(await row(inv.id))).toEqual(before);

    // Popis řádku se uloží, částky zůstanou; editor posílá celý doklad a poznámku mění stejně úzce.
    const { props } = await openEditor(inv.id);
    const full = {
      action: "update", discountPercent: 0, currency: "CZK", priceType: props.initialData.priceType, vatRegime: props.initialData.vatRegime,
      roundToWhole: false, paymentMethod: "bank_transfer", noteAfter: "Z editoru",
      items: [{ id: itemsBefore[0]!.id, description: "Práce červen", quantityMilli: 3000, unit: itemsBefore[0]!.unit, unitPriceMinor: 3333, vatRate: 0, taxCategory: "standard" }],
    };
    expect((await patch(inv.id, full)).status).toBe(200);
    expect(amounts(await row(inv.id))).toEqual(before);
    expect((await itemRows(inv.id))[0]).toMatchObject({ id: itemsBefore[0]!.id, description: "Práce červen", totalMinor: 10000 });

    // Změna množství výpočet mění: doklad se přepočítá.
    const recalculated = await ok(company, "update_invoice_draft", { invoiceId: inv.id, items: [{ index: 0, quantity: 6 }] });
    expect(recalculated.total).toBe(199.98);
  }, 60000);

  it("NB3: placeholder 1:1 z importu se nebere jako kurz; částky v EUR zůstanou", async () => {
    const { company } = await newCompany();
    const inv = await importDraft(company, {
      currency: "EUR", items: [{ description: "Práce", unitPriceMinor: 10000, vatRate: 21, subtotalMinor: 10000, vatMinor: 2100, totalMinor: 12100 }],
      subtotalMinor: 10000, vatTotalMinor: 2100, totalMinor: 12100,
    });
    const reset = (milli: number) =>
      db.update(invoices).set({ exchangeRate: "1", exchangeRateAmount: 1, exchangeRateMilli: milli, exchangeRateSource: "import", totalCzkMinor: 12100 }).where(eq(invoices.id, inv.id));
    // Úprava bez změny výpočtu kurz nedoplňuje (5. kolo, MF2), doplní ho až změna částek.
    await reset(25000);
    expect(await ok(company, "update_invoice_draft", { invoiceId: inv.id, noteAfter: "A" })).toMatchObject({ total: 121, exchangeRate: "1" });
    expect(await ok(company, "update_invoice_draft", { invoiceId: inv.id, items: [{ index: 0, quantity: 2 }] })).toMatchObject({ total: 242, totalCzk: 6050, exchangeRate: "25" });
    await reset(1000);
    expect(await ok(company, "update_invoice_draft", { invoiceId: inv.id, items: [{ index: 0, quantity: 1 }] })).toMatchObject({ total: 121, totalCzk: 2963.29, exchangeRate: "24.490" });
  }, 60000);

  it("4: kontakt a odběratel na dokladu popisují vždy stejný subjekt", async () => {
    const { company } = await newCompany();
    const a = await contact(company, { name: "Alfa s.r.o.", ico: "27082440", email: "alfa@example.test" });
    const b = await contact(company, { name: "Beta GmbH", dic: "DE123456789", country: "Německo", email: "beta@example.test" });
    const item = [{ description: "Práce", unitPrice: 100 }];

    // (a) samotné contactId převezme údaje kontaktu
    const d = await draft(company, { contactId: a, customerName: undefined });
    expect((await patch(d.id, { action: "update", contactId: b })).status).toBe(200);
    let saved = await row(d.id);
    expect(saved.contactId).toBe(b);
    expect(JSON.parse(saved.customerSnapshotJson)).toMatchObject({ name: "Beta GmbH", ico: "", dic: "DE123456789", email: "beta@example.test" });
    // kontakt B s údaji A i změna údajů pod navázaným kontaktem = 400, nic se neuloží
    const alfa = { name: "Alfa s.r.o.", ico: "27082440", street: "Ulice 1", city: "Praha" };
    expect((await patch(d.id, { action: "update", contactId: b, customer: alfa })).status).toBe(400);
    expect((await patch(d.id, { action: "update", customer: alfa })).body.error).toMatch(/má ho kontakt Alfa/);
    saved = await row(d.id);
    expect(JSON.parse(saved.customerSnapshotJson).name).toBe("Beta GmbH");
    expect((await patch(d.id, { action: "update", contactId: a, customer: alfa })).status).toBe(200);

    // (b) MCP: kontakt bez DIČ s DIČ jiného kontaktu
    expect(await fail(company, "create_invoice", { contactId: a, customerDic: "DE123456789", items: item })).toMatch(/má ho kontakt Beta/);
    expect(await fail(company, "create_invoice", { customerIco: "27082440", customerName: "Alfa", customerDic: "DE123456789", items: item })).toMatch(/patří kontaktu Alfa/);

    // REST vytvoření má stejné pravidlo; kontakt se stejným IČO a jiným DIČ se potichu nenaváže
    const dates = { issueDate: todayIso(), duzp: todayIso(), dueDate: todayIso() };
    const restItem = [{ description: "Práce", quantityMilli: 1000, unitPriceMinor: 100, vatRate: 21 }];
    expect((await post({ action: "draft", ...dates, contactId: b, customer: alfa, items: restItem })).status).toBe(400);
    await db.update(contacts).set({ dic: "CZ27082440" }).where(eq(contacts.id, a));
    const other = await post({ action: "draft", ...dates, contactId: null, customer: { ...alfa, dic: "CZ99999999" }, items: restItem });
    expect(other.status).toBe(201);
    expect((await row(other.body.id)).contactId).toBeNull();

    // Kontakt upravený v adresáři později neblokuje úpravu konceptu se stejným odběratelem.
    await db.update(contacts).set({ ico: "45274649" }).where(eq(contacts.id, a));
    expect((await patch(d.id, { action: "update", contactId: a, customer: alfa, noteAfter: "ok" })).status).toBe(200);
  }, 60000);

  it("5: znaménka položek podle typu dokladu (MCP i REST)", async () => {
    const { company } = await newCompany();
    for (const docType of ["invoice", "proforma", "quote"]) {
      const d = await draft(company, { docType });
      const negative = [{ index: 0, unitPrice: -5 }];
      expect(await fail(company, "update_invoice_draft", { invoiceId: d.id, items: negative }), docType).toMatch(/kladné množství a nezápornou cenu/);
      expect(await fail(company, "update_invoice_draft", { invoiceId: d.id, items: [{ index: 0, quantity: -1 }] }), docType).toMatch(/kladné množství/);
      const item = { description: "X", quantityMilli: -1000, unitPriceMinor: 100, vatRate: 21 };
      for (const action of ["update", "issue"]) expect((await patch(d.id, { action, items: [item] })).status, docType).toBe(400);
      expect((await row(d.id)).totalMinor).toBe(242000);
      const dates = { issueDate: todayIso(), duzp: todayIso(), dueDate: todayIso() };
      expect((await post({ action: "draft", docType, ...dates, customer: { name: "X" }, items: [item] })).status, docType).toBe(400);
    }

    const source = await draft(company, { action: "issue" });
    const credit = await createCorrectiveDocumentDraft({ company, sourceInvoiceId: source.id, docType: "credit_note" });
    expect((await row(credit.id)).totalMinor).toBe(-242000);
    const ref = { invoiceId: credit.id };
    expect((await ok(company, "update_invoice_draft", { ...ref, items: [{ index: 0, unitPrice: -500 }] })).total).toBe(-1210);
    expect(await fail(company, "update_invoice_draft", { ...ref, items: [{ index: 0, quantity: -2 }] })).toMatch(/ne obojí/);
    await ok(company, "update_invoice_draft", { ...ref, items: [{ index: 0, unitPrice: 500 }] });
    const issue = await patch(credit.id, { action: "issue", correctionReason: "Vrácení", number: "D-1" });
    expect(issue.status).toBe(400);
    expect(issue.body.error).toMatch(/Dobropis musí mít zápornou/);
  }, 60000);

  it("6: odběratel jen s eurovým účtem dostane EUR doklad na svůj účet v MCP; výslovná měna účet nezahodí", async () => {
    const { company, acc } = await newCompany();
    const onlyAccount = await contact(company, { name: "Jen účet", ico: "27082440", defaultBankAccountId: acc.eur });
    const base = { contactId: onlyAccount, items: [{ description: "Práce", unitPrice: 100 }] };
    expect(await ok(company, "create_invoice", base)).toMatchObject({
      currency: "EUR", currencySource: "contact", bankAccountSelection: "contact", bankAccount: { id: acc.eur }, warnings: [],
    });
    const czk = await ok(company, "create_invoice", { ...base, currency: "CZK" });
    expect(czk).toMatchObject({ currency: "CZK", bankAccountSelection: "contact", bankAccount: { id: acc.eur } });
    expect(czk.warnings.join(" ")).toMatch(/je v měně EUR, doklad v CZK/);
    expect((await openEditor(czk.id)).html).toContain("je v měně EUR, doklad v CZK");
    expect(await ok(company, "create_invoice", { ...base, bankAccount: acc.kb })).toMatchObject({ bankAccountSelection: "explicit", bankAccount: { id: acc.kb } });
    // Změna měny konceptu účet odběratele zachová.
    expect(await ok(company, "update_invoice_draft", { invoiceId: czk.id, currency: "USD" })).toMatchObject({ bankAccountSelection: "contact", bankAccount: { id: acc.eur } });
  }, 60000);

  it("7: účet změněný bez původu je ruční volba (PATCH i souběžně běžící stará verze)", async () => {
    const { company, acc } = await newCompany();
    const KB = "CZ5801000001234128040237";
    const viaPatch = await draft(company);
    expect((await patch(viaPatch.id, { action: "update", bankAccountId: acc.czk })).status).toBe(200);
    expect((await row(viaPatch.id)).bankAccountSource).toBe("default"); // stejný účet = beze změny původu
    expect((await patch(viaPatch.id, { action: "update", bankAccountId: acc.kb })).status).toBe(200);
    expect((await row(viaPatch.id)).bankAccountSource).toBe("explicit");
    expect(await ok(company, "update_invoice_draft", { invoiceId: viaPatch.id, currency: "EUR" })).toMatchObject({ bankAccountSelection: "kept", bank: { iban: KB } });

    // Stará verze zapíše jen snapshot účtu, sloupce původu nezná.
    const viaOld = await draft(company);
    await db.update(invoices).set({ bankSnapshotJson: JSON.stringify({ label: "KB", accountNumber: "123-4128040237/0100", iban: KB, swift: "KOMBCZPP" }) }).where(eq(invoices.id, viaOld.id));
    expect((await row(viaOld.id)).bankAccountSource).toBe("default");
    expect((await openEditor(viaOld.id)).props.initialData.bankExplicit).toBe(true);
    expect(await ok(company, "update_invoice_draft", { invoiceId: viaOld.id, currency: "EUR" })).toMatchObject({ bankAccountSelection: "kept", bank: { iban: KB }, bankAccountSource: "explicit" });
  }, 60000);

  it("NB1: audit zachytí tisk, typ ceny, režim DPH, zaokrouhlení, zdroj kurzu i daňové údaje položek", async () => {
    const { company } = await newCompany();
    const d = await draft(company, { currency: "EUR" });
    const it0 = (await itemRows(d.id))[0]!;
    const res = await patch(d.id, {
      action: "update", printLanguage: "en", priceType: "with_vat", vatRegime: "exempt_without_credit",
      exchangeRate: "25", exchangeRateSource: "manual",
      items: [{ id: it0.id, description: it0.description, quantityMilli: it0.quantityMilli, unit: it0.unit, unitPriceMinor: it0.unitPriceMinor, priceType: "with_vat", vatRate: 0, taxCategory: "exempt_without_credit", pdpCode: "4" }],
    });
    expect(res.status, res.body.error).toBe(200);
    const detail = await lastAudit(d.id);
    expect(detail.changedFields).toEqual(expect.arrayContaining(["printLanguage", "priceType", "vatRegime", "exchangeRateSource", "items"]));
    expect(detail.changes.exchangeRateSource).toEqual({ from: "cnb", to: "manual" });
    expect(detail.items.changedFields).toEqual(expect.arrayContaining(["priceType", "taxCategory", "pdpCode", "vatRate"]));

    const czk = await draft(company);
    expect((await patch(czk.id, { action: "update", roundToWhole: true })).status).toBe(200);
    expect((await lastAudit(czk.id)).changes.roundToWhole).toEqual({ from: false, to: true });
  }, 60000);

  it("NB2, NB5, NB6, NB7: varování ČNB při vytvoření, popis z první položky, bankAccount null, měna navázaného dokladu", async () => {
    const { company } = await newCompany();
    cnb.fail = true;
    try {
      const d = await draft(company, { currency: "EUR" });
      expect(d.warnings.join(" ")).toMatch(/dočasný výpadek ČNB/);
    } finally {
      cnb.fail = false;
    }

    const auto = await draft(company);
    await ok(company, "update_invoice_draft", { invoiceId: auto.id, items: [{ index: 0, description: "Školení" }] });
    expect((await row(auto.id)).description).toBe("Školení");
    await db.update(invoices).set({ description: "Vlastní popis" }).where(eq(invoices.id, auto.id));
    await ok(company, "update_invoice_draft", { invoiceId: auto.id, items: [{ index: 0, description: "Workshop" }] });
    expect((await row(auto.id)).description).toBe("Vlastní popis");

    expect(await fail(company, "update_invoice_draft", { invoiceId: auto.id, bankAccount: null })).toMatch(/null není povolený/);
    expect(await fail(company, "create_invoice", { customerName: "X", bankAccount: null, items: [{ description: "A", unitPrice: 1 }] })).toMatch(/null není povolený/);

    const source = await draft(company, { action: "issue" });
    const credit = await createCorrectiveDocumentDraft({ company, sourceInvoiceId: source.id, docType: "credit_note" });
    expect(await fail(company, "update_invoice_draft", { invoiceId: credit.id, currency: "EUR" })).toMatch(/musí zůstat v měně CZK/);
    expect((await patch(credit.id, { action: "update", currency: "EUR" })).body.error).toMatch(/musí zůstat v měně CZK/);
    expect((await openEditor(credit.id)).props.currencyLocked).toBe(true);
  }, 60000);
});
