import crypto from "node:crypto";
import { describeVatClassifications, SALES_VAT_CLASSIFICATIONS } from "@/lib/domain/vat-classification";
import { parseSalesVatClassification } from "./vat-classification";
import { and, asc, desc, eq, gte, isNull, lte } from "drizzle-orm";
import { db, ensureDatabaseReady } from "@/db";
import {
  apiKeys,
  companies,
  contacts,
  invoiceItems,
  invoices,
  paymentAllocations,
  payments,
  type Company,
} from "@/db/schema";
import {
  EET_NOT_SENT_NOTICE,
  PAYMENT_CHANNELS,
  PAYMENT_METHODS,
  type PaymentChannel,
  type PaymentMethod,
} from "@/lib/domain/eet";
import {
  addDaysIso,
  isRealIsoDate,
  todayIso,
} from "@/lib/domain/czech";
import { lookupAresByIco } from "@/lib/domain/ares";
import { checkDailyCashLimit } from "@/lib/domain/cash-limit";
import { invoicePaymentEligibility, recordInvoicePayment } from "@/lib/domain/settlement";
import { deriveInvoiceStatus } from "@/lib/domain/invoice-status";
import {
  formatCzk,
  isReceivableDocType,
  isRevenueDocType,
  isVatOutputDocType,
  resolveInvoiceOutputVatCzkMinor,
  resolveStoredCzkMinor,
  type PriceType,
  type SalesDocType,
  type VatMode,
} from "@/lib/domain/money";
import { createOrIssueDocument } from "@/lib/domain/documents";
import type { VatRegime } from "@/lib/domain/tax";
import { reportDatabaseError } from "./db-error";
import { RECEIVED_INVOICE_TOOLS, receivedInvoiceTool } from "./received-invoices";
import { getInvoicePdf, INVOICE_PDF_TOOL, McpContentResult, type McpContent } from "./invoice-pdf";
import {
  BANK_ACCOUNT_ARG_DESCRIPTION,
  BANK_ACCOUNT_PRIORITY_TEXT,
  bankAccountSummary,
  LIST_BANK_ACCOUNTS_TOOL,
  listBankAccounts,
  loadCompanyBankAccounts,
  optionalBankAccountArg,
  resolveDocumentBankAccount,
} from "./bank-accounts";
import { UPDATE_INVOICE_DRAFT_TOOL, updateInvoiceDraft } from "./invoice-draft";
import { contactToolHandler, CONTACT_TOOLS, parseLanguageArg, resolveInvoiceContact } from "./contacts";
import { sameName } from "@/lib/domain/contact-identity";
import { contactAccountCurrency } from "@/lib/domain/bank-account-choice";
import {
  asDocumentLanguage,
  DEFAULT_NOTE_AFTER,
  DOCUMENT_LANGUAGES,
  resolveDocumentLanguage,
} from "@/lib/domain/document-language";
import { normalizeCurrencyCode, resolveDocumentCurrency, unsupportedCurrencyMessage } from "@/lib/domain/currencies";

const VAT_REGIMES = [
  "domestic",
  "domestic_rc_92a",
  "eu_service_rc",
  "eu_goods_exempt",
  "export_goods_exempt",
  "third_country_service",
  "exempt_without_credit",
  "non_vat",
] as const satisfies readonly VatRegime[];

export const MCP_PROTOCOL_VERSION = "2025-03-26";

export function hashApiKey(rawKey: string): string {
  return crypto.createHash("sha256").update(rawKey).digest("hex");
}

export function generateApiKey(): { rawKey: string; keyPrefix: string; keyHash: string } {
  const randomPart = crypto.randomBytes(24).toString("base64url");
  const rawKey = `mnm_live_${randomPart}`;
  return {
    rawKey,
    keyPrefix: rawKey.slice(0, 16),
    keyHash: hashApiKey(rawKey),
  };
}

export async function authenticateMcpBearer(
  authHeader: string | null,
): Promise<{ company: Company; apiKeyId: string } | null> {
  if (!authHeader || !authHeader.startsWith("Bearer ")) return null;
  const rawKey = authHeader.slice("Bearer ".length).trim();
  if (!rawKey) return null;

  await ensureDatabaseReady();
  const hash = hashApiKey(rawKey);
  // tenant-scope: vyhledání API klíče podle hashe; firmu určuje až nalezený klíč
  const rows = await db
    .select({
      keyId: apiKeys.id,
      company: companies,
    })
    .from(apiKeys)
    .innerJoin(companies, eq(apiKeys.companyId, companies.id))
    .where(and(eq(apiKeys.keyHash, hash), isNull(apiKeys.revokedAt)));

  const match = rows[0];
  if (!match) return null;

  // tenant-scope: nalezený klíč podle id
  await db
    .update(apiKeys)
    .set({ lastUsedAt: new Date().toISOString() })
    .where(eq(apiKeys.id, match.keyId));

  return { company: match.company, apiKeyId: match.keyId };
}

/**
 * Filtr stavu v list_invoices. `draft` / `issued` / `cancelled` jsou uložené hodnoty
 * `invoices.status`; `sent` / `partial` / `overdue` / `paid` jsou odvozené stavy vystaveného
 * dokladu (deriveInvoiceStatus — závisí na úhradách, splatnosti a typu dokladu).
 */
const LIST_STATUSES = [
  "all",
  "draft",
  "issued",
  "cancelled",
  "sent",
  "partial",
  "overdue",
  "paid",
] as const;
type ListStatus = (typeof LIST_STATUSES)[number];
const DERIVED_ISSUED_STATUSES: ReadonlySet<ListStatus> = new Set(["sent", "partial", "overdue", "paid"]);

export interface McpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const CHANNEL_ARG_DESCRIPTION =
  "Okolnost platby: terminal / online ke kartě, on_site k převodu na místě (např. QR u obsluhy). Bez uvedení neurčeno.";
const EET_ARG_DESCRIPTION =
  "Podléhá úhrada EET 2.0? Bez uvedení se předvyplní podle způsobu (od 1. 1. 2027 ano: cash, card kromě online, bank_transfer s on_site). Manymi tržbu neodesílá, jen ji eviduje.";

