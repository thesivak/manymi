import {
  czechAccountToIban,
  DEFAULT_NUMBER_PATTERN,
  extractVariableSymbol,
  isRealIsoDate,
  todayIso,
  type NumberPattern,
} from "@/lib/domain/czech";
import { advanceRecurringDate } from "@/lib/domain/recurring";
import {
  mapPaymentMethod,
  normalizeCurrency,
  normalizeDateIso,
  toMilli,
  toMinor,
  type ImportAdvanceDeduction,
  type ImportBankAccount,
  type ImportBankTransaction,
  type ImportCashRegister,
  type ImportCashVoucher,
  type ImportCatalogItem,
  type ImportCompany,
  type ImportContact,
  type ImportInvoice,
  type ImportLineItem,
  type ImportPartySnapshot,
  type ImportPayment,
  type ImportPurchase,
  type ImportRecurringInvoice,
  type ImportSequence,
  type ManymiImportBundle,
} from "./bundle";

const IDOKLAD_TOKEN_URL = "https://identity.idoklad.cz/server/connect/token";
const IDOKLAD_API_BASE = "https://api.idoklad.cz/v3";

export interface IdokladApiCredentials {
  clientId: string;
  clientSecret: string;
}

export interface IdokladApiFetchOptions {
  includePurchases?: boolean;
  includeBankStatements?: boolean;
  includeCash?: boolean;
}

// Generic record helper for untyped API payloads
type Rec = Record<string, unknown>;

function str(v: unknown, fallback = ""): string {
  return v == null ? fallback : String(v).trim();
}

