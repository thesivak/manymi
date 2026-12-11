import crypto from "node:crypto";
import { z } from "zod";
import { DEFAULT_NUMBER_PATTERN, NUMBER_PATTERNS } from "@/lib/domain/czech";

/**
 * Canonical intermediate format for importing an entire company (account)
 * and its history into Manymi — populated by either:
 *   - iDoklad API v3 (`idoklad-api.ts`)
 *   - File exports: Pohoda XML/ZIP, iDoklad XLSX/CSV, ISDOC XML, or JSON (`idoklad-files.ts`)
 */

export type ImportSourceKind =
  | "idoklad_api_v3"
  | "idoklad_files"
  | "manymi_json";

export const importPartySnapshotSchema = z.object({
  name: z.string().default(""),
  ico: z.string().default(""),
  dic: z.string().default(""),
  vatPayer: z.boolean().default(false),
  street: z.string().default(""),
  city: z.string().default(""),
  zip: z.string().default(""),
  country: z.string().default("Česká republika"),
  email: z.string().default(""),
  phone: z.string().default(""),
  registryNote: z.string().default(""),
});

export type ImportPartySnapshot = z.infer<typeof importPartySnapshotSchema>;

export const importBankSnapshotSchema = z.object({
  label: z.string().default(""),
  accountNumber: z.string().default(""),
  iban: z.string().default(""),
  swift: z.string().default(""),
});

export type ImportBankSnapshot = z.infer<typeof importBankSnapshotSchema>;

export const importCompanySchema = z.object({
  externalId: z.string().default("company"),
  name: z.string().default(""),
  ico: z.string().default(""),
  dic: z.string().default(""),
  vatPayer: z.boolean().default(true),
  vatPeriod: z.enum(["monthly", "quarterly", "none"]).default("monthly"),
  street: z.string().default(""),
  city: z.string().default(""),
  zip: z.string().default(""),
  country: z.string().default("Česká republika"),
  email: z.string().default(""),
  phone: z.string().default(""),
  web: z.string().default(""),
  registryNote: z.string().default(""),
  defaultDueDays: z.number().int().min(0).max(365).default(14),
  defaultVatRate: z.number().int().min(0).max(100).default(21),
  defaultCurrency: z.string().default("CZK"),
  defaultRounding: z.boolean().default(false),
  defaultPriceType: z.enum(["without_vat", "with_vat"]).default("without_vat"),
  defaultPrintLang: z.enum(["cs", "en"]).default("cs"),
  defaultNoteBefore: z.string().default(""),
  defaultNoteAfter: z.string().default(""),
  accountantEmail: z.string().default(""),
  reminderEnabled: z.boolean().default(false),
  reminderDaysAfter: z.number().int().min(0).max(365).default(7),
  thankYouEnabled: z.boolean().default(false),
});

export type ImportCompany = z.infer<typeof importCompanySchema>;

export const importBankAccountSchema = z.object({
  externalId: z.string(),
  label: z.string(),
  accountNumber: z.string().default(""),
  bankCode: z.string().default(""),
  iban: z.string().default(""),
  swift: z.string().default(""),
  currency: z.string().default("CZK"),
  isDefault: z.boolean().default(false),
});

export type ImportBankAccount = z.infer<typeof importBankAccountSchema>;

export const importSequenceSchema = z.object({
  externalId: z.string(),
  docType: z
    .enum([
      "invoice",
      "proforma",
      "tax_document",
      "credit_note",
      "quote",
      "sales_receipt",
      "received_invoice",
      "receipt",
    ])
    .default("invoice"),
  name: z.string(),
  prefix: z.string().default(""),
  separator: z.string().default(""),
  year: z.number().int(),
  nextNumber: z.number().int().min(1).default(1),
  padding: z.number().int().min(1).max(8).default(4),
  pattern: z.enum(NUMBER_PATTERNS).default(DEFAULT_NUMBER_PATTERN),
  isDefault: z.boolean().default(false),
});

export type ImportSequence = z.infer<typeof importSequenceSchema>;

