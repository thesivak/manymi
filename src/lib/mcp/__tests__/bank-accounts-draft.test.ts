import crypto from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { db, ensureDatabaseReady } from "@/db";
import { bankAccounts, companies, contacts, invoices, numberSequences, type Company } from "@/db/schema";
import { addDaysIso, todayIso } from "@/lib/domain/czech";
import { MCP_READ_TOOLS, MCP_WRITE_TOOLS } from "@/lib/oauth-mcp";
import { localTestDbEnabled } from "@/__tests__/helpers/local-test-db";
import { chooseDocumentBankAccount, matchBankAccountRef } from "@/lib/domain/bank-account-choice";
import { callMcpTool, handleMcpJsonRpc, MCP_TOOLS } from "../server";

// Kurz ČNB bez sítě (cizoměnové doklady).
vi.mock("@/lib/domain/cnb", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/domain/cnb")>()),
  resolveCnbQuoteForDate: async (currency: string, date: string) => ({
    currency, amount: 1, rate: "24.490", rateNumeric: 24.49, perUnit: 24.49, publishedDate: date, listNumber: "1",
  }),
}));

type Acc = Parameters<typeof matchBankAccountRef>[0][number] & { bankCode: string; currency: string; createdAt: string };
const pickBankAccountForCurrency = (accounts: Acc[], currency: string, contactDefaultBankAccountId?: string | null) =>
  chooseDocumentBankAccount(accounts, { currency, contactDefaultBankAccountId });
const acc = (a: Partial<Acc> & { id: string }): Acc => ({
  label: a.id,
  accountNumber: "",
  bankCode: "",
  iban: "",
  swift: "",
  currency: "CZK",
  isDefault: false,
  createdAt: "2026-01-01T00:00:00.000Z",
  ...a,
});

// Stejná sestava jako firma, kvůli které úprava vznikla: výchozí CZK účet v ČS, Revolut EUR a ČS EUR.
const ACCOUNTS: Acc[] = [
  acc({ id: "kb", accountNumber: "123-4128040237", bankCode: "0100", iban: "CZ5801000001234128040237", swift: "KOMBCZPP", createdAt: "2026-01-01T00:00:00.000Z" }),
  acc({ id: "revolut", accountNumber: "LT773250083165402880", iban: "LT773250083165402880", swift: "REVOLT21", currency: "EUR", createdAt: "2026-01-02T00:00:00.000Z" }),
  acc({ id: "cs-czk", accountNumber: "6755816339", bankCode: "0800", iban: "CZ2808000000006755816339", swift: "GIBACZPX", isDefault: true, createdAt: "2026-01-03T00:00:00.000Z" }),
  acc({ id: "cs-eur", accountNumber: "2217426263", bankCode: "0800", iban: "CZ3108000000002217426263", swift: "GIBACZPX", currency: "EUR", createdAt: "2026-01-04T00:00:00.000Z" }),
];