export const MCP_TOOLS: McpToolDef[] = [
  {
    name: "get_dashboard_summary",
    description:
      "Vrátí finanční přehled aktivní firmy v Manymi: fakturaci za aktuální měsíc, neuhrazené pohledávky, faktury po splatnosti, celkový obrat za rok a informativní součet DPH na výstupu.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "list_invoices",
    description:
      "Vypíše vydané doklady a koncepty firmy (nejnovější první). Filtry: status, rozsah data vystavení (issueDateFrom/issueDateTo) a DUZP (duzpFrom/duzpTo), " +
      "vše ve tvaru YYYY-MM-DD včetně obou mezí, a textové hledání podle čísla, odběratele nebo IČO. " +
      "Částky subtotal/vatTotal/total/paid/remaining jsou v měně dokladu (currency); totalCzk/paidCzk/remainingCzk jsou tytéž částky přepočtené do Kč uloženým kurzem dokladu (u CZK shodné, u cizí měny bez platného kurzu 0). " +
      "Status v odpovědi je odvozený stav (draft, sent, partial, overdue, paid, cancelled).",
    inputSchema: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: [...LIST_STATUSES],
          description:
            "Filtr stavu (výchozí all). Uložené stavy: draft = koncept, issued = vystavený (jakkoli uhrazený), cancelled = stornovaný. " +
            "Odvozené stavy vystavených dokladů: sent = čeká na úhradu, partial = částečně uhrazený, overdue = po splatnosti, paid = uhrazený.",
        },
        issueDateFrom: { type: "string", format: "date", description: "Datum vystavení od (YYYY-MM-DD, včetně)." },
        issueDateTo: { type: "string", format: "date", description: "Datum vystavení do (YYYY-MM-DD, včetně)." },
        duzpFrom: { type: "string", format: "date", description: "DUZP od (YYYY-MM-DD, včetně)." },
        duzpTo: { type: "string", format: "date", description: "DUZP do (YYYY-MM-DD, včetně)." },
        search: {
          type: "string",
          description: "Textové hledání v čísle dokladu, názvu odběratele nebo IČO.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Maximální počet vrácených dokladů (výchozí: 25).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_invoice",
    description:
      "Vrátí kompletní detail jedné faktury podle ID nebo čísla faktury (položky včetně jednotky, součty, odběratel, SPAYD QR řetězec, historie úhrad a cesta k PDF; PDF samotné vrací get_invoice_pdf). " +
      "Částky subtotal/vatTotal/total/paid/remaining (a u položek unitPrice/subtotal, u úhrad amount) jsou v měně dokladu (currency). " +
      "Úhrady (a prodejka přímo) nesou channel/paymentChannel a subjectToEet = podléhá EET 2.0 (null = neposouzeno; Manymi tržby neodesílá). " +
      "Pole s příponou Czk jsou tytéž částky přepočtené do Kč uloženým kurzem dokladu (exchangeRate za exchangeRateAmount jednotek měny); u CZK dokladů jsou shodná, u cizí měny bez platného kurzu 0.",
    inputSchema: {
      type: "object",
      properties: {
        invoiceId: { type: "string", description: "UUID faktury." },
        number: { type: "string", description: "Číslo faktury (např. 2026-0017)." },
        docType: {
          type: "string",
          enum: [
            "invoice",
            "proforma",
            "tax_document",
            "credit_note",
            "debit_note",
            "quote",
            "sales_receipt",
          ],
          description: "Volitelný typ dokladu pro jednoznačné vyhledání podle čísla.",
        },
      },
      additionalProperties: false,
    },
  },
  INVOICE_PDF_TOOL,
  {
    name: "create_invoice",
    description:
      "Vytvoří novou fakturu (nebo zálohu/nabídku/prodejku) — výchozí je koncept bez přidělení finálního čísla, vystaví se jen s action=issue. Podporuje CZK i cizí měny s automatickým kurzem ČNB ke dni DUZP, režimy DPH dle ZDPH, ARES podle IČO, SPAYD / SEPA QR. " +
      "Odběratel: contactId z list_contacts (údaje se převezmou z adresáře, zadaná customer* pole je přepíší), jinak customerName / customerIco; doklad se naváže i na kontakt se shodným IČO nebo DIČ (odpovídá-li jich víc, je nutné contactId). Kontakt a údaje odběratele musí popisovat stejný subjekt. " +
      "Měna: currency > výchozí měna odběratele (jinak měna jeho výchozího účtu) > výchozí měna firmy > CZK. " +
      "Jazyk dokladu (PDF): language > výchozí jazyk odběratele > čeština; texty položek se nepřekládají. " +
      `Bankovní účet: bankAccount (účty firmy vypíše list_bank_accounts); bez něj platí pořadí ${BANK_ACCOUNT_PRIORITY_TEXT}. ` +
      "Splatnost a sleva bez zadání převezmou výchozí hodnoty odběratele. Odpověď vrací contactId, currencySource a languageSource (explicit / contact / default), language, bankAccount a bankAccountSelection (explicit / contact / currency / default / none). " +
      "Koncept lze později upravit nástrojem update_invoice_draft. " +
      "Ve výsledku je total v měně dokladu (currency) a totalCzk přepočtený do Kč kurzem dokladu.",
    inputSchema: {
      type: "object",
      required: ["items"],
      properties: {
        action: {
          type: "string",
          enum: ["draft", "issue"],
          description:
            "draft = uložit jako koncept (výchozí), issue = rovnou vystavit. Jiná hodnota je chyba.",
        },
        docType: {
          type: "string",
          enum: ["invoice", "proforma", "quote", "sales_receipt"],
          description: "Typ dokladu (výchozí invoice).",
        },
        paymentMethod: {
          type: "string",
          enum: [...PAYMENT_METHODS],
          description: "Jen prodejka: jak byla zaplacena (výchozí cash).",
        },
        paymentChannel: { type: "string", enum: [...PAYMENT_CHANNELS], description: `Jen prodejka. ${CHANNEL_ARG_DESCRIPTION}` },
        subjectToEet: { type: "boolean", description: `Jen prodejka. ${EET_ARG_DESCRIPTION}` },
        contactId: {
          type: "string",
          description: "ID odběratele z list_contacts. Převezme jeho údaje, výchozí měnu, účet, splatnost a slevu.",
        },
        customerIco: {
          type: "string",
          description: "8místné české IČO odběratele — pokud není zadán název, údaje se načtou živě z ARES.",
        },
        customerName: {
          type: "string",
          description:
            "Název odběratele (povinný kromě prodejky / zjednodušeného daňového dokladu do 10 000 Kč, pokud není zadáno customerIco).",
        },
        customerDic: { type: "string", description: "DIČ / VAT ID odběratele (volitelné)." },
        customerStreet: { type: "string", description: "Ulice a číslo popisné odběratele." },
        customerCity: { type: "string", description: "Obec / město odběratele." },
        customerZip: { type: "string", description: "PSČ odběratele." },
        customerCountry: {
          type: "string",
          description: "Země odběratele (výchozí Česká republika; např. Německo / DE pro EU B2B).",
        },
        customerEmail: {
          type: "string",
          description: "Prázdný text = doklad bez e-mailu. Vynechané = e-mail kontaktu z contactId, jen pokud má stejný název jako odběratel.",
        },
        duzp: {
          type: "string",
          description: "Datum uskutečnění zdanitelného plnění YYYY-MM-DD (výchozí dnes).",
        },
        dueDays: {
          type: "integer",
          minimum: 0,
          maximum: 365,
          description: "Splatnost ve dnech (výchozí dle nastavení firmy).",
        },
        currency: {
          type: "string",
          description:
            "Kód měny: CZK nebo měna kurzovního lístku ČNB (výchozí: výchozí měna odběratele, jinak měna jeho výchozího účtu, jinak výchozí měna firmy, jinak CZK; pro cizí měny se automaticky načte kurz ČNB k DUZP).",
        },
        language: {
          type: "string",
          enum: [...DOCUMENT_LANGUAGES],
          description: "Jazyk dokladu: cs nebo en (výchozí: jazyk odběratele, jinak cs). Uloží se k dokladu.",
        },
        orderNumber: { type: "string", description: "Číslo objednávky." },
        bankAccount: { type: "string", description: BANK_ACCOUNT_ARG_DESCRIPTION },
        priceType: {
          type: "string",
          enum: ["without_vat", "with_vat"],
          description: "Způsob zadání jednotkové ceny (výchozí without_vat).",
        },
        vatMode: {
          type: "string",
          enum: ["standard", "reverse_charge", "non_vat"],
          description: "Základní režim DPH (zpětná kompatibilita; upřednostněte vatRegime).",
        },
        vatRegime: {
          type: "string",
          enum: [
            "domestic",
            "domestic_rc_92a",
            "eu_service_rc",
            "eu_goods_exempt",
            "export_goods_exempt",
            "third_country_service",
            "exempt_without_credit",
            "non_vat",
          ],
          description: "Přesný daňový režim dle ZDPH.",
        },
        pdpCode: {
          type: "string",
          description: "Kód předmětu plnění pro tuzemský PDP § 92a (např. 4 pro stavební práce).",
        },
        discountPercent: { type: "integer", minimum: 0, maximum: 100 },
        roundToWhole: { type: "boolean" },
        noteAfter: { type: "string" },
        items: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            required: ["description"],
            properties: {
              description: { type: "string" },
              quantity: { type: "number", description: "Množství (výchozí 1)." },
              unit: {
                type: "string",
                description:
                  "Měrná jednotka, jak se vytiskne na faktuře (např. ks, hod, den, měs, km). Bez zadání ks — u služeb ji proto uveďte.",
              },
              unitPrice: {
                type: "number",
                minimum: 0,
                description: "Jednotková cena v měně dokladu.",
              },
              unitPriceCzk: {
                type: "number",
                minimum: 0,
                description: "Jednotková cena v Kč (zpětná kompatibilita pro CZK doklady).",
              },
              vatRate: { type: "integer", enum: [0, 12, 21], description: "Sazba DPH (výchozí 21)." },
              vatClassification: {
                type: "string",
                enum: SALES_VAT_CLASSIFICATIONS.map((c) => c.code),
                description: `Členění DPH (jen plátce a identifikovaná osoba). Bez zadání se při vystavení určí podle daňového režimu. Kódy: ${describeVatClassifications("sale")}.`,
              },
            },
          },
        },
      },
      additionalProperties: false,
    },
  },
  UPDATE_INVOICE_DRAFT_TOOL,
  LIST_BANK_ACCOUNTS_TOOL,
  {
    name: "record_payment",
    description:
      "Zapíše plnou nebo částečnou úhradu k vystavené faktuře (podle invoiceId nebo čísla faktury). Částka musí být kladná, nesmí překročit zbývající dlužnou částku a musí být v měně faktury. " +
      "U úhrady se eviduje příznak subjectToEet (podléhá EET 2.0); Manymi tržby do EET neodesílá, při true odpověď vrací i eetNotice, který předejte uživateli. " +
      "Ve výsledku jsou paidAmount/remainingAmount v měně faktury (currency), paidCzk/remainingCzk přepočtené do Kč uloženým kurzem.",
    inputSchema: {
      type: "object",
      properties: {
        invoiceId: { type: "string" },
        number: { type: "string" },
        docType: {
          type: "string",
          enum: [
            "invoice",
            "proforma",
            "tax_document",
            "credit_note",
            "debit_note",
            "quote",
            "sales_receipt",
          ],
          description: "Volitelný typ dokladu při vyhledávání podle čísla.",
        },
        amount: {
          type: "number",
          exclusiveMinimum: 0,
          description: "Uhrazená částka v měně uvedené v currency (např. 12100.50).",
        },
        currency: {
          type: "string",
          description:
            "Měna částky amount (ISO 4217, výchozí CZK). Musí odpovídat měně faktury.",
        },
        amountCzk: {
          type: "number",
          exclusiveMinimum: 0,
          description: "Zkratka pro amount v CZK — pouze pro faktury v CZK.",
        },
        paidAt: {
          type: "string",
          description: "Datum úhrady YYYY-MM-DD (výchozí dnes, nesmí být v budoucnosti).",
        },
        method: {
          type: "string",
          enum: [...PAYMENT_METHODS],
          description: "Způsob úhrady (výchozí bank_transfer).",
        },
        channel: { type: "string", enum: [...PAYMENT_CHANNELS], description: CHANNEL_ARG_DESCRIPTION },
        subjectToEet: { type: "boolean", description: EET_ARG_DESCRIPTION },
        note: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "list_contacts",
    description:
      "Vrátí adresář odběratelů firmy (id pro create_invoice / update_contact, IČO, DIČ, adresa, výchozí splatnost, výchozí měna defaultCurrency, výchozí účet firmy defaultBankAccountId a jazyk dokladů language; null = čeština).",
    inputSchema: {
      type: "object",
      properties: {
        search: { type: "string", description: "Volitelné hledání podle názvu nebo IČO." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "lookup_ares",
    description:
      "Ověří české IČO (modulo 11) a načte aktuální údaje subjektu z veřejného registru ARES MFČR.",
    inputSchema: {
      type: "object",
      required: ["ico"],
      properties: {
        ico: { type: "string", description: "8místné české IČO (např. 27082440)." },
      },
      additionalProperties: false,
    },
  },
  ...CONTACT_TOOLS,
  ...RECEIVED_INVOICE_TOOLS,
];

/** Kdo nástroj volá (pro auditní stopu zápisů). */
export interface McpToolContext {
  /** ID API klíče, kterým se klient ověřil. */
  apiKeyId?: string | null;
}

export async function callMcpTool(
  company: Company,
  name: string,
  args: Record<string, unknown> = {},
  context: McpToolContext = {},
): Promise<{ content: McpContent[]; isError?: boolean }> {
  try {
    const result = await executeMcpTool(company, name, args, context);
    if (result instanceof McpContentResult) return { content: result.content };
    return {
      content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
    };
  } catch (err) {
    // Hláška DrizzleQueryError obsahuje SQL i parametry (včetně obsahu příloh), ven ji nepouštíme.
    const dbErrorText = reportDatabaseError(name, err);
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: dbErrorText ?? (err instanceof Error ? err.message : "Chyba při vykonání MCP nástroje."),
        },
      ],
    };
  }
}

const CREATE_ACTIONS = ["draft", "issue"] as const;

function optionalPaymentMethod(args: Record<string, unknown>, key: string): PaymentMethod | undefined {
  const v = args[key];
  if (v === undefined) return undefined;
  if (typeof v !== "string" || !isOneOf(PAYMENT_METHODS, v)) {
    throw new Error(`Neplatný argument ${key}. Povolené hodnoty: ${PAYMENT_METHODS.join(", ")}.`);
  }
  return v;
}

function optionalPaymentChannel(args: Record<string, unknown>, key: string): PaymentChannel | undefined {
  const v = args[key];
  if (v === undefined) return undefined;
  if (typeof v !== "string" || !isOneOf(PAYMENT_CHANNELS, v)) {
    throw new Error(`Neplatný argument ${key}. Povolené hodnoty: ${PAYMENT_CHANNELS.join(", ")}.`);
  }
  return v;
}

function optionalSubjectToEet(args: Record<string, unknown>): boolean | undefined {
  if (args.subjectToEet === undefined) return undefined;
  if (typeof args.subjectToEet !== "boolean") throw new Error("Argument subjectToEet musí být true nebo false.");
  return args.subjectToEet;
}

/** Uložený způsob úhrady a příznak EET prodejky (u konceptu je příznak bez výslovné volby null). */
async function receiptEetResult(company: Company, id: string) {
  const [r] = await db
    .select({
      paymentMethod: invoices.paymentMethod,
      paymentChannel: invoices.paymentChannel,
      subjectToEet: invoices.subjectToEet,
      status: invoices.status,
    })
    .from(invoices)
    .where(and(eq(invoices.id, id), eq(invoices.companyId, company.id)));
  if (!r) return {};
  const { status, ...eet } = r;
  return { ...eet, ...(status === "issued" && r.subjectToEet ? { eetNotice: EET_NOT_SENT_NOTICE } : {}) };
}
const VAT_MODES = ["standard", "reverse_charge", "non_vat"] as const;
const ALL_DOC_TYPES = [
  "invoice",
  "proforma",
  "tax_document",
  "credit_note",
  "debit_note",
  "quote",
  "sales_receipt",
] as const satisfies readonly SalesDocType[];

function invFx(inv: {
  currency: string;
  exchangeRate?: string | null;
  exchangeRateAmount?: number | null;
  exchangeRateMilli?: number | null;
  exchangeRateSource?: string | null;
}) {
  return {
    currency: inv.currency,
    exchangeRate: inv.exchangeRate,
    exchangeRateAmount: inv.exchangeRateAmount,
    exchangeRateMilli: inv.exchangeRateMilli,
    exchangeRateSource: inv.exchangeRateSource,
  };
}

function isOneOf<T extends string>(allowed: readonly T[], value: string): value is T {
  return (allowed as readonly string[]).includes(value);
}

function optionalInteger(
  args: Record<string, unknown>,
  key: string,
  min: number,
  max: number,
): number | undefined {
  const v = args[key];
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
    throw new Error(`Argument ${key} musí být celé číslo v rozsahu ${min}–${max}.`);
  }
  return v;
}