export const importContactSchema = z.object({
  externalId: z.string(),
  name: z.string(),
  ico: z.string().default(""),
  dic: z.string().default(""),
  vatPayer: z.boolean().default(false),
  street: z.string().default(""),
  city: z.string().default(""),
  zip: z.string().default(""),
  country: z.string().default("Česká republika"),
  email: z.string().default(""),
  phone: z.string().default(""),
  web: z.string().default(""),
  contactPerson: z.string().default(""),
  bankAccount: z.string().default(""),
  deliveryAddress: z.string().default(""),
  defaultDueDays: z.number().int().nullable().default(null),
  defaultDiscountPercent: z.number().int().min(0).max(100).default(0),
  note: z.string().default(""),
});

export type ImportContact = z.infer<typeof importContactSchema>;

export const importCatalogItemSchema = z.object({
  externalId: z.string(),
  name: z.string(),
  sku: z.string().default(""),
  ean: z.string().default(""),
  unit: z.string().default("ks"),
  unitPriceMinor: z.number().int().default(0),
  priceType: z.enum(["without_vat", "with_vat"]).default("without_vat"),
  vatRate: z.number().int().default(21),
  currency: z.string().default("CZK"),
  trackStock: z.boolean().default(false),
  stockQuantityMilli: z.number().int().default(0),
  note: z.string().default(""),
});

export type ImportCatalogItem = z.infer<typeof importCatalogItemSchema>;

export const importLineItemSchema = z.object({
  description: z.string(),
  quantityMilli: z.number().int().default(1000),
  unit: z.string().default("ks"),
  unitPriceMinor: z.number().int().default(0),
  priceType: z.enum(["without_vat", "with_vat"]).default("without_vat"),
  catalogExternalId: z.string().nullable().default(null),
  vatRate: z.number().int().default(21),
  subtotalMinor: z.number().int().default(0),
  vatMinor: z.number().int().default(0),
  totalMinor: z.number().int().default(0),
});

export type ImportLineItem = z.infer<typeof importLineItemSchema>;

export const importAdvanceDeductionSchema = z.object({
  sourceProformaExternalId: z.string().nullable().default(null),
  sourceTaxDocumentExternalId: z.string().nullable().default(null),
  sourceNumber: z.string().default(""),
  sourceDate: z.string().default(""),
  taxRate: z.number().int().default(0),
  targetTaxRate: z.number().int().min(0).max(100).nullable().optional(),
  baseMinor: z.number().int().default(0),
  vatMinor: z.number().int().default(0),
  totalMinor: z.number().int().default(0),
  wasTaxed: z.boolean().default(false),
});

export type ImportAdvanceDeduction = z.infer<typeof importAdvanceDeductionSchema>;

export const importInvoiceSchema = z.object({
  externalId: z.string(),
  docType: z
    .enum(["invoice", "proforma", "tax_document", "credit_note", "quote", "sales_receipt"])
    .default("invoice"),
  number: z.string(),
  status: z.enum(["draft", "issued", "cancelled"]).default("issued"),
  quoteStatus: z.enum(["open", "accepted", "rejected", "converted"]).default("open"),
  description: z.string().default(""),
  issueDate: z.string(),
  duzp: z.string(),
  dueDate: z.string(),
  paymentMethod: z.string().default("bank_transfer"),
  variableSymbol: z.string().default(""),
  constantSymbol: z.string().default(""),
  orderNumber: z.string().default(""),
  discountPercent: z.number().int().min(0).max(100).default(0),
  currency: z.string().default("CZK"),
  exchangeRate: z.string().optional(),
  exchangeRateAmount: z.number().int().positive().optional(),
  exchangeRateMilli: z.number().int().positive().default(1000),
  printLanguage: z.enum(["cs", "en"]).default("cs"),
  priceType: z.enum(["without_vat", "with_vat"]).default("without_vat"),
  vatMode: z.enum(["standard", "reverse_charge", "non_vat"]).default("standard"),
  roundToWhole: z.boolean().default(false),
  showQr: z.boolean().default(true),
  noteBefore: z.string().default(""),
  noteAfter: z.string().default(""),
  tags: z.array(z.string()).default([]),
  contactExternalId: z.string().nullable().default(null),
  sequenceExternalId: z.string().nullable().default(null),
  relatedExternalId: z.string().nullable().default(null),
  sourcePaymentExternalId: z.string().nullable().optional(),
  settledProformaExternalIds: z.array(z.string()).optional(),
  advanceDeductions: z.array(importAdvanceDeductionSchema).optional(),
  recurringExternalId: z.string().nullable().default(null),
  proformaDeductionMinor: z.number().int().default(0),
  exportedAt: z.string().nullable().default(null),
  supplier: importPartySnapshotSchema.optional(),
  customer: importPartySnapshotSchema,
  bank: importBankSnapshotSchema.optional(),
  subtotalMinor: z.number().int().default(0),
  vatTotalMinor: z.number().int().default(0),
  roundingMinor: z.number().int().default(0),
  totalMinor: z.number().int().default(0),
  paidMinor: z.number().int().default(0),
  paidAt: z.string().nullable().default(null),
  items: z.array(importLineItemSchema).default([]),
});

