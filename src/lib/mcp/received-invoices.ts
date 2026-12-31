import crypto from "node:crypto";
import {
  describeVatClassifications,
  PURCHASE_VAT_CLASSIFICATIONS,
  usesVatClassification,
  vatClassificationWarnings,
} from "@/lib/domain/vat-classification";
import { and, asc, desc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import { contacts, documentAttachments, documentAuditEvents, payments, purchases, type Company, type Purchase } from "@/db/schema";
import { lookupAresByIco } from "@/lib/domain/ares";
import { decodePdfAttachment, listDocumentAttachments } from "@/lib/domain/attachments";
import {
  EU_COUNTRY_CODES,
  isCzechDic,
  isNonCzechEuVatId,
  isRealIsoDate,
  normalizeDic,
  resolveCountryCode,
  todayIso,
  validateDic,
  validateIco,
} from "@/lib/domain/czech";
import { recordDocumentAudit } from "@/lib/domain/documents";
import { deriveInvoiceStatus } from "@/lib/domain/invoice-status";
import {
  calculateInvoiceTotals,
  calculateLineItem,
  formatCzk,
  resolveStoredCzkMinor,
  type VatMode,
} from "@/lib/domain/money";
import {
  assertExactPurchaseItems,
  createPurchase,
  PURCHASE_PAYMENT_METHODS,
  recordPurchasePayment,
  type PurchaseItem,
  type PurchaseSupplier,
} from "@/lib/domain/purchases";
import { deriveVatModeFromRegime, normalizeCompanyVatStatus, type VatRegime } from "@/lib/domain/tax";
import type { McpToolDef } from "./server";

/**
 * MCP nástroje pro přijaté faktury (tabulka `purchases`, docType `received_invoice`).
 * Vstupy popisují zod schémata: skládá se z nich inputSchema nástroje i validace argumentů.
 * Neznámý argument je chyba, aby překlep (např. `vatMod`) tiše nezměnil zapsaný doklad.
 */

const DOC_TYPE = "received_invoice";
const VAT_MODES = ["standard", "reverse_charge", "non_vat"] as const satisfies readonly VatMode[];
/** Režimy DPH dokladu a základní režimy, se kterými se snesou (první = výchozí). */
const VAT_MODES_BY_REGIME: Record<VatRegime, readonly VatMode[]> = {
  domestic: ["standard"],
  domestic_rc_92a: ["reverse_charge"],
  eu_service_rc: ["reverse_charge"],
  // Z pohledu příjemce jde u těchto režimů často o samovyměření, proto dovolíme i reverse_charge.
  eu_goods_exempt: ["non_vat", "reverse_charge"],
  export_goods_exempt: ["non_vat", "reverse_charge"],
  third_country_service: ["non_vat", "reverse_charge"],
  exempt_without_credit: ["non_vat"],
  non_vat: ["non_vat"],
};
const VAT_REGIMES = Object.keys(VAT_MODES_BY_REGIME) as [VatRegime, ...VatRegime[]];

const text = (description: string, max = 500) => z.string().trim().max(max).describe(description);
const requiredText = (description: string, max = 500) => text(description, max).min(1);
const isoDate = (description: string) =>
  z.string().refine(isRealIsoDate, "musí být platné datum ve tvaru YYYY-MM-DD.").describe(description);
/**
 * Horní mez jedné ceny, celkové částky i úhrady. Výpočet v haléřích (× množství, × DPH) se pod ní
 * vejde do přesného rozsahu čísel; kombinace s množstvím a kurzem hlídá doména (`domain/purchases.ts`).
 */
const MAX_AMOUNT = 10_000_000_000;
const hasDecimals = (v: number, scale: number) => Math.round(v * scale) / scale === v;

/** Částka v měně dokladu s přesností na haléře/centy. */
const money = (description: string) =>
  z
    .number()
    .max(MAX_AMOUNT)
    .refine((v) => hasDecimals(v, 100), "může mít nejvýše 2 desetinná místa.")
    .describe(description);
const toMinor = (amount: number) => Math.round(amount * 100);
const currencyCode = (description: string) =>
  z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{3}$/, "musí být třípísmenný kód měny ISO 4217 (např. CZK, EUR).")
    .describe(description);

const selectorShape = {
  receivedInvoiceId: text("ID přijaté faktury.").optional(),
  number: text("Interní číslo v Manymi (např. PF-2026-0001).").optional(),
  externalNumber: text("Číslo faktury dodavatele (např. 5753318920).").optional(),
};

const LIST_STATUSES = ["all", "unpaid", "partial", "overdue", "paid", "cancelled"] as const;

