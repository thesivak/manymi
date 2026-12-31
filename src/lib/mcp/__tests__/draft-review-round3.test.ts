import { INVOICE_FORM_VERSION } from "@/lib/invoice-form-version";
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
  invoiceItems,
  invoices,
  invoiceTemplates,
  numberSequences,
  type Company,
} from "@/db/schema";
import InvoiceDetailPage from "@/app/(app)/faktury/[id]/page";
import NewInvoicePage from "@/app/(app)/faktury/nova/page";
import { PATCH as PATCH_CONTACT } from "@/app/api/contacts/[id]/route";
import { POST } from "@/app/api/invoices/route";
import { PATCH } from "@/app/api/invoices/[id]/route";
import { localTestDbEnabled } from "@/__tests__/helpers/local-test-db";
import type { InvoiceEditorProps } from "@/components/InvoiceEditorClient";
import { TooltipProvider } from "@/components/ui/tooltip";
import { findAccountForSnapshot } from "@/lib/domain/bank-account-choice";
import { contactIdentityConflict, resolveContact } from "@/lib/domain/contact-identity";
import { czechAccountToIban, isAutomaticVariableSymbol, todayIso } from "@/lib/domain/czech";
import { calculateInvoiceTotals } from "@/lib/domain/money";
import { storedAmountsBreakdown } from "@/lib/domain/stored-amounts";
import { manymiImportBundleSchema } from "@/lib/import/bundle";
import { executeImportBundle } from "@/lib/import/runner";
import { buildStoredInvoicePdf } from "@/lib/pdf/invoice-pdf-loader";
import { callMcpTool } from "../server";

/** Regresní testy ke třetímu kolu review PR #44. */