export type ImportInvoice = z.infer<typeof importInvoiceSchema>;

export const importRecurringInvoiceSchema = z.object({
  externalId: z.string(),
  name: z.string(),
  docType: z.enum(["invoice", "proforma"]).default("invoice"),
  sequenceExternalId: z.string().nullable().default(null),
  contactExternalId: z.string().nullable().default(null),
  customer: importPartySnapshotSchema,
  orderNumber: z.string().default(""),
  description: z.string().default(""),
  frequency: z.enum(["daily", "weekly", "monthly", "quarterly", "yearly"]).default("monthly"),
  intervalCount: z.number().int().min(1).default(1),
  startDate: z.string(),
  nextRunDate: z.string(),
  issueLastDayOfMonth: z.boolean().default(false),
  endMode: z.enum(["never", "after_date", "after_count"]).default("never"),
  endDate: z.string().nullable().default(null),
  maxOccurrences: z.number().int().nullable().default(null),
  issuedCount: z.number().int().min(0).default(0),
  duzpMode: z.enum(["issue_date", "last_day_of_month"]).default("issue_date"),
  dueDays: z.number().int().min(0).max(365).default(14),
  paymentMethod: z.string().default("bank_transfer"),
  bankAccountExternalId: z.string().nullable().default(null),
  constantSymbol: z.string().default("0308"),
  currency: z.string().default("CZK"),
  exchangeRate: z.string().optional(),
  exchangeRateAmount: z.number().int().positive().optional(),
  vatMode: z.enum(["standard", "reverse_charge", "non_vat"]).default("standard"),
  priceType: z.enum(["without_vat", "with_vat"]).default("without_vat"),
  printLanguage: z.enum(["cs", "en"]).default("cs"),
  discountPercent: z.number().int().min(0).max(100).default(0),
  items: z.array(importLineItemSchema).default([]),
  noteBefore: z.string().default(""),
  noteAfter: z.string().default(""),
  internalNote: z.string().default(""),
  tags: z.array(z.string()).default([]),
  sendEmail: z.boolean().default(false),
  sendCopyToSelf: z.boolean().default(false),
  sendToAccountant: z.boolean().default(false),
  sendToOtherEmails: z.string().default(""),
  active: z.boolean().default(true),
  lastRunAt: z.string().nullable().default(null),
  detectedFromHistory: z.boolean().default(false),
  detectionConfidence: z.enum(["exact", "high", "medium"]).default("exact"),
  matchedInvoiceExternalIds: z.array(z.string()).default([]),
});

export type ImportRecurringInvoice = z.infer<typeof importRecurringInvoiceSchema>;

export const importPaymentSchema = z.object({
  externalId: z.string(),
  direction: z.enum(["in", "out"]).default("in"),
  amountMinor: z.number().int(),
  currency: z.string().default("CZK"),
  paidAt: z.string(),
  method: z.string().default("bank_transfer"),
  variableSymbol: z.string().default(""),
  note: z.string().default(""),
  invoiceExternalId: z.string().nullable().default(null),
});

export type ImportPayment = z.infer<typeof importPaymentSchema>;

export const importPurchaseSchema = z.object({
  externalId: z.string(),
  docType: z.enum(["received_invoice", "receipt"]).default("received_invoice"),
  number: z.string(),
  externalNumber: z.string().default(""),
  supplierExternalId: z.string().nullable().default(null),
  supplier: importPartySnapshotSchema,
  description: z.string().default(""),
  receivedDate: z.string(),
  issueDate: z.string(),
  duzp: z.string(),
  dueDate: z.string(),
  variableSymbol: z.string().default(""),
  paymentMethod: z.string().default("bank_transfer"),
  currency: z.string().default("CZK"),
  exchangeRate: z.string().optional(),
  exchangeRateAmount: z.number().int().positive().optional(),
  vatMode: z.enum(["standard", "reverse_charge", "non_vat"]).default("standard"),
  subtotalMinor: z.number().int().default(0),
  vatTotalMinor: z.number().int().default(0),
  totalMinor: z.number().int().default(0),
  paidMinor: z.number().int().default(0),
  paidAt: z.string().nullable().default(null),
  items: z.array(importLineItemSchema).default([]),
  note: z.string().default(""),
});