const listSchema = z.strictObject({
  status: z
    .enum(LIST_STATUSES)
    .default("all")
    .describe(
      "Filtr stavu: unpaid = vše, co zbývá uhradit (včetně partial a overdue), partial = částečně uhrazené do splatnosti, overdue = po splatnosti.",
    ),
  supplier: text("Hledání dodavatele podle názvu, IČO nebo DIČ / VAT ID.").optional(),
  contactId: text("ID kontaktu dodavatele z list_contacts.").optional(),
  search: text("Hledání v interním čísle, čísle dodavatele, variabilním symbolu a popisu.").optional(),
  issuedFrom: isoDate("Datum vystavení od (včetně), YYYY-MM-DD.").optional(),
  issuedTo: isoDate("Datum vystavení do (včetně), YYYY-MM-DD.").optional(),
  dueFrom: isoDate("Splatnost od (včetně), YYYY-MM-DD.").optional(),
  dueTo: isoDate("Splatnost do (včetně), YYYY-MM-DD.").optional(),
  limit: z.int().min(1).max(100).default(25).describe("Maximální počet vrácených faktur."),
  offset: z.int().min(0).max(1_000_000).default(0).describe("Kolik faktur přeskočit (stránkování)."),
});

const getSchema = z.strictObject(selectorShape);

const createSchema = z.strictObject({
  contactId: text(
    "ID existujícího kontaktu firmy (list_contacts). Údaje dodavatele se převezmou z adresáře, vyplněná pole supplier* mají přednost.",
  ).optional(),
  supplierName: text("Název dodavatele. Povinný, pokud není zadáno contactId nebo české supplierIco (pak ARES).", 200).optional(),
  supplierIco: text("IČO dodavatele. U zahraničního dodavatele vynechte.", 20).optional(),
  supplierDic: text("DIČ / VAT ID dodavatele včetně kódu země (např. CZ27082440, IE3668997OH).", 20).optional(),
  supplierStreet: text("Ulice a číslo.", 200).optional(),
  supplierCity: text("Město.", 200).optional(),
  supplierZip: text("PSČ.", 20).optional(),
  supplierCountry: text(
    "Země dodavatele: ISO kód (IE, DE, US) nebo název. Bez ní se odvodí z VAT ID, jinak Česká republika.",
    60,
  ).optional(),
  saveContact: z
    .boolean()
    .default(false)
    .describe("true = bez contactId najít dodavatele v adresáři (IČO, DIČ, název), nebo ho tam založit, a doklad s ním propojit."),
  externalNumber: requiredText("Číslo faktury dodavatele tak, jak je na dokladu.", 100),
  variableSymbol: z
    .string()
    .trim()
    .regex(/^\d{1,10}$/, "může obsahovat nejvýše 10 číslic.")
    .optional()
    .describe("Variabilní symbol pro platbu (až 10 číslic)."),
  issueDate: isoDate("Datum vystavení YYYY-MM-DD."),
  duzp: isoDate("Datum uskutečnění zdanitelného plnění YYYY-MM-DD (výchozí datum vystavení). Určuje i kurz ČNB.").optional(),
  dueDate: isoDate("Datum splatnosti YYYY-MM-DD (výchozí datum vystavení).").optional(),
  receivedDate: isoDate("Datum přijetí YYYY-MM-DD (výchozí dnes).").optional(),
  currency: currencyCode("Měna dokladu podle ISO 4217 (CZK, EUR…). Povinná, neodhaduje se."),
  exchangeRate: z
    .number()
    .min(0.0001)
    .max(100_000)
    .optional()
    .describe("Ruční kurz v Kč. Vynechte, pokud se má použít kurz ČNB k DUZP."),
  exchangeRateAmount: z
    .literal([1, 100, 1000])
    .optional()
    .describe("Počet jednotek měny, ke kterému se exchangeRate vztahuje (výchozí 1, např. 100 u HUF)."),
  vatMode: z
    .enum(VAT_MODES)
    .optional()
    .describe(
      "standard = na dokladu je česká DPH, reverse_charge = přenesení daňové povinnosti (DPH na dokladu 0), non_vat = dodavatel je neplátce nebo doklad bez DPH. U českého dodavatele je výchozí standard, u zahraničního je povinný.",
    ),
  vatRegime: z
    .enum(VAT_REGIMES)
    .optional()
    .describe(
      "Přesný daňový režim. Obvykle vynechte: odvodí se z vatMode a země (reverse_charge: ČR domestic_rc_92a, EU eu_service_rc, mimo EU third_country_service). U zahraničního dodavatele stačí místo vatMode. Musí odpovídat zemi dodavatele.",
    ),
  priceType: z
    .enum(["without_vat", "with_vat"])
    .default("without_vat")
    .describe("Zda je unitPrice bez DPH, nebo s DPH."),
  items: z
    .array(
      z.strictObject({
        description: requiredText("Popis položky."),
        quantity: z
          .number()
          .positive()
          .max(1_000_000)
          .refine((v) => hasDecimals(v, 1000), "může mít nejvýše 3 desetinná místa.")
          .default(1)
          .describe("Množství."),
        unit: requiredText("Jednotka.", 20).default("ks"),
        unitPrice: money("Jednotková cena v měně dokladu, viz priceType.").nonnegative(),
        vatRate: z
          .literal([0, 12, 21])
          .optional()
          .describe("Sazba DPH v %. Povinná u vatMode standard, u ostatních režimů se DPH nepočítá."),
        vatClassification: z
          .enum(PURCHASE_VAT_CLASSIFICATIONS.map((c) => c.code) as [string, ...string[]])
          .optional()
          .describe(
            `Členění DPH (jen plátce a identifikovaná osoba). Bez zadání se doplní podle režimu, u nejasných případů zůstane neurčené. Kódy: ${describeVatClassifications("purchase")}.`,
          ),
      }),
    )
    .min(1)
    .max(200)
    .describe("Položky dokladu. Stačí jedna souhrnná za každou sazbu DPH."),
  total: money("Celková částka z dokladu pro kontrolu. Když nesouhlasí se součtem položek a DPH, faktura se nezapíše.")
    .positive()
    .optional(),
  description: text("Popis nákladu (výchozí popis první položky).").optional(),
  note: text("Interní poznámka.", 2000).optional(),
  paymentMethod: z.enum(PURCHASE_PAYMENT_METHODS).default("bank_transfer").describe("Způsob úhrady."),
  paid: z.boolean().default(false).describe("true = faktura je už celá uhrazená."),
  paidAt: isoDate("Datum úhrady YYYY-MM-DD, jen s paid: true (výchozí datum vystavení).").optional(),
  attachment: z
    .strictObject({
      filename: requiredText("Název souboru, např. 5753318920.pdf.", 200),
      contentBase64: z.string().min(1).describe("Obsah PDF v base64 (bez prefixu data:)."),
      mimeType: z.string().optional().describe("Pouze application/pdf (výchozí)."),
    })
    .optional()
    .describe("PDF faktury, nejvýše 2 MB."),
});

