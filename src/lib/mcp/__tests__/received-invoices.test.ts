import crypto from "node:crypto";
import PDFDocument from "pdfkit";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { db, ensureDatabaseReady } from "@/db";
import {
  apiKeys,
  closedPeriods,
  companies,
  contacts,
  documentAttachments,
  documentAuditEvents,
  payments,
  purchases,
  type Company,
} from "@/db/schema";
import { POST } from "@/app/api/mcp/route";
import { looksLikeCompletePdf, MAX_ATTACHMENT_BYTES } from "@/lib/domain/attachments";
import { addDaysIso, todayIso } from "@/lib/domain/czech";
import { isSameSupplier } from "@/lib/domain/purchases";
import { stubCnbFetch } from "@/__tests__/helpers/cnb-fixture";
import { localTestDbEnabled } from "@/__tests__/helpers/local-test-db";
import { callMcpTool, generateApiKey, MCP_TOOLS } from "../server";

// Poruchy se vyvolají až v daném kroku transakce skutečnou chybou PostgreSQL (znak NUL v textu).
const fault = vi.hoisted(() => ({ step: "" as "" | "attachment" | "audit" }));
vi.mock("@/lib/domain/attachments", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/domain/attachments")>();
  const insertDocumentAttachment: typeof actual.insertDocumentAttachment = (tx, params) =>
    actual.insertDocumentAttachment(
      tx,
      fault.step === "attachment" ? { ...params, file: { ...params.file, filename: "nul\u0000" } } : params,
    );
  return { ...actual, insertDocumentAttachment };
});
vi.mock("@/lib/domain/documents", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/domain/documents")>();
  const recordDocumentAudit: typeof actual.recordDocumentAudit = (tx, params) =>
    actual.recordDocumentAudit(tx, fault.step === "audit" ? { ...params, reason: "nul\u0000" } : params);
  return { ...actual, recordDocumentAudit };
});
vi.mock("@/lib/domain/ares", () => ({
  lookupAresByIco: async (ico: string) => ({
    ico, name: "ARES Dodavatel s.r.o.", dic: `CZ${ico}`, vatPayer: true,
    street: "Z ARES 1", city: "Praha", zip: "11000", country: "Česká republika",
  }),
}));

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Skutečné malé PDF z pdfkitu (stejná knihovna, jakou aplikace tiskne faktury). */
const pdfBytes = await new Promise<Buffer>((resolve, reject) => {
  const doc = new PDFDocument();
  const chunks: Buffer[] = [];
  doc.on("data", (c: Buffer) => chunks.push(c));
  doc.on("end", () => resolve(Buffer.concat(chunks)));
  doc.on("error", reject);
  doc.text("Faktura 5753318920");
  doc.end();
});
/** Stejné PDF nafouknuté na přesnou velikost (výplň za hlavičkou, závěr souboru zůstane). */
const pdfOfSize = (size: number) =>
  Buffer.concat([pdfBytes.subarray(0, 9), Buffer.alloc(size - pdfBytes.length, " "), pdfBytes.subarray(9)]);
const pdf = (filename: string, content = pdfBytes) => ({
  filename,
  contentBase64: content.toString("base64"),
  mimeType: "application/pdf",
});

/** (a) Google Workspace: zahraniční dodavatel bez IČO, EUR, přenesení daňové povinnosti. */
const GOOGLE = {
  supplierName: "Google Cloud EMEA Limited",
  supplierDic: "IE 3668997OH",
  supplierStreet: "70 Sir John Rogerson's Quay",
  supplierCity: "Dublin 2",
  supplierCountry: "IE",
  externalNumber: "5753318920",
  variableSymbol: "5753318920",
  issueDate: "2026-11-30",
  currency: "EUR",
  vatMode: "reverse_charge",
  items: [{ description: "Google Workspace Business Starter", unitPrice: 16.2 }],
  total: 16.2,
};

/** (b) Tuzemská fyzická osoba, neplátce DPH. */
const SIVAK = {
  supplierName: "Matthew James Sivák",
  externalNumber: "20260012",
  variableSymbol: "20260012",
  issueDate: "2026-12-01",
  dueDate: "2026-12-15",
  currency: "CZK",
  vatMode: "non_vat",
  items: [{ description: "Programátorské práce", quantity: 12.5, unit: "hod", unitPrice: 800 }],
  total: 10000,
};

async function call(company: Company, name: string, args: Json = {}): Promise<{ error?: string; data: Json }> {
  const res = await callMcpTool(company, name, args);
  const text = res.content[0].text ?? "";
  return res.isError ? { error: text, data: {} } : { data: JSON.parse(text) };
}