function num(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function bool(v: unknown, fallback = false): boolean {
  if (typeof v === "boolean") return v;
  return fallback;
}

function asRec(v: unknown): Rec {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : {};
}

function asArr(v: unknown): Rec[] {
  return Array.isArray(v) ? (v as Rec[]) : [];
}

type IdokladMaskToken =
  | { kind: "literal"; text: string; unknownToken?: boolean }
  | { kind: "year"; digits: 2 | 4 }
  | { kind: "month" }
  | { kind: "counter"; length: number };

function classifyIdokladMaskToken(body: string): IdokladMaskToken | null {
  if (/^R{4}$/i.test(body)) return { kind: "year", digits: 4 };
  if (/^R{2}$/i.test(body)) return { kind: "year", digits: 2 };
  if (/^M{2}$/i.test(body)) return { kind: "month" };
  if (/^C+$|^N+$/i.test(body)) return { kind: "counter", length: body.length };
  return null;
}

/**
 * Tokenizes an iDoklad mask. Braces are token delimiters ("{RRRR}{CCCC}"), never literal text;
 * text outside braces (e.g. "PR", "Z9", "-", "/") is literal. Unknown braced content is kept as
 * a literal without its braces (and flagged).
 */
function tokenizeBracedIdokladMask(fmt: string): IdokladMaskToken[] {
  const tokens: IdokladMaskToken[] = [];
  const literal = (text: string) => text.replace(/[{}]/g, "");
  const re = /\{([^{}]*)\}?/g;
  let last = 0;
  for (const m of fmt.matchAll(re)) {
    const idx = m.index ?? 0;
    if (idx > last) tokens.push({ kind: "literal", text: literal(fmt.slice(last, idx)) });
    const body = m[1].trim();
    tokens.push(
      classifyIdokladMaskToken(body) ?? { kind: "literal", text: literal(body), unknownToken: true },
    );
    last = idx + m[0].length;
  }
  if (last < fmt.length) tokens.push({ kind: "literal", text: literal(fmt.slice(last)) });
  return tokens;
}

/**
 * Finds the counter of a legacy mask. Candidates are the C/N runs after the last year (R) run.
 * A run is "standalone" when it is delimited by non-letters, the mask boundaries, or directly
 * follows the year (optionally via an "MM" month), so letters inside words such as "CN" or "FN"
 * are not mistaken for the counter ("RRRR-CCC-CN" → counter "CCC", suffix "-CN"). The longest
 * standalone run wins; without one, the longest run after the year is used.
 */
function findLegacyCounter(fmt: string): { index: number; length: number } | null {
  const yearRuns = [...fmt.matchAll(/R{2,}/gi)];
  const lastYear = yearRuns[yearRuns.length - 1];
  const yearEnd = lastYear?.index != null ? lastYear.index + lastYear[0].length : 0;

  const candidatesFrom = (from: number) =>
    [...fmt.slice(from).matchAll(/C+|N+/gi)].map((m) => ({
      index: from + (m.index ?? 0),
      length: m[0].length,
    }));
  let candidates = candidatesFrom(yearEnd);
  if (!candidates.length && yearEnd > 0) candidates = candidatesFrom(0);
  if (!candidates.length) return null;

  const isLetter = (ch: string | undefined) => ch != null && /\p{L}/u.test(ch);
  const standalone = candidates.filter(({ index, length }) => {
    const leftOk =
      !isLetter(fmt[index - 1]) ||
      (yearEnd > 0 && /^[^\p{L}]*(?:M{2}[^\p{L}]*)?$/iu.test(fmt.slice(yearEnd, index)));
    return leftOk && !isLetter(fmt[index + length]);
  });
  const pool = standalone.length ? standalone : candidates;
  return pool.reduce((best, c) => (c.length > best.length ? c : best));
}

/**
 * Legacy brace-free masks ("RRRRCCCC", "Z9RRRRCCCC", "FV-RRRR-CCCC", "RRRR-FV-CCCC"): the year is
 * the last R run before the counter (its final four or two letters, so prefixes such as "PR" or
 * "MR" stay literal). Everything between them is literal, except an exact "MM" run, which is the
 * month. Text after the counter is kept as a suffix literal (and flagged by the caller).
 */
function tokenizeLegacyIdokladMask(fmt: string): IdokladMaskToken[] {
  const counter = findLegacyCounter(fmt);
  const head = counter ? fmt.slice(0, counter.index) : fmt;
  const suffix = counter ? fmt.slice(counter.index + counter.length) : "";
  const counterTokens: IdokladMaskToken[] = counter
    ? [{ kind: "counter", length: counter.length }, ...(suffix ? [{ kind: "literal" as const, text: suffix }] : [])]
    : [];

  const runs = [...head.matchAll(/R{2,}/gi)];
  const run = runs[runs.length - 1];
  if (!run || run.index == null) {
    // "CCCC/RRRR": rok až za pořadovým číslem.
    const trailing = counter ? /^([^\p{L}]*)(R{4}|R{2})(?!R)(.*)$/iu.exec(suffix) : null;
    if (counter && trailing) {
      return [
        { kind: "literal", text: head },
        { kind: "counter", length: counter.length },
        { kind: "literal", text: trailing[1] },
        { kind: "year", digits: trailing[2].length === 4 ? 4 : 2 },
        { kind: "literal", text: trailing[3] },
      ];
    }
    return [{ kind: "literal", text: head }, ...counterTokens];
  }
  const digits: 2 | 4 = run[0].length >= 4 ? 4 : 2;
  const yearStart = run.index + run[0].length - digits;
  const between = head.slice(run.index + run[0].length);
  const month = between.match(/(?<!M)MM(?!M)/i);
  const middle: IdokladMaskToken[] =
    month && month.index != null
      ? [
          { kind: "literal", text: between.slice(0, month.index) },
          { kind: "month" },
          { kind: "literal", text: between.slice(month.index + 2) },
        ]
      : [{ kind: "literal", text: between }];
  return [
    { kind: "literal", text: head.slice(0, yearStart) },
    { kind: "year", digits },
    ...middle,
    ...counterTokens,
  ];
}

/** Joins two literals, collapsing a punctuation character duplicated at the seam ("-" + "-9" → "-9"). */
function joinAroundDroppedToken(left: string, right: string): string {
  const l = left.at(-1);
  if (l && l === right[0] && /[^\p{L}\p{N}]/u.test(l)) return left + right.slice(1);
  return left + right;
}

export interface ParsedIdokladNumberFormat {
  prefix: string;
  separator: string;
  padding: number;
  pattern: NumberPattern;
  /** Set when Manymi's number format cannot reproduce the mask exactly. */
  warning?: string;
}

/**
 * Parses an iDoklad NumberFormat mask into Manymi's { prefix, separator, padding, pattern }, see
 * `formatInvoiceNumber` (4- or 2-digit year before or after the counter, or no year at all).
 *
 * Supported exactly: braced masks ("{RRRR}{CCCC}", "PR{RRRR}{CCC}", "FV-{RRRR}-{CCCC}",
 * "{RRRR}/{CCCC}", "{RR}{CCCC}", "{CCCC}/{RRRR}", "FV-{CCCC}") and the legacy brace-free form ("RRRRCCCC", "Z9RRRRCCCC", "RRRR-FV-CCCC").
 * Masks Manymi cannot render faithfully (month, text after the number, unknown tokens) are still mapped as closely as possible, but come
 * back with a `warning` so the importer can ask the user to review that series.
 */
export function parseIdokladNumberFormat(
  formatRaw: string,
  docType: ImportSequence["docType"],
): ParsedIdokladNumberFormat {
  const fmt = formatRaw.trim();
  if (!fmt) {
    const defaultPrefixes: Record<ImportSequence["docType"], string> = {
      invoice: "",
      proforma: "Z",
      tax_document: "DD",
      credit_note: "D",
      quote: "CN",
      sales_receipt: "P",
      received_invoice: "DF",
      receipt: "UC",
    };
    return { prefix: defaultPrefixes[docType] ?? "", separator: "", padding: 4, pattern: DEFAULT_NUMBER_PATTERN };
  }

  const tokens = /[{}]/.test(fmt) ? tokenizeBracedIdokladMask(fmt) : tokenizeLegacyIdokladMask(fmt);
  const yearIdx = tokens.findIndex((t) => t.kind === "year");
  const counterIdx = tokens.findIndex((t) => t.kind === "counter");
  const year = yearIdx >= 0 ? tokens[yearIdx] : null;
  const counter = counterIdx >= 0 ? tokens[counterIdx] : null;
  const padding =
    counter?.kind === "counter" ? Math.max(1, Math.min(8, counter.length)) : 4;

  // Literal text in [from, to); a dropped month token joins its neighbours without losing text.
  const literalText = (from: number, to: number) => {
    let out = "";
    let afterMonth = false;
    for (const t of tokens.slice(from, to)) {
      if (t.kind === "month") afterMonth = true;
      if (t.kind !== "literal") continue;
      out = afterMonth ? joinAroundDroppedToken(out, t.text) : out + t.text;
      afterMonth = false;
    }
    return out;
  };

  const issues: string[] = [];
  const count = (kind: IdokladMaskToken["kind"]) => tokens.filter((t) => t.kind === kind).length;
  if (count("year") > 1) issues.push("rok je v masce víckrát");
  if (count("month") > 0) issues.push("měsíc (Manymi ho v čísle nepodporuje)");
  if (!counter) issues.push("chybí pořadové číslo");
  if (count("counter") > 1) issues.push("pořadové číslo je v masce víckrát");
  const numberEnd = Math.max(yearIdx, counterIdx);
  if (counter && literalText(numberEnd + 1, tokens.length)) issues.push("text za pořadovým číslem");
  if (tokens.some((t) => t.kind === "literal" && t.unknownToken)) issues.push("neznámý token v {}");
  const warning = issues.length
    ? `Číselná řada s maskou „${fmt}“ nejde v Manymi zobrazit přesně (${issues.join(", ")}); zkontrolujte ji v Nastavení → Číselné řady.`
    : undefined;

  const yearDigits = year?.kind === "year" && year.digits === 2 ? "yy" : "yyyy";
  let result: ParsedIdokladNumberFormat;
  if (!year) {
    // Maska bez roku i bez pořadí nic neurčuje — zůstane výchozí skladba s rokem.
    const end = counter ? counterIdx : tokens.length;
    const pattern = counter ? "n" : DEFAULT_NUMBER_PATTERN;
    result = { prefix: literalText(0, end), separator: "", padding, pattern };
  } else if (!counter || yearIdx < counterIdx) {
    result = {
      prefix: literalText(0, yearIdx),
      separator: counter ? literalText(yearIdx + 1, counterIdx) : "",
      padding,
      pattern: `${yearDigits}-n`,
    };
  } else {
    result = {
      prefix: literalText(0, counterIdx),
      separator: literalText(counterIdx + 1, yearIdx),
      padding,
      pattern: `n-${yearDigits}`,
    };
  }
  return warning ? { ...result, warning } : result;
}

/**
 * Oficiální iDoklad API v3 `DocumentType` / `NumericSequenceDocumentType` enum
 * (Solitea/IdokladSdk/Enums/DocumentType.cs):
 *  0 = IssuedInvoice, 1 = ProformaInvoice, 2 = CashVoucher, 3 = CreditNote,
 *  4 = BankStatement, 5 = ReceivedInvoice, 6 = SalesReceipt, 7 = SalesOrder,
 *  8 = RecurringInvoice, 9 = InternalDocument, 10 = IssuedTaxDocument,
 * 11 = ReceivedReceipt, 12 = IssuedDebitNote.
 */
function mapIdokladSequenceDocType(
  raw: unknown,
): ImportSequence["docType"] | null {
  const code = num(raw, -1);
  if (code === 0) return "invoice";
  if (code === 1) return "proforma";
  if (code === 3 || code === 12) return "credit_note";
  if (code === 5) return "received_invoice";
  if (code === 6) return "sales_receipt";
  if (code === 7) return "quote";
  if (code === 10) return "tax_document";
  if (code === 11) return "receipt";
  return null;
}

function mapIdokladPairedExternalRef(
  docTypeRaw: unknown,
  docId: number,
  options?: { salesOnly?: boolean },
): { invoiceExternalId: string | null; purchaseExternalId: string | null } {
  if (docId <= 0) return { invoiceExternalId: null, purchaseExternalId: null };
  const code = num(docTypeRaw, -1);
  if (code === 0) return { invoiceExternalId: `invoice:${docId}`, purchaseExternalId: null };
  if (code === 1) return { invoiceExternalId: `proforma:${docId}`, purchaseExternalId: null };
  if (code === 3 || code === 12) {
    return { invoiceExternalId: `credit_note:${docId}`, purchaseExternalId: null };
  }
  if (code === 6) return { invoiceExternalId: `sales_receipt:${docId}`, purchaseExternalId: null };
  if (code === 10) return { invoiceExternalId: `tax_document:${docId}`, purchaseExternalId: null };
  if (!options?.salesOnly) {
    if (code === 5) return { invoiceExternalId: null, purchaseExternalId: `received_invoice:${docId}` };
    if (code === 11) return { invoiceExternalId: null, purchaseExternalId: `receipt:${docId}` };
  }
  return { invoiceExternalId: null, purchaseExternalId: null };
}

function mapIdokladPriceType(raw: unknown): "without_vat" | "with_vat" {
  // iDoklad API v3: WithVat = 0, WithoutVat = 1, OnlyBase = 2
  return num(raw, 1) === 0 ? "with_vat" : "without_vat";
}

function mapIdokladVatRateFromType(vatRateType: unknown, explicitVatRate?: unknown): number {
  if (explicitVatRate != null && Number.isFinite(Number(explicitVatRate))) {
    return Math.round(Number(explicitVatRate));
  }
  // iDoklad API v3: Reduced1 = 0 (12%), Basic = 1 (21%), Zero = 2 (0%), Reduced2 = 3 (10%)
  const t = num(vatRateType, 1);
  if (t === 1) return 21;
  if (t === 0) return 12;
  if (t === 3) return 10;
  return 0;
}

function mapIdokladVatMode(params: {
  companyVatPayer: boolean;
  vatRegime?: unknown;
  vatReverseChargeCodeId?: unknown;
  items?: Rec[];
}): "standard" | "reverse_charge" | "non_vat" {
  if (!params.companyVatPayer) return "non_vat";
  if (params.vatReverseChargeCodeId != null && num(params.vatReverseChargeCodeId, 0) > 0) {
    return "reverse_charge";
  }
  // PriceType === 2 (OnlyBase) on items indicates reverse charge / EU zero-rated base-only
  const hasOnlyBase = (params.items ?? []).some((it) => num(it.PriceType, 1) === 2);
  if (hasOnlyBase) return "reverse_charge";
  // VatRegime: 0 = standard, 1 = OSS, 2 = non-vat
  if (num(params.vatRegime, 0) === 2) return "non_vat";
  return "standard";
}

function mapIdokladReportLanguage(raw: unknown): "cs" | "en" {
  // iDoklad: Czech = 1, Slovak = 2, English = 3, German = 4
  const n = num(raw, 1);
  const s = str(raw).toLowerCase();
  if (n === 3 || s === "en" || s.startsWith("eng")) return "en";
  return "cs";
}

function mapIdokladRecurrenceType(raw: unknown): ImportRecurringInvoice["frequency"] {
  // iDoklad API v3: Days = 0, Weeks = 1, Months = 2, Years = 3
  const n = num(raw, 2);
  if (n === 0) return "daily";
  if (n === 1) return "weekly";
  if (n === 3) return "yearly";
  return "monthly";
}

function mapIdokladEndMode(raw: unknown): ImportRecurringInvoice["endMode"] {
  // iDoklad API v3: Never = 0, OnSpecificDate = 1, AfterNumberCreated = 2
  const n = num(raw, 0);
  if (n === 1) return "after_date";
  if (n === 2) return "after_count";
  return "never";
}

function mapIdokladDuzpMode(raw: unknown): ImportRecurringInvoice["duzpMode"] {
  // iDoklad API v3: DayOfIssue = 0, LastDayOfMonth = 1
  return num(raw, 0) === 1 ? "last_day_of_month" : "issue_date";
}

// Address-book contacts whose name is only the generated "Kontakt #<id>" placeholder.
const placeholderNamedContacts = new WeakSet<object>();

function mapIdokladAddressToParty(
  addr: Rec,
  countriesById: Map<number, string>,
  fallback?: Partial<ImportPartySnapshot>,
): ImportPartySnapshot {
  const countryId = num(addr.CountryId, 0);
  const dic = str(addr.VatIdentificationNumber || addr.VatIdentificationNumberSk || fallback?.dic);
  // The document address can carry the contact person (Firstname/Surname) without a CompanyName.
  // The partner's name from the address book must win over that person, otherwise a company
  // customer (e.g. "PROFIL Team s.r.o.") ends up named after its contact person on the document.
  // A generated "Kontakt #<id>" placeholder is a last resort only, below the person.
  const personName = `${str(addr.Firstname)} ${str(addr.Surname)}`.trim();
  const fallbackName = str(fallback?.name);
  const isPlaceholder = fallback != null && placeholderNamedContacts.has(fallback);
  return {
    name:
      str(addr.CompanyName) ||
      str(addr.Name) ||
      (isPlaceholder ? "" : fallbackName) ||
      personName ||
      fallbackName,
    ico: str(addr.IdentificationNumber || fallback?.ico),
    dic,
    vatPayer: Boolean(dic) || Boolean(fallback?.vatPayer),
    street: str(addr.Street || fallback?.street),
    city: str(addr.City || fallback?.city),
    zip: str(addr.PostalCode || fallback?.zip),
    country: str(countriesById.get(countryId) || addr.CountryName || fallback?.country || "Česká republika"),
    email: str(addr.Email || fallback?.email),
    phone: str(addr.Phone || addr.Mobile || fallback?.phone),
    registryNote: str(fallback?.registryNote),
  };
}

/** iDoklad posílá chybějící datum jako 0001-01-01 nebo 1753-01-01 (minimum SQL Serveru). */
function isIdokladEmptyDate(s: string): boolean {
  return !s || s.startsWith("0001") || s.startsWith("1753");
}

/**
 * Skutečné datum z iDokladu, nebo null. `normalizeDateIso` by z prázdné, nečitelné nebo
 * neexistující hodnoty (2025-02-30) udělal dnešek, tj. datum importu.
 */
export function idokladDateOrNull(raw: unknown): string | null {
  const s = str(raw);
  if (isIdokladEmptyDate(s)) return null;
  const iso = normalizeDateIso(s, "");
  return iso && isRealIsoDate(iso) ? iso : null;
}

/**
 * Datum úhrady dokladu z hlavičky: skutečné `DateOfPayment`; když chybí úplně, plně uhrazený
 * doklad dostane jako dosud datum vystavení. Vyplněná, ale neplatná hodnota dává null
 * (raději „uhrazeno“ bez data než datum odvozené z nesmyslu nebo dne importu).
 */
function idokladHeaderPaidAt(raw: unknown, fullyPaidFallback: string | null): string | null {
  // fullyPaidFallback musí být skutečné datum ze zdroje (idokladDateOrNull), nikdy dnešek.
  const s = str(raw);
  if (isIdokladEmptyDate(s)) return fullyPaidFallback;
  return idokladDateOrNull(s);
}

function mapIdokladLineItems(rawItems: Rec[]): ImportLineItem[] {
  const result: ImportLineItem[] = [];
  for (const it of rawItems) {
    // Skip ItemType === 1 (rounding line item) and 2 (proforma deduction) as Manymi stores them separately
    const itemType = num(it.ItemType, 0);
    if (itemType === 1 || itemType === 2) continue;

    const prices = asRec(it.Prices);
    const description = str(it.Name || it.Description || "Položka");
    const quantityMilli = toMilli(it.Amount ?? 1, 1000);
    const unit = str(it.Unit || "ks");
    const priceType = mapIdokladPriceType(it.PriceType);
    const vatRate = mapIdokladVatRateFromType(
      it.VatRateType,
      it.HasCustomVatRate ? it.CustomVatRate : it.VatRate,
    );
    const unitPriceMinor = toMinor(prices.UnitPrice ?? it.UnitPrice ?? it.Price ?? 0);
    const subtotalMinor = toMinor(prices.TotalWithoutVat ?? 0);
    const vatMinor = toMinor(prices.TotalVat ?? 0);
    const totalMinor = toMinor(prices.TotalWithVat ?? 0) || subtotalMinor + vatMinor;

    result.push({
      description,
      quantityMilli: quantityMilli || 1000,
      unit,
      unitPriceMinor,
      priceType,
      catalogExternalId: it.PriceListItemId ? `catalog:${it.PriceListItemId}` : null,
      vatRate,
      subtotalMinor,
      vatMinor,
      totalMinor,
    });
  }
  return result;
}

interface UndatedIdokladPayment {
  id: number;
  documentNumber: string;
  invoiceExternalId: string | null;
  direction: "in" | "out";
  amountMinor: number;
  currency: string;
}

/**
 * Platby bez data úhrady se nezakládají jako samostatné úhrady (dostaly by datum importu), ale
 * jejich částka se nesmí ztratit. Uhrazená částka dokladu z hlavičky (`TotalPaid`) se proto
 * zvýší na součet doložených plateb (datovaných i bez data), pokud ho ještě nepokrývá. Runner
 * z rozdílu oproti importovaným úhradám udělá historický zůstatek dokladu; jeho datum zůstane
 * prázdné, pokud iDoklad neposlal skutečné datum úhrady dokladu.
 */
function applyUndatedPayments(params: {
  invoices: ImportInvoice[];
  payments: ImportPayment[];
  undatedPayments: UndatedIdokladPayment[];
  salesPaidAtFromSource: ReadonlySet<string>;
  warnings: string[];
}): ImportPayment[] {
  const { invoices, payments, undatedPayments, salesPaidAtFromSource, warnings } = params;
  const byExternalId = new Map(invoices.map((inv) => [inv.externalId, inv]));
  const undatedByInvoice = new Map<string, UndatedIdokladPayment[]>();
  for (const up of undatedPayments) {
    const label = `Platba #${up.id}${up.documentNumber ? ` k dokladu ${up.documentNumber}` : ""}`;
    const inv = up.invoiceExternalId ? byExternalId.get(up.invoiceExternalId) : undefined;
    if (!inv) {
      warnings.push(`${label} nemá v iDokladu platné datum úhrady a nepatří k importovanému dokladu, proto se neimportovala.`);
      continue;
    }
    if (up.currency !== inv.currency) {
      warnings.push(
        `${label} nemá v iDokladu platné datum úhrady a je v jiné měně (${up.currency}) než doklad (${inv.currency}), proto se neimportovala.`,
      );
      continue;
    }
    warnings.push(
      `${label} nemá v iDokladu platné datum úhrady: její částka se započítala do uhrazené částky dokladu bez data úhrady.`,
    );
    const list = undatedByInvoice.get(inv.externalId) ?? [];
    list.push(up);
    undatedByInvoice.set(inv.externalId, list);
  }

  const dropDated = new Set<string>();
  for (const [externalId, undated] of undatedByInvoice) {
    const inv = byExternalId.get(externalId)!;
    const primary = inv.totalMinor < 0 ? "out" : "in";
    const net = (list: Array<{ direction: string; amountMinor: number; currency: string }>) =>
      list
        .filter((x) => x.currency === inv.currency)
        .reduce((sum, x) => sum + (x.direction === primary ? x.amountMinor : -x.amountMinor), 0);
    const dated = payments.filter((p) => p.invoiceExternalId === externalId && p.currency === inv.currency);
    const netDated = net(dated);
    const documented = Math.min(Math.abs(inv.totalMinor), Math.max(0, netDated + net(undated)));
    if (documented > Math.abs(inv.paidMinor)) {
      inv.paidMinor = inv.totalMinor < 0 ? -documented : documented;
      if (!salesPaidAtFromSource.has(externalId)) inv.paidAt = null;
    }
    // Historický zůstatek dokladu nemůže být záporný: kdyby datované úhrady převyšovaly uhrazenou
    // částku (nedatovaná vratka), runner by z nich spočítal víc, než je doložené. Datované úhrady
    // tohoto dokladu proto vstoupí jen do uhrazené částky dokladu, ne jako samostatné úhrady.
    if (netDated > Math.abs(inv.paidMinor) && dated.length > 0) {
      for (const p of dated) dropDated.add(p.externalId);
      if (!salesPaidAtFromSource.has(externalId)) inv.paidAt = null;
      warnings.push(
        `Doklad ${inv.number}: kvůli vratce bez data úhrady se jeho úhrady (${dated.length}) neimportovaly samostatně; uhrazená částka dokladu ${(Math.abs(inv.paidMinor) / 100).toLocaleString("cs-CZ")} ${inv.currency} zůstává podle iDokladu.`,
      );
    }
  }
  return payments.filter((p) => !dropDated.has(p.externalId));
}

export interface RawIdokladApiDump {
  agenda: Rec;
  currencies: Rec[];
  banks: Rec[];
  countries: Rec[];
  constantSymbols: Rec[];
  paymentOptions: Rec[];
  bankAccounts: Rec[];
  numericSequences: Rec[];
  contacts: Rec[];
  priceListItems: Rec[];
  issuedInvoices: Rec[];
  proformaInvoices: Rec[];
  issuedTaxDocuments: Rec[];
  creditNotes: Rec[];
  salesOrders: Rec[];
  salesReceipts: Rec[];
  recurringInvoices: Rec[];
  issuedPayments: Rec[];
  receivedInvoices: Rec[];
  receivedReceipts: Rec[];
  bankStatements: Rec[];
  cashRegisters: Rec[];
  cashVouchers: Rec[];
  warnings?: string[];
}

/**
 * Pure mapper from raw iDoklad API v3 responses to the canonical `ManymiImportBundle`.
 * Exported directly for unit testing without network calls.
 */
export function mapIdokladApiDataToBundle(dump: RawIdokladApiDump): ManymiImportBundle {
  const warnings = [...(dump.warnings ?? [])];

  const currenciesById = new Map<number, string>();
  for (const c of dump.currencies) {
    const id = num(c.Id, 0);
    if (id) currenciesById.set(id, normalizeCurrency(c.Code ?? c.Symbol ?? "CZK"));
  }
  if (!currenciesById.has(1)) currenciesById.set(1, "CZK");
  if (!currenciesById.has(2)) currenciesById.set(2, "EUR");

  const banksById = new Map<number, { code: string; name: string; swift: string }>();
  for (const b of dump.banks) {
    const id = num(b.Id, 0);
    if (id) {
      banksById.set(id, {
        code: str(b.Code || b.NumberCode),
        name: str(b.Name),
        swift: str(b.Swift),
      });
    }
  }

  const countriesById = new Map<number, string>();
  for (const c of dump.countries) {
    const id = num(c.Id, 0);
    if (id) countriesById.set(id, str(c.Name || c.Code || "Česká republika"));
  }

  const constantSymbolsById = new Map<number, string>();
  for (const cs of dump.constantSymbols) {
    const id = num(cs.Id, 0);
    if (id) constantSymbolsById.set(id, str(cs.Code));
  }

  const paymentOptionsById = new Map<number, string>();
  for (const po of dump.paymentOptions) {
    const id = num(po.Id, 0);
    if (id) paymentOptionsById.set(id, mapPaymentMethod(po.Name || po.Code || id));
  }

  // 1. Company (CurrentAgenda)
  const agenda = dump.agenda;
  const agendaContact = asRec(agenda.Contact);
  const salesSettings = asRec(agenda.SalesSettings);
  const reminderSettings = asRec(agenda.SendReminderSettings);

  const vatRegType = num(agenda.VatRegistrationType, bool(agenda.IsRegisteredForVat, true) ? 1 : 0);
  const vatPayer = vatRegType === 1 || bool(agenda.IsRegisteredForVat, false);
  const vatPeriodCode = num(agenda.VatPeriod, 1);
  const vatPeriod: ImportCompany["vatPeriod"] = !vatPayer
    ? "none"
    : vatPeriodCode === 3
      ? "quarterly"
      : "monthly";

  const company: ImportCompany = {
    externalId: `agenda:${num(agenda.Id, 0)}`,
    name: str(agenda.Name || agendaContact.CompanyName || "Importovaná firma z iDokladu"),
    ico: str(agendaContact.IdentificationNumber),
    dic: str(agendaContact.VatIdentificationNumber || agendaContact.VatIdentificationNumberSk),
    vatPayer,
    vatPeriod,
    street: str(agendaContact.Street),
    city: str(agendaContact.City),
    zip: str(agendaContact.PostalCode),
    country: str(countriesById.get(num(agendaContact.CountryId, 0)) || "Česká republika"),
    email: str(agendaContact.Email),
    phone: str(agendaContact.Phone || agendaContact.Mobile),
    web: str(agendaContact.Www),
    registryNote: str(agenda.RegisterRecord),
    defaultDueDays: Math.max(0, Math.min(365, num(salesSettings.DefaultInvoiceMaturity, 14))),
    defaultVatRate: vatPayer ? mapIdokladVatRateFromType(salesSettings.DefaultVatRate, undefined) : 0,
    defaultCurrency: currenciesById.get(num(agenda.DefaultCurrencyId, 1)) ?? "CZK",
    defaultRounding: num(agenda.RoundingDifference, 0) !== 0,
    defaultPriceType: mapIdokladPriceType(
      salesSettings.DefaultPriceType ?? agenda.PreferredPriceType ?? 1,
    ),
    defaultPrintLang: "cs",
    defaultNoteBefore: str(salesSettings.ItemsTextPrefix),
    defaultNoteAfter: str(salesSettings.ItemsTextSuffix),
    accountantEmail: "",
    reminderEnabled: bool(reminderSettings.IsSendReminder, false),
    reminderDaysAfter: Math.max(0, num(reminderSettings.ReminderDaysAfterMaturity, 7)),
    thankYouEnabled: bool(agenda.IsSendPaymentConfirmation, false),
  };

  const supplierDefaultSnapshot: ImportPartySnapshot = {
    name: company.name,
    ico: company.ico,
    dic: company.dic,
    vatPayer: company.vatPayer,
    street: company.street,
    city: company.city,
    zip: company.zip,
    country: company.country,
    email: company.email,
    phone: company.phone,
    registryNote: company.registryNote,
  };

  // 2. Bank accounts
  const rawBanks =
    dump.bankAccounts.length > 0 ? dump.bankAccounts : asArr(agenda.BankAccounts);
  const bankAccounts: ImportBankAccount[] = rawBanks.map((b, idx) => {
    const bankInfo = banksById.get(num(b.BankId, 0));
    const bankCode = bankInfo?.code ?? "";
    const rawNumber = str(b.AccountNumber);
    const fullNumber =
      rawNumber && bankCode && !rawNumber.includes("/")
        ? `${rawNumber}/${bankCode}`
        : rawNumber;
    const iban = str(b.Iban) || (fullNumber ? czechAccountToIban(fullNumber, bankCode) : "");
    const swift = str(b.Swift) || bankInfo?.swift || "";
    const currency = currenciesById.get(num(b.CurrencyId, 1)) ?? "CZK";
    return {
      externalId: `bank:${num(b.Id, idx + 1)}`,
      label: str(b.Name) || `Účet ${currency}${bankCode ? ` (${bankCode})` : ""}`,
      accountNumber: fullNumber,
      bankCode,
      iban,
      swift,
      currency,
      isDefault: bool(b.IsDefault, idx === 0),
    };
  });
  const bankById = new Map<number, ImportBankAccount>();
  rawBanks.forEach((b, idx) => {
    const id = num(b.Id, 0);
    if (id && bankAccounts[idx]) bankById.set(id, bankAccounts[idx]);
  });
  const defaultBank = bankAccounts.find((b) => b.isDefault) ?? bankAccounts[0];

  // 3. Numeric sequences (filtrujeme jen dokladové řady podporované v Manymi dle oficiálního enumu)
  const sequences: ImportSequence[] = [];
  for (let idx = 0; idx < dump.numericSequences.length; idx++) {
    const s = dump.numericSequences[idx];
    const docType = mapIdokladSequenceDocType(s.DocumentType);
    if (!docType) continue;
    const parsedFmt = parseIdokladNumberFormat(str(s.NumberFormat), docType);
    if (parsedFmt.warning) warnings.push(`${str(s.Name) || `Řada ${docType}`}: ${parsedFmt.warning}`);
    sequences.push({
      externalId: `seq:${num(s.Id, idx + 1)}`,
      docType,
      name: str(s.Name) || `Řada ${docType}`,
      prefix: parsedFmt.prefix,
      separator: parsedFmt.separator,
      year: num(s.Year, new Date().getFullYear()),
      nextNumber: Math.max(1, num(s.LastNumber, 0) + 1),
      padding: parsedFmt.padding,
      pattern: parsedFmt.pattern,
      isDefault: bool(s.IsDefault, false),
    });
  }

  // 4. Contacts
  const contactsById = new Map<number, ImportContact>();
  const contacts: ImportContact[] = dump.contacts.map((c, idx) => {
    const id = num(c.Id, idx + 1);
    const bankInfo = banksById.get(num(c.BankId, 0));
    const accNum = str(c.AccountNumber);
    const bankAccount =
      accNum && bankInfo?.code && !accNum.includes("/")
        ? `${accNum}/${bankInfo.code}`
        : accNum || str(c.Iban);
    const dic = str(c.VatIdentificationNumber || c.VatIdentificationNumberSk);
    const personParts = [str(c.Title), str(c.Firstname), str(c.Surname)].filter(Boolean);
    const deliveries = asArr(c.DeliveryAddresses);
    const firstDel = deliveries[0];
    const deliveryAddress = firstDel
      ? [str(firstDel.Name), str(firstDel.Street), str(firstDel.PostalCode), str(firstDel.City)]
          .filter(Boolean)
          .join(", ")
      : "";
    const contact: ImportContact = {
      externalId: `contact:${id}`,
      name: str(c.CompanyName || personParts.join(" ") || `Kontakt #${id}`),
      ico: str(c.IdentificationNumber),
      dic,
      vatPayer: Boolean(dic),
      street: str(c.Street),
      city: str(c.City),
      zip: str(c.PostalCode),
      country: str(countriesById.get(num(c.CountryId, 0)) || "Česká republika"),
      email: str(c.Email),
      phone: str(c.Phone || c.Mobile),
      web: str(c.Www),
      contactPerson: personParts.join(" "),
      bankAccount,
      deliveryAddress,
      defaultDueDays: c.DefaultInvoiceMaturity != null ? num(c.DefaultInvoiceMaturity, 14) : null,
      defaultDiscountPercent: Math.max(0, Math.min(100, Math.round(num(c.DiscountPercentage, 0)))),
      note: str(c.Note),
    };
    if (!str(c.CompanyName) && personParts.length === 0) placeholderNamedContacts.add(contact);
    contactsById.set(id, contact);
    return contact;
  });

  // 5. Catalog (PriceListItems)
  const catalogItems: ImportCatalogItem[] = dump.priceListItems.map((p, idx) => {
    const id = num(p.Id, idx + 1);
    return {
      externalId: `catalog:${id}`,
      name: str(p.Name || `Položka #${id}`),
      sku: str(p.Code),
      ean: str(p.BarCode),
      unit: str(p.Unit || "ks"),
      unitPriceMinor: toMinor(p.Price ?? 0),
      priceType: mapIdokladPriceType(p.PriceType),
      vatRate: mapIdokladVatRateFromType(p.VatRateType),
      currency: currenciesById.get(num(p.CurrencyId, 1)) ?? "CZK",
      trackStock: bool(p.IsStockItem, false),
      stockQuantityMilli: toMilli(p.StockBalance ?? 0, 0),
      note: "",
    };
  });

  // 6. Sales documents helper — reverzní index záloh vyúčtovaných fakturou (`AccountedByInvoiceId`
  // z /ProformaInvoices listu) doplňuje případná `ProformaInvoices` ID z detailu faktury.
  const proformasByAccountedInvoiceId = new Map<number, string[]>();
  const proformaMetaById = new Map<number, { number: string; issueDate: string }>();
  for (const rawProf of dump.proformaInvoices) {
    const profId = num(rawProf.Id, 0);
    if (profId > 0) {
      proformaMetaById.set(profId, {
        number: str(rawProf.DocumentNumber) || `PROFORMA-${profId}`,
        issueDate: normalizeDateIso(rawProf.DateOfIssue),
      });
    }
    const accInvId = num(rawProf.AccountedByInvoiceId, 0);
    if (profId > 0 && accInvId > 0) {
      const list = proformasByAccountedInvoiceId.get(accInvId) ?? [];
      list.push(`proforma:${profId}`);
      proformasByAccountedInvoiceId.set(accInvId, list);
    }
  }

  // Reverzní mapa plateb -> daňový doklad k přijaté platbě (`IssuedTaxDocumentId` na platbě doplňuje `PaymentId` na DD)
  const paymentIdByTaxDocId = new Map<number, number>();
  for (const rawPay of dump.issuedPayments) {
    const payId = num(rawPay.Id, 0);
    const tdId = num(rawPay.IssuedTaxDocumentId, 0);
    if (payId > 0 && tdId > 0 && !paymentIdByTaxDocId.has(tdId)) {
      paymentIdByTaxDocId.set(tdId, payId);
    }
  }

  interface TaxDocCandidateMeta {
    id: number;
    proformaId: number;
    accountedByInvoiceId: number;
    number: string;
    duzp: string;
    totalMinor: number;
    byRate: Map<number, number>;
  }
  const taxDocsByProformaId = new Map<number, TaxDocCandidateMeta[]>();
  const taxDocById = new Map<number, TaxDocCandidateMeta>();
  for (const rawTd of dump.issuedTaxDocuments) {
    const tdId = num(rawTd.Id, 0);
    const pfId = num(rawTd.ProformaInvoiceId, 0);
    if (tdId <= 0 || pfId <= 0) continue;
    const tdPrices = asRec(rawTd.Prices);
    const tdTotal = Math.abs(
      toMinor(tdPrices.TotalWithVat ?? 0) ||
        toMinor(tdPrices.TotalWithoutVat ?? 0) + toMinor(tdPrices.TotalVat ?? 0),
    );
    const byRate = new Map<number, number>();
    for (const tdIt of asArr(rawTd.Items)) {
      const itType = num(tdIt.ItemType, 0);
      if (itType === 1 || itType === 2) continue;
      const itPrices = asRec(tdIt.Prices);
      const rate = mapIdokladVatRateFromType(
        tdIt.VatRateType,
        tdIt.HasCustomVatRate ? tdIt.CustomVatRate : tdIt.VatRate,
      );
      const gross = Math.abs(
        toMinor(itPrices.TotalWithVat ?? 0) ||
          toMinor(itPrices.TotalWithoutVat ?? 0) + toMinor(itPrices.TotalVat ?? 0),
      );
      if (gross > 0) {
        byRate.set(rate, (byRate.get(rate) ?? 0) + gross);
      }
    }
    const meta: TaxDocCandidateMeta = {
      id: tdId,
      proformaId: pfId,
      accountedByInvoiceId: num(rawTd.AccountedByInvoiceId, 0),
      number: str(rawTd.DocumentNumber) || `TAX_DOCUMENT-${tdId}`,
      duzp: normalizeDateIso(rawTd.DateOfTaxing ?? rawTd.DateOfIssue),
      totalMinor: tdTotal,
      byRate,
    };
    taxDocById.set(tdId, meta);
    const list = taxDocsByProformaId.get(pfId) ?? [];
    list.push(meta);
    taxDocsByProformaId.set(pfId, list);
  }

  /** Doklady, jejichž datum úhrady pochází přímo z iDokladu (ne z náhrady). */
  const salesPaidAtFromSource = new Set<string>();
  const mapSalesDocument = (
    raw: Rec,
    docType: ImportInvoice["docType"],
    extPrefix: string,
  ): ImportInvoice => {
    const id = num(raw.Id, 0);
    const prices = asRec(raw.Prices);
    const rawItems = asArr(raw.Items);
    const items = mapIdokladLineItems(rawItems);
    const issueDate = normalizeDateIso(raw.DateOfIssue);
    const duzp = normalizeDateIso(
      raw.DateOfTaxing ?? raw.DateOfAccountingEvent ?? raw.DateOfIssue,
      issueDate,
    );
    const dueDate = normalizeDateIso(
      raw.DateOfMaturity ?? raw.DateOfExpiration ?? raw.DateOfIssue,
      issueDate,
    );

    const partnerId = num(raw.PartnerId, 0);
    const partnerContact = partnerId ? contactsById.get(partnerId) : undefined;
    const partnerAddr = asRec(raw.PartnerAddress);
    const customer = mapIdokladAddressToParty(partnerAddr, countriesById, partnerContact);

    const myAddr = asRec(raw.MyAddress);
    const supplier =
      Object.keys(myAddr).length > 0
        ? mapIdokladAddressToParty(myAddr, countriesById, supplierDefaultSnapshot)
        : supplierDefaultSnapshot;

    const bankRec = bankById.get(num(raw.BankAccountId, 0)) ?? defaultBank;
    const rawAddrAcc = str(myAddr.AccountNumber);
    const rawAddrCode = str(myAddr.BankNumberCode).replace(/\D/g, "");
    const rawAddrIban = str(myAddr.Iban) || bankRec?.iban || "";
    const addrBankCode =
      /^\d{4}$/.test(rawAddrCode)
        ? rawAddrCode
        : /^CZ\d{2}(\d{4})/i.exec(rawAddrIban.replace(/\s+/g, ""))?.[1] ?? "";
    const formattedAddrAcc =
      rawAddrAcc && !rawAddrAcc.includes("/") && addrBankCode
        ? `${rawAddrAcc}/${addrBankCode}`
        : rawAddrAcc;
    const bankSnapshot = {
      label: bankRec?.label ?? "",
      accountNumber: formattedAddrAcc || bankRec?.accountNumber || "",
      iban: rawAddrIban,
      swift: str(myAddr.Swift) || bankRec?.swift || "",
    };

    const currency = currenciesById.get(num(raw.CurrencyId, 1)) ?? "CZK";
    const rawExRateVal = raw.ExchangeRate;
    const exRate = rawExRateVal != null ? num(rawExRateVal, 0) : 0;
    const exAmount = Math.max(1, Math.round(num(raw.ExchangeRateAmount, 1)));
    const hasSourceFxRate = currency !== "CZK" && exRate > 0;
    const exchangeRate = currency === "CZK" ? "1" : hasSourceFxRate ? String(exRate) : undefined;
    const exchangeRateAmount = currency === "CZK" ? 1 : hasSourceFxRate ? exAmount : undefined;
    const exchangeRateMilli =
      currency === "CZK" || !hasSourceFxRate
        ? 1000
        : Math.max(1, Math.round((exRate / exAmount) * 1000));

    let relatedExternalId: string | null = null;
    const settledProformaSet = new Set<string>();
    const deductionRawItems = rawItems.filter((it) => num(it.ItemType, 0) === 2);
    if (docType === "invoice") {
      if (Array.isArray(raw.ProformaInvoices)) {
        for (const rawProf of raw.ProformaInvoices) {
          if (typeof rawProf === "number" && rawProf > 0) {
            settledProformaSet.add(`proforma:${rawProf}`);
          } else if (typeof rawProf === "string" && /^\d+$/.test(rawProf.trim())) {
            settledProformaSet.add(`proforma:${rawProf.trim()}`);
          } else {
            const prof = asRec(rawProf);
            if (prof.Id) settledProformaSet.add(`proforma:${prof.Id}`);
          }
        }
      }
      for (const reverseExtId of proformasByAccountedInvoiceId.get(id) ?? []) {
        settledProformaSet.add(reverseExtId);
      }
      for (const it of deductionRawItems) {
        const itPfId = num(it.InvoiceProformaId ?? it.ProformaInvoiceId, 0);
        if (itPfId > 0) settledProformaSet.add(`proforma:${itPfId}`);
      }
    }
    const settledProformaExternalIds = [...settledProformaSet];
    const sourcePaymentExternalId =
      docType === "tax_document"
        ? (() => {
            const payId = num(raw.PaymentId, 0) || (paymentIdByTaxDocId.get(id) ?? 0);
            return payId > 0 ? `payment:${payId}` : null;
          })()
        : null;
    if (docType === "tax_document" && raw.ProformaInvoiceId) {
      relatedExternalId = `proforma:${raw.ProformaInvoiceId}`;
    } else if (docType === "credit_note" && raw.CorrectedDocumentId) {
      relatedExternalId = `invoice:${raw.CorrectedDocumentId}`;
    } else if (docType === "invoice" && raw.SalesOrderId) {
      relatedExternalId = `quote:${raw.SalesOrderId}`;
    } else if (docType === "invoice" && settledProformaExternalIds.length > 0) {
      relatedExternalId = settledProformaExternalIds[0];
    }

    const rawSubtotalMinor = toMinor(prices.TotalWithoutVat ?? 0);
    const rawVatTotalMinor = toMinor(prices.TotalVat ?? 0);
    // Pozor: `TotalWithVat === 0` (100% vyúčtováno zálohou) je validní nula — nesmí spadnout do `||` fallbacku!
    const totalMinor =
      prices.TotalWithVat != null ? toMinor(prices.TotalWithVat) : rawSubtotalMinor + rawVatTotalMinor;
    const roundingItem = rawItems.find((it) => num(it.ItemType, 0) === 1);

    const docNumber = str(raw.DocumentNumber) || `${extPrefix.toUpperCase()}-${id}`;

    const advanceDeductions: ImportAdvanceDeduction[] = [];
    if (docType === "invoice" && deductionRawItems.length > 0) {
      // Explicitní `IssuedTaxDocumentIds` na hlavičce vyúčtovací faktury z iDoklad SDK
      const explicitInvoiceTdIds = new Set<number>();
      if (Array.isArray(raw.IssuedTaxDocumentIds)) {
        for (const rawTdRef of raw.IssuedTaxDocumentIds) {
          const n =
            typeof rawTdRef === "number"
              ? rawTdRef
              : typeof rawTdRef === "string"
                ? Number(rawTdRef.trim())
                : num(asRec(rawTdRef).Id, 0);
          if (Number.isFinite(n) && n > 0) explicitInvoiceTdIds.add(n);
        }
      }
      const allProformaTaxDocs = settledProformaExternalIds.flatMap((pfExt) => {
        const pfNumId = Number(pfExt.replace(/^proforma:/, ""));
        return Number.isFinite(pfNumId) ? (taxDocsByProformaId.get(pfNumId) ?? []) : [];
      });
      const candidateTaxDocs =
        explicitInvoiceTdIds.size > 0
          ? [
              ...new Map(
                [
                  ...allProformaTaxDocs.filter((td) => explicitInvoiceTdIds.has(td.id)),
                  ...[...explicitInvoiceTdIds]
                    .map((tdId) => taxDocById.get(tdId))
                    .filter((v): v is TaxDocCandidateMeta => Boolean(v)),
                ].map((td) => [td.id, td]),
              ).values(),
            ]
          : allProformaTaxDocs;
      // Sledování zbývající kapacity každého DD po jednotlivých sazbách DPH (jeden vícesazbový DD
      // tak může korektně pokrýt více řádků odpočtu bez záměny za jiný DD).
      const remTotalByTdId = new Map<number, number>(
        candidateTaxDocs.map((td) => [td.id, td.totalMinor]),
      );
      const remByTdAndRate = new Map<number, Map<number, number>>(
        candidateTaxDocs.map((td) => [td.id, new Map(td.byRate)]),
      );

      interface ParsedDedEntry {
        it: Record<string, unknown>;
        vatRate: number;
        baseMinor: number;
        vatMinor: number;
        dedTotalMinor: number;
        explicitTdId: number;
        explicitPfId: number;
        isTaxMovement: boolean;
        looksTaxed: boolean;
        matchedTd?: TaxDocCandidateMeta;
        ambiguousTd: boolean;
      }

      const parsedEntries: ParsedDedEntry[] = [];
      for (const it of deductionRawItems) {
        const itPrices = asRec(it.Prices);
        const vatRate = mapIdokladVatRateFromType(
          it.VatRateType,
          it.HasCustomVatRate ? it.CustomVatRate : it.VatRate,
        );
        const baseMinor = Math.abs(toMinor(itPrices.TotalWithoutVat ?? 0));
        const vatMinor = Math.abs(toMinor(itPrices.TotalVat ?? 0));
        const dedTotalMinor = Math.abs(toMinor(itPrices.TotalWithVat ?? 0)) || baseMinor + vatMinor;
        if (dedTotalMinor <= 0 && baseMinor <= 0 && vatMinor <= 0) continue;

        const explicitTdId = num(it.IssuedTaxDocumentId, 0);
        const explicitPfId = num(it.InvoiceProformaId ?? it.ProformaInvoiceId, 0);
        const isTaxMovement = bool(it.IsTaxMovement, false);
        const looksTaxed = explicitTdId > 0 || isTaxMovement || vatMinor > 0;
        parsedEntries.push({
          it,
          vatRate,
          baseMinor,
          vatMinor,
          dedTotalMinor,
          explicitTdId,
          explicitPfId,
          isTaxMovement,
          looksTaxed,
          ambiguousTd: false,
        });
      }

      const consumeTdCapacity = (td: TaxDocCandidateMeta, vatRate: number, amountMinor: number) => {
        const rateMap = remByTdAndRate.get(td.id);
        if (rateMap && rateMap.size > 0) {
          rateMap.set(vatRate, Math.max(0, (rateMap.get(vatRate) ?? 0) - amountMinor));
        }
        remTotalByTdId.set(td.id, Math.max(0, (remTotalByTdId.get(td.id) ?? 0) - amountMinor));
      };

      // Průchod 1: nejprve ověříme a vyčerpáme kapacitu řádků s explicitním `IssuedTaxDocumentId`,
      // aby dřívější neodkazovaný řádek ve stejné sazbě/částce nemohl kolizovat s explicitní vazbou.
      // Kontrolujeme příslušnost k záloze (`explicitPfId`), vlastnictví jinou fakturou (`accountedByInvoiceId`)
      // i celkovou + sazbovou kapacitu DD (včetně DD mimo `candidateTaxDocs`).
      for (const entry of parsedEntries) {
        if (entry.explicitTdId > 0) {
          const cand =
            candidateTaxDocs.find((td) => td.id === entry.explicitTdId) ??
            taxDocById.get(entry.explicitTdId);
          if (!cand) continue;
          if (cand.accountedByInvoiceId > 0 && cand.accountedByInvoiceId !== id) {
            warnings.push(
              `Vyúčtovací faktura ${docNumber}: odpočet zálohy odkazuje na DD ${cand.number}, který je v iDokladu již vyúčtován jinou fakturou (#${cand.accountedByInvoiceId}) — vazba na DD nebyla připojena.`,
            );
            continue;
          }
          if (entry.explicitPfId > 0 && cand.proformaId > 0 && cand.proformaId !== entry.explicitPfId) {
            warnings.push(
              `Vyúčtovací faktura ${docNumber}: odpočet zálohy odkazuje na DD #${entry.explicitTdId} (záloha #${cand.proformaId}), ale řádek uvádí jinou zálohu #${entry.explicitPfId} — vazba na DD nebyla připojena.`,
            );
            continue;
          }
          if (!remTotalByTdId.has(cand.id)) {
            remTotalByTdId.set(cand.id, cand.totalMinor);
            remByTdAndRate.set(cand.id, new Map(cand.byRate));
          }
          const rateMap = remByTdAndRate.get(cand.id);
          const remTotal = remTotalByTdId.get(cand.id) ?? 0;
          const availableRate =
            rateMap && rateMap.size > 0 ? (rateMap.get(entry.vatRate) ?? 0) : remTotal;
          if (remTotal < entry.dedTotalMinor || availableRate < entry.dedTotalMinor) {
            warnings.push(
              `Vyúčtovací faktura ${docNumber}: odpočet (${(entry.dedTotalMinor / 100).toFixed(2)} ${currency}) překračuje zbývající kapacitu daňového dokladu ${cand.number} — duplicitní vazba na DD nebyla připojena.`,
            );
            continue;
          }
          entry.matchedTd = cand;
          consumeTdCapacity(cand, entry.vatRate, entry.dedTotalMinor);
        }
      }

      // Průchod 2: heuristické párování zbylých zdaněných řádků nad zbývající kapacitou kandidátů
      for (const entry of parsedEntries) {
        if (entry.explicitTdId > 0 || !entry.looksTaxed) continue;
        const eligible = candidateTaxDocs.filter((td) => {
          if (entry.explicitPfId > 0 && td.proformaId !== entry.explicitPfId) return false;
          if (td.accountedByInvoiceId > 0 && td.accountedByInvoiceId !== id) return false;
          const remTotal = remTotalByTdId.get(td.id) ?? 0;
          if (remTotal < entry.dedTotalMinor) return false;
          const rateMap = remByTdAndRate.get(td.id);
          if (rateMap && rateMap.size > 0) {
            return (rateMap.get(entry.vatRate) ?? 0) >= entry.dedTotalMinor;
          }
          return true;
        });
        const exactMatches = eligible.filter((td) => {
          const rateMap = remByTdAndRate.get(td.id);
          const rem =
            rateMap && rateMap.size > 0
              ? (rateMap.get(entry.vatRate) ?? 0)
              : (remTotalByTdId.get(td.id) ?? 0);
          return rem === entry.dedTotalMinor;
        });
        const pool = exactMatches.length > 0 ? exactMatches : eligible;
        if (pool.length === 1) {
          entry.matchedTd = pool[0];
          consumeTdCapacity(entry.matchedTd, entry.vatRate, entry.dedTotalMinor);
        } else if (pool.length > 1) {
          entry.ambiguousTd = true;
          warnings.push(
            `Vyúčtovací faktura ${docNumber}: odpočet zdaněné zálohy (${(entry.dedTotalMinor / 100).toFixed(2)} ${currency}, DPH ${entry.vatRate} %) odpovídá více daňovým dokladům — vazba na konkrétní DD nebyla hádána.`,
          );
        }
      }

      // Průchod 3: sestavení výsledných odpočtů v původním pořadí řádků dokladu
      for (const entry of parsedEntries) {
        let { baseMinor, vatMinor } = entry;
        const { it, vatRate, dedTotalMinor, explicitTdId, explicitPfId, isTaxMovement, matchedTd, ambiguousTd } = entry;

        let sourceProformaExtId: string | null = null;
        if (explicitPfId > 0) {
          sourceProformaExtId = `proforma:${explicitPfId}`;
        } else if (matchedTd) {
          sourceProformaExtId = `proforma:${matchedTd.proformaId}`;
        } else if (settledProformaExternalIds.length === 1) {
          sourceProformaExtId = settledProformaExternalIds[0];
        } else if (settledProformaExternalIds.length > 1 && !ambiguousTd) {
          warnings.push(
            `Vyúčtovací faktura ${docNumber}: odpočet zálohy (${(dedTotalMinor / 100).toFixed(2)} ${currency}) nemá uvedené InvoiceProformaId při více vyúčtovaných zálohách — vazba na konkrétní zálohu ponechána nevyplněná.`,
          );
        }
        const sourceTaxDocExtId = entry.matchedTd
          ? `tax_document:${entry.matchedTd.id}`
          : explicitTdId > 0 && !taxDocById.has(explicitTdId)
            ? `tax_document:${explicitTdId}`
            : null;
        const wasTaxed = isTaxMovement || vatMinor > 0 || Boolean(sourceTaxDocExtId);
        if (baseMinor === 0 && vatMinor === 0 && dedTotalMinor > 0) {
          if (wasTaxed && vatRate > 0) {
            baseMinor = Math.round((dedTotalMinor * 100) / (100 + vatRate));
            vatMinor = dedTotalMinor - baseMinor;
          } else {
            baseMinor = dedTotalMinor;
            vatMinor = 0;
          }
        }
        const pfNumId = sourceProformaExtId
          ? Number(sourceProformaExtId.replace(/^proforma:/, ""))
          : 0;
        const pfMeta = pfNumId > 0 ? proformaMetaById.get(pfNumId) : undefined;
        advanceDeductions.push({
          sourceProformaExternalId: sourceProformaExtId,
          sourceTaxDocumentExternalId: sourceTaxDocExtId,
          sourceNumber: matchedTd?.number || pfMeta?.number || str(it.Name || ""),
          sourceDate: matchedTd?.duzp || pfMeta?.issueDate || duzp,
          taxRate: wasTaxed ? vatRate : 0,
          baseMinor,
          vatMinor: wasTaxed ? vatMinor : 0,
          totalMinor: dedTotalMinor,
          wasTaxed,
        });
      }
    }

    const proformaDeductionMinor =
      advanceDeductions.length > 0
        ? advanceDeductions.reduce((sum, d) => sum + d.totalMinor, 0)
        : deductionRawItems.reduce(
            (sum, it) => sum + Math.abs(toMinor(asRec(it.Prices).TotalWithVat ?? 0)),
            0,
          );

    const itemsSubtotalSum = items.reduce((s, it) => s + it.subtotalMinor, 0);
    const itemsVatSum = items.reduce((s, it) => s + it.vatMinor, 0);
    const subtotalMinor =
      advanceDeductions.length > 0 && items.length > 0 && rawSubtotalMinor < itemsSubtotalSum
        ? itemsSubtotalSum
        : rawSubtotalMinor;
    const taxedDedVatSum = advanceDeductions
      .filter((d) => d.wasTaxed)
      .reduce((s, d) => s + d.vatMinor, 0);
    const vatTotalMinor =
      advanceDeductions.length > 0 && taxedDedVatSum > 0 && rawVatTotalMinor === itemsVatSum
        ? itemsVatSum - taxedDedVatSum
        : rawVatTotalMinor;
    const hasRateChangedTaxedDed = advanceDeductions.some(
      (d) => d.wasTaxed && d.taxRate > 0 && !items.some((it) => it.vatRate === d.taxRate),
    );
    const rateChangedDiff = totalMinor - (rawSubtotalMinor + rawVatTotalMinor);
    const roundingMinor = roundingItem
      ? toMinor(asRec(roundingItem.Prices).TotalWithVat ?? roundingItem.UnitPrice ?? 0)
      : proformaDeductionMinor > 0 && items.length > 0
        ? hasRateChangedTaxedDed
          ? Math.abs(rateChangedDiff) < 100
            ? rateChangedDiff
            : 0
          : totalMinor - (itemsSubtotalSum + itemsVatSum - proformaDeductionMinor)
        : totalMinor - (rawSubtotalMinor + rawVatTotalMinor);

    // Paid amount (iDoklad uses PaymentStatus=1 for Paid, or Prices.TotalPaid)
    const paymentStatus = num(raw.PaymentStatus, 0);
    let paidMinor = toMinor(prices.TotalPaid ?? 0);
    if (paidMinor === 0 && paymentStatus === 1) paidMinor = totalMinor;
    if ((docType === "sales_receipt" || docType === "tax_document") && paidMinor === 0) {
      paidMinor = totalMinor;
    }
    const sourcePaidAt = idokladDateOrNull(raw.DateOfPayment);
    if (sourcePaidAt) salesPaidAtFromSource.add(`${extPrefix}:${id}`);
    const paidAt = idokladHeaderPaidAt(
      raw.DateOfPayment,
      // Náhrada jen skutečným datem vystavení ze zdroje (normalizeDateIso by dal den importu).
      paidMinor >= totalMinor && totalMinor > 0 ? idokladDateOrNull(raw.DateOfIssue) : null,
    );

    const tags = asArr(raw.Tags)
      .map((t) => str(t.Name ?? t))
      .filter(Boolean);

    const vatMode = mapIdokladVatMode({
      companyVatPayer: company.vatPayer,
      vatRegime: raw.VatRegime,
      vatReverseChargeCodeId: raw.VatReverseChargeCodeId,
      items: rawItems,
    });

    // Quote status for SalesOrders (0=New/Open, 1=Approved/Accepted, 2=Rejected, 3=Invoiced/Converted)
    let quoteStatus: ImportInvoice["quoteStatus"] = "open";
    if (docType === "quote") {
      const st = num(raw.State, 0);
      if (st === 1) quoteStatus = "accepted";
      else if (st === 2) quoteStatus = "rejected";
      else if (st === 3) quoteStatus = "converted";
    }

    const vs = str(raw.VariableSymbol) || extractVariableSymbol(docNumber);

    return {
      externalId: `${extPrefix}:${id}`,
      docType,
      number: docNumber,
      status: "issued",
      quoteStatus,
      description: str(raw.Description || items[0]?.description || docNumber),
      issueDate,
      duzp,
      dueDate,
      paymentMethod:
        paymentOptionsById.get(num(raw.PaymentOptionId, 0)) ??
        mapPaymentMethod(raw.PaymentOptionId),
      variableSymbol: vs,
      constantSymbol:
        constantSymbolsById.get(num(raw.ConstantSymbolId, 0)) ??
        str(raw.ConstantSymbol) ??
        "0308",
      orderNumber: str(raw.OrderNumber),
      discountPercent: Math.max(0, Math.min(100, Math.round(num(raw.DiscountPercentage, 0)))),
      currency,
      exchangeRate,
      exchangeRateAmount,
      exchangeRateMilli,
      printLanguage: mapIdokladReportLanguage(raw.ReportLanguage),
      priceType: items[0]?.priceType ?? company.defaultPriceType,
      vatMode,
      roundToWhole: roundingMinor !== 0,
      showQr: Boolean(bankSnapshot.iban),
      noteBefore: str(raw.ItemsTextPrefix),
      noteAfter: str(raw.ItemsTextSuffix || raw.Note),
      tags,
      contactExternalId: partnerId ? `contact:${partnerId}` : null,
      sequenceExternalId: raw.NumericSequenceId ? `seq:${raw.NumericSequenceId}` : null,
      relatedExternalId,
      sourcePaymentExternalId,
      settledProformaExternalIds,
      advanceDeductions: advanceDeductions.length > 0 ? advanceDeductions : undefined,
      recurringExternalId: raw.RecurringInvoiceId ? `recurring:${raw.RecurringInvoiceId}` : null,
      proformaDeductionMinor,
      exportedAt: num(raw.Exported, 0) > 0 ? new Date().toISOString() : null,
      supplier,
      customer,
      bank: bankSnapshot,
      subtotalMinor,
      vatTotalMinor,
      roundingMinor,
      totalMinor,
      paidMinor,
      paidAt,
      items:
        items.length > 0
          ? items
          : [
              {
                description: str(raw.Description || docNumber),
                quantityMilli: 1000,
                unit: "ks",
                unitPriceMinor: subtotalMinor || totalMinor,
                priceType: company.defaultPriceType,
                catalogExternalId: null,
                vatRate: vatMode === "standard" ? company.defaultVatRate : 0,
                subtotalMinor,
                vatMinor: vatTotalMinor,
                totalMinor,
              },
            ],
    };
  };

  const invoices: ImportInvoice[] = [
    ...dump.issuedInvoices.map((r) => mapSalesDocument(r, "invoice", "invoice")),
    ...dump.proformaInvoices.map((r) => mapSalesDocument(r, "proforma", "proforma")),
    ...dump.issuedTaxDocuments.map((r) => mapSalesDocument(r, "tax_document", "tax_document")),
    ...dump.creditNotes.map((r) => mapSalesDocument(r, "credit_note", "credit_note")),
    ...dump.salesOrders.map((r) => mapSalesDocument(r, "quote", "quote")),
    ...dump.salesReceipts.map((r) => mapSalesDocument(r, "sales_receipt", "sales_receipt")),
  ];

  // 7. Recurring Invoices (exact 1:1 from iDoklad RecurringSetting + InvoiceTemplate)
  const recurringInvoices: ImportRecurringInvoice[] = dump.recurringInvoices.map((raw, idx) => {
    const id = num(raw.Id, idx + 1);
    const tpl = asRec(raw.InvoiceTemplate);
    const set = asRec(raw.RecurringSetting);
    const partner = asRec(tpl.Partner);
    const partnerId = num(partner.Id ?? tpl.PartnerId, 0);
    const partnerContact = partnerId ? contactsById.get(partnerId) : undefined;
    const customer = mapIdokladAddressToParty(partner, countriesById, partnerContact);

    const rawItems = asArr(tpl.Items);
    const items = mapIdokladLineItems(rawItems);
    const frequency = mapIdokladRecurrenceType(set.RecurrenceType);
    const intervalCount = Math.max(1, Math.round(num(set.RecurrenceCount, 1)));
    const issueLastDayOfMonth = bool(set.IssueLastDayOfMonth, false);
    const startDate = normalizeDateIso(set.DateOfStart);

    const lastIssueRaw = str(set.DateOfLastIssue);
    const hasValidLastIssue =
      Boolean(lastIssueRaw) && !lastIssueRaw.startsWith("0001") && !lastIssueRaw.startsWith("1753");
    const lastRunAt = hasValidLastIssue ? `${normalizeDateIso(lastIssueRaw)}T00:00:00.000Z` : null;

    const nextIssueRaw = str(set.DateOfNextIssue);
    const hasValidNextIssue =
      Boolean(nextIssueRaw) && !nextIssueRaw.startsWith("0001") && !nextIssueRaw.startsWith("1753");
    const nextRunDate = hasValidNextIssue
      ? normalizeDateIso(nextIssueRaw)
      : advanceRecurringDate(
          hasValidLastIssue ? normalizeDateIso(lastIssueRaw) : startDate,
          frequency,
          intervalCount,
          issueLastDayOfMonth,
        );

    const endMode = mapIdokladEndMode(set.TypeOfEnd);
    const endDateRaw = str(set.DateOfEnd);
    const endDate =
      endMode === "after_date" && endDateRaw && !endDateRaw.startsWith("0001")
        ? normalizeDateIso(endDateRaw)
        : null;
    const maxOccurrences =
      endMode === "after_count" ? Math.max(1, num(set.CopyCountEnd, 1)) : null;

    const vatMode = mapIdokladVatMode({
      companyVatPayer: company.vatPayer,
      vatReverseChargeCodeId: tpl.VatReverseChargeCodeId,
      items: rawItems,
    });

    const sendToOtherRaw = set.SendToOtherEmails;
    const sendToOtherEmails =
      typeof sendToOtherRaw === "string"
        ? sendToOtherRaw.trim()
        : sendToOtherRaw === true
          ? str(partner.OtherEmails)
          : "";

    const tplDocType: "invoice" | "proforma" =
      num(tpl.DocumentType, 0) === 1 ? "proforma" : "invoice";

    const tags = asArr(tpl.Tags)
      .map((t) => str(t.Name ?? t))
      .filter(Boolean);

    return {
      externalId: `recurring:${id}`,
      name: str(set.TemplateName || tpl.Description || `Pravidelná faktura #${id}`),
      docType: tplDocType,
      sequenceExternalId: tpl.NumericSequenceId ? `seq:${tpl.NumericSequenceId}` : null,
      contactExternalId: partnerId ? `contact:${partnerId}` : null,
      customer,
      orderNumber: str(tpl.OrderNumber),
      description: str(tpl.Description || set.TemplateName),
      frequency,
      intervalCount,
      startDate,
      nextRunDate,
      issueLastDayOfMonth,
      endMode,
      endDate,
      maxOccurrences,
      issuedCount: Math.max(0, num(set.CopyCountActual, 0)),
      duzpMode: mapIdokladDuzpMode(tpl.TaxingType),
      dueDays: Math.max(0, Math.min(365, num(tpl.InvoiceMaturity, company.defaultDueDays))),
      paymentMethod:
        paymentOptionsById.get(num(tpl.PaymentOptionId, 0)) ??
        mapPaymentMethod(tpl.PaymentOptionId),
      bankAccountExternalId: tpl.BankAccountId ? `bank:${tpl.BankAccountId}` : null,
      constantSymbol:
        constantSymbolsById.get(num(tpl.ConstantSymbolId, 0)) || "0308",
      currency: currenciesById.get(num(tpl.CurrencyId, 1)) ?? company.defaultCurrency,
      vatMode,
      priceType: items[0]?.priceType ?? company.defaultPriceType,
      printLanguage: mapIdokladReportLanguage(tpl.ReportLanguage),
      discountPercent: Math.max(0, Math.min(100, Math.round(num(tpl.DiscountPercentage, 0)))),
      items,
      noteBefore: str(tpl.ItemsTextPrefix),
      noteAfter: str(tpl.ItemsTextSuffix),
      internalNote: str(tpl.Note),
      tags,
      sendEmail: bool(set.SendToPurchaser, false),
      sendCopyToSelf: bool(set.SendToSupplier, false),
      sendToAccountant: bool(set.SendToAccountant, false),
      sendToOtherEmails,
      active: bool(set.IsActive, true),
      lastRunAt,
      detectedFromHistory: false,
      detectionConfidence: "exact",
      matchedInvoiceExternalIds: invoices
        .filter((inv) => inv.recurringExternalId === `recurring:${id}`)
        .map((inv) => inv.externalId),
    };
  });

  // 8. Issued document payments (jednotný iDoklad DocumentType enum)
  const undatedPayments: UndatedIdokladPayment[] = [];
  const payments: ImportPayment[] = dump.issuedPayments.flatMap((p, idx): ImportPayment[] => {
    const id = num(p.Id, idx + 1);
    const prices = asRec(p.Prices);
    const docTypeCode = num(p.DocumentType, 0);
    const invoiceId = num(p.InvoiceId, 0);
    const pairedRef = mapIdokladPairedExternalRef(docTypeCode, invoiceId, { salesOnly: true });
    const rawAmountMinor = toMinor(prices.PaymentAmount ?? p.PaymentAmount ?? 0);
    // Bez skutečného data úhrady platbu nezakládáme: dřív dostala datum importu a doklad pak
    // ukazoval „uhrazeno <den importu>“. Uhrazenost dokladu zůstává podle iDokladu (TotalPaid).
    const direction = docTypeCode === 3 || rawAmountMinor < 0 ? "out" : "in";
    const currency = currenciesById.get(num(p.CurrencyId, 1)) ?? "CZK";
    const paidAt = idokladDateOrNull(p.DateOfPayment);
    if (!paidAt) {
      // Částku nezahodíme: připíše se k uhrazené částce dokladu (historický zůstatek bez data).
      undatedPayments.push({
        id,
        documentNumber: str(p.InvoiceDocumentNumber),
        invoiceExternalId: pairedRef.invoiceExternalId,
        direction,
        amountMinor: Math.abs(rawAmountMinor),
        currency,
      });
      return [];
    }
    return [{
      externalId: `payment:${id}`,
      direction,
      amountMinor: Math.abs(rawAmountMinor),
      currency,
      paidAt,
      method:
        paymentOptionsById.get(num(p.PaymentOptionId, 0)) ??
        mapPaymentMethod(p.PaymentOptionId),
      variableSymbol: extractVariableSymbol(str(p.InvoiceDocumentNumber)),
      note: str(p.InvoiceDocumentNumber ? `Úhrada dokladu ${p.InvoiceDocumentNumber}` : ""),
      invoiceExternalId: pairedRef.invoiceExternalId,
    }];
  });

  const keptPayments = applyUndatedPayments({ invoices, payments, undatedPayments, salesPaidAtFromSource, warnings });

  // 9. Purchases (ReceivedInvoices + ReceivedReceipts)
  const mapPurchaseDoc = (raw: Rec, docType: "received_invoice" | "receipt", idx: number): ImportPurchase => {
    const id = num(raw.Id, idx + 1);
    const prices = asRec(raw.Prices);
    const rawItems = asArr(raw.Items);
    const items = mapIdokladLineItems(rawItems);
    const partnerId = num(raw.PartnerId, 0);
    const partnerContact = partnerId ? contactsById.get(partnerId) : undefined;
    const supplier = mapIdokladAddressToParty(asRec(raw.PartnerAddress), countriesById, partnerContact);

    const issueDate = normalizeDateIso(raw.DateOfIssue);
    const receivedDate = normalizeDateIso(raw.DateOfReceiving ?? raw.DateOfIssue, issueDate);
    const duzp = normalizeDateIso(raw.DateOfTaxing ?? raw.DateOfIssue, issueDate);
    const dueDate = normalizeDateIso(raw.DateOfMaturity ?? raw.DateOfIssue, issueDate);

    const subtotalMinor = toMinor(prices.TotalWithoutVat ?? 0);
    const vatTotalMinor = toMinor(prices.TotalVat ?? 0);
    const totalMinor =
      prices.TotalWithVat != null ? toMinor(prices.TotalWithVat) : subtotalMinor + vatTotalMinor;
    const paymentStatus = num(raw.PaymentStatus, 0);
    let paidMinor = toMinor(prices.TotalPaid ?? 0);
    if (paidMinor === 0 && (paymentStatus === 1 || docType === "receipt")) paidMinor = totalMinor;
    const paidAt = idokladHeaderPaidAt(
      raw.DateOfPayment,
      // Náhrada jen skutečným datem vystavení ze zdroje (normalizeDateIso by dal den importu).
      paidMinor >= totalMinor && totalMinor > 0 ? idokladDateOrNull(raw.DateOfIssue) : null,
    );

    const purCurrency = currenciesById.get(num(raw.CurrencyId, 1)) ?? "CZK";
    const purExRate = raw.ExchangeRate != null ? num(raw.ExchangeRate, 0) : 0;
    const purExAmount = Math.max(1, Math.round(num(raw.ExchangeRateAmount, 1)));
    const purHasFx = purCurrency !== "CZK" && purExRate > 0;
    const docNumber = str(raw.DocumentNumber) || `DF-${id}`;
    return {
      externalId: `${docType}:${id}`,
      docType,
      number: docNumber,
      externalNumber: str(raw.ReceivedDocumentNumber || raw.ExternalDocumentNumber),
      supplierExternalId: partnerId ? `contact:${partnerId}` : null,
      supplier,
      description: str(raw.Description || items[0]?.description || docNumber),
      receivedDate,
      issueDate,
      duzp,
      dueDate,
      variableSymbol: str(raw.VariableSymbol) || extractVariableSymbol(str(raw.ReceivedDocumentNumber || docNumber)),
      paymentMethod:
        paymentOptionsById.get(num(raw.PaymentOptionId, 0)) ??
        mapPaymentMethod(raw.PaymentOptionId),
      currency: purCurrency,
      exchangeRate: purCurrency === "CZK" ? "1" : purHasFx ? String(purExRate) : undefined,
      exchangeRateAmount: purCurrency === "CZK" ? 1 : purHasFx ? purExAmount : undefined,
      vatMode: mapIdokladVatMode({
        companyVatPayer: company.vatPayer,
        vatRegime: raw.VatRegime,
        vatReverseChargeCodeId: raw.VatReverseChargeCodeId,
        items: rawItems,
      }),
      subtotalMinor,
      vatTotalMinor,
      totalMinor,
      paidMinor,
      paidAt,
      items,
      note: str(raw.Note),
    };
  };

  const purchases: ImportPurchase[] = [
    ...dump.receivedInvoices.map((r, i) => mapPurchaseDoc(r, "received_invoice", i)),
    ...dump.receivedReceipts.map((r, i) => mapPurchaseDoc(r, "receipt", i)),
  ];

  // 10. Bank Statements
  const bankTransactions: ImportBankTransaction[] = dump.bankStatements.map((bs, idx) => {
    const id = num(bs.Id, idx + 1);
    const prices = asRec(bs.Prices);
    const movementType = num(bs.MovementType, 1);
    const direction: "credit" | "debit" = movementType < 0 ? "debit" : "credit";
    const amountMinor = Math.abs(toMinor(prices.TotalWithVat ?? prices.TotalWithoutVat ?? 0));
    const paired = asRec(bs.PairedDocument);
    const pairedId = num(paired.DocumentId, 0);
    const pairedType = num(paired.DocumentType, -1);
    const {
      invoiceExternalId: matchedInvoiceExternalId,
      purchaseExternalId: matchedPurchaseExternalId,
    } = mapIdokladPairedExternalRef(pairedType, pairedId);

    const partnerAcc = str(bs.PartnerAccountNumber);
    const partnerBankCode = str(bs.PartnerBankCode);
    const counterpartyAccount =
      partnerAcc && partnerBankCode && !partnerAcc.includes("/")
        ? `${partnerAcc}/${partnerBankCode}`
        : partnerAcc || str(bs.PartnerIban);

    return {
      externalId: `bank_tx:${id}`,
      bankAccountExternalId: bs.BankAccountId ? `bank:${bs.BankAccountId}` : null,
      direction,
      amountMinor,
      currency: currenciesById.get(num(bs.CurrencyId, 1)) ?? "CZK",
      bookedAt: normalizeDateIso(bs.DateOfTransaction),
      counterpartyName: str(bs.PartnerName),
      counterpartyAccount,
      variableSymbol: str(bs.VariableSymbol),
      note: str(bs.Description || bs.DocumentNumber),
      matchStatus:
        matchedInvoiceExternalId || matchedPurchaseExternalId ? "matched" : "unmatched",
      matchedInvoiceExternalId,
      matchedPurchaseExternalId,
    };
  });

  // 11. Cash registers & vouchers
  const rawCashRegisters =
    dump.cashRegisters.length > 0 ? dump.cashRegisters : asArr(agenda.CashRegisters);
  const cashRegisters: ImportCashRegister[] = rawCashRegisters.map((cr, idx) => ({
    externalId: `cash_reg:${num(cr.Id, idx + 1)}`,
    name: str(cr.Name || `Pokladna ${idx + 1}`),
    currency: currenciesById.get(num(cr.CurrencyId, 1)) ?? "CZK",
    initialBalanceMinor: toMinor(cr.InitialState ?? 0),
    isDefault: bool(cr.IsDefault, idx === 0),
  }));

  const cashVouchers: ImportCashVoucher[] = dump.cashVouchers.map((cv, idx) => {
    const id = num(cv.Id, idx + 1);
    const prices = asRec(cv.Prices);
    const direction: "in" | "out" = num(cv.MovementType, 1) < 0 ? "out" : "in";
    const partnerContact = cv.PartnerId ? contactsById.get(num(cv.PartnerId, 0)) : undefined;
    const paired = asRec(cv.PairedDocument);
    const pairedDocId = num(paired.DocumentId ?? paired.Id, 0);
    const pairedDocType = paired.DocumentType !== undefined ? num(paired.DocumentType, -1) : -1;
    let { invoiceExternalId, purchaseExternalId } = mapIdokladPairedExternalRef(
      pairedDocType,
      pairedDocId,
    );
    if (!invoiceExternalId && !purchaseExternalId) {
      if (num(cv.InvoiceId, 0) > 0) {
        invoiceExternalId = `invoice:${num(cv.InvoiceId, 0)}`;
      } else if (num(cv.ReceivedInvoiceId, 0) > 0) {
        purchaseExternalId = `received_invoice:${num(cv.ReceivedInvoiceId, 0)}`;
      }
    }
    const cvCurrency = currenciesById.get(num(cv.CurrencyId, 1)) ?? "CZK";
    const cvExRate = cv.ExchangeRate != null ? num(cv.ExchangeRate, 0) : 0;
    const cvExAmount = Math.max(1, Math.round(num(cv.ExchangeRateAmount, 1)));
    const cvHasFx = cvCurrency !== "CZK" && cvExRate > 0 && !(cvExRate === 1 && cvExAmount === 1);
    const rawHeaderTotal = toMinor(prices.TotalWithVat ?? prices.TotalWithoutVat ?? 0);
    const amountMinor = Math.abs(rawHeaderTotal);
    const headerSign = rawHeaderTotal < 0 ? -1 : 1;
    const subtotalMinor =
      prices.TotalWithoutVat != null ? Math.abs(toMinor(prices.TotalWithoutVat)) : amountMinor;
    const vatMinor = prices.TotalVat != null ? Math.abs(toMinor(prices.TotalVat)) : 0;
    const rawCvItems = asArr(cv.Items);
    const mappedCvItems = rawCvItems
      .map((rawIt) => {
        const it = asRec(rawIt);
        const itPrices = asRec(it.Prices);
        const itRate = mapIdokladVatRateFromType(
          it.VatRateType,
          it.HasCustomVatRate ? it.CustomVatRate : it.VatRate,
        );
        // Zachováme znaménko záporných řádků (slevy/vratky/zaokrouhlení) relativně ke znaménku hlavičky!
        const itSub = headerSign * toMinor(itPrices.TotalWithoutVat ?? 0);
        const itVat = headerSign * toMinor(itPrices.TotalVat ?? 0);
        const rawItTot =
          itPrices.TotalWithVat != null ? headerSign * toMinor(itPrices.TotalWithVat) : itSub + itVat;
        return {
          description: str(it.Name || it.Description || cv.Description || cv.DocumentNumber),
          vatRate: itRate,
          subtotalMinor: itSub,
          vatMinor: itVat,
          totalMinor: rawItTot,
        };
      })
      .filter((it) => it.totalMinor !== 0 || it.subtotalMinor !== 0 || it.vatMinor !== 0);
    const positiveItemRates = [
      ...new Set(mappedCvItems.filter((it) => it.vatRate > 0).map((it) => it.vatRate)),
    ].sort((a, b) => b - a);
    const firstItem = rawCvItems.length > 0 ? asRec(rawCvItems[0]) : undefined;
    const vatRate =
      positiveItemRates.length > 0
        ? positiveItemRates[0]
        : vatMinor > 0
          ? mapIdokladVatRateFromType(
              firstItem?.VatRateType ?? cv.VatRateType,
              firstItem?.HasCustomVatRate
                ? firstItem.CustomVatRate
                : (firstItem?.VatRate ?? cv.VatRate),
            ) || (subtotalMinor > 0 && vatMinor / subtotalMinor >= 0.18 ? 21 : 12)
          : 0;
    return {
      externalId: `cash_voucher:${id}`,
      cashRegisterExternalId: cv.CashRegisterId ? `cash_reg:${cv.CashRegisterId}` : null,
      number: str(cv.DocumentNumber) || `PD-${id}`,
      direction,
      amountMinor,
      subtotalMinor,
      vatMinor,
      vatRate,
      items: mappedCvItems.length > 0 ? mappedCvItems : undefined,
      currency: cvCurrency,
      exchangeRate: cvCurrency === "CZK" ? "1" : cvHasFx ? String(cvExRate) : undefined,
      exchangeRateAmount: cvCurrency === "CZK" ? 1 : cvHasFx ? cvExAmount : undefined,
      issuedAt: normalizeDateIso(cv.DateOfTransaction ?? cv.DateOfIssue),
      counterpartyName: str(cv.Person || cv.PersonName || cv.PartnerName || partnerContact?.name),
      description: str(cv.Description || cv.DocumentNumber),
      invoiceExternalId,
      purchaseExternalId,
    };
  });

  return {
    version: 1,
    source: "idoklad_api_v3",
    exportedAt: new Date().toISOString(),
    company,
    bankAccounts,
    sequences,
    contacts,
    catalogItems,
    invoices,
    recurringInvoices,
    payments: keptPayments,
    purchases,
    bankTransactions,
    cashRegisters,
    cashVouchers,
    warnings,
  };
}

// ---------- Live iDoklad API v3 HTTP Client ----------

export async function fetchIdokladAccessToken(
  creds: IdokladApiCredentials,
): Promise<string> {
  const clientId = creds.clientId.trim();
  const clientSecret = creds.clientSecret.trim();
  if (!clientId || !clientSecret) {
    throw new Error("Zadejte Client ID i Client Secret z nastavení iDokladu.");
  }

  const form = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: clientId,
    client_secret: clientSecret,
    scope: "idoklad_api",
  });

  const res = await fetch(IDOKLAD_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(),
    signal: AbortSignal.timeout(20_000),
  });

  const payload = (await res.json().catch(() => ({}))) as Rec;
  if (!res.ok || typeof payload.access_token !== "string") {
    const errCode = str(payload.error);
    if (errCode === "invalid_client") {
      throw new Error(
        "Neplatné Client ID nebo Client Secret. Zkontrolujte klíče v iDokladu (Nastavení → Aplikace → API).",
      );
    }
    if (res.status === 402 || res.status === 403) {
      throw new Error(
        "Váš tarif iDokladu neumožňuje přístup přes API. Použijte záložku „Import ze souborů“, která funguje pro všechny tarify.",
      );
    }
    throw new Error(
      `Přihlášení k iDoklad API selhalo (${res.status}${errCode ? `: ${errCode}` : ""}).`,
    );
  }

  return payload.access_token;
}