const paymentSchema = z.strictObject({
  ...selectorShape,
  amount: money("Uhrazená částka v měně faktury.").positive(),
  currency: currencyCode("Měna částky, musí odpovídat měně faktury.").default("CZK"),
  paidAt: isoDate("Datum úhrady YYYY-MM-DD (výchozí dnes, nesmí být v budoucnosti).").optional(),
  method: z
    .enum(PURCHASE_PAYMENT_METHODS)
    .optional()
    .describe("Způsob úhrady (výchozí podle faktury). cash podléhá dennímu limitu hotovosti."),
  note: text("Poznámka k úhradě.").optional(),
  idempotencyKey: requiredText(
    "Vlastní jednoznačný klíč této úhrady (např. ID bankovního pohybu). Doporučeno: opakování stejného požadavku se stejným klíčem úhradu nezapíše podruhé a vrátí původní výsledek. Jiná úhrada potřebuje jiný klíč.",
    200,
  ).optional(),
});

function toInputSchema(schema: z.ZodType): Record<string, unknown> {
  const jsonSchema: Record<string, unknown> = { ...z.toJSONSchema(schema, { io: "input" }) };
  delete jsonSchema.$schema;
  return jsonSchema;
}

export const RECEIVED_INVOICE_TOOLS: McpToolDef[] = [
  {
    name: "list_received_invoices",
    description:
      "Vypíše přijaté (dodavatelské) faktury firmy od nejnovější. Filtruje podle stavu úhrady, dodavatele, data vystavení a splatnosti, se stránkováním. Částky subtotal/vatTotal/total/paid/remaining jsou v měně dokladu (currency), pole s příponou Czk tytéž částky v Kč podle uloženého kurzu.",
    inputSchema: toInputSchema(listSchema),
  },
  {
    name: "get_received_invoice",
    description:
      "Vrátí detail jedné přijaté faktury podle receivedInvoiceId, interního čísla (number) nebo čísla dodavatele (externalNumber): dodavatel, položky, DPH, kurz, úhrady a metadata příloh (bez obsahu souborů). Částky subtotal/vatTotal/total/paid/remaining jsou v měně dokladu (currency), pole s příponou Czk tytéž částky v Kč podle uloženého kurzu.",
    inputSchema: toInputSchema(getSchema),
  },
  {
    name: "create_received_invoice",
    description:
      "Zaeviduje novou přijatou fakturu od českého i zahraničního dodavatele (i bez IČO), volitelně s PDF přílohou. Pozor: přijaté faktury nemají koncept, doklad vzniká rovnou s číslem z řady a opravit ho jde jen stornem v aplikaci. Cizí měna se přepočte kurzem ČNB k DUZP. Stejné číslo od stejného dodavatele podruhé nezapíše a vrátí chybu s ID existujícího dokladu.",
    inputSchema: toInputSchema(createSchema),
  },
  {
    name: "record_received_payment",
    description:
      "Zapíše plnou nebo částečnou úhradu přijaté faktury (podle receivedInvoiceId, number nebo externalNumber). Částka musí být kladná, v měně faktury a nesmí překročit zbývající dluh. Pošlete idempotencyKey, aby šlo volání po výpadku bezpečně zopakovat; bez něj se každé volání zapíše jako další úhrada. Peníze neodesílá, jen eviduje.",
    inputSchema: toInputSchema(paymentSchema),
  },
];

const csErrors = z.locales.cs().localeError;