describe("výběr bankovního účtu (bez DB)", () => {
  it("najde účet podle id, čísla účtu (i bez kódu banky a s nulami) a IBAN", () => {
    expect(matchBankAccountRef(ACCOUNTS, "cs-eur").id).toBe("cs-eur");
    expect(matchBankAccountRef(ACCOUNTS, "2217426263/0800").id).toBe("cs-eur");
    expect(matchBankAccountRef(ACCOUNTS, " 2217426263 ").id).toBe("cs-eur");
    expect(matchBankAccountRef(ACCOUNTS, "000000-2217426263/0800").id).toBe("cs-eur");
    expect(matchBankAccountRef(ACCOUNTS, "CZ31 0800 0000 0022 1742 6263").id).toBe("cs-eur");
    expect(matchBankAccountRef(ACCOUNTS, "cz3108000000002217426263").id).toBe("cs-eur");
    expect(matchBankAccountRef(ACCOUNTS, "123-4128040237/0100").id).toBe("kb");
    expect(matchBankAccountRef(ACCOUNTS, "LT77 3250 0831 6540 2880").id).toBe("revolut");
  });

  it("cizí, neexistující nebo nejednoznačný účet je chyba", () => {
    expect(() => matchBankAccountRef(ACCOUNTS, "2217426263/0100")).toThrow(/firma nemá.*list_bank_accounts/);
    expect(() => matchBankAccountRef(ACCOUNTS, "CZ6508000000192000145399")).toThrow(/firma nemá/);
    expect(() => matchBankAccountRef(ACCOUNTS, "cizi-id")).toThrow(/firma nemá/);
    expect(() => matchBankAccountRef(ACCOUNTS, "  ")).toThrow(/prázdný/);
    const twin = [...ACCOUNTS, acc({ id: "kb-twin", accountNumber: "2217426263", bankCode: "0100" })];
    expect(() => matchBankAccountRef(twin, "2217426263")).toThrow(/není jednoznačný/);
    expect(matchBankAccountRef(twin, "2217426263/0100").id).toBe("kb-twin");
  });

  it("cizí měna: účet v té měně ve stejné bance jako výchozí; CZK a měna bez účtu: výchozí", () => {
    expect(pickBankAccountForCurrency(ACCOUNTS, "EUR")).toMatchObject({ account: { id: "cs-eur" }, selection: "currency" });
    expect(pickBankAccountForCurrency(ACCOUNTS, "eur").account?.id).toBe("cs-eur");
    expect(pickBankAccountForCurrency(ACCOUNTS, "CZK")).toMatchObject({ account: { id: "cs-czk" }, selection: "default" });
    expect(pickBankAccountForCurrency(ACCOUNTS, "USD")).toMatchObject({ account: { id: "cs-czk" }, selection: "default" });
    // Výchozí účet v měně dokladu má přednost před shodou banky.
    const withDefaultEur = ACCOUNTS.map((a) => ({ ...a, isDefault: a.id === "revolut" }));
    expect(pickBankAccountForCurrency(withDefaultEur, "EUR").account?.id).toBe("revolut");
    // Bez shody banky nejstarší účet v měně.
    const otherDefault = ACCOUNTS.map((a) => ({ ...a, isDefault: a.id === "kb" }));
    expect(pickBankAccountForCurrency(otherDefault, "EUR").account?.id).toBe("revolut");
    expect(pickBankAccountForCurrency([], "EUR")).toEqual({ account: null, selection: "none" });
  });

  it("výchozí účet odběratele má přednost, i když je v jiné měně než doklad", () => {
    expect(pickBankAccountForCurrency(ACCOUNTS, "EUR", "revolut")).toMatchObject({ account: { id: "revolut" }, selection: "contact" });
    expect(pickBankAccountForCurrency(ACCOUNTS, "CZK", "kb")).toMatchObject({ account: { id: "kb" }, selection: "contact" });
    // Priorita: odběratel > měna dokladu > výchozí; na rozdíl měn volající upozorní.
    expect(pickBankAccountForCurrency(ACCOUNTS, "CZK", "cs-eur")).toMatchObject({ account: { id: "cs-eur" }, selection: "contact" });
    // Smazaný / cizí účet odběratele → další pravidlo
    expect(pickBankAccountForCurrency(ACCOUNTS, "EUR", "smazany")).toMatchObject({ account: { id: "cs-eur" }, selection: "currency" });
  });
});