export type ImportPurchase = z.infer<typeof importPurchaseSchema>;

export const importBankTransactionSchema = z.object({
  externalId: z.string(),
  bankAccountExternalId: z.string().nullable().default(null),
  direction: z.enum(["credit", "debit"]).default("credit"),
  amountMinor: z.number().int(),
  currency: z.string().default("CZK"),
  bookedAt: z.string(),
  counterpartyName: z.string().default(""),
  counterpartyAccount: z.string().default(""),
  variableSymbol: z.string().default(""),
  note: z.string().default(""),
  matchStatus: z.enum(["unmatched", "matched", "ignored"]).default("unmatched"),
  matchedInvoiceExternalId: z.string().nullable().default(null),
  matchedPurchaseExternalId: z.string().nullable().default(null),
});

export type ImportBankTransaction = z.infer<typeof importBankTransactionSchema>;

export const importCashRegisterSchema = z.object({
  externalId: z.string(),
  name: z.string(),
  currency: z.string().default("CZK"),
  initialBalanceMinor: z.number().int().default(0),
  isDefault: z.boolean().default(false),
});

export type ImportCashRegister = z.infer<typeof importCashRegisterSchema>;

export const importCashVoucherItemSchema = z.object({
  description: z.string().default(""),
  vatRate: z.number().int().min(0).max(100).default(0),
  subtotalMinor: z.number().int(),
  vatMinor: z.number().int(),
  totalMinor: z.number().int(),
});

export type ImportCashVoucherItem = z.infer<typeof importCashVoucherItemSchema>;

export const importCashVoucherSchema = z.object({
  externalId: z.string(),
  cashRegisterExternalId: z.string().nullable().default(null),
  number: z.string(),
  direction: z.enum(["in", "out"]).default("in"),
  amountMinor: z.number().int(),
  subtotalMinor: z.number().int().optional(),
  vatMinor: z.number().int().optional(),
  vatRate: z.number().int().min(0).max(100).optional(),
  items: z.array(importCashVoucherItemSchema).optional(),
  currency: z.string().default("CZK"),
  exchangeRate: z.string().optional(),
  exchangeRateAmount: z.number().int().positive().optional(),
  issuedAt: z.string(),
  counterpartyName: z.string().default(""),
  description: z.string().default(""),
  invoiceExternalId: z.string().nullable().default(null),
  purchaseExternalId: z.string().nullable().default(null),
});

export type ImportCashVoucher = z.infer<typeof importCashVoucherSchema>;

export const manymiImportBundleSchema = z.object({
  version: z.literal(1).default(1),
  source: z.enum(["idoklad_api_v3", "idoklad_files", "manymi_json"]).default("idoklad_files"),
  exportedAt: z.string(),
  company: importCompanySchema,
  bankAccounts: z.array(importBankAccountSchema).default([]),
  sequences: z.array(importSequenceSchema).default([]),
  contacts: z.array(importContactSchema).default([]),
  catalogItems: z.array(importCatalogItemSchema).default([]),
  invoices: z.array(importInvoiceSchema).default([]),
  recurringInvoices: z.array(importRecurringInvoiceSchema).default([]),
  payments: z.array(importPaymentSchema).default([]),
  purchases: z.array(importPurchaseSchema).default([]),
  bankTransactions: z.array(importBankTransactionSchema).default([]),
  cashRegisters: z.array(importCashRegisterSchema).default([]),
  cashVouchers: z.array(importCashVoucherSchema).default([]),
  warnings: z.array(z.string()).default([]),
});

export type ManymiImportBundle = z.infer<typeof manymiImportBundleSchema>;