function parseArgs<T extends z.ZodType>(schema: T, args: Record<string, unknown>): z.output<T> {
  const parsed = schema.safeParse(args, { error: csErrors });
  if (parsed.success) return parsed.data;
  const problems = parsed.error.issues.slice(0, 5).map((issue) => {
    const path = issue.path
      .map((p, i) => (typeof p === "number" ? `[${p}]` : `${i ? "." : ""}${String(p)}`))
      .join("");
    return path ? `${path}: ${issue.message}` : issue.message;
  });
  throw new Error(`Neplatné argumenty. ${problems.join(" ")}`);
}

/** Nástroj pro přijaté faktury, nebo `undefined`, když jméno patří jinému nástroji. */
export function receivedInvoiceTool(
  name: string,
): ((company: Company, args: Record<string, unknown>) => Promise<unknown>) | undefined {
  switch (name) {
    case "list_received_invoices":
      return (company, args) => listReceivedInvoices(company, parseArgs(listSchema, args));
    case "get_received_invoice":
      return (company, args) => getReceivedInvoice(company, parseArgs(getSchema, args));
    case "create_received_invoice":
      return (company, args) => createReceivedInvoice(company, parseArgs(createSchema, args));
    case "record_received_payment":
      return (company, args) => recordReceivedPayment(company, parseArgs(paymentSchema, args));
    default:
      return undefined;
  }
}

const parseSupplier = (p: Purchase) => JSON.parse(p.supplierSnapshotJson) as Partial<PurchaseSupplier>;

function purchaseStatus(p: Purchase, today: string) {
  const info = deriveInvoiceStatus({ ...p, status: p.status === "cancelled" ? "cancelled" : "issued" }, today);
  return { ...info, status: info.derived === "sent" ? "unpaid" : info.derived };
}

function summarize(p: Purchase, today: string) {
  const supplier = parseSupplier(p);
  const st = purchaseStatus(p, today);
  const toCzk = (minor: number, storedCzkMinor: number | null = null) =>
    resolveStoredCzkMinor({
      minor,
      storedCzkMinor,
      currency: p.currency,
      exchangeRate: p.exchangeRate,
      exchangeRateAmount: p.exchangeRateAmount,
      exchangeRateSource: p.exchangeRateSource,
    }) / 100;
  return {
    id: p.id,
    number: p.number,
    externalNumber: p.externalNumber,
    variableSymbol: p.variableSymbol,
    contactId: p.supplierId,
    supplierName: supplier.name ?? "",
    supplierIco: supplier.ico ?? "",
    supplierDic: supplier.dic ?? "",
    description: p.description,
    issueDate: p.issueDate,
    duzp: p.duzp,
    dueDate: p.dueDate,
    currency: p.currency,
    subtotal: p.subtotalMinor / 100,
    vatTotal: p.vatTotalMinor / 100,
    total: p.totalMinor / 100,
    paid: p.paidMinor / 100,
    remaining: st.remainingMinor / 100,
    subtotalCzk: toCzk(p.subtotalMinor, p.subtotalCzkMinor),
    vatTotalCzk: toCzk(p.vatTotalMinor, p.vatTotalCzkMinor),
    totalCzk: toCzk(p.totalMinor, p.totalCzkMinor),
    remainingCzk: toCzk(st.remainingMinor),
    vatMode: p.vatMode,
    vatRegime: p.vatRegime,
    reverseCharge: p.vatMode === "reverse_charge",
    status: st.status,
    statusLabel: st.label,
    dueSubtext: st.dueSubtext,
    paidAt: p.paidAt,
  };
}

async function listReceivedInvoices(company: Company, args: z.output<typeof listSchema>) {
  const today = todayIso();
  const rows = await db
    .select()
    .from(purchases)
    .where(
      and(
        eq(purchases.companyId, company.id),
        eq(purchases.docType, DOC_TYPE),
        ...(args.contactId ? [eq(purchases.supplierId, args.contactId)] : []),
        ...(args.issuedFrom ? [gte(purchases.issueDate, args.issuedFrom)] : []),
        ...(args.issuedTo ? [lte(purchases.issueDate, args.issuedTo)] : []),
        ...(args.dueFrom ? [gte(purchases.dueDate, args.dueFrom)] : []),
        ...(args.dueTo ? [lte(purchases.dueDate, args.dueTo)] : []),
      ),
    )
    .orderBy(desc(purchases.issueDate), desc(purchases.createdAt), desc(purchases.id));

  const supplier = args.supplier?.toLowerCase() ?? "";
  const supplierDic = normalizeDic(supplier);
  const search = args.search?.toLowerCase() ?? "";
  const matching = rows
    .map((p) => summarize(p, today))
    .filter((r) => {
      if (args.status === "unpaid") {
        if (!["unpaid", "partial", "overdue"].includes(r.status)) return false;
      } else if (args.status !== "all" && r.status !== args.status) {
        return false;
      }
      if (
        supplier &&
        !r.supplierName.toLowerCase().includes(supplier) &&
        !r.supplierIco.includes(supplier) &&
        !(supplierDic && normalizeDic(r.supplierDic).includes(supplierDic))
      ) {
        return false;
      }
      return (
        !search ||
        [r.number, r.externalNumber, r.variableSymbol, r.description].some((v) => v.toLowerCase().includes(search))
      );
    });
  const page = matching.slice(args.offset, args.offset + args.limit);

  const attached = page.length
    ? await db
        .select({ ownerId: documentAttachments.ownerId })
        .from(documentAttachments)
        .where(
          and(
            eq(documentAttachments.companyId, company.id),
            eq(documentAttachments.ownerType, "purchase"),
            inArray(documentAttachments.ownerId, page.map((r) => r.id)),
          ),
        )
    : [];

  return {
    count: page.length,
    total: matching.length,
    offset: args.offset,
    hasMore: args.offset + page.length < matching.length,
    receivedInvoices: page.map((r) => ({
      ...r,
      attachmentCount: attached.filter((a) => a.ownerId === r.id).length,
    })),
  };
}