function optionalIsoDate(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key];
  if (v === undefined) return undefined;
  if (typeof v !== "string" || !isRealIsoDate(v)) {
    throw new Error(`Argument ${key} musí být platné datum ve tvaru YYYY-MM-DD.`);
  }
  return v;
}

async function executeMcpTool(
  company: Company,
  name: string,
  args: Record<string, unknown>,
  context: McpToolContext,
): Promise<unknown> {
  const receivedInvoice = receivedInvoiceTool(name);
  if (receivedInvoice) return receivedInvoice(company, args);
  const contactTool = contactToolHandler(name);
  if (contactTool) return contactTool(company, args);

  const today = todayIso();

  switch (name) {
    case "get_dashboard_summary": {
      const currentYear = today.slice(0, 4);
      const currentMonth = today.slice(0, 7);
      const rows = await db
        .select()
        .from(invoices)
        .where(eq(invoices.companyId, company.id));

      const issuedRevenue = rows.filter(
        (r) => r.status === "issued" && isRevenueDocType(r.docType),
      );
      const issuedVatOutput = rows.filter(
        (r) => r.status === "issued" && isVatOutputDocType(r.docType),
      );
      const issuedReceivables = rows.filter(
        (r) => r.status === "issued" && isReceivableDocType(r.docType),
      );
      const monthRows = issuedRevenue.filter((r) => r.issueDate.startsWith(currentMonth));
      const monthVatRows = issuedVatOutput.filter((r) => r.duzp.startsWith(currentMonth));
      const yearRows = issuedRevenue.filter((r) => r.issueDate.startsWith(`${currentYear}-`));

      let unpaidMinor = 0;
      let unpaidCount = 0;
      let overdueMinor = 0;
      let overdueCount = 0;

      for (const inv of issuedReceivables) {
        const st = deriveInvoiceStatus(inv, today);
        const remCzk = resolveStoredCzkMinor({ ...invFx(inv), minor: st.remainingMinor, storedCzkMinor: null });
        if (st.remainingMinor > 0) {
          unpaidMinor += remCzk;
          unpaidCount += 1;
        }
        if (st.derived === "overdue") {
          overdueMinor += remCzk;
          overdueCount += 1;
        }
      }

      const revenueCzk = (r: (typeof rows)[number]) =>
        r.proformaDeductionMinor > 0
          ? resolveStoredCzkMinor({
              ...invFx(r),
              minor: r.totalMinor + r.proformaDeductionMinor,
              storedCzkMinor: null,
            })
          : resolveStoredCzkMinor({ ...invFx(r), minor: r.totalMinor, storedCzkMinor: r.totalCzkMinor });

      const monthMinor = monthRows.reduce((a, r) => a + revenueCzk(r), 0);
      const monthVatMinor = monthVatRows.reduce(
        (a, r) => a + resolveInvoiceOutputVatCzkMinor(r),
        0,
      );
      const yearMinor = yearRows.reduce((a, r) => a + revenueCzk(r), 0);

      return {
        company: { id: company.id, name: company.name, ico: company.ico, vatPayer: company.vatPayer },
        asOf: today,
        thisMonth: {
          count: monthRows.length,
          totalCzk: monthMinor / 100,
          formatted: formatCzk(monthMinor),
          vatOutputCzk: monthVatMinor / 100,
        },
        unpaid: { count: unpaidCount, totalCzk: unpaidMinor / 100, formatted: formatCzk(unpaidMinor) },
        overdue: { count: overdueCount, totalCzk: overdueMinor / 100, formatted: formatCzk(overdueMinor) },
        thisYear: { count: yearRows.length, totalCzk: yearMinor / 100, formatted: formatCzk(yearMinor) },
      };
    }

    case "list_invoices": {
      let statusFilter: ListStatus = "all";
      if (args.status !== undefined) {
        if (typeof args.status !== "string" || !isOneOf(LIST_STATUSES, args.status)) {
          throw new Error(
            `Neplatný argument status. Povolené hodnoty: ${LIST_STATUSES.join(", ")}.`,
          );
        }
        statusFilter = args.status;
      }
      if (args.search !== undefined && typeof args.search !== "string") {
        throw new Error("Argument search musí být text.");
      }
      const search = typeof args.search === "string" ? args.search.trim().toLowerCase() : "";
      let limit = 25;
      if (args.limit !== undefined) {
        if (
          typeof args.limit !== "number" ||
          !Number.isInteger(args.limit) ||
          args.limit < 1 ||
          args.limit > 100
        ) {
          throw new Error("Argument limit musí být celé číslo v rozsahu 1–100.");
        }
        limit = args.limit;
      }

      const issueDateFrom = optionalIsoDate(args, "issueDateFrom");
      const issueDateTo = optionalIsoDate(args, "issueDateTo");
      const duzpFrom = optionalIsoDate(args, "duzpFrom");
      const duzpTo = optionalIsoDate(args, "duzpTo");
      if (issueDateFrom && issueDateTo && issueDateFrom > issueDateTo) {
        throw new Error("issueDateFrom nesmí být později než issueDateTo.");
      }
      if (duzpFrom && duzpTo && duzpFrom > duzpTo) {
        throw new Error("duzpFrom nesmí být později než duzpTo.");
      }

      // Uložený stav a rozsahy dat filtruje SQL; odvozené stavy (sent/partial/overdue/paid)
      // se dopočítají níže stejnou funkcí jako v aplikaci, SQL je jen zúží na vystavené doklady.
      const storedStatus =
        statusFilter === "all"
          ? undefined
          : DERIVED_ISSUED_STATUSES.has(statusFilter)
            ? "issued"
            : statusFilter;
      const rows = await db
        .select()
        .from(invoices)
        .where(
          and(
            eq(invoices.companyId, company.id),
            ...(storedStatus ? [eq(invoices.status, storedStatus)] : []),
            ...(issueDateFrom ? [gte(invoices.issueDate, issueDateFrom)] : []),
            ...(issueDateTo ? [lte(invoices.issueDate, issueDateTo)] : []),
            ...(duzpFrom ? [gte(invoices.duzp, duzpFrom)] : []),
            ...(duzpTo ? [lte(invoices.duzp, duzpTo)] : []),
          ),
        )
        .orderBy(desc(invoices.issueDate), desc(invoices.createdAt));

      const mapped = rows
        .map((inv) => {
          const customer = JSON.parse(inv.customerSnapshotJson) as { name?: string; ico?: string };
          const derived = deriveInvoiceStatus(inv, today);
          const totalCzkMinor = resolveStoredCzkMinor({
            ...invFx(inv),
            minor: inv.totalMinor,
            storedCzkMinor: inv.totalCzkMinor,
          });
          const paidCzkMinor = resolveStoredCzkMinor({
            ...invFx(inv),
            minor: inv.paidMinor,
            storedCzkMinor: null,
          });
          const remainingCzkMinor = resolveStoredCzkMinor({
            ...invFx(inv),
            minor: derived.remainingMinor,
            storedCzkMinor: null,
          });
          return {
            id: inv.id,
            docType: inv.docType,
            number: inv.number,
            customerName: customer.name ?? "",
            customerIco: customer.ico ?? "",
            issueDate: inv.issueDate,
            duzp: inv.duzp,
            dueDate: inv.dueDate,
            subtotal: inv.subtotalMinor / 100,
            vatTotal: inv.vatTotalMinor / 100,
            total: inv.totalMinor / 100,
            paid: inv.paidMinor / 100,
            remaining: derived.remainingMinor / 100,
            totalCzk: totalCzkMinor / 100,
            paidCzk: paidCzkMinor / 100,
            remainingCzk: remainingCzkMinor / 100,
            currency: inv.currency,
            vatRegime: inv.vatRegime,
            status: derived.derived,
            statusLabel: derived.label,
            dueSubtext: derived.dueSubtext,
            pdfPath: `/api/invoices/${inv.id}/pdf`,
          };
        })
        .filter((r) => {
          if (DERIVED_ISSUED_STATUSES.has(statusFilter) && r.status !== statusFilter) return false;
          if (!search) return true;
          return (
            r.number.toLowerCase().includes(search) ||
            r.customerName.toLowerCase().includes(search) ||
            r.customerIco.includes(search)
          );
        })
        .slice(0, limit);

      return { count: mapped.length, invoices: mapped };
    }

    case "get_invoice": {
      const invoiceId = typeof args.invoiceId === "string" ? args.invoiceId : "";
      const number = typeof args.number === "string" ? args.number.trim() : "";
      let docTypeFilter: SalesDocType | undefined;
      if (args.docType !== undefined) {
        if (typeof args.docType !== "string" || !isOneOf(ALL_DOC_TYPES, args.docType)) {
          throw new Error(`Neplatný docType. Povolené: ${ALL_DOC_TYPES.join(", ")}.`);
        }
        docTypeFilter = args.docType;
      }
      if (!invoiceId && !number) {
        throw new Error("Zadejte buď invoiceId, nebo number.");
      }

      const matches = await db
        .select()
        .from(invoices)
        .where(
          and(
            eq(invoices.companyId, company.id),
            invoiceId ? eq(invoices.id, invoiceId) : eq(invoices.number, number),
            ...(docTypeFilter ? [eq(invoices.docType, docTypeFilter)] : []),
          ),
        );
      if (matches.length === 0) throw new Error("Faktura nebyla nalezena.");
      if (matches.length > 1) {
        throw new Error(
          `Číslo ${number} odpovídá více dokladům (${matches.map((m) => m.docType).join(", ")}). Zadejte prosím invoiceId nebo docType.`,
        );
      }
      const inv = matches[0]!;

      const [items, allocs] = await Promise.all([
        db
          .select()
          .from(invoiceItems)
          .where(eq(invoiceItems.invoiceId, inv.id))
          .orderBy(asc(invoiceItems.position)),
        db
          .select({
            paymentId: payments.id,
            amountMinor: paymentAllocations.amountMinor,
            paidAt: payments.paidAt,
            method: payments.method,
            channel: payments.channel,
            subjectToEet: payments.subjectToEet,
            note: payments.note,
          })
          .from(paymentAllocations)
          .innerJoin(payments, and(eq(paymentAllocations.paymentId, payments.id), eq(payments.companyId, company.id)))
          .where(eq(paymentAllocations.invoiceId, inv.id)),
      ]);

      const derived = deriveInvoiceStatus(inv, today);
      const fx = invFx(inv);
      const subtotalCzkMinor = resolveStoredCzkMinor({
        ...fx,
        minor: inv.subtotalMinor,
        storedCzkMinor: inv.subtotalCzkMinor,
      });
      const vatTotalCzkMinor = resolveInvoiceOutputVatCzkMinor(inv);
      const totalCzkMinor = resolveStoredCzkMinor({
        ...fx,
        minor: inv.totalMinor,
        storedCzkMinor: inv.totalCzkMinor,
      });
      const paidCzkMinor = resolveStoredCzkMinor({
        ...fx,
        minor: inv.paidMinor,
        storedCzkMinor: null,
      });
      const remainingCzkMinor = resolveStoredCzkMinor({
        ...fx,
        minor: derived.remainingMinor,
        storedCzkMinor: null,
      });
      return {
        id: inv.id,
        docType: inv.docType,
        number: inv.number,
        language: asDocumentLanguage(inv.printLanguage) ?? "cs",
        status: derived.derived,
        statusLabel: derived.label,
        issueDate: inv.issueDate,
        duzp: inv.duzp,
        dueDate: inv.dueDate,
        variableSymbol: inv.variableSymbol,
        spaydString: inv.spaydString,
        vatRegime: inv.vatRegime,
        // Prodejka je uhrazená vystavením a nemá řádek v payments, příznak EET proto nese doklad.
        ...(inv.docType === "sales_receipt"
          ? { paymentMethod: inv.paymentMethod, paymentChannel: inv.paymentChannel, subjectToEet: inv.subjectToEet }
          : {}),
        exchangeRate: inv.exchangeRate
          ? Number(String(inv.exchangeRate).replace(",", "."))
          : inv.exchangeRateMilli / 1000,
        exchangeRateAmount: inv.exchangeRateAmount ?? 1,
        exchangeRateDate: inv.exchangeRateDate,
        subtotal: inv.subtotalMinor / 100,
        vatTotal: inv.vatTotalMinor / 100,
        total: inv.totalMinor / 100,
        paid: inv.paidMinor / 100,
        remaining: derived.remainingMinor / 100,
        subtotalCzk: subtotalCzkMinor / 100,
        vatTotalCzk: vatTotalCzkMinor / 100,
        totalCzk: totalCzkMinor / 100,
        paidCzk: paidCzkMinor / 100,
        remainingCzk: remainingCzkMinor / 100,
        currency: inv.currency,
        customer: JSON.parse(inv.customerSnapshotJson),
        bank: JSON.parse(inv.bankSnapshotJson),
        bankAccountSource: inv.bankAccountSource,
        contactId: inv.contactId,
        updatedAt: inv.updatedAt,
        items: items.map((it, index) => ({
          id: it.id,
          index,
          description: it.description,
          quantity: it.quantityMilli / 1000,
          unit: it.unit,
          unitPrice: it.unitPriceMinor / 100,
          unitPriceCzk:
            resolveStoredCzkMinor({ ...fx, minor: it.unitPriceMinor, storedCzkMinor: null }) / 100,
          vatRate: it.vatRate,
          taxCategory: it.taxCategory,
          vatClassification: it.vatClassification,
          subtotal: it.subtotalMinor / 100,
          subtotalCzk:
            resolveStoredCzkMinor({ ...fx, minor: it.subtotalMinor, storedCzkMinor: null }) / 100,
        })),
        payments: allocs.map((a) => ({
          paymentId: a.paymentId,
          amount: a.amountMinor / 100,
          amountCzk:
            resolveStoredCzkMinor({ ...fx, minor: a.amountMinor, storedCzkMinor: null }) / 100,
          paidAt: a.paidAt,
          method: a.method,
          channel: a.channel,
          subjectToEet: a.subjectToEet,
          note: a.note,
        })),
        pdfPath: `/api/invoices/${inv.id}/pdf`,
      };
    }

    case "get_invoice_pdf":
      return getInvoicePdf(company, args);

    case "list_bank_accounts":
      return listBankAccounts(company, args);

    case "update_invoice_draft":
      return updateInvoiceDraft(company, args, context);

    case "create_invoice": {
      // E01: bez action vzniká koncept; neznámá action je chyba (nikdy tiché vystavení).
      let action: (typeof CREATE_ACTIONS)[number] = "draft";
      if (args.action !== undefined) {
        if (typeof args.action !== "string" || !isOneOf(CREATE_ACTIONS, args.action)) {
          throw new Error(
            `Neplatný argument action. Povolené hodnoty: ${CREATE_ACTIONS.join(", ")} (výchozí draft).`,
          );
        }
        action = args.action;
      }

      const allowedDocTypes = ["invoice", "proforma", "quote", "sales_receipt"] as const;
      let docType: SalesDocType = "invoice";
      if (args.docType !== undefined) {
        if (typeof args.docType !== "string" || !isOneOf(allowedDocTypes, args.docType)) {
          throw new Error(`Neplatný docType. Povolené: ${allowedDocTypes.join(", ")}.`);
        }
        docType = args.docType;
      }

      if (docType !== "sales_receipt") {
        for (const key of ["paymentMethod", "paymentChannel", "subjectToEet"]) {
          if (args[key] !== undefined) {
            throw new Error(`Argument ${key} je jen pro prodejku (docType sales_receipt); u ostatních dokladů patří k úhradě (record_payment).`);
          }
        }
      }
      const receiptMethod = optionalPaymentMethod(args, "paymentMethod");
      const receiptChannel = optionalPaymentChannel(args, "paymentChannel");
      const receiptEet = optionalSubjectToEet(args);

      const rawItems = Array.isArray(args.items) ? args.items : [];
      if (rawItems.length === 0) {
        throw new Error("Zadejte alespoň jednu položku v poli items.");
      }

      const dueDaysArg = optionalInteger(args, "dueDays", 0, 365);
      const bankAccountArg = optionalBankAccountArg(args);
      if (args.contactId !== undefined && (typeof args.contactId !== "string" || !args.contactId.trim())) {
        throw new Error("Argument contactId musí být neprázdný text (id z list_contacts).");
      }
      const contactIdArg = typeof args.contactId === "string" ? args.contactId.trim() : undefined;
      if (args.currency !== undefined && (typeof args.currency !== "string" || !normalizeCurrencyCode(args.currency))) {
        throw new Error(unsupportedCurrencyMessage(typeof args.currency === "string" ? args.currency : ""));
      }
      const languageArg = args.language === undefined ? undefined : parseLanguageArg(args.language);
      const discountArg = optionalInteger(args, "discountPercent", 0, 100);
      if (
        args.vatMode !== undefined &&
        (typeof args.vatMode !== "string" || !isOneOf(VAT_MODES, args.vatMode))
      ) {
        throw new Error(`Neplatný argument vatMode. Povolené hodnoty: ${VAT_MODES.join(", ")}.`);
      }
      let vatRegime: VatRegime | undefined;
      if (args.vatRegime !== undefined) {
        if (typeof args.vatRegime !== "string" || !isOneOf(VAT_REGIMES, args.vatRegime)) {
          throw new Error(`Neplatný argument vatRegime. Povolené: ${VAT_REGIMES.join(", ")}.`);
        }
        vatRegime = args.vatRegime;
      }
      if (args.roundToWhole !== undefined && typeof args.roundToWhole !== "boolean") {
        throw new Error("Argument roundToWhole musí být true nebo false.");
      }

      // Odběratel z adresáře: výslovné contactId, jinak shoda IČO / DIČ (jeho výchozí měna, účet, splatnost a sleva).
      // Samotné IČO se nejdřív doplní z ARES, aby kontakt určila celá totožnost (i DIČ).
      const argText = (key: string) =>
        typeof args[key] === "string" && (args[key] as string).trim() ? (args[key] as string).trim() : "";
      const customerIco = argText("customerIco");
      const customerDicArg = argText("customerDic");
      const ares =
        !contactIdArg && customerIco && !argText("customerName") ? await lookupAresByIco(customerIco) : null;
      const { contact, match: contactMatch } = await resolveInvoiceContact(company, {
        contactId: contactIdArg,
        name: argText("customerName"),
        ico: ares?.ico ?? customerIco,
        dic: customerDicArg || ares?.dic,
      });
      // Stejné pravidlo jako nová faktura v aplikaci: výslovná > odběratele > výchozí měna firmy > CZK.
      const { currency, source: resolvedCurrencySource } = resolveDocumentCurrency({
        explicit: typeof args.currency === "string" ? args.currency : null,
        contactDefault: contact?.defaultCurrency,
        contactAccountCurrency: contact?.defaultBankAccountId
          ? contactAccountCurrency(await loadCompanyBankAccounts(company.id), contact.defaultBankAccountId)
          : null,
        companyDefault: company.defaultCurrency,
      });
      const currencySource = resolvedCurrencySource === "explicit" || resolvedCurrencySource === "contact"
        ? resolvedCurrencySource
        : "default";
      const { language, source: languageSource } = resolveDocumentLanguage({
        explicit: languageArg,
        contactDefault: contact?.defaultLanguage,
      });
      const priceType: PriceType = args.priceType === "with_vat" ? "with_vat" : "without_vat";

      const normalizedItems = rawItems.map((raw, idx) => {
        const it = (raw ?? {}) as Record<string, unknown>;
        const label = `items[${idx}]`;
        const description = typeof it.description === "string" ? it.description.trim() : "";
        if (!description) throw new Error(`${label}: vyplňte description.`);
        const rawPrice = it.unitPrice !== undefined ? it.unitPrice : it.unitPriceCzk;
        if (typeof rawPrice !== "number" || !Number.isFinite(rawPrice) || rawPrice < 0) {
          throw new Error(`${label}: unitPrice (nebo unitPriceCzk) musí být nezáporné číslo.`);
        }
        if (it.unitPrice === undefined && it.unitPriceCzk !== undefined && currency !== "CZK") {
          throw new Error(`${label}: pro cizí měnu ${currency} použijte unitPrice místo unitPriceCzk.`);
        }
        if (
          it.quantity !== undefined &&
          (typeof it.quantity !== "number" || !Number.isFinite(it.quantity) || it.quantity <= 0)
        ) {
          throw new Error(`${label}: quantity musí být kladné číslo.`);
        }
        if (it.vatRate !== undefined && it.vatRate !== 0 && it.vatRate !== 12 && it.vatRate !== 21) {
          throw new Error(`${label}: vatRate musí být 0, 12 nebo 21.`);
        }
        const vatClassification = parseSalesVatClassification(company, it.vatClassification, label);
        const quantityMilli = Math.round(((it.quantity as number | undefined) ?? 1) * 1000);
        if (quantityMilli <= 0) throw new Error(`${label}: quantity je příliš malé.`);
        return {
          description,
          quantityMilli,
          unit: typeof it.unit === "string" && it.unit.trim() ? it.unit.trim() : language === "en" ? "pcs" : "ks",
          unitPriceMinor: Math.round(rawPrice * 100),
          priceType,
          vatRate: (it.vatRate as number | undefined) ?? company.defaultVatRate,
          vatClassification,
        };
      });

      const customerCountryArg =
        typeof args.customerCountry === "string" && args.customerCountry.trim()
          ? args.customerCountry.trim()
          : "Česká republika";
      const contactEmailSkipped =
        contactMatch === "explicit" &&
        Boolean(contact?.email) &&
        args.customerEmail === undefined &&
        !sameName(argText("customerName") || contact?.name, contact?.name);
      let customer =
        contactMatch === "explicit" && contact
          ? {
              // Údaje z adresáře; výslovně zadaná customer* pole mají přednost.
              name: argText("customerName") || contact.name,
              ico: customerIco || contact.ico,
              dic: customerDicArg || contact.dic,
              vatPayer: customerDicArg ? true : contact.vatPayer,
              street: argText("customerStreet") || contact.street,
              city: argText("customerCity") || contact.city,
              zip: argText("customerZip") || contact.zip,
              country: argText("customerCountry") || contact.country || "Česká republika",
              // E-mail z adresáře patří jen odběrateli stejného názvu; výslovně prázdný zůstane prázdný.
              email: args.customerEmail !== undefined ? argText("customerEmail") : contactEmailSkipped ? "" : contact.email,
            }
          : {
              name: argText("customerName"),
              ico: customerIco,
              dic: customerDicArg,
              vatPayer: Boolean(customerDicArg),
              street: argText("customerStreet"),
              city: argText("customerCity"),
              zip: argText("customerZip"),
              country: customerCountryArg,
              email: argText("customerEmail"),
            };

      if (ares) {
        customer = {
          name: ares.name,
          ico: ares.ico,
          dic: customerDicArg || ares.dic,
          vatPayer: ares.vatPayer,
          street: ares.street,
          city: ares.city,
          zip: ares.zip,
          country: ares.country,
          email: customer.email,
        };
      }
      if (!customer.name && docType !== "sales_receipt") {
        throw new Error("Zadejte customerName nebo platné customerIco (pro načtení z ARES).");
      }

      // Výslovný účet (id / číslo / IBAN) > výchozí účet odběratele > účet v měně dokladu > výchozí účet firmy.
      const { account: bank, selection: bankAccountSelection, warnings: bankWarnings } = await resolveDocumentBankAccount(
        company,
        bankAccountArg,
        { currency, contactDefaultBankAccountId: contact?.defaultBankAccountId },
      );

      const issueDate = today;
      let duzp = issueDate;
      if (args.duzp !== undefined) {
        if (typeof args.duzp !== "string" || !isRealIsoDate(args.duzp)) {
          throw new Error("Argument duzp musí být platné datum YYYY-MM-DD.");
        }
        duzp = args.duzp;
      }
      const dueDays = dueDaysArg ?? contact?.defaultDueDays ?? company.defaultDueDays;
      const dueDate = addDaysIso(issueDate, dueDays);

      const result = await createOrIssueDocument({
        company,
        actorLabel: "mcp",
        action,
        docType,
        issueDate,
        duzp,
        dueDate,
        paymentMethod: receiptMethod ?? (docType === "sales_receipt" ? "cash" : "bank_transfer"),
        paymentChannel: receiptChannel,
        subjectToEet: receiptEet,
        constantSymbol: "0308",
        orderNumber: typeof args.orderNumber === "string" ? args.orderNumber.trim() : "",
        discountPercent: discountArg ?? contact?.defaultDiscountPercent ?? 0,
        currency,
        printLanguage: language,
        priceType,
        vatMode: (args.vatMode as VatMode | undefined) ?? undefined,
        vatRegime,
        pdpCode: typeof args.pdpCode === "string" ? args.pdpCode.trim() : undefined,
        roundToWhole:
          typeof args.roundToWhole === "boolean" ? args.roundToWhole : company.defaultRounding,
        showQr: Boolean(bank?.iban || bank?.accountNumber),
        noteBefore: company.defaultNoteBefore,
        noteAfter:
          typeof args.noteAfter === "string"
            ? args.noteAfter
            : company.defaultNoteAfter || DEFAULT_NOTE_AFTER.cs,
        customer,
        contactId: contact?.id ?? null,
        bankAccountId: bank?.id ?? null,
        bankAccountSource: bankAccountSelection === "none" ? null : bankAccountSelection,
        items: normalizedItems,
      });

      return {
        id: result.id,
        docType,
        number: result.number,
        status: result.status,
        currency: result.currency,
        vatRegime: result.vatRegime,
        exchangeRate: result.exchangeRate,
        exchangeRateAmount: result.exchangeRateAmount,
        exchangeRateDate: result.exchangeRateDate,
        customerName: customer.name,
        contactId: contact?.id ?? null,
        currencySource,
        language,
        languageSource,
        issueDate,
        duzp,
        dueDate,
        total: result.totalMinor / 100,
        totalCzk: result.totalCzkMinor / 100,
        ...(docType === "sales_receipt" ? await receiptEetResult(company, result.id) : {}),
        formattedTotal: formatCzk(result.totalMinor, { currency: result.currency }),
        bankAccount: bank ? bankAccountSummary(bank) : null,
        bankAccountSelection,
        spaydString: result.spaydString,
        warnings: [
          ...bankWarnings,
          ...(contactEmailSkipped
            ? [`Kontakt se jmenuje „${contact!.name}“, ne „${customer.name}“, proto se jeho e-mail nepřevzal. Zadejte customerEmail, pokud na doklad patří.`]
            : []),
          ...result.warnings,
        ],
        pdfPath: `/api/invoices/${result.id}/pdf`,
      };
    }

    case "record_payment": {
      const invoiceId = typeof args.invoiceId === "string" ? args.invoiceId : "";
      const number = typeof args.number === "string" ? args.number.trim() : "";
      let docTypeFilter: SalesDocType | undefined;
      if (args.docType !== undefined) {
        if (typeof args.docType !== "string" || !isOneOf(ALL_DOC_TYPES, args.docType)) {
          throw new Error(`Neplatný docType. Povolené: ${ALL_DOC_TYPES.join(", ")}.`);
        }
        docTypeFilter = args.docType;
      }
      if (!invoiceId && !number) {
        throw new Error("Zadejte invoiceId nebo number.");
      }

      // Částka: buď amount (+ currency, výchozí CZK), nebo amountCzk (= amount v CZK).
      if (args.amount !== undefined && args.amountCzk !== undefined) {
        throw new Error("Zadejte buď amount (s currency), nebo amountCzk — ne obojí.");
      }
      const rawAmount = args.amount !== undefined ? args.amount : args.amountCzk;
      if (typeof rawAmount !== "number" || !Number.isFinite(rawAmount) || rawAmount <= 0) {
        throw new Error("Částka úhrady (amount nebo amountCzk) musí být kladné číslo.");
      }
      const amountMinor = Math.round(rawAmount * 100);
      if (amountMinor <= 0 || Math.abs(rawAmount * 100 - amountMinor) > 1e-6) {
        throw new Error("Částka úhrady musí být kladná a mít nejvýše 2 desetinná místa.");
      }
      if (args.currency !== undefined && args.amountCzk !== undefined) {
        throw new Error("Argument currency patří k amount; amountCzk je vždy v CZK.");
      }
      if (args.currency !== undefined && typeof args.currency !== "string") {
        throw new Error("Argument currency musí být kód měny (např. CZK, EUR).");
      }
      const inputCurrency =
        typeof args.currency === "string" ? args.currency.trim().toUpperCase() : "CZK";

      let paidAt = today;
      if (args.paidAt !== undefined) {
        if (typeof args.paidAt !== "string" || !isRealIsoDate(args.paidAt)) {
          throw new Error("Argument paidAt musí být platné datum ve tvaru YYYY-MM-DD.");
        }
        if (args.paidAt > today) {
          throw new Error(`Datum úhrady nesmí být v budoucnosti (dnes je ${today}).`);
        }
        paidAt = args.paidAt;
      }

      const method = optionalPaymentMethod(args, "method") ?? "bank_transfer";
      const channel = optionalPaymentChannel(args, "channel");
      const subjectToEet = optionalSubjectToEet(args);
      if (args.note !== undefined && typeof args.note !== "string") {
        throw new Error("Argument note musí být text.");
      }

      const now = new Date().toISOString();

      // Zámek faktury (FOR UPDATE) brání souběžnému přeplacení; vše v jedné transakci.
      const outcome = await db.transaction(async (tx) => {
        const matches = await tx
          .select()
          .from(invoices)
          .where(
            and(
              eq(invoices.companyId, company.id),
              invoiceId ? eq(invoices.id, invoiceId) : eq(invoices.number, number),
              ...(docTypeFilter ? [eq(invoices.docType, docTypeFilter)] : []),
            ),
          )
          .for("update");
        if (matches.length === 0) throw new Error("Faktura nebyla nalezena.");
        if (matches.length > 1) {
          throw new Error(
            `Číslo ${number} odpovídá více dokladům (${matches.map((m) => m.docType).join(", ")}). Zadejte prosím invoiceId nebo docType.`,
          );
        }
        const inv = matches[0]!;
        // Stejná pravidla způsobilosti jako webové API (storno, nabídka, daňový doklad, zůstatek).
        const eligibility = invoicePaymentEligibility(inv);
        if (!eligibility.ok) throw new Error(eligibility.error);
        if (inputCurrency !== inv.currency) {
          throw new Error(
            `Faktura ${inv.number} je v měně ${inv.currency}, částka byla zadána v ${inputCurrency}. Zadejte amount a currency: "${inv.currency}".`,
          );
        }

        // Zůstatek ze sdílené kontroly (správně i pro dobropisy se zápornými částkami).
        const remainingMinor = eligibility.ok ? eligibility.remainingMinor : 0;
        if (remainingMinor <= 0) {
          throw new Error(`Faktura ${inv.number} je již plně uhrazena.`);
        }
        if (amountMinor > remainingMinor) {
          throw new Error(
            `Částka ${formatCzk(amountMinor, { currency: inv.currency })} převyšuje zbývající dlužnou částku ${formatCzk(remainingMinor, { currency: inv.currency })}.`,
          );
        }

        if (method === "cash") {
          let counterpartyName = "";
          let counterpartyIco = "";
          try {
            const parsedCust = JSON.parse(inv.customerSnapshotJson) as { name?: string; ico?: string };
            counterpartyName = parsedCust.name ?? "";
            counterpartyIco = parsedCust.ico ?? "";
          } catch {
            counterpartyName = "";
          }
          const cashCheck = await checkDailyCashLimit(tx, {
            companyId: company.id,
            date: paidAt,
            amountMinor,
            currency: inv.currency,
            direction: inv.totalMinor < 0 ? "out" : "in",
            counterpartyName,
            counterpartyIco,
          });
          if (!cashCheck.ok) {
            throw new Error(cashCheck.error);
          }
        }

        // Stejná transakční cesta jako webové API: zachová i importovanou (neevidovanou) část úhrady.
        const recorded = await recordInvoicePayment(tx, {
          companyId: company.id,
          invoice: inv,
          allocMinor: amountMinor,
          currency: inv.currency,
          paidAt,
          method,
          channel,
          subjectToEet,
          variableSymbol: inv.variableSymbol,
          note: typeof args.note === "string" ? args.note : "Zapsáno přes MCP",
          now,
        });

        return { inv, recorded, paymentId: recorded.paymentId, paidMinor: recorded.paidMinor, latestPaidAt: recorded.paidAt ?? paidAt };
      });

      const { inv, recorded, paymentId, paidMinor, latestPaidAt } = outcome;
      const derived = deriveInvoiceStatus(
        { ...inv, paidMinor, paidAt: latestPaidAt },
        today,
      );
      const fx = invFx(inv);
      const paidCzkMinor = resolveStoredCzkMinor({ ...fx, minor: paidMinor, storedCzkMinor: null });
      const remainingCzkMinor = resolveStoredCzkMinor({
        ...fx,
        minor: derived.remainingMinor,
        storedCzkMinor: null,
      });

      return {
        ok: true,
        paymentId,
        invoiceNumber: inv.number,
        method,
        channel: recorded.channel,
        subjectToEet: recorded.subjectToEet,
        ...(recorded.subjectToEet ? { eetNotice: EET_NOT_SENT_NOTICE } : {}),
        currency: inv.currency,
        paidAmount: paidMinor / 100,
        remainingAmount: derived.remainingMinor / 100,
        paidCzk: paidCzkMinor / 100,
        remainingCzk: remainingCzkMinor / 100,
        status: derived.derived,
        statusLabel: derived.label,
      };
    }

    case "list_contacts": {
      const search = typeof args.search === "string" ? args.search.trim().toLowerCase() : "";
      const list = await db
        .select()
        .from(contacts)
        .where(eq(contacts.companyId, company.id))
        .orderBy(asc(contacts.name));

      const filtered = list
        .filter((c) => {
          if (!search) return true;
          return c.name.toLowerCase().includes(search) || c.ico.includes(search);
        })
        .map((c) => ({
          id: c.id,
          name: c.name,
          ico: c.ico,
          dic: c.dic,
          vatPayer: c.vatPayer,
          street: c.street,
          city: c.city,
          zip: c.zip,
          country: c.country,
          email: c.email,
          defaultDueDays: c.defaultDueDays,
          language: asDocumentLanguage(c.defaultLanguage),
          defaultCurrency: c.defaultCurrency,
          defaultBankAccountId: c.defaultBankAccountId,
        }));

      return { count: filtered.length, contacts: filtered };
    }

    case "lookup_ares": {
      const ico = typeof args.ico === "string" ? args.ico : "";
      return await lookupAresByIco(ico);
    }

    default:
      throw new Error(`Neznámý MCP nástroj: ${name}`);
  }
}