vi.mock("@/lib/domain/cnb", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/domain/cnb")>()),
  resolveCnbQuoteForDate: async (currency: string, date: string) => {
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
  it("1: účet podle snapshotu — s IBAN jen přesný IBAN, bez něj jen jednoznačné číslo", () => {
    const acc = (id: string, accountNumber: string, bankCode: string, iban = "") => ({ id, label: id, accountNumber, bankCode, iban, swift: "", currency: "CZK", isDefault: false });
    const cs = acc("cs", "2217426263", "0800", "CZ3108000000002217426263");
    const kb = acc("kb", "2217426263", "0100", "CZ7801000000002217426263");
    const find = (accounts: (typeof cs)[], snapshot: { accountNumber?: string; iban?: string }) => findAccountForSnapshot(accounts, snapshot)?.id ?? null;
    expect(find([cs], { accountNumber: "2217426263/0100", iban: kb.iban })).toBeNull();
    expect(find([cs], { accountNumber: "2217426263", iban: kb.iban })).toBeNull();
    expect(find([cs, kb], { accountNumber: "cokoli", iban: "cz78 0100 0000 0022 1742 6263" })).toBe("kb");
    expect(find([cs], { accountNumber: "2217426263/0100" })).toBeNull();
    expect(find([cs, kb], { accountNumber: "2217426263/0100" })).toBe("kb");
    expect(find([cs], { accountNumber: "000000-2217426263" })).toBe("cs");
    expect(find([cs, kb], { accountNumber: "2217426263" })).toBeNull();
    expect(find([cs], {})).toBeNull();
  });

  it("3, 4: kontakt určí jen jednoznačná shoda; stáří ani pořadí nerozhoduje", () => {
    const old = { id: "old", name: "Skupina A", ico: "27082440", dic: "CZ11111111" };
    const branch = { id: "branch", name: "Skupina B", ico: "27082440", dic: "CZ22222222" };
    const dir = [old, branch];
    expect(resolveContact(dir, { ico: "27082440", dic: "CZ22222222" })).toMatchObject({ kind: "match", contact: { id: "branch" } });
    expect(resolveContact(dir, { ico: "27082440" })).toMatchObject({ kind: "ambiguous", message: expect.stringMatching(/old.*branch/) });
    expect(resolveContact(dir, { ico: "27082440", dic: "CZ33333333" }).kind).toBe("conflict");
    expect(resolveContact(dir, { ico: "27082440" }, "old")).toMatchObject({ kind: "match", by: "explicit", contact: { id: "old" } });
    expect(resolveContact([old], { ico: "270 82 440", name: "Jiný zápis názvu" })).toMatchObject({ kind: "match", by: "ico" });
    expect(resolveContact(dir, { name: "Skupina A" }).kind).toBe("none");
    // Kontakt bez identifikátorů: jiný název = jiný subjekt, jiný zápis téhož názvu ne.
    const alfa = { id: "alfa", name: "Alfa s. r. o.", ico: "", dic: "" };
    expect(contactIdentityConflict(alfa, { name: "Beta" })).toMatch(/neodpovídá kontaktu Alfa/);
    expect(contactIdentityConflict(alfa, { name: "ALFA s.r.o." })).toBeNull();
  });

  it("5: výslovný VS není automatický, ani když se shoduje s číslicemi čísla konceptu", () => {
    expect(isAutomaticVariableSymbol("4360", "KONCEPT-43C6AAF0", "invoice")).toBe(true);
    expect(isAutomaticVariableSymbol("4360", "KONCEPT-43C6AAF0", "invoice", "4360")).toBe(false);
    // Starší verze aplikace VS změnila a původ nezná: výslovný příznak patří jinému VS.
    expect(isAutomaticVariableSymbol("4360", "KONCEPT-43C6AAF0", "invoice", "777")).toBe(true);
  });

  it("2: rozpis z uložených částek dá vždy uloženou celkovou částku", () => {
    const items = [{ quantityMilli: 3000, unitPriceMinor: 3333, vatRate: 21, priceType: "without_vat" as const }];
    const totals = calculateInvoiceTotals({ items, vatMode: "standard", roundToWhole: false });
    const base = { totals, vatMode: "standard" as const, currency: "CZK", rateNumeric: 1, rateAmount: 1 };
    const check = (stored: { subtotalMinor: number; vatTotalMinor: number; roundingMinor: number; totalMinor: number }, lines: { vatRate: number; subtotalMinor: number; vatMinor: number; totalMinor: number }[]) => {
      const { breakdown, ...rest } = storedAmountsBreakdown({ ...base, stored, lines })!;
      const b = { ...breakdown!, ...rest };
      const sum = b.vatBreakdown.reduce((a, r) => a + r.baseMinor + r.vatMinor, 0) - b.proformaDeductionMinor + b.roundingMinor;
      expect(sum).toBe(stored.totalMinor);
      expect(b.totalMinor).toBe(stored.totalMinor);
      return b;
    };
    expect(check({ subtotalMinor: 10000, vatTotalMinor: 2100, roundingMinor: 0, totalMinor: 12100 }, [{ vatRate: 21, subtotalMinor: 10000, vatMinor: 2100, totalMinor: 12100 }]))
      .toMatchObject({ lineNets: [10000], roundingMinor: 0 });
    // Zdroj bez částek řádků: hlavička se doplní do sazby, řádky se tisknou z výpočtu.
    expect(check({ subtotalMinor: 10000, vatTotalMinor: 2100, roundingMinor: 0, totalMinor: 12100 }, [{ vatRate: 21, subtotalMinor: 0, vatMinor: 0, totalMinor: 0 }]))
      .toMatchObject({ lineNets: [9999], roundingMinor: 0, vatBreakdown: [{ baseMinor: 10000, vatMinor: 2100 }] });
    const line = totals.items[0]!;
    expect(storedAmountsBreakdown({ ...base, stored: { subtotalMinor: totals.subtotalMinor, vatTotalMinor: totals.vatTotalMinor, roundingMinor: 0, totalMinor: totals.totalMinor }, lines: [{ vatRate: 21, ...line }] })).toBeNull();
  });
});