type Selector = Pick<z.output<typeof getSchema>, "receivedInvoiceId" | "number" | "externalNumber">;

/** Podmínky výběru jedné přijaté faktury (bez účtenek). Firmu filtruje vždy volající dotaz. */
function selectorWhere(sel: Selector) {
  const given = [
    sel.receivedInvoiceId ? eq(purchases.id, sel.receivedInvoiceId) : null,
    sel.number ? eq(purchases.number, sel.number) : null,
    sel.externalNumber ? eq(purchases.externalNumber, sel.externalNumber) : null,
  ].filter((c) => c !== null);
  if (given.length === 0) {
    throw new Error("Zadejte receivedInvoiceId, number nebo externalNumber.");
  }
  return and(eq(purchases.docType, DOC_TYPE), ...given);
}

function singleMatch(rows: Purchase[]): Purchase {
  if (rows.length === 0) throw new Error("Přijatá faktura nebyla nalezena.");
  if (rows.length > 1) {
    const found = rows.map((p) => `${p.number} (${parseSupplier(p).name ?? ""}, id ${p.id})`).join(", ");
    throw new Error(`Zadání odpovídá více přijatým fakturám: ${found}. Zadejte receivedInvoiceId.`);
  }
  return rows[0]!;
}

async function getReceivedInvoice(company: Company, sel: Selector) {
  const selected = selectorWhere(sel);
  const p = singleMatch(
    await db
      .select()
      .from(purchases)
      .where(and(eq(purchases.companyId, company.id), selected))
      .limit(10),
  );
  const [attachments, paymentRows] = await Promise.all([
    listDocumentAttachments(company.id, "purchase", p.id),
    db
      .select()
      .from(payments)
      .where(and(eq(payments.companyId, company.id), eq(payments.purchaseId, p.id)))
      .orderBy(asc(payments.paidAt), asc(payments.createdAt)),
  ]);

  // Importované a starší doklady mohou mít uhrazenou částku bez řádku v `payments`. Jen ji dopočítáme;
  // zapíše se až při další úhradě (`materializeLegacyPurchasePaymentIfNeeded`).
  const historicalMinor = Math.abs(p.paidMinor) - paymentRows.reduce((sum, pay) => sum + pay.amountMinor, 0);

  // Importované doklady mají u položek uložené součty, ostatní se dopočítají stejně jako při zápisu.
  const items = (
    JSON.parse(p.itemsJson) as Array<Partial<PurchaseItem> & { subtotalMinor?: number; vatMinor?: number }>
  ).map((it) => {
    const line = {
      quantityMilli: it.quantityMilli ?? 1000,
      unitPriceMinor: it.unitPriceMinor ?? 0,
      priceType: it.priceType ?? ("without_vat" as const),
      vatRate: it.vatRate ?? 0,
    };
    const calc = calculateLineItem(line, p.vatMode as VatMode, "without_vat", 0, p.vatRegime as VatRegime);
    const stored = typeof it.subtotalMinor === "number" && typeof it.vatMinor === "number";
    const subtotalMinor = stored ? it.subtotalMinor! : calc.subtotalMinor;
    const vatMinor = stored ? it.vatMinor! : calc.vatMinor;
    return {
      description: it.description ?? "",
      quantity: line.quantityMilli / 1000,
      unit: it.unit ?? "ks",
      unitPrice: line.unitPriceMinor / 100,
      priceType: line.priceType,
      vatRate: calc.effectiveVatRate,
      vatClassification: it.vatClassification ?? null,
      subtotal: subtotalMinor / 100,
      vat: vatMinor / 100,
      total: (subtotalMinor + vatMinor) / 100,
    };
  });

  return {
    ...summarize(p, todayIso()),
    receivedDate: p.receivedDate,
    supplier: parseSupplier(p),
    exchangeRate: Number(p.exchangeRate.replace(",", ".")) || null,
    exchangeRateAmount: p.exchangeRateAmount,
    exchangeRateDate: p.exchangeRateDate,
    exchangeRateSource: p.exchangeRateSource,
    paymentMethod: p.paymentMethod,
    note: p.note,
    items,
    payments: [
      ...(historicalMinor > 0
        ? [
            {
              paymentId: null,
              historical: true,
              amount: (p.paidMinor < 0 ? -historicalMinor : historicalMinor) / 100,
              currency: p.currency,
              paidAt: (p.paidAt || p.issueDate).slice(0, 10),
              method: p.paymentMethod,
              note: "Historická úhrada bez samostatného záznamu platby",
            },
          ]
        : []),
      ...paymentRows.map((pay) => ({
        paymentId: pay.id,
        historical: false,
        amount: pay.amountMinor / 100,
        currency: pay.currency,
        paidAt: pay.paidAt,
        method: pay.method,
        note: pay.note,
      })),
    ],
    attachments,
  };
}