describe("MCP přijaté faktury — schémata a validace (bez DB)", () => {
  // Validace proběhne před jakýmkoli dotazem do DB, stačí prázdná firma.
  const company = { id: "no-db", vatPayer: true } as Company;
  const errorOf = async (name: string, args: Json) => (await call(company, name, args)).error ?? "bez chyby";

  it("inputSchema je JSON Schema objekt s povinnými poli a bez neznámých klíčů", () => {
    const tool = MCP_TOOLS.find((t) => t.name === "create_received_invoice")!;
    const schema = tool.inputSchema as Json;
    expect(schema).toMatchObject({ type: "object", additionalProperties: false });
    expect(schema.required.sort()).toEqual(["currency", "externalNumber", "issueDate", "items"]);
    expect(schema.properties.vatMode.enum).toEqual(["standard", "reverse_charge", "non_vat"]);
    expect(schema.properties.attachment.required).toEqual(["filename", "contentBase64"]);
    expect(schema.properties.items.items.properties.vatRate.enum).toEqual([0, 12, 21]);
    expect(schema).not.toHaveProperty("$schema");
  });

  it("hlásí chybějící povinná pole a neznámý argument", async () => {
    for (const key of ["externalNumber", "issueDate", "currency", "items"] as const) {
      const { [key]: _omitted, ...rest } = GOOGLE;
      void _omitted;
      expect(await errorOf("create_received_invoice", rest)).toContain(`${key}:`);
    }
    expect(await errorOf("create_received_invoice", { ...GOOGLE, supplierName: undefined })).toMatch(/supplierName/);
    expect(await errorOf("create_received_invoice", { ...GOOGLE, vatMod: "non_vat" })).toContain("vatMod");
  });

  it.each([
    [{ issueDate: "2026-02-30" }, /issueDate: musí být platné datum/],
    [{ issueDate: "30. 11. 2026" }, /issueDate: musí být platné datum/],
    [{ issueDate: "2999-01-01" }, /issueDate nesmí být v budoucnosti/],
    [{ dueDate: "2026-11-29" }, /dueDate nesmí být před/],
    [{ paidAt: "2026-12-01" }, /paidAt patří k paid/],
    [{ paid: true, paidAt: "2999-01-01" }, /paidAt nesmí být v budoucnosti/],
    [{ currency: "EURO" }, /currency: musí být třípísmenný/],
    [{ currency: "CZK", exchangeRate: 25 }, /exchangeRate/],
    [{ currency: "ZZZ", exchangeRate: 25 }, /currency: ZZZ není platný kód měny/],
    [{ exchangeRate: 100_001 }, /exchangeRate:/],
    [{ exchangeRate: 0.00001 }, /exchangeRate:/],
    [{ exchangeRate: 25, exchangeRateAmount: 3_000_000_000 }, /exchangeRateAmount:/],
    [{ items: [{ description: "X", unitPrice: 10_000_000_000.01 }] }, /items\[0\]\.unitPrice:/],
    [{ items: [{ description: "X", unitPrice: 1_000_000_000, quantity: 1_000_000 }], total: undefined }, /příliš velké na přesný výpočet/],
    [{ items: [{ description: "X", unitPrice: 10_000_000_000 }, { description: "Y", unitPrice: 0.01 }], total: undefined }, /nejvýše 10.000.000.000/],
    [{ items: [] }, /items:/],
    [{ items: [{ description: "X", unitPrice: -5 }] }, /items\[0\]\.unitPrice:/],
    [{ items: [{ description: "X", unitPrice: 1.005 }] }, /items\[0\]\.unitPrice: může mít nejvýše 2/],
    [{ items: [{ description: "X", unitPrice: "16,20" }] }, /items\[0\]\.unitPrice:/],
    [{ items: [{ description: "X", unitPrice: 5, quantity: 0 }] }, /items\[0\]\.quantity:/],
    [{ items: [{ description: "X", unitPrice: 5, vatRate: 19 }] }, /items\[0\]\.vatRate:/],
    [{ items: [{ description: "X", unitPrice: 0 }], total: undefined }, /musí být kladná/],
    [{ total: 19.6 }, /Součet položek a DPH.*16,20.*19,60/],
    [{ variableSymbol: "VS-123" }, /variableSymbol: může obsahovat nejvýše 10 číslic/],
    [{ supplierDic: "IE12" }, /supplierDic: neplatný formát/],
    [{ supplierCountry: "Neznámozemí" }, /supplierCountry: zadejte zemi/],
    [{ supplierCountry: "CZ", supplierDic: "", supplierIco: "12345678" }, /supplierIco:.*kontrolní součet/],
    [{ vatMode: undefined }, /U zahraničního dodavatele zadejte vatMode/],
    [{ vatMode: "standard", vatRegime: "eu_service_rc" }, /neodpovídá režimu/],
    [{ vatRegime: "domestic_rc_92a" }, /domestic_rc_92a je určený pro dodavatele z České republiky, ale země dodavatele je IE/],
    [{ vatMode: undefined, vatRegime: "third_country_service" }, /mimo EU, ale země dodavatele je IE/],
    [{ supplierCountry: "CZ", supplierDic: "CZ27082440", vatRegime: "eu_service_rc" }, /z jiného státu EU, ale země dodavatele je CZ/],
    [{ supplierCountry: "US", supplierDic: "", vatRegime: "eu_service_rc" }, /z jiného státu EU, ale země dodavatele je US/],
    [{ vatMode: "standard" }, /items\[0\]\.vatRate: zadejte sazbu/],
  ])("odmítne neplatný vstup %j", async (override, message) => {
    expect(await errorOf("create_received_invoice", { ...GOOGLE, ...override })).toMatch(message);
  });

  it("odmítne přílohu, která není PDF, je poškozená nebo větší než 2 MB", async () => {
    const withFile = (attachment: Json) => errorOf("create_received_invoice", { ...GOOGLE, attachment });
    for (const broken of [
      Buffer.from("<html></html>"),
      Buffer.from("%PDF"),
      Buffer.from("%PDF-1.7\n"),
      Buffer.from("%PDF-1.7\n%%EOF\n"),
      pdfBytes.subarray(0, Math.floor(pdfBytes.length / 2)),
      pdfBytes.subarray(0, pdfBytes.length - 10),
      pdfBytes.subarray(1),
    ]) {
      expect(await withFile(pdf("a.pdf", broken))).toMatch(/není platné PDF/);
    }
    expect(await withFile({ ...pdf("a.png"), mimeType: "image/png" })).toMatch(/musí být PDF/);
    expect(await withFile({ filename: "a.pdf", contentBase64: "data:application/pdf;base64,JVBERi0=" })).toMatch(/platný base64/);
    expect(await withFile({ ...pdf("a.pdf"), contentBase64: "   " })).toMatch(/platný base64/);
    expect(await withFile(pdf("../"))).toMatch(/Název přílohy/);
    for (const extra of [1, 3, 1024 * 1024]) {
      expect(await withFile(pdf("a.pdf", pdfOfSize(MAX_ATTACHMENT_BYTES + extra)))).toMatch(/2 MB/);
    }
  });

  it("validuje filtry, výběr dokladu a úhradu", async () => {
    expect(await errorOf("list_received_invoices", { status: "sent" })).toMatch(/status:/);
    expect(await errorOf("list_received_invoices", { limit: 101 })).toMatch(/limit:/);
    expect(await errorOf("list_received_invoices", { offset: -1 })).toMatch(/offset:/);
    expect(await errorOf("list_received_invoices", { issuedFrom: "2026-13-01" })).toMatch(/issuedFrom:/);
    expect(await errorOf("get_received_invoice", {})).toMatch(/Zadejte receivedInvoiceId, number nebo externalNumber/);
    const base = { receivedInvoiceId: "x" };
    expect(await errorOf("record_received_payment", base)).toMatch(/amount:/);
    expect(await errorOf("record_received_payment", { ...base, amount: 0 })).toMatch(/amount:/);
    expect(await errorOf("record_received_payment", { ...base, amount: -1 })).toMatch(/amount:/);
    expect(await errorOf("record_received_payment", { ...base, amount: 10.001 })).toMatch(/desetinná/);
    expect(await errorOf("record_received_payment", { ...base, amount: 1, method: "crypto" })).toMatch(/method:/);
    expect(await errorOf("record_received_payment", { ...base, amount: 1, paidAt: "2999-01-01" })).toMatch(/budoucnosti/);
  });

  it("kontrola PDF pozná i soubor s xref streamem a bajty za koncem", () => {
    const xrefStream = "%PDF-1.5\n1 0 obj\n<</Type/XRef/Root 2 0 R>>\nstream\nx\nendstream\nendobj\nstartxref\n9\n%%EOF\r\n\u0000\u0000";
    expect(looksLikeCompletePdf(Buffer.from(xrefStream))).toBe(true);
    expect(looksLikeCompletePdf(Buffer.from(xrefStream.replace("\n9\n", "\n99999\n")))).toBe(false);
    expect(looksLikeCompletePdf(pdfBytes)).toBe(true);
  });

  it("stejný dodavatel: rozhoduje IČO, pak DIČ, pak název", () => {
    expect(isSameSupplier({ name: "A", ico: "27082440" }, { name: "B", ico: "27082440" })).toBe(true);
    expect(isSameSupplier({ name: "A", ico: "27082440" }, { name: "A", ico: "08765430" })).toBe(false);
    expect(isSameSupplier({ name: "Google Ltd", dic: "IE3668997OH" }, { name: "Google Limited", dic: "ie 3668997oh" })).toBe(true);
    expect(isSameSupplier({ name: "Firma s. r. o." }, { name: "FIRMA s.r.o.", ico: "27082440" })).toBe(true);
  });
});