export interface McpRequestOptions {
  /** Nástroje, které smí volající použít (OAuth scopes). Bez omezení = API klíč s plným přístupem. */
  allowedTools?: ReadonlySet<string>;
  /** Kontext volajícího (ID API klíče) pro auditní stopu. */
  context?: McpToolContext;
}

export async function handleMcpJsonRpc(
  company: Company,
  body: Record<string, unknown>,
  options: McpRequestOptions = {},
): Promise<Record<string, unknown> | null> {
  const isAllowed = (name: string) => !options.allowedTools || options.allowedTools.has(name);
  const id = body.id ?? null;
  const method = typeof body.method === "string" ? body.method : "";
  const params = (body.params ?? {}) as Record<string, unknown>;

  if (method === "notifications/initialized") {
    return null;
  }

  if (method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }

  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: {
          name: "manymi-mcp",
          version: "1.0.0",
        },
      },
    };
  }

  if (method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id,
      result: { tools: MCP_TOOLS.filter((tool) => isAllowed(tool.name)) },
    };
  }

  if (method === "tools/call") {
    const toolName = typeof params.name === "string" ? params.name : "";
    const toolArgs = (params.arguments ?? {}) as Record<string, unknown>;
    if (!isAllowed(toolName)) {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: `Nástroj ${toolName} vyžaduje oprávnění k zápisu (manymi:write). Připojte asistenta znovu a povolte zápis.`,
            },
          ],
        },
      };
    }
    const result = await callMcpTool(company, toolName, toolArgs, options.context);
    return { jsonrpc: "2.0", id, result };
  }

  return {
    jsonrpc: "2.0",
    id,
    error: {
      code: -32601,
      message: `Method not found: ${method}`,
    },
  };
}