/** ISO kód země dodavatele; neznámý název je chyba, protože na zemi závisí daňový režim. */
function supplierCountryCode(country: string, dic: string): string {
  const code = resolveCountryCode(/^[a-z]{2}$/i.test(country) ? country.toUpperCase() : country, dic);
  // resolveCountryCode vrací u neznámého názvu zemi z DIČ nebo CZ; ověříme, že název opravdu zná.
  const known = !country || resolveCountryCode(country, "XX") !== "XX" || /^[a-z]{2}$/i.test(country);
  if (!known || code === "EU") {
    throw new Error("supplierCountry: zadejte zemi dodavatele dvoupísmenným ISO kódem (např. IE, DE, US).");
  }
  return code;
}

async function resolveSupplier(
  company: Company,
  args: z.output<typeof createSchema>,
): Promise<{ supplier: PurchaseSupplier; countryCode: string }> {
  let base: Partial<PurchaseSupplier> = {};
  if (args.contactId) {
    const [contact] = await db
      .select()
      .from(contacts)
      .where(and(eq(contacts.id, args.contactId), eq(contacts.companyId, company.id)));
    if (!contact) throw new Error("Vybraný kontakt neexistuje nebo nepatří k této firmě.");
    base = contact;
  }

  const dic = normalizeDic(args.supplierDic || base.dic || "");
  if (!validateDic(dic)) {
    throw new Error("supplierDic: neplatný formát DIČ / VAT ID (např. CZ12345678 nebo IE3668997OH).");
  }
  // Kontakt má výchozí zemi Česká republika, i když ji nikdo nevyplnil; zahraniční VAT ID je spolehlivější.
  const country = args.supplierCountry || (isNonCzechEuVatId(dic) ? "" : base.country) || "";
  const countryCode = supplierCountryCode(country, dic);
  let ico = args.supplierIco || base.ico || "";
  if (ico && countryCode === "CZ") {
    const check = validateIco(ico);
    if (!check.valid) throw new Error(`supplierIco: ${check.error}`);
    ico = check.normalized;
  }
  if (ico && countryCode === "CZ" && !args.supplierName && !base.name) {
    base = await lookupAresByIco(ico);
  }

  const name = args.supplierName || base.name || "";
  if (!name) {
    throw new Error("Zadejte supplierName, contactId nebo platné české supplierIco (pro načtení z ARES).");
  }
  return {
    countryCode,
    supplier: {
      name,
      ico,
      dic: dic || normalizeDic(base.dic ?? ""),
      street: args.supplierStreet || base.street || "",
      city: args.supplierCity || base.city || "",
      zip: args.supplierZip || base.zip || "",
      country: countryCode === "CZ" ? "Česká republika" : country.length > 2 ? country : countryCode,
    },
  };
}

/** Režimy, které dávají smysl jen u dodavatele z určité oblasti; ostatní platí pro všechny. */
const REGIME_REGION: Partial<Record<VatRegime, "cz" | "eu" | "third">> = {
  domestic_rc_92a: "cz",
  eu_service_rc: "eu",
  eu_goods_exempt: "eu",
  export_goods_exempt: "third",
  third_country_service: "third",
};
const REGION_LABELS = { cz: "z České republiky", eu: "z jiného státu EU", third: "ze země mimo EU" } as const;

function resolveVat(
  args: Pick<z.output<typeof createSchema>, "vatMode" | "vatRegime">,
  countryCode: string,
  dic: string,
): { vatMode: VatMode; vatRegime: VatRegime } {
  const region = countryCode === "CZ" ? "cz" : EU_COUNTRY_CODES.has(countryCode) ? "eu" : "third";
  if (!args.vatMode && !args.vatRegime && region !== "cz") {
    throw new Error(
      "U zahraničního dodavatele zadejte vatMode: reverse_charge (přenesení daňové povinnosti), non_vat (bez DPH), nebo standard (na dokladu je česká DPH).",
    );
  }
  const vatMode = args.vatMode ?? (args.vatRegime ? deriveVatModeFromRegime(args.vatRegime) : "standard");
  const reverseCharge = { cz: "domestic_rc_92a", eu: "eu_service_rc", third: "third_country_service" } as const;
  const vatRegime: VatRegime =
    args.vatRegime ??
    (vatMode === "standard" ? "domestic" : vatMode === "non_vat" ? "non_vat" : reverseCharge[region]);

  if (!VAT_MODES_BY_REGIME[vatRegime].includes(vatMode)) {
    throw new Error(`vatMode ${vatMode} neodpovídá režimu vatRegime ${vatRegime}.`);
  }
  const required = REGIME_REGION[vatRegime];
  // Tuzemské přenesení (§ 92a) může uplatnit i zahraniční dodavatel registrovaný k DPH v ČR.
  const czechRegistered = required === "cz" && isCzechDic(dic);
  if (required && required !== region && !czechRegistered) {
    throw new Error(
      `vatRegime ${vatRegime} je určený pro dodavatele ${REGION_LABELS[required]}, ale země dodavatele je ${countryCode}.`,
    );
  }
  return { vatMode, vatRegime };
}