export interface ImportBundleSummary {
  source: ImportSourceKind;
  company: {
    name: string;
    ico: string;
    dic: string;
    vatPayer: boolean;
    vatPeriod: string;
    city: string;
    email: string;
  };
  counts: {
    bankAccounts: number;
    sequences: number;
    contacts: number;
    catalogItems: number;
    issuedInvoices: number;
    proformaInvoices: number;
    taxDocuments: number;
    creditNotes: number;
    quotes: number;
    salesReceipts: number;
    totalSalesDocs: number;
    recurringInvoices: number;
    recurringDetectedFromHistory: number;
    payments: number;
    purchases: number;
    bankTransactions: number;
    cashRegisters: number;
    cashVouchers: number;
  };
  dateRange: {
    earliest: string | null;
    latest: string | null;
  };
  currencies: string[];
  recurringPreview: Array<{
    externalId: string;
    name: string;
    customerName: string;
    description: string;
    frequency: string;
    intervalCount: number;
    nextRunDate: string;
    lastRunAt: string | null;
    totalMinor: number;
    currency: string;
    active: boolean;
    detectedFromHistory: boolean;
    detectionConfidence: "exact" | "high" | "medium";
    matchedCount: number;
  }>;
  warnings: string[];
}

/**
 * Deterministic UUID (v5-like SHA-256 layout) so re-importing the same external entity
 * into the same company is 100% idempotent.
 */
export function deterministicImportUuid(
  companyId: string,
  entityType: string,
  externalKey: string,
): string {
  const hash = crypto
    .createHash("sha256")
    .update(`manymi-import-v1:${companyId}:${entityType}:${externalKey}`)
    .digest("hex");
  const p1 = hash.slice(0, 8);
  const p2 = hash.slice(8, 12);
  const p3 = `5${hash.slice(13, 16)}`;
  const variantNibble = ((parseInt(hash.slice(16, 18), 16) & 0x3f) | 0x80)
    .toString(16)
    .padStart(2, "0");
  const p4 = `${variantNibble}${hash.slice(18, 20)}`;
  const p5 = hash.slice(20, 32);
  return `${p1}-${p2}-${p3}-${p4}-${p5}`;
}