describe.skipIf(!localTestDbEnabled())("MCP přijaté faktury proti izolovanému PostgreSQL", () => {
  const ids: string[] = [];
  beforeAll(async () => {
    stubCnbFetch();
    await ensureDatabaseReady();
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    for (const id of ids) await db.delete(companies).where(eq(companies.id, id));
  });

  async function newCompany(extra: Partial<typeof companies.$inferInsert> = {}) {
    const id = `mcp-pf-${crypto.randomUUID()}`;
    ids.push(id);
    const now = new Date().toISOString();
    await db.insert(companies).values({
      id, name: "sivak.ai s.r.o.", vatPayer: true, vatStatus: "vat_payer", createdAt: now, updatedAt: now, ...extra,
    });
    const [company] = await db.select().from(companies).where(eq(companies.id, id));
    return company;
  }
  async function newKey(companyId: string) {
    const { rawKey, keyPrefix, keyHash } = generateApiKey();
    await db.insert(apiKeys).values({
      id: crypto.randomUUID(), companyId, name: "test", keyPrefix, keyHash, createdAt: new Date().toISOString(),
    });
    return rawKey;
  }
  /** Celá HTTP cesta: firmu určuje výhradně API klíč. */
  async function http(key: string, name: string, args: Json) {
    const res = await POST(
      new Request("https://app.manymi.cz/api/mcp", {
        method: "POST",
        headers: { authorization: `Bearer ${key}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      }),
    );
    const { result } = (await res.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    return { isError: Boolean(result.isError), text: result.content[0].text };
  }
  async function create(company: Company, args: Json): Promise<Json> {
    const { error, data } = await call(company, "create_received_invoice", args);
    expect(error).toBeUndefined();
    return data;
  }
  const countPurchases = async (companyId: string) =>
    (await db.select({ id: purchases.id }).from(purchases).where(eq(purchases.companyId, companyId))).length;

  it("(a) Google Workspace: zahraniční dodavatel bez IČO, 16,20 EUR, reverse charge a PDF", async () => {
    const company = await newCompany();
    const created = await create(company, { ...GOOGLE, attachment: pdf("5753318920.pdf") });
    expect(created).toMatchObject({
      number: "PF-2026-0001", externalNumber: "5753318920", variableSymbol: "5753318920", contactId: null,
      issueDate: "2026-11-30", duzp: "2026-11-30", dueDate: "2026-11-30", currency: "EUR",
      subtotal: 16.2, vatTotal: 0, total: 16.2, paid: 0, remaining: 16.2, totalCzk: 395.44, vatTotalCzk: 0,
      exchangeRate: 24.41, exchangeRateSource: "cnb", vatMode: "reverse_charge", vatRegime: "eu_service_rc",
      reverseCharge: true, warnings: [],
      supplier: { name: "Google Cloud EMEA Limited", ico: "", dic: "IE3668997OH", city: "Dublin 2", country: "IE" },
      items: [{ description: "Google Workspace Business Starter", quantity: 1, unitPrice: 16.2, vatRate: 0, vat: 0, total: 16.2 }],
      attachments: [{ filename: "5753318920.pdf", mimeType: "application/pdf", sizeBytes: pdfBytes.length }],
    });
    expect(JSON.stringify(created)).not.toContain(pdfBytes.toString("base64"));

    const [file] = await db.select().from(documentAttachments).where(eq(documentAttachments.companyId, company.id));
    expect(file).toMatchObject({ ownerType: "purchase", ownerId: created.id });
    expect(Buffer.from(file.contentBase64, "base64").equals(pdfBytes)).toBe(true);
    const [audit] = await db.select().from(documentAuditEvents).where(eq(documentAuditEvents.companyId, company.id));
    expect(audit).toMatchObject({ docKind: "purchase", documentId: created.id, action: "issued", actorLabel: "mcp" });
    expect(await db.select().from(contacts).where(eq(contacts.companyId, company.id))).toHaveLength(0);
  });

  it("(b) Matthew James Sivák: tuzemská fyzická osoba bez DPH a PDF", async () => {
    const company = await newCompany();
    const created = await create(company, { ...SIVAK, attachment: pdf("20260012.pdf") });
    expect(created).toMatchObject({
      externalNumber: "20260012", supplierName: "Matthew James Sivák", currency: "CZK",
      subtotal: 10000, vatTotal: 0, total: 10000, totalCzk: 10000, vatMode: "non_vat", vatRegime: "non_vat",
      reverseCharge: false, dueDate: "2026-12-15", supplier: { country: "Česká republika" },
      items: [{ quantity: 12.5, unit: "hod", unitPrice: 800, total: 10000 }],
      attachments: [{ filename: "20260012.pdf" }],
    });
  });

  it("tuzemská DPH: více sazeb, ceny s DPH a načtení dodavatele z ARES", async () => {
    const company = await newCompany();
    const base = { issueDate: "2026-12-01", currency: "CZK", supplierIco: "27082440" };
    const mixed = await create(company, {
      ...base, externalNumber: "A1",
      items: [
        { description: "Software", unitPrice: 1000, vatRate: 21 },
        { description: "Knihy", quantity: 2, unitPrice: 100, vatRate: 12 },
      ],
      total: 1434,
    });
    expect(mixed).toMatchObject({
      supplierName: "ARES Dodavatel s.r.o.", supplierDic: "CZ27082440", vatRegime: "domestic",
      subtotal: 1200, vatTotal: 234, total: 1434,
    });
    expect(mixed.items.map((i: Json) => [i.vatRate, i.subtotal, i.vat])).toEqual([[21, 1000, 210], [12, 200, 24]]);

    const gross = await create(company, {
      ...base, externalNumber: "A2", priceType: "with_vat",
      items: [{ description: "Celkem", unitPrice: 999, vatRate: 21 }], total: 999,
    });
    expect(gross).toMatchObject({ subtotal: 825.62, vatTotal: 173.38, total: 999 });
    expect(gross.items[0]).toMatchObject({ priceType: "with_vat", subtotal: 825.62, vat: 173.38, total: 999 });
  });

  it("režim přenesení podle země, ruční kurz a upozornění neplátci", async () => {
    const company = await newCompany({ vatPayer: false, vatStatus: "non_vat_payer" });
    const usa = await create(company, {
      supplierName: "Example Inc.", supplierCountry: "USA", externalNumber: "US-1", issueDate: "2026-12-01",
      currency: "usd", exchangeRate: 21.5, vatMode: "reverse_charge", items: [{ description: "API", unitPrice: 10 }],
    });
    expect(usa).toMatchObject({
      vatRegime: "third_country_service", currency: "USD", totalCzk: 215, exchangeRate: 21.5, exchangeRateSource: "manual",
    });
    expect(usa.warnings[0]).toMatch(/neplátce/);
    const czech = await create(company, {
      supplierName: "Stavby s.r.o.", externalNumber: "CZ-1", issueDate: "2026-12-01", currency: "CZK",
      vatMode: "reverse_charge", items: [{ description: "Stavební práce", unitPrice: 500, vatRate: 21 }],
    });
    expect(czech).toMatchObject({ vatRegime: "domestic_rc_92a", vatTotal: 0, total: 500 });
    const unknown = await call(company, "create_received_invoice", {
      supplierName: "Example Inc.", supplierCountry: "US", externalNumber: "US-2", issueDate: "2026-12-01",
      currency: "UAH", vatMode: "non_vat", items: [{ description: "API", unitPrice: 10 }],
    });
    expect(unknown.error).toMatch(/kurzovním lístku/);
    // Samotný vatRegime u zahraničního dodavatele stačí; § 92a smí i zahraniční firma s českým DIČ.
    const regimeOnly = await create(company, { ...GOOGLE, vatMode: undefined, vatRegime: "eu_service_rc" });
    expect(regimeOnly).toMatchObject({ vatMode: "reverse_charge", vatRegime: "eu_service_rc" });
    const czechVat = await create(company, {
      ...GOOGLE, externalNumber: "CZ-DIC", supplierDic: "CZ27082440", vatRegime: "domestic_rc_92a",
    });
    expect(czechVat).toMatchObject({ vatRegime: "domestic_rc_92a", supplier: { country: "IE" } });
  });

  it("rozsah: největší povolená částka se uloží přesně, přetečení v korunách nezapíše nic", async () => {
    const company = await newCompany();
    const item = (unitPrice: number) => ({ items: [{ description: "X", unitPrice }], total: unitPrice });
    const max = await create(company, { ...SIVAK, ...item(9_999_999_999.99) });
    expect(max).toMatchObject({ total: 9_999_999_999.99, totalCzk: 9_999_999_999.99 });
    expect((await call(company, "record_received_payment", { receivedInvoiceId: max.id, amount: 9_999_999_999.99 })).data)
      .toMatchObject({ status: "paid", remainingAmount: 0 });

    // 10^12 haléřů × 9 007 je ještě pod 2^53, × 9 008 už ne.
    const foreign = { ...GOOGLE, ...item(10_000_000_000) };
    const ok = await create(company, { ...foreign, exchangeRate: 9_007 });
    expect(ok.totalCzk).toBe(90_070_000_000_000);
    expect((await call(company, "create_received_invoice", { ...foreign, externalNumber: "2", exchangeRate: 9_008 })).error)
      .toMatch(/příliš velké na přesný výpočet/);
    expect((await call(company, "create_received_invoice", { ...foreign, externalNumber: "3", exchangeRate: 100_000, exchangeRateAmount: 1000 })).error)
      .toMatch(/příliš velké na přesný výpočet/);
    expect(await countPurchases(company.id)).toBe(2);
  });

  it("kontakt: převezme údaje z adresáře, saveContact zahraničního dodavatele nezdvojí", async () => {
    const company = await newCompany();
    const now = new Date().toISOString();
    const contactId = crypto.randomUUID();
    // Země zůstala na výchozí hodnotě; o režimu musí rozhodnout irské VAT ID.
    await db.insert(contacts).values({
      id: contactId, companyId: company.id, name: "Google Ireland", dic: "IE6388047V", city: "Dublin", createdAt: now, updatedAt: now,
    });
    const linked = await create(company, { ...GOOGLE, ...{ supplierName: undefined, supplierDic: undefined, supplierCountry: undefined, supplierCity: undefined }, contactId });
    expect(linked).toMatchObject({
      contactId, supplierName: "Google Ireland", vatRegime: "eu_service_rc", supplier: { city: "Dublin", country: "IE" },
    });

    const first = await create(company, { ...GOOGLE, externalNumber: "1", saveContact: true });
    const second = await create(company, { ...GOOGLE, externalNumber: "2", supplierName: "Google Cloud EMEA Ltd", saveContact: true });
    expect(second.contactId).toBe(first.contactId);
    const saved = await db.select().from(contacts).where(eq(contacts.companyId, company.id));
    expect(saved).toHaveLength(2);
    expect(saved.find((c) => c.id === first.contactId)).toMatchObject({ dic: "IE3668997OH", country: "IE", vatPayer: true });
  });

  it("duplicita: stejné číslo od stejného dodavatele odmítne i souběžně, jiný dodavatel projde", async () => {
    const company = await newCompany();
    const results = await Promise.all([1, 2, 3].map(() => call(company, "create_received_invoice", { ...GOOGLE, attachment: pdf("a.pdf") })));
    const ok = results.filter((r) => !r.error);
    expect(ok).toHaveLength(1);
    const failed = results.filter((r) => r.error);
    for (const r of failed) {
      expect(r.error).toContain(`už je zaevidovaný jako ${ok[0].data.number} (id ${ok[0].data.id})`);
    }
    expect((await call(company, "create_received_invoice", { ...GOOGLE, supplierName: "Google", externalNumber: "5753 318920" })).error).toMatch(/už je zaevidovaný/);
    await create(company, { ...SIVAK, externalNumber: GOOGLE.externalNumber });
    expect(await countPurchases(company.id)).toBe(2);
    expect(await db.select().from(documentAttachments).where(eq(documentAttachments.companyId, company.id))).toHaveLength(1);

    // Stornovaný doklad opakovanému zápisu nebrání a číslo řady se odmítnutím nespotřebovalo.
    await db.update(purchases).set({ status: "cancelled" }).where(and(eq(purchases.id, ok[0].data.id), eq(purchases.companyId, company.id)));
    expect((await create(company, GOOGLE)).number).toBe("PF-2026-0003");
  });

  it("uzavřené období a chyba přílohy nezapíší nic", async () => {
    const company = await newCompany();
    expect((await call(company, "create_received_invoice", { ...SIVAK, attachment: pdf("x.pdf", Buffer.from("PK\u0003\u0004")) })).error).toMatch(/není platné PDF/);
    await db.insert(closedPeriods).values({
      id: crypto.randomUUID(), companyId: company.id, closedThroughDuzp: "2026-11-30", createdAt: new Date().toISOString(),
    });
    expect((await call(company, "create_received_invoice", GOOGLE)).error).toMatch(/účetně uzavřeno/);
    expect(await countPurchases(company.id)).toBe(0);
  });

  it("příloha přesně 2 MB projde", async () => {
    const company = await newCompany();
    const max = pdfOfSize(MAX_ATTACHMENT_BYTES);
    const created = await create(company, { ...SIVAK, attachment: pdf("C:\\faktury\\max.pdf", max) });
    expect(created.attachments).toMatchObject([{ filename: "max.pdf", sizeBytes: MAX_ATTACHMENT_BYTES }]);
  });

  it("izolace: klíč firmy A nevidí, neuhradí ani nepropojí data firmy B", async () => {
    const [a, b] = [await newCompany(), await newCompany()];
    const [keyA, keyB] = [await newKey(a.id), await newKey(b.id)];
    const created = JSON.parse((await http(keyB, "create_received_invoice", { ...GOOGLE, saveContact: true })).text) as Json;
    expect(await countPurchases(b.id)).toBe(1);
    expect(await countPurchases(a.id)).toBe(0);

    expect(JSON.parse((await http(keyA, "list_received_invoices", {})).text).total).toBe(0);
    for (const selector of [{ receivedInvoiceId: created.id }, { number: created.number }, { externalNumber: created.externalNumber }]) {
      expect(await http(keyA, "get_received_invoice", selector)).toEqual({ isError: true, text: "Přijatá faktura nebyla nalezena." });
      expect(await http(keyA, "record_received_payment", { ...selector, amount: 1, currency: "EUR" })).toEqual({
        isError: true, text: "Přijatá faktura nebyla nalezena.",
      });
    }
    const foreignContact = await http(keyA, "create_received_invoice", { ...GOOGLE, contactId: created.contactId });
    expect(foreignContact).toEqual({ isError: true, text: "Vybraný kontakt neexistuje nebo nepatří k této firmě." });
    const smuggled = await http(keyA, "create_received_invoice", { ...GOOGLE, companyId: b.id });
    expect(smuggled.isError).toBe(true);

    // Kontrola duplicit se dívá jen do vlastní firmy a doklad vznikne jen v ní.
    expect((await http(keyA, "create_received_invoice", GOOGLE)).isError).toBe(false);
    expect([await countPurchases(a.id), await countPurchases(b.id)]).toEqual([1, 1]);
    const [untouched] = await db.select().from(purchases).where(eq(purchases.companyId, b.id));
    expect(untouched.paidMinor).toBe(0);
  });

  it("list a get: stav, dodavatel, období, stránkování; účtenky nevrací", async () => {
    const company = await newCompany();
    const today = todayIso();
    const google = await create(company, { ...GOOGLE, saveContact: true, attachment: pdf("g.pdf") }); // po splatnosti
    const open = await create(company, { ...SIVAK, issueDate: addDaysIso(today, -1), dueDate: addDaysIso(today, 10) });
    const paid = await create(company, {
      ...SIVAK, externalNumber: "P-1", variableSymbol: "999", supplierIco: "27082440", supplierName: "Alza", dueDate: undefined,
      issueDate: "2026-10-05", paid: true, paidAt: "2026-10-07", paymentMethod: "card",
    });
    expect(paid).toMatchObject({ status: "paid", paidAt: "2026-10-07", payments: [{ amount: 10000, paidAt: "2026-10-07", method: "card" }] });
    const [row] = await db.select().from(purchases).where(and(eq(purchases.id, paid.id), eq(purchases.companyId, company.id)));
    const cancelledId = crypto.randomUUID();
    await db.insert(purchases).values({ ...row, id: cancelledId, number: "PF-X", externalNumber: "C-1", status: "cancelled", paidMinor: 0 });
    await db.insert(purchases).values({ ...row, id: crypto.randomUUID(), number: "UC-1", docType: "receipt" });

    const list = async (args: Json = {}) => {
      const { error, data } = await call(company, "list_received_invoices", args);
      expect(error).toBeUndefined();
      return (data.receivedInvoices as Json[]).map((r) => r.id);
    };
    expect(await list()).toHaveLength(4);
    expect(await list({ status: "unpaid" })).toEqual([open.id, google.id]);
    expect(await list({ status: "overdue" })).toEqual([google.id]);
    expect(await list({ status: "paid" })).toEqual([paid.id]);
    expect(await list({ status: "cancelled" })).toEqual([cancelledId]);
    expect(await list({ supplier: "google cloud" })).toEqual([google.id]);
    expect(await list({ supplier: "ie3668997oh" })).toEqual([google.id]);
    expect(await list({ supplier: "27082440", status: "paid" })).toEqual([paid.id]);
    expect(await list({ contactId: google.contactId })).toEqual([google.id]);
    expect(await list({ search: "5753318920" })).toEqual([google.id]);
    expect(await list({ issuedFrom: "2026-11-01", issuedTo: "2026-11-30" })).toEqual([google.id]);
    expect(await list({ dueFrom: today })).toEqual([open.id]);
    expect(await list({ dueTo: "2026-10-31", status: "paid" })).toEqual([paid.id]);

    const page = (await call(company, "list_received_invoices", { limit: 2, offset: 1 })).data;
    expect(page).toMatchObject({ count: 2, total: 4, offset: 1, hasMore: true });
    const last = (await call(company, "list_received_invoices", { limit: 2, offset: 2 })).data;
    expect(last).toMatchObject({ count: 2, hasMore: false });
    const [listed] = (await call(company, "list_received_invoices", { supplier: "google" })).data.receivedInvoices;
    expect(listed).toMatchObject({ attachmentCount: 1, status: "overdue", remaining: 16.2, currency: "EUR" });

    const detail = (await call(company, "get_received_invoice", { externalNumber: "5753318920" })).data;
    expect(detail.id).toBe(google.id);
    expect((await call(company, "get_received_invoice", { number: "UC-1" })).error).toMatch(/nebyla nalezena/);
    await create(company, { ...SIVAK, supplierName: "Jiný dodavatel", externalNumber: "5753318920" });
    expect((await call(company, "get_received_invoice", { externalNumber: "5753318920" })).error).toMatch(/více přijatým fakturám/);
  });

  it("record_received_payment: částečná úhrada, měna, přeplatek, doplacení", async () => {
    const company = await newCompany();
    const { id, number } = await create(company, { ...GOOGLE, dueDate: addDaysIso(todayIso(), 5) });
    const pay = (args: Json) => call(company, "record_received_payment", { receivedInvoiceId: id, ...args });

    expect((await pay({ amount: 10 })).error).toMatch(/je v měně EUR, částka byla zadána v CZK/);
    expect((await pay({ amount: 10, currency: "EUR", paidAt: "2026-12-01" })).data).toMatchObject({
      ok: true, number, paidAmount: 10, remainingAmount: 6.2, status: "partial", currency: "EUR",
    });
    expect((await pay({ amount: 6.21, currency: "EUR" })).error).toMatch(/převyšuje zbývající částku/);
    // Souběžné doplacení projde jen jednou.
    const both = await Promise.all([pay({ amount: 6.2, currency: "EUR" }), pay({ amount: 6.2, currency: "EUR" })]);
    expect(both.filter((r) => !r.error)).toHaveLength(1);
    expect(both.find((r) => !r.error)!.data).toMatchObject({ remainingAmount: 0, status: "paid" });
    expect((await pay({ amount: 1, currency: "EUR" })).error).toMatch(/již plně uhrazen/);

    const rows = await db.select().from(payments).where(eq(payments.companyId, company.id));
    expect(rows.map((r) => r.amountMinor).sort((x, y) => x - y)).toEqual([620, 1000]);
    for (const r of rows) {
      expect(r).toMatchObject({ direction: "out", purchaseId: id, currency: "EUR", method: "bank_transfer", variableSymbol: "5753318920", note: "Zapsáno přes MCP" });
    }
    const detail = (await call(company, "get_received_invoice", { number })).data;
    expect(detail).toMatchObject({ status: "paid", paid: 16.2, paidAt: todayIso() });
    expect(detail.payments).toHaveLength(2);
  });

  it("úhrada: storno a limit hotovosti odmítne, historickou úhradu z importu zachová", async () => {
    const company = await newCompany();
    const big = await create(company, {
      ...SIVAK, items: [{ description: "Zakázka", unitPrice: 300_000 }], total: 300_000,
    });
    const pay = (args: Json) => call(company, "record_received_payment", { receivedInvoiceId: big.id, ...args });
    expect((await pay({ amount: 270_000.01, method: "cash" })).error).toMatch(/limit 270 000/);
    expect(await db.select().from(payments).where(eq(payments.companyId, company.id))).toHaveLength(0);

    const scope = and(eq(purchases.id, big.id), eq(purchases.companyId, company.id));
    await db.update(purchases).set({ paidMinor: 100_000, paidAt: "2026-12-02" }).where(scope);
    const read = async () => (await call(company, "get_received_invoice", { receivedInvoiceId: big.id })).data;
    expect((await read()).payments).toEqual([
      expect.objectContaining({ paymentId: null, historical: true, amount: 1_000, paidAt: "2026-12-02", currency: "CZK" }),
    ]);
    expect(await db.select().from(payments).where(eq(payments.companyId, company.id))).toHaveLength(0);
    expect((await pay({ amount: 2_000 })).data).toMatchObject({ paidAmount: 3_000, remainingAmount: 297_000 });
    const rows = await db.select().from(payments).where(eq(payments.companyId, company.id));
    expect(rows.map((r) => [r.amountMinor, r.paidAt])).toEqual(
      expect.arrayContaining([[100_000, "2026-12-02"], [200_000, todayIso()]]),
    );
    const after = await read();
    expect(after.payments.map((x: Json) => [x.historical, x.amount])).toEqual([[false, 1_000], [false, 2_000]]);
    expect(after.paid).toBe(3_000);
    await db.update(purchases).set({ status: "cancelled" }).where(scope);
    expect((await pay({ amount: 1 })).error).toMatch(/Stornovaný přijatý doklad nelze uhradit/);
  });

  it("idempotencyKey: souběžné i pozdější opakování úhradu nezdvojí a vrátí původní výsledek", async () => {
    const [company, other] = [await newCompany(), await newCompany()];
    const key = await newKey(company.id);
    const { id } = await create(company, GOOGLE);
    const request = { receivedInvoiceId: id, amount: 5, currency: "EUR", idempotencyKey: "banka-1" };
    const rows = () => db.select().from(payments).where(eq(payments.companyId, company.id));

    const concurrent = await Promise.all([1, 2, 3, 4].map(() => http(key, "record_received_payment", request)));
    expect(concurrent.every((r) => !r.isError)).toBe(true);
    expect(new Set(concurrent.map((r) => r.text)).size).toBe(1);
    expect(await rows()).toHaveLength(1);

    // Ztracená odpověď: zápis proběhl, klient výsledek nezná a zopakuje požadavek i po dalších úhradách.
    const lost = { ...request, amount: 11.2, idempotencyKey: "banka-2" };
    await http(key, "record_received_payment", lost);
    const retried = JSON.parse((await http(key, "record_received_payment", lost)).text);
    expect(retried).toMatchObject({ ok: true, paidAmount: 16.2, remainingAmount: 0, status: "paid" });
    expect(await http(key, "record_received_payment", request)).toEqual(concurrent[0]);
    expect(await rows()).toHaveLength(2);

    for (const changed of [{ amount: 6 }, { paidAt: "2026-12-01" }, { method: "card" }, { note: "jiná" }]) {
      const conflict = await http(key, "record_received_payment", { ...request, ...changed });
      expect(conflict).toMatchObject({ isError: true, text: expect.stringMatching(/^Konflikt: idempotencyKey/) });
    }
    expect(await rows()).toHaveLength(2);

    // Stejný klíč v jiné firmě je samostatný.
    const foreign = await create(other, GOOGLE);
    expect((await call(other, "record_received_payment", { ...request, receivedInvoiceId: foreign.id })).data).toMatchObject({ paidAmount: 5 });
  });

  it("idempotencyKey: neúspěšná úhrada klíč nespotřebuje", async () => {
    const company = await newCompany();
    const { id } = await create(company, GOOGLE);
    const request = { receivedInvoiceId: id, amount: 5, currency: "EUR", idempotencyKey: "k" };
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    fault.step = "audit";
    const failed = await call(company, "record_received_payment", request);
    fault.step = "";
    logged.mockRestore();
    expect(failed.error).toMatch(/^Chyba při vykonání MCP nástroje\. \(ID chyby: [0-9a-f]{8}\)$/);
    expect(await db.select().from(payments).where(eq(payments.companyId, company.id))).toHaveLength(0);
    expect((await call(company, "get_received_invoice", { receivedInvoiceId: id })).data.paid).toBe(0);
    expect((await call(company, "record_received_payment", request)).data).toMatchObject({ paidAmount: 5 });
  });

  it("souběžné úhrady, které se vejdou jednotlivě, ale ne dohromady, fakturu nepřeplatí", async () => {
    const company = await newCompany();
    const { id } = await create(company, GOOGLE);
    const results = await Promise.all(
      ["a", "b", "c"].map((idempotencyKey) =>
        call(company, "record_received_payment", { receivedInvoiceId: id, amount: 10, currency: "EUR", idempotencyKey }),
      ),
    );
    expect(results.filter((r) => !r.error)).toHaveLength(1);
    for (const r of results.filter((x) => x.error)) expect(r.error).toMatch(/převyšuje zbývající částku/);
    expect((await call(company, "get_received_invoice", { receivedInvoiceId: id })).data).toMatchObject({ paid: 10, remaining: 6.2 });
  });

  it.each(["attachment", "audit"] as const)(
    "chyba databáze v kroku %s odvolá celý zápis a neprozradí SQL ani obsah přílohy",
    async (step) => {
      const company = await newCompany();
      const args = { ...SIVAK, saveContact: true, paid: true, attachment: pdf("a.pdf") };
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      fault.step = step;
      const { error } = await call(company, "create_received_invoice", args);
      fault.step = "";
      const errorId = /^Chyba při vykonání MCP nástroje\. \(ID chyby: ([0-9a-f]{8})\)$/.exec(error ?? "")?.[1];
      expect(errorId).toBeDefined();
      expect(logged).toHaveBeenCalledTimes(1);
      expect(logged.mock.calls[0][1]).toMatchObject({ errorId, context: "create_received_invoice", code: "22021" });
      expect(JSON.stringify(logged.mock.calls)).not.toMatch(/insert into|JVBERi/);
      logged.mockRestore();
      for (const table of [purchases, contacts, payments, documentAttachments, documentAuditEvents]) {
        expect(await db.select().from(table).where(eq(table.companyId, company.id))).toHaveLength(0);
      }
      expect((await create(company, args)).number).toBe("PF-2026-0001");
    },
  );
});