async function createReceivedInvoice(company: Company, args: z.output<typeof createSchema>) {
  const today = todayIso();
  const dueDate = args.dueDate ?? args.issueDate;
  if (args.issueDate > today) throw new Error(`issueDate nesmí být v budoucnosti (dnes je ${today}).`);
  if (args.receivedDate && args.receivedDate > today) {
    throw new Error(`receivedDate nesmí být v budoucnosti (dnes je ${today}).`);
  }
  if (dueDate < args.issueDate) throw new Error("dueDate nesmí být před datem vystavení (issueDate).");
  if (args.paidAt && !args.paid) {
    throw new Error("paidAt patří k paid: true. Částečnou úhradu zapište přes record_received_payment.");
  }
  if (args.paidAt && args.paidAt > today) throw new Error(`paidAt nesmí být v budoucnosti (dnes je ${today}).`);
  if (args.currency === "CZK" && (args.exchangeRate || args.exchangeRateAmount)) {
    throw new Error("exchangeRate se zadává jen u cizí měny.");
  }
  if (args.exchangeRateAmount && !args.exchangeRate) {
    throw new Error("exchangeRateAmount se zadává jen spolu s exchangeRate.");
  }
  // Bez ručního kurzu ověří měnu lístek ČNB; s ním musíme zkontrolovat kód sami.
  if (args.exchangeRate && !Intl.supportedValuesOf("currency").includes(args.currency)) {
    throw new Error(`currency: ${args.currency} není platný kód měny ISO 4217.`);
  }
  // Příloha se ověřuje před zápisem, aby kvůli vadnému PDF nevznikl doklad bez přílohy.
  const attachment = args.attachment ? decodePdfAttachment(args.attachment) : undefined;

  const { supplier, countryCode } = await resolveSupplier(company, args);
  const { vatMode, vatRegime } = resolveVat(args, countryCode, supplier.dic);

  const vatStatus = normalizeCompanyVatStatus(company.vatStatus, company.vatPayer);
  if (!usesVatClassification(vatStatus) && args.items.some((it) => it.vatClassification)) {
    throw new Error("Firma je neplátce DPH, členění DPH (vatClassification) se u ní neeviduje. Vynechte ho.");
  }
  const items = args.items.map((it, idx): PurchaseItem => {
    if (vatMode === "standard" && it.vatRate === undefined) {
      throw new Error(
        `items[${idx}].vatRate: zadejte sazbu DPH 0, 12 nebo 21. Pokud je dodavatel neplátce, použijte vatMode non_vat.`,
      );
    }
    return {
      description: it.description,
      quantityMilli: Math.round(it.quantity * 1000),
      unit: it.unit,
      unitPriceMinor: toMinor(it.unitPrice),
      vatRate: it.vatRate ?? 0,
      ...(it.vatClassification ? { vatClassification: it.vatClassification } : {}),
      // Bez DPH je cena s DPH i bez DPH stejná; výchozí typ ukládáme jako webový formulář (bez pole).
      ...(args.priceType === "with_vat" && vatMode === "standard" ? { priceType: args.priceType } : {}),
    };
  });
  assertExactPurchaseItems(items);
  const { totalMinor } = calculateInvoiceTotals({ items, vatMode, vatRegime, roundToWhole: false });
  if (totalMinor <= 0) throw new Error("Celková částka faktury musí být kladná.");
  if (totalMinor > toMinor(MAX_AMOUNT)) {
    throw new Error(`Celková částka faktury může být nejvýše ${formatCzk(toMinor(MAX_AMOUNT), { currency: args.currency })}.`);
  }
  if (args.total !== undefined && toMinor(args.total) !== totalMinor) {
    const fmt = (minor: number) => formatCzk(minor, { currency: args.currency });
    throw new Error(
      `Součet položek a DPH je ${fmt(totalMinor)}, ale total je ${fmt(toMinor(args.total))}. Zkontrolujte ceny a sazby; rozdíl ze zaokrouhlení DPH vyřeší priceType with_vat s cenami včetně DPH.`,
    );
  }

  const created = await createPurchase({
    companyId: company.id,
    actorLabel: "mcp",
    docType: DOC_TYPE,
    externalNumber: args.externalNumber,
    supplierId: args.contactId || null,
    supplier,
    saveContact: args.saveContact,
    description: args.description || items[0]!.description,
    receivedDate: args.receivedDate ?? today,
    issueDate: args.issueDate,
    duzp: args.duzp ?? args.issueDate,
    dueDate,
    variableSymbol: args.variableSymbol ?? "",
    paymentMethod: args.paymentMethod,
    currency: args.currency,
    exchangeRate: args.exchangeRate,
    exchangeRateAmount: args.exchangeRateAmount,
    exchangeRateSource: args.exchangeRate ? "manual" : "cnb",
    vatMode,
    vatRegime,
    items,
    paid: args.paid,
    paidAt: args.paidAt,
    note: args.note ?? "",
    attachment,
    rejectDuplicate: true,
  });

  const warnings: string[] = [];
  if (
    vatMode === "reverse_charge" &&
    vatStatus === "non_vat_payer"
  ) {
    warnings.push(
      "Firma je v Manymi vedená jako neplátce DPH, ale faktura je v režimu přenesení daňové povinnosti. Ověřte s účetní povinnost identifikované osoby.",
    );
  }
  const saved = await getReceivedInvoice(company, { receivedInvoiceId: created.id });
  warnings.push(...vatClassificationWarnings("purchase", vatStatus, vatRegime, saved.items));
  return { ...saved, warnings };
}