describe("MCP — nové nástroje a validace (bez DB)", () => {
  const company = { id: "no-db", defaultVatRate: 21 } as Company;
  async function expectToolError(name: string, args: Record<string, unknown>, match: RegExp) {
    const res = await callMcpTool(company, name, args);
    expect(res.isError, JSON.stringify(args)).toBe(true);
    expect(res.content[0].text).toMatch(match);
  }

  it("tools/list popisuje výběr účtu a nové nástroje; scopes", async () => {
    const list = await handleMcpJsonRpc(company, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    const tools = (list?.result as { tools: typeof MCP_TOOLS }).tools;
    const byName = new Map(tools.map((t) => [t.name, t]));
    const create = byName.get("create_invoice")!;
    expect(create.description).toMatch(/bankAccount.*list_bank_accounts/);
    expect((create.inputSchema.properties as Record<string, unknown>).bankAccount).toBeTruthy();
    expect(byName.get("list_bank_accounts")!.description).toMatch(/bankAccount/);
    expect(byName.get("update_invoice_draft")!.description).toMatch(/KONCEPT/);
    expect(MCP_READ_TOOLS.has("list_bank_accounts")).toBe(true);
    expect(MCP_WRITE_TOOLS.has("update_invoice_draft")).toBe(true);
    expect(MCP_READ_TOOLS.has("update_invoice_draft")).toBe(false);
    for (const name of ["create_contact", "update_contact"]) {
      expect(MCP_WRITE_TOOLS.has(name)).toBe(true);
      expect(byName.get(name)!.inputSchema.properties).toHaveProperty("defaultCurrency");
      expect(byName.get(name)!.inputSchema.properties).toHaveProperty("defaultBankAccount");
    }
    expect(byName.get("update_invoice_draft")!.inputSchema.properties).toHaveProperty("currency");
    expect((create.inputSchema.properties as Record<string, unknown>).contactId).toBeTruthy();
  });

  it("create_invoice a update_invoice_draft validují argumenty před DB", async () => {
    const item = [{ description: "A", unitPrice: 1 }];
    await expectToolError("create_invoice", { customerName: "X", items: item, bankAccount: 5 }, /bankAccount musí být text/);
    await expectToolError("create_invoice", { customerName: "X", items: item, bankAccount: " " }, /prázdný/);
    await expectToolError("list_bank_accounts", { currency: "EUR" }, /Neznámý argument/);

    const id = { invoiceId: "x" };
    await expectToolError("update_invoice_draft", id, /alespoň jednu změnu/);
    await expectToolError("update_invoice_draft", { ...id, status: "issued" }, /Neznámý argument: status/);
    await expectToolError("update_invoice_draft", { ...id, variableSymbol: "12AB" }, /variableSymbol.*číslice/);
    await expectToolError("update_invoice_draft", { ...id, variableSymbol: "12345678901" }, /nejvýše 10/);
    await expectToolError("update_invoice_draft", { ...id, constantSymbol: "03080" }, /nejvýše 4/);
    await expectToolError("update_invoice_draft", { ...id, specificSymbol: 1 }, /specificSymbol/);
    await expectToolError("update_invoice_draft", { ...id, dueDate: "2026-02-30" }, /dueDate/);
    await expectToolError("update_invoice_draft", { ...id, dueDays: 400 }, /dueDays/);
    await expectToolError("update_invoice_draft", { ...id, dueDays: 7, dueDate: "2026-01-01" }, /ne obojí/);
    await expectToolError("update_invoice_draft", { ...id, discountPercent: 101 }, /discountPercent/);
    await expectToolError("update_invoice_draft", { ...id, showQr: "ano" }, /showQr/);
    await expectToolError("update_invoice_draft", { ...id, currency: "EURO" }, /Měna EURO není podporovaná/);
    await expectToolError("update_invoice_draft", { ...id, currency: "ZZZ" }, /Měna ZZZ není podporovaná/);
    await expectToolError("create_invoice", { customerName: "X", items: item, currency: "€" }, /Měna € není podporovaná/);
    await expectToolError("create_invoice", { customerName: "X", items: item, currency: "ZZZ" }, /Měna ZZZ není podporovaná/);
    await expectToolError("create_invoice", { contactId: " ", items: item }, /contactId/);
    await expectToolError("create_contact", { name: "X", defaultCurrency: 5 }, /defaultCurrency/);
    await expectToolError("create_contact", { name: "X", dic: "123" }, /DIČ/);
    await expectToolError("create_contact", { name: "X", defaultDueDays: 400 }, /splatnost/);
    await expectToolError("create_contact", { name: "X", foo: 1 }, /Neznámý argument: foo/);
    await expectToolError("update_contact", { name: "X" }, /contactId/);
    await expectToolError("update_contact", { contactId: "x" }, /alespoň jedno pole/);
    await expectToolError("update_invoice_draft", { ...id, items: [] }, /neprázdné pole/);
    await expectToolError("update_invoice_draft", { ...id, items: [{ description: "X" }] }, /index/);
    await expectToolError("update_invoice_draft", { ...id, items: [{ index: 0 }] }, /alespoň jedno/);
    await expectToolError("update_invoice_draft", { ...id, items: [{ index: 0, vatRate: 12 }] }, /neznámé pole vatRate/);
    await expectToolError("update_invoice_draft", { ...id, items: [{ index: 0, quantity: 0 }] }, /nula/);
    await expectToolError("update_invoice_draft", { ...id, items: [{ index: 0, unitPrice: 1.005 }] }, /2 desetinná/);
    await expectToolError("update_invoice_draft", { ...id, items: [{ index: 0, description: " " }] }, /description/);
    await expectToolError(
      "update_invoice_draft",
      { ...id, items: [{ index: 0, unit: "h" }, { index: 0, unit: "ks" }] },
      /vícekrát/,
    );
    await expectToolError("update_invoice_draft", { noteAfter: "x" }, /právě jedno z invoiceId nebo number/);
    await expectToolError("update_invoice_draft", { invoiceId: "a", number: "b", noteAfter: "x" }, /právě jedno/);
  });
});

describe.skipIf(!localTestDbEnabled())("bankovní účet a úprava konceptu přes MCP proti izolovanému PostgreSQL", () => {
  const year = Number(todayIso().slice(0, 4));
  const created: string[] = [];

  async function newCompany(ico: string): Promise<{ company: Company; acc: Record<string, string> }> {
    await ensureDatabaseReady();
    const now = new Date().toISOString();
    const id = `bank-${crypto.randomUUID()}`;
    created.push(id);
    await db.insert(companies).values({
      id, name: `Banka Test ${ico}`, ico, dic: `CZ${ico}`, street: "Karlínské náměstí 12", city: "Praha", zip: "186 00",
      registryNote: "Zapsána v OR u MS v Praze, oddíl C, vložka 123456",
      vatPayer: true, createdAt: now, updatedAt: now,
    });
    await db.insert(numberSequences).values({
      id: crypto.randomUUID(), companyId: id, docType: "invoice", name: "Faktury", prefix: "FV-", year,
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
  const draftArgs = (extra: Record<string, unknown> = {}) => ({
    customerName: "Zapfloor Next generation",
    customerDic: "BE0552588214",
    customerStreet: "Interleuvenlaan 74",
    customerCity: "Leuven",
    customerZip: "3001",
    customerCountry: "Belgie",
    vatRegime: "eu_service_rc",
    currency: "EUR",
    items: [
      { description: "Consulting", quantity: 15, unit: "ks", unitPrice: 390, vatRate: 0 },
      { description: "AI tools", quantity: 1, unit: "ks", unitPrice: 500, vatRate: 0 },
    ],
    ...extra,
  });

  afterAll(async () => {
    for (const id of created) await db.delete(companies).where(eq(companies.id, id));
  });

  it("list_bank_accounts a create_invoice: automaticky účet v měně, výslovný účet, cizí účet je chyba", async () => {
    const { company: a, acc } = await newCompany("08765430");
    const { company: b, acc: accB } = await newCompany("27082440");

    const listed = await ok(a, "list_bank_accounts", {});
    expect(listed.count).toBe(4);
    expect(listed.bankAccounts[0]).toMatchObject({ id: acc["cs-czk"], isDefault: true, accountNumber: "6755816339/0800" });
    expect(listed.bankAccounts.find((x: { id: string }) => x.id === acc["cs-eur"])).toMatchObject({
      accountNumber: "2217426263/0800", iban: "CZ3108000000002217426263", ibanFormatted: "CZ31 0800 0000 0022 1742 6263",
      swift: "GIBACZPX", currency: "EUR",
    });

    // EUR bez bankAccount → ČS EUR (stejná banka jako výchozí účet), QR = SEPA QR s IBAN a EUR
    const eur = await ok(a, "create_invoice", draftArgs());
    expect(eur.bankAccountSelection).toBe("currency");
    expect(eur.bankAccount).toMatchObject({ id: acc["cs-eur"], iban: "CZ3108000000002217426263" });
    expect(eur.spaydString).toContain("CZ3108000000002217426263");
    expect(eur.spaydString).toContain("EUR6350.00");
    expect(eur.spaydString).toContain("GIBACZPX");
    const [eurRow] = await db.select().from(invoices).where(and(eq(invoices.companyId, a.id), eq(invoices.id, eur.id)));
    expect(JSON.parse(eurRow!.bankSnapshotJson)).toEqual({
      label: "cs-eur",
      accountNumber: "2217426263/0800", iban: "CZ3108000000002217426263", swift: "GIBACZPX",
    });

    // CZK bez bankAccount → výchozí; USD bez USD účtu → výchozí
    const czk = await ok(a, "create_invoice", { customerName: "Odběratel s.r.o.", items: [{ description: "X", unitPrice: 100 }] });
    expect(czk).toMatchObject({ bankAccountSelection: "default", bankAccount: { id: acc["cs-czk"] } });
    expect(czk.spaydString).toContain("ACC:CZ2808000000006755816339");
    const usd = await ok(a, "create_invoice", draftArgs({ currency: "USD" }));
    expect(usd).toMatchObject({ bankAccountSelection: "default", bankAccount: { id: acc["cs-czk"] } });

    // Výslovně podle IBAN / čísla / id
    const byIban = await ok(a, "create_invoice", draftArgs({ bankAccount: "LT77 3250 0831 6540 2880" }));
    expect(byIban).toMatchObject({ bankAccountSelection: "explicit", bankAccount: { id: acc.revolut } });
    const byNumber = await ok(a, "create_invoice", draftArgs({ currency: "CZK", bankAccount: "123-4128040237/0100" }));
    expect(byNumber.bankAccount.id).toBe(acc.kb);
    expect((await ok(a, "create_invoice", draftArgs({ bankAccount: acc["cs-eur"] }))).bankAccount.id).toBe(acc["cs-eur"]);

    // Účet jiné firmy (id i IBAN by se shodovaly jen u firmy B) → chyba, nic nevznikne
    const before = await db.select({ id: invoices.id }).from(invoices).where(eq(invoices.companyId, a.id));
    expect(await fail(a, "create_invoice", draftArgs({ bankAccount: accB["cs-eur"]! }))).toMatch(/firma nemá/);
    expect(await fail(a, "create_invoice", draftArgs({ bankAccount: "CZ6508000000192000145399" }))).toMatch(/list_bank_accounts/);
    const after = await db.select({ id: invoices.id }).from(invoices).where(eq(invoices.companyId, a.id));
    expect(after).toHaveLength(before.length);
    expect(b.id).not.toBe(a.id);
  }, 60000);

  it("update_invoice_draft: účet, VS, texty a množství/cena s přepočtem; jen koncept a jen vlastní firma", async () => {
    const { company: a, acc } = await newCompany("25596641");
    const { company: b, acc: accB } = await newCompany("45274649");

    // Koncept se špatným (CZK) účtem, jako u konceptu KONCEPT-F404D1AB
    const draft = await ok(a, "create_invoice", draftArgs({ bankAccount: acc["cs-czk"] }));
    expect(draft.spaydString).toContain("CZ2808000000006755816339");
    const [beforeRow] = await db.select().from(invoices).where(eq(invoices.id, draft.id));

    // Jen bankovní účet: ostatní pole a součty se nezmění
    const bankOnly = await ok(a, "update_invoice_draft", { invoiceId: draft.id, bankAccount: "2217426263/0800" });
    expect(bankOnly).toMatchObject({
      status: "draft", number: draft.number, changed: ["bankAccount"],
      bank: { accountNumber: "2217426263/0800", iban: "CZ3108000000002217426263", swift: "GIBACZPX" },
      bankAccount: { id: acc["cs-eur"] }, total: 6350, currency: "EUR",
    });
    expect(bankOnly.spaydString).toBe(beforeRow!.spaydString.replace("CZ2808000000006755816339", "CZ3108000000002217426263"));
    const [afterBank] = await db.select().from(invoices).where(eq(invoices.id, draft.id));
    for (const k of ["number", "variableSymbol", "dueDate", "issueDate", "duzp", "totalMinor", "totalCzkMinor", "exchangeRate", "vatRegime", "noteAfter", "customerSnapshotJson", "sequenceId"] as const) {
      expect(afterBank![k], k).toEqual(beforeRow![k]);
    }

    // VS, poznámky, splatnost a položky (popis, množství, cena) s přepočtem
    const updated = await ok(a, "update_invoice_draft", {
      number: draft.number,
      variableSymbol: "20260029",
      noteBefore: "Fakturujeme konzultace za prosinec.",
      noteAfter: "Thank you.",
      dueDays: 30,
      items: [
        { index: 0, description: "Consulting — December", quantity: 16 },
        { index: 1, unitPrice: 450.5 },
      ],
    });
    expect(updated).toMatchObject({
      variableSymbol: "20260029",
      noteBefore: "Fakturujeme konzultace za prosinec.",
      noteAfter: "Thank you.",
      dueDate: addDaysIso(beforeRow!.issueDate, 30),
      subtotal: 16 * 390 + 450.5,
      total: 16 * 390 + 450.5,
      // Kč po řádcích kurzem 24,49 (doména zaokrouhluje každý řádek zvlášť)
      totalCzk: 163850.34,
      items: [
        { index: 0, description: "Consulting — December", quantity: 16, unitPrice: 390, total: 6240 },
        { index: 1, description: "AI tools", quantity: 1, unitPrice: 450.5, total: 450.5 },
      ],
    });
    // QR přepočtený ze stejné doménové logiky (EUR → SEPA QR s novou částkou)
    expect(updated.spaydString).toContain("CZ3108000000002217426263");
    expect(updated.spaydString).toContain("EUR6690.50");
    // get_invoice vrací index položek pro další úpravy
    const detail = await ok(a, "get_invoice", { invoiceId: draft.id });
    expect(detail.items.map((i: { index: number }) => i.index)).toEqual([0, 1]);

    // Chyby: neexistující položka, splatnost před vystavením, cizí účet, cizí doklad
    expect(await fail(a, "update_invoice_draft", { invoiceId: draft.id, items: [{ index: 2, unit: "h" }] })).toMatch(/index 0–1/);
    expect(await fail(a, "update_invoice_draft", { invoiceId: draft.id, dueDate: addDaysIso(beforeRow!.issueDate, -1) })).toMatch(/nesmí být dříve/);
    expect(await fail(a, "update_invoice_draft", { invoiceId: draft.id, bankAccount: accB["cs-eur"]! })).toMatch(/firma nemá/);
    expect(await fail(b, "update_invoice_draft", { invoiceId: draft.id, noteAfter: "x" })).toBe("Doklad nebyl nalezen.");
    expect(await fail(b, "update_invoice_draft", { invoiceId: draft.id, bankAccount: accB["cs-eur"]! })).toBe("Doklad nebyl nalezen.");
    const [untouched] = await db.select().from(invoices).where(eq(invoices.id, draft.id));
    expect(untouched!.noteAfter).toBe("Thank you.");

    // Vystavený doklad nejde upravit
    const issued = await ok(a, "create_invoice", draftArgs({ action: "issue" }));
    const issuedErr = await fail(a, "update_invoice_draft", { invoiceId: issued.id, variableSymbol: "1" });
    expect(issuedErr).toMatch(/je vystavený \(status issued\), upravit lze jen koncept/);
    const [issuedRow] = await db.select().from(invoices).where(eq(invoices.id, issued.id));
    expect(issuedRow!.variableSymbol).not.toBe("1");
    await db.update(invoices).set({ status: "cancelled" }).where(eq(invoices.id, issued.id));
    expect(await fail(a, "update_invoice_draft", { invoiceId: issued.id, noteAfter: "x" })).toMatch(/stornovaný/);
  }, 60000);

  it("odběratel s výchozí měnou a účtem (Zapfloor → EUR, 2217426263/0800): kontakt, faktura, priorita a změna měny konceptu", async () => {
    const { company: a, acc } = await newCompany("63999617");
    const { company: b, acc: accB } = await newCompany("26168685");

    // create_contact s výchozí měnou a účtem (číslem účtu)
    const created = await ok(a, "create_contact", {
      name: "Zapfloor Next generation", dic: "BE0552588214", street: "Interleuvenlaan 74", city: "Leuven", zip: "3001",
      country: "Belgie", defaultCurrency: "eur", defaultBankAccount: "2217426263/0800",
    });
    const zapfloor = created.contact;
    expect(zapfloor).toMatchObject({
      defaultCurrency: "EUR", defaultBankAccountId: acc["cs-eur"], vatPayer: true,
      defaultBankAccount: { accountNumber: "2217426263/0800", iban: "CZ3108000000002217426263" },
    });
    // Duplicita podle DIČ, účet v jiné měně, cizí účet
    expect(await fail(a, "create_contact", { name: "Zapfloor 2", dic: "BE 0552.588.214" })).toMatch(/už v adresáři je/);
    expect(await fail(a, "create_contact", { name: "Y", defaultCurrency: "EUR", defaultBankAccount: acc["cs-czk"]! })).toMatch(/je v měně CZK/);
    expect(await fail(a, "create_contact", { name: "Y", defaultBankAccount: accB["cs-eur"]! })).toMatch(/firma nemá/);
    expect(await fail(b, "update_contact", { contactId: zapfloor.id, note: "x" })).toBe("Kontakt nebyl nalezen.");
    expect((await ok(a, "list_contacts", {})).contacts[0]).toMatchObject({
      id: zapfloor.id, defaultCurrency: "EUR", defaultBankAccountId: acc["cs-eur"],
    });

    // create_invoice jen s contactId: údaje, měna a účet z kontaktu, faktura navázaná na kontakt
    const items = [{ description: "Consulting", quantity: 15, unitPrice: 390, vatRate: 0 }];
    const inv = await ok(a, "create_invoice", { contactId: zapfloor.id, vatRegime: "eu_service_rc", items });
    expect(inv).toMatchObject({
      contactId: zapfloor.id, currency: "EUR", currencySource: "contact", customerName: "Zapfloor Next generation",
      bankAccountSelection: "contact", bankAccount: { id: acc["cs-eur"] },
    });
    expect(inv.spaydString).toContain("CZ3108000000002217426263");
    expect(inv.spaydString).toContain("EUR5850.00");
    const [invRow] = await db.select().from(invoices).where(eq(invoices.id, inv.id));
    expect(invRow!.contactId).toBe(zapfloor.id);
    expect(JSON.parse(invRow!.customerSnapshotJson)).toMatchObject({ dic: "BE0552588214", city: "Leuven", country: "Belgie" });

    // Shoda podle DIČ bez contactId; výslovné hodnoty na dokladu mají přednost
    const byDic = await ok(a, "create_invoice", { customerName: "Zapfloor NG", customerDic: "BE0552588214", vatRegime: "eu_service_rc", items });
    expect(byDic).toMatchObject({ contactId: zapfloor.id, currency: "EUR", bankAccountSelection: "contact" });
    const explicit = await ok(a, "create_invoice", {
      contactId: zapfloor.id, currency: "EUR", bankAccount: "LT773250083165402880", vatRegime: "eu_service_rc", items,
    });
    expect(explicit).toMatchObject({ currencySource: "explicit", bankAccountSelection: "explicit", bankAccount: { id: acc.revolut } });
    // Výslovná CZK u odběratele s EUR účtem: jeho účet má přednost, výsledek na rozdíl měn upozorní
    const czkForZap = await ok(a, "create_invoice", { contactId: zapfloor.id, currency: "CZK", vatRegime: "eu_service_rc", items });
    expect(czkForZap).toMatchObject({ currency: "CZK", bankAccountSelection: "contact", bankAccount: { id: acc["cs-eur"] } });
    expect(czkForZap.warnings.join(" ")).toMatch(/je v měně EUR, doklad v CZK.*výchozí účet odběratele/);
    // Cizí contactId
    const foreign = await ok(b, "create_contact", { name: "Cizí s.r.o." });
    expect(await fail(a, "create_invoice", { contactId: foreign.contact.id, items })).toMatch(/contactId.*nebyl/);

    // update_contact: změna a vymazání výchozích hodnot
    const cleared = await ok(a, "update_contact", { contactId: zapfloor.id, defaultBankAccount: null });
    expect(cleared.contact).toMatchObject({ defaultCurrency: "EUR", defaultBankAccountId: null, defaultBankAccount: null });
    const noBank = await ok(a, "create_invoice", { contactId: zapfloor.id, vatRegime: "eu_service_rc", items });
    expect(noBank).toMatchObject({ currency: "EUR", bankAccountSelection: "currency", bankAccount: { id: acc["cs-eur"] } });
    expect(await fail(a, "update_contact", { contactId: zapfloor.id, defaultBankAccount: acc.kb! })).toMatch(/je v měně CZK/);
    await ok(a, "update_contact", { contactId: zapfloor.id, defaultCurrency: null, defaultBankAccount: acc["cs-eur"]! });
    const [row] = await db.select().from(contacts).where(eq(contacts.id, zapfloor.id));
    expect(row).toMatchObject({ defaultCurrency: null, defaultBankAccountId: acc["cs-eur"] });

    // update_invoice_draft: změna měny EUR → CZK → EUR s přepočtem kurzu, součtů, účtu a QR
    const toCzk = await ok(a, "update_invoice_draft", { invoiceId: inv.id, currency: "CZK" });
    expect(toCzk).toMatchObject({
      currency: "CZK", exchangeRate: "1", total: 5850, totalCzk: 5850,
      bankAccountSelection: "contact", bank: { accountNumber: "2217426263/0800" },
    });
    expect(toCzk.warnings.join(" ")).toMatch(/je v měně EUR, doklad v CZK/);
    expect(toCzk.spaydString).toMatch(/^SPD\*1\.0\*ACC:CZ3108000000002217426263\*AM:5850\.00\*CC:CZK/);
    const backToEur = await ok(a, "update_invoice_draft", { invoiceId: inv.id, currency: "EUR" });
    expect(backToEur).toMatchObject({
      currency: "EUR", exchangeRate: "24.490", total: 5850, totalCzk: 143266.5,
      bankAccountSelection: "contact", bank: { iban: "CZ3108000000002217426263" },
    });
    expect(backToEur.spaydString).toContain("EUR5850.00");
    // Měna + výslovný účet najednou
    const withBank = await ok(a, "update_invoice_draft", { invoiceId: inv.id, currency: "EUR", bankAccount: acc.revolut! });
    expect(withBank).toMatchObject({ bankAccountSelection: "explicit", bank: { iban: "LT773250083165402880" } });
    // Kontakt se vazbou na smazaný účet: FK nastaví null, doklad i kontakt zůstávají
    await db.delete(bankAccounts).where(and(eq(bankAccounts.id, acc["cs-eur"]!), eq(bankAccounts.companyId, a.id)));
    const [afterDelete] = await db.select().from(contacts).where(eq(contacts.id, zapfloor.id));
    expect(afterDelete!.defaultBankAccountId).toBeNull();
  }, 60000);
});