async function fetchIdokladJson(
  token: string,
  path: string,
  retries = 2,
): Promise<Rec> {
  const url = path.startsWith("http") ? path : `${IDOKLAD_API_BASE}${path}`;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(25_000),
    });

    if (res.status === 429 && attempt < retries) {
      const waitMs = Math.min(5000, 1500 * (attempt + 1));
      await new Promise((r) => setTimeout(r, waitMs));
      continue;
    }

    if (res.status === 402 || res.status === 403) {
      throw new Error(
        "iDoklad API vrátilo chybu oprávnění (tarif nepodporuje API). Použijte prosím import ze souborů.",
      );
    }

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`Chyba iDoklad API (${res.status}) pro ${path}: ${text.slice(0, 160)}`);
    }

    const json = (await res.json()) as Rec;
    if (json.IsSuccess === false) {
      throw new Error(`iDoklad API: ${str(json.Message) || `chyba ${json.ErrorCode}`}`);
    }
    return json;
  }

  throw new Error(`iDoklad API překročilo limit požadavků pro ${path}.`);
}

async function fetchIdokladPaged(
  token: string,
  path: string,
  warnings: string[],
  maxPages = 40,
): Promise<Rec[]> {
  const items: Rec[] = [];
  const sep = path.includes("?") ? "&" : "?";

  for (let page = 1; page <= maxPages; page++) {
    try {
      const json = await fetchIdokladJson(token, `${path}${sep}page=${page}&pagesize=200`);
      const data = asRec(json.Data);
      const pageItems = asArr(data.Items);
      items.push(...pageItems);
      const totalPages = num(data.TotalPages, 1);
      if (page >= totalPages || pageItems.length === 0) break;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Gracefully warn on optional endpoints instead of aborting the whole migration
      warnings.push(`Endpoint ${path} (strana ${page}) nebyl načten: ${msg}`);
      break;
    }
  }

  return items;
}