/** Stabilní ID auditní události pro klíč úhrady: jedinečné v rámci firmy, bez vlastní tabulky. */
function paymentEventId(companyId: string, idempotencyKey: string): string {
  const digest = crypto
    .createHash("sha256")
    .update(JSON.stringify(["record_received_payment", companyId, idempotencyKey]))
    .digest("hex");
  return `idem-${digest}`;
}

async function recordReceivedPayment(company: Company, args: z.output<typeof paymentSchema>) {
  const today = todayIso();
  const paidAt = args.paidAt ?? today;
  if (paidAt > today) throw new Error(`Datum úhrady nesmí být v budoucnosti (dnes je ${today}).`);
  const selected = selectorWhere(args);
  const { idempotencyKey, ...fields } = args;
  const eventId = idempotencyKey ? paymentEventId(company.id, idempotencyKey) : undefined;
  // Obsah požadavku tak, jak přišel: vynechané paidAt se při opakování po půlnoci nesmí tvářit jako změna.
  const request = JSON.stringify(Object.entries(fields).filter(([, v]) => v !== undefined).sort());

  // Klíč, platba i stav faktury jsou v jedné transakci: buď platí všechno, nebo nic.
  return db.transaction(async (tx) => {
    if (eventId) {
      // Souběžné opakování počká na první požadavek a pak vrátí jeho výsledek.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${eventId}, 0))`);
      const [event] = await tx
        .select({ detailJson: documentAuditEvents.detailJson })
        .from(documentAuditEvents)
        .where(and(eq(documentAuditEvents.companyId, company.id), eq(documentAuditEvents.id, eventId)));
      if (event) {
        const original = JSON.parse(event.detailJson) as { request: string; result: Record<string, unknown> };
        if (original.request !== request) {
          throw new Error(
            "Konflikt: idempotencyKey už byl použit pro úhradu s jiným obsahem. Nic se nezapsalo; pro novou úhradu použijte nový klíč.",
          );
        }
        return original.result;
      }
    }

    // Zámek faktury (FOR UPDATE) brání souběžnému přeplacení.
    const p = singleMatch(
      await tx
        .select()
        .from(purchases)
        .where(and(eq(purchases.companyId, company.id), selected))
        .for("update"),
    );
    if (p.totalMinor < 0) {
      throw new Error("Vrácení peněz z dobropisu dodavatele zapište v aplikaci Manymi.");
    }
    if (args.currency !== p.currency) {
      throw new Error(
        `Faktura ${p.number} je v měně ${p.currency}, částka byla zadána v ${args.currency}. Zadejte amount a currency: "${p.currency}".`,
      );
    }
    const payment = await recordPurchasePayment(tx, {
      companyId: company.id,
      purchase: p,
      amountMinor: toMinor(args.amount),
      paidAt,
      method: args.method,
      note: args.note || "Zapsáno přes MCP",
    });

    const after = summarize({ ...p, paidMinor: payment.paidMinor, paidAt: payment.paidAt }, today);
    const result = {
      ok: true,
      paymentId: payment.paymentId,
      receivedInvoiceId: p.id,
      number: p.number,
      externalNumber: p.externalNumber,
      currency: p.currency,
      paidAmount: after.paid,
      remainingAmount: after.remaining,
      remainingCzk: after.remainingCzk,
      status: after.status,
      statusLabel: after.statusLabel,
    };
    await recordDocumentAudit(tx, {
      id: eventId,
      companyId: company.id,
      docKind: "purchase",
      documentId: p.id,
      action: "payment_recorded",
      actorLabel: "mcp",
      detail: { request, result },
    });
    return result;
  });
}