export function normalizeDateIso(raw: unknown, fallback?: string): string {
  const fb = fallback ?? new Date().toISOString().slice(0, 10);
  if (raw == null) return fb;

  if (typeof raw === "number" && Number.isFinite(raw) && raw > 20000 && raw < 80000) {
    // Excel serial date (epoch 1899-12-30)
    const ms = Math.round((raw - 25569) * 86400 * 1000);
    const dt = new Date(ms);
    if (!Number.isNaN(dt.getTime())) return dt.toISOString().slice(0, 10);
  }

  const s = String(raw).trim();
  if (!s) return fb;

  // ISO YYYY-MM-DD or YYYY-MM-DDTHH:mm:ss...
  const isoMatch = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (isoMatch) {
    const [, y, m, d] = isoMatch;
    if (Number(y) < 1950) return fb;
    return `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
  }

  // Czech DD.MM.YYYY or D. M. YYYY
  const czMatch = s.match(/^(\d{1,2})\.\s*(\d{1,2})\.\s*(\d{4})/);
  if (czMatch) {
    const [, d, m, y] = czMatch;
    if (Number(y) < 1950) return fb;
    return `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
  }

  // Slash MM/DD/YYYY or YYYY/MM/DD
  const slashIso = s.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})/);
  if (slashIso) {
    const [, y, m, d] = slashIso;
    return `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
  }

  return fb;
}

export function toMinor(raw: unknown): number {
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? Math.round(raw * 100) : 0;
  }
  if (raw == null) return 0;
  const cleaned = String(raw)
    .replace(/\u00A0/g, "")
    .replace(/Kč|CZK|EUR|USD|GBP|PLN|€|\$/gi, "")
    .replace(/\s+/g, "")
    .replace(",", ".");
  const n = Number(cleaned);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

export function toMilli(raw: unknown, defaultMilli = 1000): number {
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? Math.round(raw * 1000) : defaultMilli;
  }
  if (raw == null || String(raw).trim() === "") return defaultMilli;
  const cleaned = String(raw)
    .replace(/\u00A0/g, "")
    .replace(/\s+/g, "")
    .replace(",", ".");
  const n = Number(cleaned);
  return Number.isFinite(n) ? Math.round(n * 1000) : defaultMilli;
}

export function normalizeCurrency(raw: unknown): string {
  const s = String(raw ?? "").trim().toUpperCase();
  if (!s || s === "KČ" || s === "KC" || s === "CZK") return "CZK";
  if (s === "€" || s === "EUR") return "EUR";
  if (s === "$" || s === "USD") return "USD";
  if (s === "£" || s === "GBP") return "GBP";
  return s.slice(0, 3);
}

export function mapPaymentMethod(raw: unknown): string {
  const s = String(raw ?? "").trim().toLowerCase();
  if (!s) return "bank_transfer";
  if (s.includes("hotov") || s.includes("cash") || s === "2") return "cash";
  if (s.includes("kart") || s.includes("card") || s.includes("paypal") || s === "4") return "card";
  return "bank_transfer";
}

export function summarizeImportBundle(bundle: ManymiImportBundle): ImportBundleSummary {
  let issuedInvoices = 0;
  let proformaInvoices = 0;
  let taxDocuments = 0;
  let creditNotes = 0;
  let quotes = 0;
  let salesReceipts = 0;

  const dates: string[] = [];
  const currencySet = new Set<string>();
  if (bundle.company.defaultCurrency) currencySet.add(bundle.company.defaultCurrency);

  for (const inv of bundle.invoices) {
    if (inv.docType === "invoice") issuedInvoices += 1;
    else if (inv.docType === "proforma") proformaInvoices += 1;
    else if (inv.docType === "tax_document") taxDocuments += 1;
    else if (inv.docType === "credit_note") creditNotes += 1;
    else if (inv.docType === "quote") quotes += 1;
    else if (inv.docType === "sales_receipt") salesReceipts += 1;
    if (inv.issueDate) dates.push(inv.issueDate);
    if (inv.currency) currencySet.add(inv.currency);
  }
  for (const p of bundle.purchases) {
    if (p.issueDate) dates.push(p.issueDate);
    if (p.currency) currencySet.add(p.currency);
  }
  dates.sort();

  const recurringPreview = bundle.recurringInvoices.map((r) => {
    const totalMinor = r.items.reduce((acc, it) => {
      if (it.totalMinor) return acc + it.totalMinor;
      const base = Math.round((it.quantityMilli * it.unitPriceMinor) / 1000);
      if (r.vatMode !== "standard" || it.vatRate <= 0) return acc + base;
      if (it.priceType === "with_vat") return acc + base;
      return acc + base + Math.round((base * it.vatRate) / 100);
    }, 0);
    return {
      externalId: r.externalId,
      name: r.name,
      customerName: r.customer.name || "—",
      description: r.description,
      frequency: r.frequency,
      intervalCount: r.intervalCount,
      nextRunDate: r.nextRunDate,
      lastRunAt: r.lastRunAt,
      totalMinor,
      currency: r.currency,
      active: r.active,
      detectedFromHistory: r.detectedFromHistory,
      detectionConfidence: r.detectionConfidence,
      matchedCount: r.matchedInvoiceExternalIds.length || r.issuedCount,
    };
  });

  return {
    source: bundle.source,
    company: {
      name: bundle.company.name,
      ico: bundle.company.ico,
      dic: bundle.company.dic,
      vatPayer: bundle.company.vatPayer,
      vatPeriod: bundle.company.vatPeriod,
      city: bundle.company.city,
      email: bundle.company.email,
    },
    counts: {
      bankAccounts: bundle.bankAccounts.length,
      sequences: bundle.sequences.length,
      contacts: bundle.contacts.length,
      catalogItems: bundle.catalogItems.length,
      issuedInvoices,
      proformaInvoices,
      taxDocuments,
      creditNotes,
      quotes,
      salesReceipts,
      totalSalesDocs: bundle.invoices.length,
      recurringInvoices: bundle.recurringInvoices.length,
      recurringDetectedFromHistory: bundle.recurringInvoices.filter((r) => r.detectedFromHistory)
        .length,
      payments: bundle.payments.length,
      purchases: bundle.purchases.length,
      bankTransactions: bundle.bankTransactions.length,
      cashRegisters: bundle.cashRegisters.length,
      cashVouchers: bundle.cashVouchers.length,
    },
    dateRange: {
      earliest: dates[0] ?? null,
      latest: dates[dates.length - 1] ?? null,
    },
    currencies: Array.from(currencySet),
    recurringPreview,
    warnings: bundle.warnings,
  };
}