/**
 * Connects to iDoklad API v3 using `Client ID` & `Client Secret`, downloads the entire
 * company account (including all historical documents and exact recurring invoice schedules),
 * and returns a normalized `ManymiImportBundle`.
 */
export async function fetchBundleFromIdokladApi(
  creds: IdokladApiCredentials,
  options: IdokladApiFetchOptions = {},
): Promise<ManymiImportBundle> {
  const token = await fetchIdokladAccessToken(creds);
  const warnings: string[] = [];

  // 1. Agenda + CodeBooks
  const agendaResp = await fetchIdokladJson(token, "/Account/CurrentAgenda");
  const agenda = asRec(agendaResp.Data);

  let currencies: Rec[] = [];
  let banks: Rec[] = [];
  let countries: Rec[] = [];
  let constantSymbols: Rec[] = [];
  let paymentOptions: Rec[] = [];

  try {
    const cbResp = await fetchIdokladJson(token, "/System/GetCodeBooks");
    const cb = asRec(cbResp.Data);
    currencies = asArr(cb.Currencies);
    banks = asArr(cb.Banks);
    countries = asArr(cb.Countries);
    constantSymbols = asArr(cb.ConstantSymbols);
    paymentOptions = asArr(cb.PaymentOptions);
  } catch {
    [currencies, banks, countries, constantSymbols, paymentOptions] = await Promise.all([
      fetchIdokladPaged(token, "/Currencies", warnings, 5),
      fetchIdokladPaged(token, "/Banks", warnings, 5),
      fetchIdokladPaged(token, "/Countries", warnings, 5),
      fetchIdokladPaged(token, "/ConstantSymbols", warnings, 5),
      fetchIdokladPaged(token, "/PaymentOptions", warnings, 5),
    ]);
  }

  // 2. Core lists in parallel batches (staying polite under 200 req/min)
  const [
    bankAccounts,
    numericSequences,
    contacts,
    priceListItems,
    issuedInvoices,
    proformaInvoices,
    issuedTaxDocuments,
    creditNotes,
    salesOrders,
    salesReceipts,
  ] = await Promise.all([
    fetchIdokladPaged(token, "/BankAccounts", warnings, 5),
    fetchIdokladPaged(token, "/NumericSequences", warnings, 5),
    fetchIdokladPaged(token, "/Contacts", warnings, 25),
    fetchIdokladPaged(token, "/PriceListItems", warnings, 15),
    fetchIdokladPaged(token, "/IssuedInvoices", warnings, 40),
    fetchIdokladPaged(token, "/ProformaInvoices", warnings, 20),
    fetchIdokladPaged(token, "/IssuedTaxDocuments", warnings, 20),
    fetchIdokladPaged(token, "/CreditNotes", warnings, 20),
    fetchIdokladPaged(token, "/SalesOrders", warnings, 20),
    fetchIdokladPaged(token, "/SalesReceipts", warnings, 20),
  ]);

  // 3. Recurring invoices — fetch list, then detail for each if Items or RecurringSetting is missing
  const recurringList = await fetchIdokladPaged(token, "/RecurringInvoices", warnings, 10);
  const recurringInvoices: Rec[] = [];
  for (const r of recurringList) {
    const tpl = asRec(r.InvoiceTemplate);
    const set = asRec(r.RecurringSetting);
    const hasDetails = Object.keys(set).length > 0 && Array.isArray(tpl.Items) && tpl.Items.length > 0;
    if (hasDetails || !r.Id) {
      recurringInvoices.push(r);
    } else {
      try {
        const detail = await fetchIdokladJson(token, `/RecurringInvoices/${r.Id}`);
        recurringInvoices.push(asRec(detail.Data));
      } catch (err) {
        warnings.push(
          `Detail pravidelné faktury #${r.Id} se nepodařilo načíst: ${err instanceof Error ? err.message : String(err)}`,
        );
        recurringInvoices.push(r);
      }
    }
  }

  // 4. Payments, purchases, bank statements, cash
  const [issuedPayments, receivedInvoices, receivedReceipts, bankStatements, cashRegisters, cashVouchers] =
    await Promise.all([
      fetchIdokladPaged(token, "/IssuedDocumentPayments", warnings, 30),
      options.includePurchases !== false
        ? fetchIdokladPaged(token, "/ReceivedInvoices", warnings, 40)
        : Promise.resolve([]),
      options.includePurchases !== false
        ? fetchIdokladPaged(token, "/ReceivedReceipts", warnings, 20)
        : Promise.resolve([]),
      options.includeBankStatements !== false
        ? fetchIdokladPaged(token, "/BankStatements", warnings, 40)
        : Promise.resolve([]),
      options.includeCash !== false
        ? fetchIdokladPaged(token, "/CashRegisters", warnings, 5)
        : Promise.resolve([]),
      options.includeCash !== false
        ? fetchIdokladPaged(token, "/CashVouchers", warnings, 20)
        : Promise.resolve([]),
    ]);

  return mapIdokladApiDataToBundle({
    agenda,
    currencies,
    banks,
    countries,
    constantSymbols,
    paymentOptions,
    bankAccounts,
    numericSequences,
    contacts,
    priceListItems,
    issuedInvoices,
    proformaInvoices,
    issuedTaxDocuments,
    creditNotes,
    salesOrders,
    salesReceipts,
    recurringInvoices,
    issuedPayments,
    receivedInvoices,
    receivedReceipts,
    bankStatements,
    cashRegisters,
    cashVouchers,
    warnings,
  });
}

// Re-export todayIso usage check so unused imports stay clean
export { todayIso };