describe.skipIf(!localTestDbEnabled())("review PR #44, třetí kolo, proti izolovanému PostgreSQL", () => {
  const created: string[] = [];
  afterAll(async () => {
    for (const id of created) await db.delete(companies).where(eq(companies.id, id));
  });

  async function newCompany(extra: Partial<Company> = {}) {
    await ensureDatabaseReady();
    const now = new Date().toISOString();
    const id = `review3-${crypto.randomUUID()}`;
    created.push(id);
    await db.insert(companies).values({
      id, name: "Review 3", ico: "08765430", dic: "CZ08765430", street: "Karlínské náměstí 12", city: "Praha", zip: "186 00",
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
  const draft = (company: Company, extra: Record<string, unknown> = {}) =>
    ok(company, "create_invoice", {
      customerName: "Odběratel s.r.o.", customerStreet: "Jankovcova 1522/53", customerCity: "Praha 7",
      items: [{ description: "Konzultace", quantity: 2, unitPrice: 1000 }], ...extra,
    });
  const patch = async (id: string, body: unknown) => {
    const res = await PATCH(new Request(`https://app.manymi.cz/api/invoices/${id}`, { method: "PATCH", body: JSON.stringify(body) }), {
      params: Promise.resolve({ id }),
    });
    return { status: res.status, body: (await res.json()) as { error?: string; status?: string; number?: string; code?: string; amounts?: unknown; warnings?: string[] } };
  };
  const post = async (body: unknown) => {
    const res = await POST(new Request("https://app.manymi.cz/api/invoices", { method: "POST", body: JSON.stringify(body) }));
    return { status: res.status, body: (await res.json()) as { id: string; error?: string; warnings?: string[] } };
  };
  /** Otevře koncept přes skutečnou stránku /faktury/[id] a vykreslí skutečný editor. */
  const openEditor = async (id: string) => {
    const element = (await InvoiceDetailPage({ params: Promise.resolve({ id }) })) as ReactElement<InvoiceEditorProps>;
    const html = renderToStaticMarkup(createElement(TooltipProvider, null, createElement(element.type, element.props)));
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

  const pdfText = async (company: Company, inv: typeof invoices.$inferSelect) => {
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const task = pdfjs.getDocument({ data: new Uint8Array(await buildStoredInvoicePdf(company.id, inv)), useSystemFonts: true, disableFontFace: true });
    const doc = await task.promise;
    const text = (await (await doc.getPage(1)).getTextContent()).items.map((it) => ("str" in it ? it.str : "")).join(" ");
    await task.destroy();
    return text.replace(/\s/g, " ");
  };
  /** Úplný požadavek, jaký pro nezměněný koncept posílá editor. */
  const editorPayload = (props: InvoiceEditorProps) => {
    const d = props.initialData;
    return {
      formVersion: INVOICE_FORM_VERSION, expectedUpdatedAt: props.updatedAt, contactId: d.contactId || null, customer: d.customer, issueDate: d.issueDate, duzp: d.duzp, dueDate: d.dueDate,
      paymentMethod: d.paymentMethod, bankAccountId: d.bankAccountId || null, bankAccountSource: d.bankExplicit ? "explicit" : d.bankAccountSource,
      bankAccountNumber: d.bankAccountNumber, bankIban: d.bankIban, bankSwift: d.bankSwift, currency: d.currency, exchangeRate: String(d.exchangeRate),
      exchangeRateAmount: d.exchangeRateAmount, exchangeRateSource: d.currency === "CZK" ? "czk" : "manual", discountPercent: d.discountPercent,
      priceType: d.priceType, vatMode: d.vatMode, vatRegime: d.vatRegime, roundToWhole: d.roundToWhole, showQr: true,
      items: d.items.map((it) => ({
        id: it.id, description: it.description, unit: it.unit, vatRate: it.vatRate, priceType: it.priceType, taxCategory: it.taxCategory,
        quantityMilli: Math.round(Number(it.quantityStr.replace(",", ".")) * 1000), unitPriceMinor: Math.round(Number(it.unitPriceStr.replace(",", ".")) * 100),
      })),
    };
  };
  const dates = { issueDate: todayIso(), duzp: todayIso(), dueDate: todayIso() };
  const restItems = [{ description: "Práce", quantityMilli: 1000, unitPriceMinor: 10000, vatRate: 21 }];

  it("1: importovaný účet v jiné bance se při uložení ani vystavení nezamění za účet firmy se stejným číslem", async () => {
    const { company } = await newCompany();
    const foreign = { accountNumber: "2217426263/0100", iban: czechAccountToIban("2217426263/0100"), swift: "KOMBCZPP" };
    const inv = await importDraft(company, {
      currency: "EUR", items: [{ description: "Práce", unitPriceMinor: 10000, vatRate: 21, subtotalMinor: 10000, vatMinor: 2100, totalMinor: 12100 }],
      subtotalMinor: 10000, vatTotalMinor: 2100, totalMinor: 12100,
    });
    await db.update(invoices).set({ bankSnapshotJson: JSON.stringify({ label: "", ...foreign }), exchangeRate: "25", exchangeRateSource: "manual" }).where(eq(invoices.id, inv.id));

    const editor = await openEditor(inv.id);
    expect(editor.props.initialData.bankAccountId).toBe("");
    expect(editor.html).toContain("2217426263/0100");
    expect(editor.html).toContain("nemá. Zůstane beze změny");
    const res = await patch(inv.id, { ...editorPayload(editor.props), action: "issue", number: `${YEAR}0006`, customer: { ...editor.props.initialData.customer, country: "Česká republika" } });
    expect(res.status, res.body.error).toBe(200);
    const issued = await row(inv.id);
    expect(JSON.parse(issued.bankSnapshotJson)).toMatchObject({ accountNumber: foreign.accountNumber, iban: foreign.iban });
    expect(issued.spaydString).toContain(foreign.iban);
    expect(issued.bankSnapshotJson).not.toContain("0800");
  }, 60000);

  it.each([
    { name: "3 × 33,33 = 100,00", item: { quantityMilli: 3000, unitPriceMinor: 3333, vatRate: 0 }, stored: [10000, 0, 10000], calculated: 9999, shown: ["100", "99,99"] },
    { name: "121,00 místo 120,99", item: { quantityMilli: 3000, unitPriceMinor: 3333, vatRate: 21 }, stored: [10000, 2100, 12100], calculated: 12099, shown: ["121", "120,99"] },
    { name: "121 000,00 místo 120 987,90", item: { quantityMilli: 3000000, unitPriceMinor: 3333, vatRate: 21 }, stored: [10000000, 2100000, 12100000], calculated: 12098790, shown: ["121 000", "120 987,90"] },
  ])("2: $name — koncept, PDF, QR, editor i MCP mají uloženou částku; vystavení přepočet vyžaduje potvrdit", async ({ item, stored, calculated, shown }) => {
    // Bez DPH fakturuje neplátce (plátce 0 % bez zákonného důvodu nevystaví).
    const { company, acc } = await newCompany(item.vatRate === 0 ? { vatPayer: false, vatStatus: "non_vat_payer" } : {});
    const [subtotalMinor, vatMinor, totalMinor] = stored as [number, number, number];
    const inv = await importDraft(company, {
      items: [{ description: "Práce", ...item, subtotalMinor, vatMinor, totalMinor }], subtotalMinor, vatTotalMinor: vatMinor, totalMinor,
    });
    const updated = await ok(company, "update_invoice_draft", { invoiceId: inv.id, bankAccount: acc.kb, showQr: true });
    expect(updated.total).toBe(totalMinor / 100);
    expect(updated.warnings.join(" ")).toMatch(/přepočet se potvrzuje při vystavení/);
    const saved = await row(inv.id);
    expect(saved.spaydString).toContain(`AM:${(totalMinor / 100).toFixed(2)}`);
    const pdf = await call(company, "get_invoice_pdf", { id: inv.id });
    expect(JSON.parse(pdf.content[0].text ?? "{}").total).toBe(totalMinor / 100);
    const text = await pdfText(company, saved);
    expect(text).toContain(`${shown[0]} Kč`);
    expect(text).not.toContain(shown[1]);
    const editor = await openEditor(inv.id);
    expect(editor.html.replace(/\s|&nbsp;/g, " ")).toMatch(new RegExp(`display num text-3xl">${shown[0]} Kč`));
    expect(editor.html).toContain("stored-amounts-note");

    // Vystavení bez potvrzení (celý doklad z editoru i holé volání API), se špatnou částkou, a s potvrzením.
    const issue = { ...editorPayload(editor.props), action: "issue", number: `${YEAR}0006` };
    for (const body of [issue, { action: "issue" }, { ...issue, confirmRecalculatedTotalMinor: totalMinor }]) {
      const refused = await patch(inv.id, body);
      expect(refused.status).toBe(409);
      expect(refused.body).toMatchObject({ code: "amounts_confirmation_required", amounts: { stored: { totalMinor }, calculated: { totalMinor: calculated } } });
    }
    expect(await row(inv.id)).toMatchObject({ status: "draft", totalMinor });
    const res = await patch(inv.id, { ...issue, confirmRecalculatedTotalMinor: calculated });
    expect(res.status, res.body.error).toBe(200);
    const issued = await row(inv.id);
    expect(issued).toMatchObject({ status: "issued", totalMinor: calculated });
    expect(issued.spaydString).toContain(`AM:${(calculated / 100).toFixed(2)}`);
    expect(await pdfText(company, issued)).toContain(shown[1]);
  }, 60000);

  it("2: běžný koncept se vystaví bez potvrzení; změna položek před vystavením se počítá živě", async () => {
    const { company } = await newCompany();
    const d = await draft(company);
    expect((await openEditor(d.id)).html).not.toContain("stored-amounts-note");
    expect((await patch(d.id, { action: "issue" })).status).toBe(200);
    const inv = await importDraft((await newCompany({ vatPayer: false, vatStatus: "non_vat_payer" })).company, {
      items: [{ description: "Práce", quantityMilli: 3000, unitPriceMinor: 3333, vatRate: 0, subtotalMinor: 10000, vatMinor: 0, totalMinor: 10000 }],
      subtotalMinor: 10000, vatTotalMinor: 0, totalMinor: 10000,
    });
    const [it0] = await itemRows(inv.id);
    const res = await patch(inv.id, { action: "issue", items: [{ id: it0!.id, description: "Práce", quantityMilli: 6000, unitPriceMinor: 3333, vatRate: 0 }] });
    expect(res.status, res.body.error).toBe(200);
    expect((await row(inv.id)).totalMinor).toBe(19998);
  }, 60000);

  it("3: odběratel zadaný jen IČO dostane v editoru i na serveru stejný kontakt, měnu a účet jako v MCP", async () => {
    const { company, acc } = await newCompany();
    const id = await contact(company, { name: "Alfa s.r.o.", ico: "27082440", dic: "CZ27082440", defaultCurrency: "EUR", defaultBankAccountId: acc.eur });
    const customer = { name: "Alfa s.r.o.", ico: "27082440", dic: "CZ27082440", street: "Ulice 1", city: "Praha" };
    const viaMcp = await ok(company, "create_invoice", { customerName: customer.name, customerIco: customer.ico, items: [{ description: "Práce", unitPrice: 100 }] });
    expect(viaMcp).toMatchObject({ contactId: id, currency: "EUR", bankAccount: { id: acc.eur } });

    // Šablona bez vazby na kontakt: stránka i editor odběratele dohledají a vezmou jeho účet.
    const now = new Date().toISOString();
    const templateId = crypto.randomUUID();
    await db.insert(invoiceTemplates).values({
      id: templateId, companyId: company.id, name: "Šablona", currency: "EUR", customerSnapshotJson: JSON.stringify(customer),
      itemsJson: JSON.stringify([{ description: "Práce", quantityMilli: 1000, unit: "ks", unitPriceMinor: 10000, vatRate: 21 }]), createdAt: now, updatedAt: now,
    } as typeof invoiceTemplates.$inferInsert);
    const page = (await NewInvoicePage({ searchParams: Promise.resolve({ templateId }) })) as ReactElement<InvoiceEditorProps>;
    expect(page.props.initialData).toMatchObject({ contactId: id, currency: "EUR", bankAccountId: acc.eur });

    // Klient kontakt nenašel (starý seznam) a poslal automatické hodnoty firmy: server je neuloží potichu.
    const body = { action: "draft", ...dates, contactId: null, formVersion: INVOICE_FORM_VERSION, saveContact: true, customer, items: restItems, currency: "CZK", bankAccountId: acc.czk };
    const auto = await post({ ...body, currencySource: "auto", bankAccountSource: "default" });
    expect(auto.status).toBe(409);
    expect(auto.body.error).toMatch(/měna EUR a účet 2217426263\/0800/);
    // Ruční volba platí a doklad se na kontakt naváže.
    const manual = await post({ ...body, currencySource: "explicit", bankAccountSource: "explicit" });
    expect(manual.status, manual.body.error).toBe(201);
    expect(await row(manual.body.id)).toMatchObject({ contactId: id, currency: "CZK", bankAccountSource: "explicit" });
    // Správně předvyplněné automatické hodnoty projdou.
    const right = await post({ ...body, currency: "EUR", currencySource: "auto", bankAccountId: acc.eur, bankAccountSource: "contact" });
    expect(right.status, right.body.error).toBe(201);
    expect(await row(right.body.id)).toMatchObject({ contactId: id, currency: "EUR" });
  }, 60000);

  it("4: dva kontakty se stejným IČO — naváže se ten se shodným DIČ, jinak je nutný výslovný kontakt", async () => {
    const { company } = await newCompany();
    const older = await contact(company, { name: "Skupina A", ico: "27082440", dic: "CZ11111111", createdAt: "2020-01-01" });
    const newer = await contact(company, { name: "Skupina B", ico: "27082440", dic: "CZ22222222" });
    const customer = { name: "Skupina B", ico: "27082440", dic: "CZ22222222", street: "Ulice 1", city: "Praha" };
    const items = [{ description: "Práce", unitPrice: 100 }];
    const exact = await post({ action: "draft", ...dates, contactId: null, customer, items: restItems });
    expect(exact.status, exact.body.error).toBe(201);
    expect((await row(exact.body.id)).contactId).toBe(newer);
    expect(await ok(company, "create_invoice", { customerName: "Skupina B", customerIco: customer.ico, customerDic: customer.dic, items })).toMatchObject({ contactId: newer });

    const unclear = await post({ action: "draft", ...dates, contactId: null, customer: { ...customer, dic: "" }, items: restItems });
    expect(unclear.status).toBe(400);
    expect(unclear.body.error).toMatch(/víc kontaktů/);
    expect(await fail(company, "create_invoice", { customerName: "Skupina", customerIco: customer.ico, items })).toMatch(/víc kontaktů.*contactId/);
    const chosen = await post({ action: "draft", ...dates, contactId: older, customer: { ...customer, dic: "" }, items: restItems });
    expect((await row(chosen.body.id)).contactId).toBe(older);
    // Bez vazby lze uložit výslovně (editor: „Nový nebo ručně zadaný odběratel“).
    const unlinked = await post({ action: "draft", ...dates, contactId: null, saveContact: false, customer: { ...customer, dic: "" }, items: restItems });
    expect((await row(unlinked.body.id)).contactId).toBeNull();
    expect(await db.select().from(contacts).where(eq(contacts.companyId, company.id))).toHaveLength(2);
  }, 60000);

  it("4: kontakt bez IČO a DIČ nepředá e-mail ani účet jinému subjektu", async () => {
    const { company, acc } = await newCompany();
    const alfa = await contact(company, { name: "Alfa", email: "alfa@example.test", defaultCurrency: "EUR", defaultBankAccountId: acc.eur });
    const items = [{ description: "Práce", unitPrice: 100 }];
    expect(await fail(company, "create_invoice", { contactId: alfa, customerName: "Beta", items })).toMatch(/Beta neodpovídá kontaktu Alfa/);
    const beta = { name: "Beta", street: "Ulice 1", city: "Praha" };
    expect((await post({ action: "draft", ...dates, contactId: alfa, customer: beta, items: restItems })).status).toBe(400);
    const d = await ok(company, "create_invoice", { contactId: alfa, items });
    expect((await patch(d.id, { action: "update", customer: beta })).body.error).toMatch(/Beta neodpovídá kontaktu Alfa/);
    expect((await patch(d.id, { action: "update", contactId: null, customer: beta })).status).toBe(200);
    expect(await row(d.id)).toMatchObject({ contactId: null });
  }, 60000);

  it("5: VS 4360 na KONCEPT-43C6AAF0 přežije editor, uložení i vystavení; automatický VS se dál odvodí", async () => {
    const { company } = await newCompany();
    const d = await draft(company);
    await db.update(invoices).set({ number: "KONCEPT-43C6AAF0" }).where(eq(invoices.id, d.id));
    await ok(company, "update_invoice_draft", { invoiceId: d.id, variableSymbol: "4360" });
    const editor = await openEditor(d.id);
    expect(editor.input("pay-vs")).toBe("4360");
    const body = { ...editorPayload(editor.props), number: `${YEAR}0006`, variableSymbol: "4360", variableSymbolSource: "explicit" };
    expect((await patch(d.id, { ...body, action: "update" })).status).toBe(200);
    const reopened = await openEditor(d.id);
    expect(reopened.input("pay-vs")).toBe("4360");
    // Vystavení bez uvedení VS (holé API): rozhoduje uložený původ.
    expect((await patch(d.id, { action: "issue" })).status).toBe(200);
    expect(await row(d.id)).toMatchObject({ status: "issued", variableSymbol: "4360", explicitVariableSymbol: "4360" });

    // Bez původu (přímé volání API) je nový VS výslovný také; editor s automatickým VS ho označí `auto`.
    const { company: other } = await newCompany();
    const rest = await draft(other);
    await db.update(invoices).set({ number: "KONCEPT-43C6AAF0" }).where(eq(invoices.id, rest.id));
    expect((await patch(rest.id, { action: "update", variableSymbol: "4360" })).status).toBe(200);
    expect((await patch(rest.id, { action: "issue", variableSymbol: "4360" })).status).toBe(200);
    expect((await row(rest.id)).variableSymbol).toBe("4360");
    const auto = await draft(other);
    expect((await patch(auto.id, { action: "issue", number: `${YEAR}0099`, variableSymbol: `${YEAR}0007`, variableSymbolSource: "auto" })).status).toBe(200);
    const issuedAuto = await row(auto.id);
    expect(issuedAuto.explicitVariableSymbol).toBeNull();
  }, 60000);

  it("6: historická záporná položka projde jednou; opakované, neznámé ani chybějící ID výjimku nedá", async () => {
    const { company } = await newCompany({ vatPayer: false, vatStatus: "non_vat_payer" });
    const line = (description: string, unitPriceMinor: number) => ({ description, quantityMilli: 1000, unitPriceMinor, vatRate: 0, subtotalMinor: unitPriceMinor, vatMinor: 0, totalMinor: unitPriceMinor });
    const inv = await importDraft(company, { items: [line("Práce", 10000), line("Sleva", -1000)], subtotalMinor: 9000, vatTotalMinor: 0, totalMinor: 9000 });
    const rows = await itemRows(inv.id);
    const asInput = (r: (typeof rows)[number], extra: Record<string, unknown> = {}) => ({
      id: r.id, description: r.description, quantityMilli: r.quantityMilli, unit: r.unit, unitPriceMinor: r.unitPriceMinor, vatRate: r.vatRate, ...extra,
    });
    const [work, discount] = rows as [(typeof rows)[number], (typeof rows)[number]];
    for (const action of ["update", "issue"]) {
      const twice = await patch(inv.id, { action, items: [asInput(work), asInput(discount), asInput(discount)] });
      expect(twice.status).toBe(400);
      expect(twice.body.error).toMatch(/v požadavku vícekrát/);
      for (const id of ["neznama", undefined]) {
        expect((await patch(inv.id, { action, items: [asInput(work), asInput(discount, { id })] })).body.error).toMatch(/kladné množství/);
        expect((await patch(inv.id, { action, items: [asInput(work), asInput(discount), asInput(discount, { id })] })).status).toBe(400);
      }
    }
    expect((await patch(inv.id, { action: "update", items: [asInput(discount), asInput(work)] })).status).toBe(200);
    const res = await patch(inv.id, { action: "issue", items: [asInput(work), asInput(discount)] });
    expect(res.status, res.body.error).toBe(200);
    expect((await row(inv.id)).totalMinor).toBe(9000);
  }, 60000);

  it("NB1: starší koncept v měně mimo nabídku jde s ručním kurzem uložit i vystavit, přejít na ni nejde", async () => {
    const { company } = await newCompany();
    const d = await draft(company);
    await db.update(invoices).set({ currency: "AED", exchangeRate: "6.2", exchangeRateMilli: 6200, exchangeRateSource: "manual" }).where(eq(invoices.id, d.id));
    const editor = await openEditor(d.id);
    expect(editor.html).toContain("AED");
    expect((await patch(d.id, { ...editorPayload(editor.props), action: "update", noteAfter: "ok" })).status).toBe(200);
    const again = await openEditor(d.id);
    const res = await patch(d.id, { ...editorPayload(again.props), action: "issue" });
    expect(res.status, res.body.error).toBe(200);
    expect(await row(d.id)).toMatchObject({ status: "issued", currency: "AED", totalCzkMinor: Math.round(242000 * 6.2) });
    const czk = await draft(company);
    expect((await patch(czk.id, { action: "update", currency: "AED" })).body.error).toMatch(/AED není podporovaná/);
  }, 60000);

  it("NB2: souběžná změna měny a účtu kontaktu neuloží neslučitelnou dvojici (MCP i API)", async () => {
    const { company, acc } = await newCompany();
    const viaApi = (id: string, body: unknown) =>
      PATCH_CONTACT(new Request("https://app.manymi.cz/api/contacts/x", { method: "PATCH", body: JSON.stringify(body) }), { params: Promise.resolve({ id }) });
    for (let i = 0; i < 5; i++) {
      const id = await contact(company, { name: `Kontakt ${i}` });
      const [mcp, api] = await Promise.all([call(company, "update_contact", { contactId: id, defaultCurrency: "EUR" }), viaApi(id, { defaultBankAccountId: acc.czk })]);
      expect([Boolean(mcp.isError), api.status === 400].filter(Boolean)).toHaveLength(1);
      const [saved] = await db.select().from(contacts).where(eq(contacts.id, id));
      expect([saved!.defaultCurrency, saved!.defaultBankAccountId].filter(Boolean)).toHaveLength(1);
    }
    expect((await viaApi("cizi", { name: "X" })).status).toBe(404);
  }, 60000);

  it("NB4: neznámé názvy nástrojů včetně zděděných vlastností jsou neznámý nástroj", async () => {
    const { company } = await newCompany();
    const unknown = await fail(company, "neexistuje", {});
    for (const name of ["toString", "constructor", "hasOwnProperty", "__proto__"]) {
      expect(await fail(company, name, {})).toBe(unknown.replace("neexistuje", name));
    }
  }, 60000);
});
