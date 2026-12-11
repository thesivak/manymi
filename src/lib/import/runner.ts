import crypto from "node:crypto";
import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import { db, ensureDatabaseReady } from "@/db";
import {
  bankAccounts,
  bankTransactions,
  cashRegisters,
  cashVouchers,
  catalogItems,
  companies,
  companyMemberships,
  contacts,
  documentAuditEvents,
  invoiceAdvanceDeductions,
  invoiceItems,
  invoices,
  numberSequences,
  paymentAllocations,
  payments,
  purchases,
  recurringInvoices,
  userPreferences,
} from "@/db/schema";
import {
  reconcileProformaTaxDocsToSlots,
  resolveTaxDocumentGrossMinor,
} from "@/lib/domain/advance-slots";
import {
  buildSpayd,
  czechAccountToIban,
  extractVariableSymbol,
  isNonCzechEuVatId,
  todayIso,
} from "@/lib/domain/czech";
import {
  applyAdvanceDeductionsToVatBuckets,
  buildVatBreakdownSnapshot,
  calculateInvoiceTotals,
  convertMinorToCzk,
  parseVatBreakdownSnapshot,
  resolveAdvanceDeductionCzk,
  resolveTaxDocHistoricalRate,
  type AdvanceDeductionInput,
} from "@/lib/domain/money";
import { isUniqueViolation, previewNextNumber } from "@/lib/domain/numbering";
import {
  computeInvoiceAllocationSummary,
  computeReconciledPaidState,
  deriveLegacyUnallocatedMinor,
  findIssuedSettlementForProforma,
  resolveLegacyPaidSnapshot,
} from "@/lib/domain/settlement";
import {
  deterministicImportUuid,
  type ImportCompany,
  type ImportSequence,
  type ManymiImportBundle,
} from "./bundle";
import { isUnusedSequence, mergeImportedSequence, prepareImportSequences } from "./sequences";
import { isOwnerRole } from "@/lib/permissions";

/** Volající nemá oprávnění zapisovat do cílové firmy (mapuje se na HTTP 403). */
export class ImportForbiddenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImportForbiddenError";
  }
}

export interface ImportExecutionOptions {
  targetMode: "new_company" | "existing_company";
  existingCompanyId?: string;
  companyNameOverride?: string;
  importBankAccounts?: boolean;
  importSequences?: boolean;
  importContacts?: boolean;
  importCatalog?: boolean;
  importInvoices?: boolean;
  importRecurring?: boolean;
  importPayments?: boolean;
  importPurchases?: boolean;
  importBankTransactions?: boolean;
  importCash?: boolean;
  /**
   * Optional allow-list of recurring invoice externalIds to import.
   * When omitted, all recurring invoices in the bundle are imported.
   */
  selectedRecurringExternalIds?: string[];
}

export interface ImportExecutionReport {
  companyId: string;
  companyName: string;
  createdNewCompany: boolean;
  imported: {
    bankAccounts: number;
    sequences: number;
    contacts: number;
    catalogItems: number;
    invoices: number;
    invoiceItems: number;
    recurringInvoices: number;
    payments: number;
    purchases: number;
    bankTransactions: number;
    cashRegisters: number;
    cashVouchers: number;
  };
  skipped: {
    invoices: number;
  };
  warnings: string[];
  /** Číslo, které dostane příští vydaná faktura (kontrola návaznosti řady po importu). */
  nextInvoiceNumber: string;
}

/**
 * Zapíše řadu z importu tak, aby na ni Manymi navázalo. Firma už může mít řadu se stejným
 * prefixem a rokem (zakládá se při registraci) nebo jinou výchozí řadu pro daný typ a rok.
 */
async function importNumberSequence(
  companyId: string,
  seq: ImportSequence,
  now: string,
): Promise<{ id: string; changed: boolean; warnings: string[] }> {
  const id = deterministicImportUuid(companyId, "sequence", `${seq.docType}:${seq.prefix}:${seq.year}`);
  return db.transaction(async (tx) => {
    const warnings: string[] = [];
    const inserted = await tx
      .insert(numberSequences)
      .values({
        id,
        companyId,
        docType: seq.docType,
        name: seq.name,
        prefix: seq.prefix,
        separator: seq.separator,
        year: seq.year,
        nextNumber: seq.nextNumber,
        padding: seq.padding,
        pattern: seq.pattern,
        isDefault: false,
        createdAt: now,
      })
      .onConflictDoNothing()
      .returning({ id: numberSequences.id });

    const siblings = await tx
      .select()
      .from(numberSequences)
      .where(
        and(
          eq(numberSequences.companyId, companyId),
          eq(numberSequences.docType, seq.docType),
          eq(numberSequences.year, seq.year),
        ),
      )
      .orderBy(asc(numberSequences.id))
      .for("update");
    const row = siblings.find((s) => s.prefix === seq.prefix);
    // Řada z dřívějšího importu, které uživatel v Manymi změnil prefix nebo rok: jeho úprava platí.
    if (!row) return { id, changed: false, warnings };

    const isNew = inserted.length > 0;
    const takesOver = isNew || isUnusedSequence(row);
    let changed = isNew;
    if (!isNew) {
      const merged = mergeImportedSequence(row, seq);
      if (merged.warning) warnings.push(merged.warning);
      changed = takesOver || merged.values.nextNumber !== row.nextNumber;
      if (changed) {
        await tx.update(numberSequences).set(merged.values).where(eq(numberSequences.id, row.id));
      }
    }

    // Výchozí řada z iDokladu nahradí výchozí řadu v Manymi, jen pokud z ní ještě nic nevzniklo.
    if (seq.isDefault && takesOver && !row.isDefault) {
      const otherDefaults = siblings.filter((s) => s.id !== row.id && s.isDefault);
      const usedDefault = otherDefaults.find((s) => !isUnusedSequence(s));
      if (usedDefault) {
        warnings.push(
          `Výchozí číselnou řadou pro rok ${seq.year} zůstává „${usedDefault.name}“, protože se už v Manymi používá. Řadu „${seq.name}“ z iDokladu můžete nastavit jako výchozí v Nastavení → Číselné řady.`,
        );
      } else {
        for (const other of otherDefaults) {
          await tx
            .update(numberSequences)
            .set({ isDefault: false })
            .where(eq(numberSequences.id, other.id));
        }
        await tx
          .update(numberSequences)
          .set({ isDefault: true })
          .where(eq(numberSequences.id, row.id));
      }
    }
    return { id: row.id, changed, warnings };
  });
}

export async function executeImportBundle(params: {
  bundle: ManymiImportBundle;
  userId: string;
  userEmail: string;
  options: ImportExecutionOptions;
}): Promise<ImportExecutionReport> {
  const { bundle, userId, userEmail, options } = params;
  await ensureDatabaseReady();

  const now = new Date().toISOString();
  const warnings = [...bundle.warnings];

  let companyId: string;
  let companyName: string;
  let createdNewCompany = false;
  let companyRecord: ImportCompany = {
    ...bundle.company,
    name: options.companyNameOverride?.trim() || bundle.company.name || "Importovaná firma",
    email: bundle.company.email || userEmail,
  };

  if (options.targetMode === "existing_company" && options.existingCompanyId) {
    // Verify the caller actually owns/belongs to this company
    const [membership] = await db
      .select()
      .from(companyMemberships)
      .where(
        and(
          eq(companyMemberships.companyId, options.existingCompanyId),
          eq(companyMemberships.userId, userId),
        ),
      );
    if (!membership) {
      throw new ImportForbiddenError("Nemáte oprávnění importovat do vybrané firmy.");
    }
    if (!isOwnerRole(membership.role)) {
      throw new ImportForbiddenError("Importovat do existující firmy může pouze její vlastník.");
    }
    const [existingComp] = await db
      .select()
      .from(companies)
      .where(eq(companies.id, options.existingCompanyId));
    if (!existingComp) {
      throw new Error("Cílová firma nebyla nalezena.");
    }
    companyId = existingComp.id;
    companyName = existingComp.name;
    companyRecord = {
      ...companyRecord,
      name: existingComp.name,
      ico: existingComp.ico || companyRecord.ico,
      dic: existingComp.dic || companyRecord.dic,
      vatPayer: existingComp.vatPayer,
      street: existingComp.street || companyRecord.street,
      city: existingComp.city || companyRecord.city,
      zip: existingComp.zip || companyRecord.zip,
      country: existingComp.country || companyRecord.country,
      email: existingComp.email || companyRecord.email,
      phone: existingComp.phone || companyRecord.phone,
      web: existingComp.web || companyRecord.web,
      registryNote: existingComp.registryNote || companyRecord.registryNote,
      accountantEmail: existingComp.accountantEmail || companyRecord.accountantEmail,
    };
    await db
      .update(companies)
      .set({
        ico: companyRecord.ico,
        dic: companyRecord.dic,
        street: companyRecord.street,
        city: companyRecord.city,
        zip: companyRecord.zip,
        country: companyRecord.country || "Česká republika",
        email: companyRecord.email,
        phone: companyRecord.phone,
        web: companyRecord.web,
        registryNote: companyRecord.registryNote,
        accountantEmail: companyRecord.accountantEmail,
        updatedAt: now,
      })
      .where(eq(companies.id, companyId));
  } else {
    companyId = crypto.randomUUID();
    companyName = companyRecord.name;
    createdNewCompany = true;

    await db.insert(companies).values({
      id: companyId,
      name: companyRecord.name,
      ico: companyRecord.ico,
      dic: companyRecord.vatPayer ? companyRecord.dic : "",
      vatPayer: companyRecord.vatPayer,
      vatStatus: companyRecord.vatPayer ? "vat_payer" : "non_vat_payer",
      vatPeriod: !companyRecord.vatPayer
        ? "none"
        : companyRecord.vatPeriod === "quarterly"
          ? "quarterly"
          : "monthly",
      street: companyRecord.street,
      city: companyRecord.city,
      zip: companyRecord.zip,
      country: companyRecord.country || "Česká republika",
      email: companyRecord.email || userEmail,
      phone: companyRecord.phone,
      web: companyRecord.web,
      registryNote: companyRecord.registryNote,
      defaultDueDays: companyRecord.defaultDueDays,
      defaultVatRate: companyRecord.vatPayer ? companyRecord.defaultVatRate : 0,
      defaultCurrency: companyRecord.defaultCurrency || "CZK",
      defaultRounding: companyRecord.defaultRounding,
      defaultPriceType: companyRecord.defaultPriceType,
      defaultPrintLang: companyRecord.defaultPrintLang,
      defaultNoteBefore: companyRecord.defaultNoteBefore,
      defaultNoteAfter: companyRecord.defaultNoteAfter || "Děkujeme za spolupráci.",
      accountantEmail: companyRecord.accountantEmail,
      reminderEnabled: companyRecord.reminderEnabled,
      reminderDaysAfter: companyRecord.reminderDaysAfter,
      thankYouEnabled: companyRecord.thankYouEnabled,
      annualPlanMinor: 250000000,
      createdAt: now,
      updatedAt: now,
    });

    await db.insert(companyMemberships).values({
      id: crypto.randomUUID(),
      companyId,
      userId,
      role: "owner",
      createdAt: now,
    });
  }

  const report: ImportExecutionReport = {
    companyId,
    companyName,
    createdNewCompany,
    imported: {
      bankAccounts: 0,
      sequences: 0,
      contacts: 0,
      catalogItems: 0,
      invoices: 0,
      invoiceItems: 0,
      recurringInvoices: 0,
      payments: 0,
      purchases: 0,
      bankTransactions: 0,
      cashRegisters: 0,
      cashVouchers: 0,
    },
    skipped: {
      invoices: 0,
    },
    warnings,
    nextInvoiceNumber: "",
  };

  // ID lookup tables (externalId -> Manymi UUID)
  const bankIdMap = new Map<string, string>();
  const seqIdMap = new Map<string, string>();
  const contactIdMap = new Map<string, string>();
  const contactByIcoOrName = new Map<string, string>();
  const catalogIdMap = new Map<string, string>();
  const recurringIdMap = new Map<string, string>();
  const invoiceIdMap = new Map<string, string>();
  const purchaseIdMap = new Map<string, string>();
  const cashRegIdMap = new Map<string, string>();

  // 1. Bank accounts
  if (options.importBankAccounts !== false && bundle.bankAccounts.length > 0) {
    for (const acc of bundle.bankAccounts) {
      const id = deterministicImportUuid(companyId, "bank_account", acc.externalId);
      const iban = acc.iban || (acc.accountNumber ? czechAccountToIban(acc.accountNumber, acc.bankCode) : "");
      const inserted = await db
        .insert(bankAccounts)
        .values({
          id,
          companyId,
          label: acc.label || `Účet ${acc.currency}`,
          accountNumber: acc.accountNumber || iban,
          bankCode: acc.bankCode,
          iban,
          swift: acc.swift,
          currency: acc.currency || "CZK",
          isDefault: acc.isDefault,
          createdAt: now,
        })
        .onConflictDoNothing()
        .returning({ id: bankAccounts.id });
      bankIdMap.set(acc.externalId, id);
      if (inserted.length > 0) report.imported.bankAccounts += 1;
    }
  }

  // 2. Number sequences
  if (options.importSequences !== false && bundle.sequences.length > 0) {
    const prepared = prepareImportSequences(bundle);
    warnings.push(...prepared.warnings);
    for (const seq of prepared.sequences) {
      const result = await importNumberSequence(companyId, seq, now);
      seqIdMap.set(seq.externalId, result.id);
      if (result.changed) report.imported.sequences += 1;
      warnings.push(...result.warnings);
    }
  } else if (createdNewCompany) {
    // Always ensure at least one default invoice sequence exists on a newly created company
    const year = new Date().getFullYear();
    await db
      .insert(numberSequences)
      .values({
        id: crypto.randomUUID(),
        companyId,
        docType: "invoice",
        name: "Vydané faktury",
        prefix: "",
        separator: "-",
        year,
        nextNumber: 1,
        padding: 4,
        isDefault: true,
        createdAt: now,
      })
      .onConflictDoNothing();
  }

  // 3. Contacts
  if (options.importContacts !== false && bundle.contacts.length > 0) {
    for (const c of bundle.contacts) {
      const id = deterministicImportUuid(companyId, "contact", c.externalId);
      const inserted = await db
        .insert(contacts)
        .values({
          id,
          companyId,
          name: c.name,
          ico: c.ico,
          dic: c.dic,
          vatPayer: c.vatPayer,
          street: c.street,
          city: c.city,
          zip: c.zip,
          country: c.country || "Česká republika",
          email: c.email,
          phone: c.phone,
          web: c.web,
          contactPerson: c.contactPerson,
          bankAccount: c.bankAccount,
          deliveryAddress: c.deliveryAddress,
          defaultDueDays: c.defaultDueDays,
          defaultDiscountPercent: c.defaultDiscountPercent,
          note: c.note,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing()
        .returning({ id: contacts.id });
      contactIdMap.set(c.externalId, id);
      if (c.ico) contactByIcoOrName.set(`ico:${c.ico}`, id);
      contactByIcoOrName.set(`name:${c.name.toLowerCase().trim()}`, id);
      if (inserted.length > 0) report.imported.contacts += 1;
    }
  }

  const resolveContactId = (extId: string | null | undefined, party?: { ico?: string; name?: string }) => {
    if (extId && contactIdMap.has(extId)) return contactIdMap.get(extId)!;
    if (party?.ico && contactByIcoOrName.has(`ico:${party.ico}`)) {
      return contactByIcoOrName.get(`ico:${party.ico}`)!;
    }
    if (party?.name && contactByIcoOrName.has(`name:${party.name.toLowerCase().trim()}`)) {
      return contactByIcoOrName.get(`name:${party.name.toLowerCase().trim()}`)!;
    }
    return null;
  };

  // 4. Catalog items
  if (options.importCatalog !== false && bundle.catalogItems.length > 0) {
    for (const item of bundle.catalogItems) {
      const id = deterministicImportUuid(companyId, "catalog", item.externalId);
      const inserted = await db
        .insert(catalogItems)
        .values({
          id,
          companyId,
          name: item.name,
          sku: item.sku,
          ean: item.ean,
          unit: item.unit || "ks",
          unitPriceMinor: item.unitPriceMinor,
          priceType: item.priceType,
          vatRate: item.vatRate,
          currency: item.currency || "CZK",
          trackStock: item.trackStock,
          stockQuantityMilli: item.stockQuantityMilli,
          note: item.note,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing()
        .returning({ id: catalogItems.id });
      catalogIdMap.set(item.externalId, id);
      if (inserted.length > 0) report.imported.catalogItems += 1;
    }
  }

  // 5. Recurring invoices (imported BEFORE invoices so invoices can point to recurringId!)
  const selectedRecSet = options.selectedRecurringExternalIds
    ? new Set(options.selectedRecurringExternalIds)
    : null;
  const invoiceToDetectedRecurring = new Map<string, string>();

  if (options.importRecurring !== false && bundle.recurringInvoices.length > 0) {
    for (const rec of bundle.recurringInvoices) {
      if (selectedRecSet && !selectedRecSet.has(rec.externalId)) continue;
      const id = deterministicImportUuid(companyId, "recurring", rec.externalId);
      const contactId = resolveContactId(rec.contactExternalId, rec.customer);
      const mappedItems = rec.items.map((it) => ({
        description: it.description,
        quantityMilli: it.quantityMilli,
        unit: it.unit,
        unitPriceMinor: it.unitPriceMinor,
        priceType: it.priceType,
        vatRate: it.vatRate,
        catalogItemId: it.catalogExternalId ? (catalogIdMap.get(it.catalogExternalId) ?? null) : null,
      }));

      const inserted = await db
        .insert(recurringInvoices)
        .values({
          id,
          companyId,
          name: rec.name,
          docType: rec.docType,
          sequenceId: rec.sequenceExternalId ? (seqIdMap.get(rec.sequenceExternalId) ?? null) : null,
          contactId,
          customerSnapshotJson: JSON.stringify(rec.customer),
          orderNumber: rec.orderNumber,
          description: rec.description || rec.name,
          frequency: rec.frequency,
          intervalCount: rec.intervalCount,
          startDate: rec.startDate,
          nextRunDate: rec.nextRunDate,
          issueLastDayOfMonth: rec.issueLastDayOfMonth,
          endMode: rec.endMode,
          endDate: rec.endDate,
          maxOccurrences: rec.maxOccurrences,
          issuedCount: rec.issuedCount,
          duzpMode: rec.duzpMode,
          dueDays: rec.dueDays,
          paymentMethod: rec.paymentMethod || "bank_transfer",
          bankAccountId: rec.bankAccountExternalId
            ? (bankIdMap.get(rec.bankAccountExternalId) ?? null)
            : null,
          constantSymbol: rec.constantSymbol || "0308",
          currency: rec.currency || "CZK",
          vatMode: rec.vatMode,
          priceType: rec.priceType,
          printLanguage: rec.printLanguage,
          discountPercent: rec.discountPercent,
          itemsJson: JSON.stringify(mappedItems),
          noteBefore: rec.noteBefore,
          noteAfter: rec.noteAfter,
          internalNote: rec.internalNote,
          tagsJson: JSON.stringify(rec.tags),
          sendEmail: rec.sendEmail,
          sendCopyToSelf: rec.sendCopyToSelf,
          sendToAccountant: rec.sendToAccountant,
          sendToOtherEmails: rec.sendToOtherEmails,
          active: rec.active,
          lastRunAt: rec.lastRunAt,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing()
        .returning({ id: recurringInvoices.id });

      recurringIdMap.set(rec.externalId, id);
      for (const invExtId of rec.matchedInvoiceExternalIds) {
        invoiceToDetectedRecurring.set(invExtId, id);
      }
      if (inserted.length > 0) report.imported.recurringInvoices += 1;
    }
  }

  // 6. Sales invoices (+ proforma, tax_document, credit_note, quote, sales_receipt)
  const supplierFallback = {
    name: companyRecord.name,
    ico: companyRecord.ico,
    dic: companyRecord.dic,
    vatPayer: companyRecord.vatPayer,
    street: companyRecord.street,
    city: companyRecord.city,
    zip: companyRecord.zip,
    country: companyRecord.country,
    email: companyRecord.email,
    phone: companyRecord.phone,
    registryNote: companyRecord.registryNote,
  };
  const defaultBank =
    bundle.bankAccounts.find((b) => b.isDefault) ?? bundle.bankAccounts[0];
  const bankFallback = defaultBank
    ? {
        label: defaultBank.label,
        accountNumber: defaultBank.accountNumber,
        iban: defaultBank.iban || czechAccountToIban(defaultBank.accountNumber, defaultBank.bankCode),
        swift: defaultBank.swift,
      }
    : { label: "", accountNumber: "", iban: "", swift: "" };

  const formatPaidAtIso = (val: string | null): string | null => {
    if (!val) return null;
    return val.length === 10 ? `${val}T00:00:00.000Z` : val;
  };

  const shouldRunInvoices = options.importInvoices !== false && bundle.invoices.length > 0;
  const nonZeroPayments =
    options.importPayments !== false ? bundle.payments.filter((p) => p.amountMinor !== 0) : [];
  const shouldRunPayments =
    options.importPayments !== false && (nonZeroPayments.length > 0 || shouldRunInvoices);

  if (shouldRunInvoices) {
    // Pre-assign deterministic UUIDs so relatedDocumentId can link across documents in any order
    for (const inv of bundle.invoices) {
      invoiceIdMap.set(inv.externalId, deterministicImportUuid(companyId, "invoice", inv.externalId));
    }
  }

  // Položky mají deterministická ID: opakovaný import je idempotentně doplní (oprava
  // dokladu, jehož předchozí import skončil po zápisu hlavičky).
  const insertItems = async (
    executor: Pick<typeof db, "insert">,
    inv: (typeof bundle.invoices)[number],
    id: string,
  ) => {
    if (inv.items.length === 0) return 0;
    const rows = await executor
      .insert(invoiceItems)
      .values(
        inv.items.map((it, position) => ({
          id: deterministicImportUuid(companyId, "invoice_item", `${inv.externalId}:${position}`),
          invoiceId: id,
          position,
          description: it.description || "Položka",
          quantityMilli: it.quantityMilli || 1000,
          unit: it.unit || "ks",
          unitPriceMinor: it.unitPriceMinor,
          priceType: it.priceType,
          catalogItemId: it.catalogExternalId
            ? (catalogIdMap.get(it.catalogExternalId) ?? null)
            : null,
          vatRate: it.vatRate,
          subtotalMinor: it.subtotalMinor,
          vatMinor: it.vatMinor,
          totalMinor: it.totalMinor,
        })),
      )
      .onConflictDoNothing()
      .returning({ id: invoiceItems.id });
    return rows.length;
  };

  const invoiceNumberByExtId = new Map(bundle.invoices.map((i) => [i.externalId, i.number]));
  const docTypeByExtId = new Map(bundle.invoices.map((i) => [i.externalId, i.docType]));
  // Zálohové faktury a nabídky importujeme před konečnými fakturami, aby je vyúčtovací faktura
  // mohla zamknout, ověřit a atomicky přepnout do `converted` v jediné transakci.
  const docTypeImportOrder: Record<string, number> = {
    quote: 0,
    proforma: 1,
    tax_document: 2,
    invoice: 3,
    credit_note: 4,
    sales_receipt: 5,
  };
  const orderedInvoices = shouldRunInvoices
    ? [...bundle.invoices].sort(
        (a, b) => (docTypeImportOrder[a.docType] ?? 9) - (docTypeImportOrder[b.docType] ?? 9),
      )
    : [];

  const buildSettledProformaRefs = (
    inv: (typeof bundle.invoices)[number],
    resolvedRelatedId: string | null,
    resolveRef: (extId: string | null | undefined) => string | null,
    lookupDocMeta: (
      id: string,
    ) => { docType: string; number: string; relatedDocumentId?: string | null } | undefined,
  ) => {
    if (inv.docType !== "invoice" || inv.status !== "issued") return [];
    const isProformaRef = (extId: string, resolvedId: string | null): boolean =>
      Boolean(
        resolvedId &&
          (docTypeByExtId.get(extId) === "proforma" ||
            extId.startsWith("proforma:") ||
            lookupDocMeta(resolvedId)?.docType === "proforma"),
      );
    const isRelatedProforma = Boolean(
      inv.relatedExternalId && isProformaRef(inv.relatedExternalId, resolvedRelatedId),
    );
    const dedProformaExtIds = (inv.advanceDeductions ?? [])
      .map((d) => d.sourceProformaExternalId)
      .filter((extId): extId is string =>
        Boolean(extId && isProformaRef(extId, resolveRef(extId))),
      );
    const tdDerivedProformaEntries: Array<[string, { extId: string; number: string }]> = [];
    for (const d of inv.advanceDeductions ?? []) {
      if (!d.sourceTaxDocumentExternalId) continue;
      const tdId = resolveRef(d.sourceTaxDocumentExternalId);
      if (!tdId) continue;
      const tdMeta = lookupDocMeta(tdId);
      const pfId = tdMeta?.relatedDocumentId ?? null;
      if (pfId && lookupDocMeta(pfId)?.docType === "proforma") {
        tdDerivedProformaEntries.push([
          pfId,
          { extId: `proforma_from_td:${tdId}`, number: lookupDocMeta(pfId)?.number ?? "" },
        ]);
      }
    }
    return [
      ...new Map(
        [
          ...[...(inv.settledProformaExternalIds ?? []), ...dedProformaExtIds].map((extId) => {
            const pfId = resolveRef(extId) ?? "";
            const pfNum =
              invoiceNumberByExtId.get(extId) ?? (pfId ? lookupDocMeta(pfId)?.number : "") ?? "";
            return [pfId, { extId, number: pfNum }];
          }),
          ...tdDerivedProformaEntries,
          ...(isRelatedProforma
            ? [
                [
                  resolvedRelatedId!,
                  {
                    extId: inv.relatedExternalId!,
                    number:
                      invoiceNumberByExtId.get(inv.relatedExternalId!) ??
                      lookupDocMeta(resolvedRelatedId!)?.number ??
                      "",
                  },
                ],
              ]
            : []),
        ].filter(([pfId]) => Boolean(pfId)) as Array<
          [string, { extId: string; number: string }]
        >,
      ).entries(),
    ].sort(([a], [b]) => a.localeCompare(b));
  };

  type DeductionInsertRow = typeof invoiceAdvanceDeductions.$inferInsert;

  const buildImportedDeductionPayload = async (
      tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
      params: {
        inv: (typeof bundle.invoices)[number];
        invoiceId: string;
        settledProformaRefs: Array<[string, { extId: string; number: string }]>;
        lockedPfSet: Set<string>;
        resolveRef: (extId: string | null | undefined) => string | null;
        impCurrency: string;
        rateNumeric: number;
        rateAmount: number;
        exchangeRateStr: string;
        impVatRegime: "domestic" | "domestic_rc_92a" | "eu_service_rc" | "non_vat";
      },
    ): Promise<{
      rows: DeductionInsertRow[];
      hasRealDeductions: boolean;
      vatBreakdownJson: string | null;
      subtotalMinor: number;
      subtotalCzkMinor: number;
      vatTotalMinor: number;
      vatTotalCzkMinor: number;
    }> => {
      const {
        inv,
        invoiceId,
        settledProformaRefs,
        lockedPfSet,
        resolveRef,
        impCurrency,
        rateNumeric,
        rateAmount,
        exchangeRateStr,
        impVatRegime,
      } = params;
      const rows: DeductionInsertRow[] = [];
      const coveredPfIds = new Set<string>();

      const structured = (inv.advanceDeductions ?? []).filter(
        (d) => d.totalMinor > 0 || d.baseMinor > 0 || d.vatMinor > 0,
      );

      if (structured.length > 0) {
        const candidateTdIds = [
          ...new Set(
            structured
              .map((d) => resolveRef(d.sourceTaxDocumentExternalId))
              .filter((v): v is string => Boolean(v)),
          ),
        ];
        const existingTds =
          candidateTdIds.length > 0
            ? await tx
                .select({
                  id: invoices.id,
                  number: invoices.number,
                  duzp: invoices.duzp,
                  relatedDocumentId: invoices.relatedDocumentId,
                  exchangeRate: invoices.exchangeRate,
                  exchangeRateAmount: invoices.exchangeRateAmount,
                  exchangeRateMilli: invoices.exchangeRateMilli,
                  exchangeRateSource: invoices.exchangeRateSource,
                })
                .from(invoices)
                .where(and(eq(invoices.companyId, companyId), inArray(invoices.id, candidateTdIds)))
            : [];
        const tdById = new Map(existingTds.map((t) => [t.id, t]));

        for (let i = 0; i < structured.length; i++) {
          const d = structured[i];
          const candTdId = resolveRef(d.sourceTaxDocumentExternalId);
          const tdRow = candTdId ? tdById.get(candTdId) : undefined;
          const sourceTaxDocumentId = tdRow?.id ?? null;
          const candPfId = resolveRef(d.sourceProformaExternalId) ?? tdRow?.relatedDocumentId ?? null;
          const sourceProformaId = candPfId && lockedPfSet.has(candPfId) ? candPfId : null;
          if (sourceProformaId) coveredPfIds.add(sourceProformaId);

          const tdHist = resolveTaxDocHistoricalRate(tdRow, impCurrency);
          const resolvedCzk = resolveAdvanceDeductionCzk(
            {
              baseMinor: d.baseMinor,
              vatMinor: d.wasTaxed ? d.vatMinor : 0,
              ...tdHist,
            },
            impCurrency,
            rateNumeric,
            rateAmount,
          );
          rows.push({
            id: deterministicImportUuid(companyId, "import_adv_ded", `${inv.externalId}:${i}`),
            companyId,
            invoiceId,
            sourceProformaId,
            sourceTaxDocumentId,
            sourceNumber: d.sourceNumber || tdRow?.number || "",
            taxRate: d.wasTaxed ? d.taxRate : 0,
            targetTaxRate: d.targetTaxRate ?? null,
            baseMinor: d.baseMinor,
            vatMinor: d.wasTaxed ? d.vatMinor : 0,
            totalMinor: d.totalMinor,
            baseCzkMinor: resolvedCzk.baseCzkMinor,
            vatCzkMinor: resolvedCzk.vatCzkMinor,
            hasHistoricalCzk: Boolean(resolvedCzk.hasHistoricalCzk || impCurrency === "CZK"),
            sourceDate: d.sourceDate || tdRow?.duzp || inv.duzp,
            wasTaxed: d.wasTaxed,
            createdAt: now,
          });
        }
      } else if (inv.proformaDeductionMinor > 0 && lockedPfSet.size > 0) {
        // Fallback pro balíčky bez strukturovaných `advanceDeductions` (např. starší exporty):
        // odvodíme odpočty z naimportovaných daňových dokladů k dotčeným zálohám (zdaněné § 37a)
        // a případný zbytek započteme jako nezdaněnou zálohu.
        const pfIds = [...lockedPfSet].sort();
        const linkedTds = await tx
          .select()
          .from(invoices)
          .where(
            and(
              eq(invoices.companyId, companyId),
              eq(invoices.docType, "tax_document"),
              eq(invoices.status, "issued"),
              inArray(invoices.relatedDocumentId, pfIds),
            ),
          )
          .orderBy(asc(invoices.duzp), asc(invoices.id));

        let remainingCap = inv.proformaDeductionMinor;
        let idx = 0;
        for (const td of linkedTds) {
          if (remainingCap <= 0) break;
          const tdPfId =
            td.relatedDocumentId && lockedPfSet.has(td.relatedDocumentId)
              ? td.relatedDocumentId
              : null;
          const snap = parseVatBreakdownSnapshot(td.vatBreakdownJson);
          const tdHist = resolveTaxDocHistoricalRate(td, impCurrency);
          const hasTdHistoricalRate = Boolean(tdHist.historicalRate);
          const rateRows: Array<{
            rate: number;
            baseMinor: number;
            vatMinor: number;
            totalMinor: number;
            baseCzkMinor?: number;
            vatCzkMinor?: number;
            hasHistoricalCzk?: boolean;
          }> = [];
          if (snap && snap.vatBreakdown.length > 0) {
            for (const b of snap.vatBreakdown) {
              if (b.totalMinor <= 0) continue;
              rateRows.push({
                rate: b.rate,
                baseMinor: b.baseMinor,
                vatMinor: b.vatMinor,
                totalMinor: b.totalMinor,
                baseCzkMinor: hasTdHistoricalRate || impCurrency === "CZK" ? b.baseCzkMinor : undefined,
                vatCzkMinor: hasTdHistoricalRate || impCurrency === "CZK" ? b.vatCzkMinor : undefined,
                hasHistoricalCzk: impCurrency === "CZK" || hasTdHistoricalRate,
              });
            }
          } else {
            const tdItems = await tx
              .select()
              .from(invoiceItems)
              .where(eq(invoiceItems.invoiceId, td.id));
            const byRate = new Map<number, { base: number; vat: number; total: number }>();
            for (const it of tdItems) {
              const cur = byRate.get(it.vatRate) ?? { base: 0, vat: 0, total: 0 };
              cur.base += it.subtotalMinor;
              cur.vat += it.vatMinor;
              cur.total += it.totalMinor;
              byRate.set(it.vatRate, cur);
            }
            for (const [rate, sums] of byRate.entries()) {
              if (sums.total <= 0) continue;
              rateRows.push({
                rate,
                baseMinor: sums.base,
                vatMinor: sums.vat,
                totalMinor: sums.total,
              });
            }
          }
          const tdTotal = rateRows.reduce((s, r) => s + r.totalMinor, 0);
          if (tdTotal <= 0 || tdTotal > remainingCap) continue;
          remainingCap -= tdTotal;
          if (tdPfId) coveredPfIds.add(tdPfId);
          for (const rr of rateRows) {
            const resolvedCzk = resolveAdvanceDeductionCzk(
              {
                baseMinor: rr.baseMinor,
                vatMinor: rr.vatMinor,
                baseCzkMinor: rr.baseCzkMinor,
                vatCzkMinor: rr.vatCzkMinor,
                hasHistoricalCzk: rr.hasHistoricalCzk,
                ...tdHist,
              },
              impCurrency,
              rateNumeric,
              rateAmount,
            );
            rows.push({
              id: deterministicImportUuid(
                companyId,
                "import_adv_ded",
                `${inv.externalId}:td:${td.id}:${idx++}`,
              ),
              companyId,
              invoiceId,
              sourceProformaId: tdPfId,
              sourceTaxDocumentId: td.id,
              sourceNumber: td.number,
              taxRate: rr.rate,
              baseMinor: rr.baseMinor,
              vatMinor: rr.vatMinor,
              totalMinor: rr.totalMinor,
              baseCzkMinor: resolvedCzk.baseCzkMinor,
              vatCzkMinor: resolvedCzk.vatCzkMinor,
              hasHistoricalCzk: Boolean(resolvedCzk.hasHistoricalCzk || impCurrency === "CZK"),
              sourceDate: td.duzp,
              wasTaxed: true,
              createdAt: now,
            });
          }
        }
        if (remainingCap > 0) {
          const firstPf = settledProformaRefs.find(([pfId]) => lockedPfSet.has(pfId));
          const resolvedCzk = resolveAdvanceDeductionCzk(
            {
              baseMinor: remainingCap,
              vatMinor: 0,
            },
            impCurrency,
            rateNumeric,
            rateAmount,
          );
          if (firstPf) coveredPfIds.add(firstPf[0]);
          rows.push({
            id: deterministicImportUuid(companyId, "import_adv_ded", `${inv.externalId}:untaxed`),
            companyId,
            invoiceId,
            sourceProformaId: firstPf?.[0] ?? null,
            sourceTaxDocumentId: null,
            sourceNumber: firstPf?.[1].number ?? "",
            taxRate: 0,
            baseMinor: remainingCap,
            vatMinor: 0,
            totalMinor: remainingCap,
            baseCzkMinor: resolvedCzk.baseCzkMinor,
            vatCzkMinor: 0,
            hasHistoricalCzk: impCurrency === "CZK",
            sourceDate: inv.duzp,
            wasTaxed: false,
            createdAt: now,
          });
        }
      }

      // Každá vyúčtovaná záloha bez reálného odpočtového řádku (např. sekundární záloha s 0 Kč)
      // dostane nulový vazební řádek, aby zůstala trvale chráněna přes `findIssuedSettlementForProforma`.
      for (const [pfId, ref] of settledProformaRefs) {
        if (!lockedPfSet.has(pfId) || coveredPfIds.has(pfId)) continue;
        rows.push({
          id: deterministicImportUuid(companyId, "import_pf_link", `${inv.externalId}:${ref.extId}`),
          companyId,
          invoiceId,
          sourceProformaId: pfId,
          sourceTaxDocumentId: null,
          sourceNumber: ref.number,
          taxRate: 0,
          baseMinor: 0,
          vatMinor: 0,
          totalMinor: 0,
          baseCzkMinor: 0,
          vatCzkMinor: 0,
          hasHistoricalCzk: false,
          sourceDate: inv.duzp,
          wasTaxed: false,
          createdAt: now,
        });
      }

      const realDeductions: AdvanceDeductionInput[] = rows
        .filter((r) => (r.totalMinor ?? 0) !== 0)
        .map((r) => ({
          sourceNumber: r.sourceNumber,
          sourceProformaId: r.sourceProformaId ?? null,
          sourceTaxDocumentId: r.sourceTaxDocumentId ?? null,
          sourceDate: r.sourceDate ?? "",
          taxRate: r.taxRate ?? 0,
          targetTaxRate: r.targetTaxRate ?? undefined,
          baseMinor: r.baseMinor ?? 0,
          vatMinor: r.vatMinor ?? 0,
          totalMinor: r.totalMinor ?? 0,
          baseCzkMinor: r.baseCzkMinor ?? 0,
          vatCzkMinor: r.vatCzkMinor ?? 0,
          hasHistoricalCzk: Boolean(r.hasHistoricalCzk),
          wasTaxed: Boolean(r.wasTaxed),
        }));

      let vatBreakdownJson: string | null = null;
      let subtotalMinor = inv.subtotalMinor;
      let subtotalCzkMinor = convertMinorToCzk(inv.subtotalMinor, impCurrency, rateNumeric, rateAmount);
      let vatTotalMinor = inv.vatTotalMinor;
      let vatTotalCzkMinor = convertMinorToCzk(inv.vatTotalMinor, impCurrency, rateNumeric, rateAmount);
      if (realDeductions.length > 0 && inv.items.length > 0) {
        const calc = calculateInvoiceTotals({
          items: inv.items.map((it) => ({
            quantityMilli: it.quantityMilli || 1000,
            unitPriceMinor: it.unitPriceMinor,
            vatRate: it.vatRate,
            priceType: it.priceType,
          })),
          vatMode: inv.vatMode,
          vatRegime: impVatRegime,
          roundToWhole: inv.roundToWhole,
          discountPercent: inv.discountPercent,
          priceType: inv.priceType,
          proformaDeductionMinor: inv.proformaDeductionMinor,
          advanceDeductions: realDeductions,
          duzp: inv.duzp,
          currency: impCurrency,
          exchangeRate: rateNumeric,
          exchangeRateAmount: rateAmount,
        });
        const itemsSubtotalSum = inv.items.reduce((s, it) => s + it.subtotalMinor, 0);
        const itemsVatSum = inv.items.reduce((s, it) => s + it.vatMinor, 0);
        const fxMeta = {
          currency: impCurrency,
          exchangeRate: exchangeRateStr,
          exchangeRateAmount: rateAmount,
          exchangeRateDate: inv.duzp,
        };
        if (calc.subtotalMinor === itemsSubtotalSum && calc.vatTotalMinor === itemsVatSum) {
          const snap = buildVatBreakdownSnapshot(calc, fxMeta);
          const expectedWithRounding =
            calc.subtotalMinor + calc.vatTotalMinor - calc.proformaDeductionMinor + inv.roundingMinor;
          if (expectedWithRounding === inv.totalMinor) {
            snap.roundingMinor = inv.roundingMinor;
            snap.totalMinor = inv.totalMinor;
            snap.totalCzkMinor = convertMinorToCzk(inv.totalMinor, impCurrency, rateNumeric, rateAmount);
          }
          vatBreakdownJson = JSON.stringify(snap);
          if (subtotalMinor < calc.subtotalMinor) {
            subtotalMinor = calc.subtotalMinor;
          }
          subtotalCzkMinor = calc.subtotalCzkMinor;
          vatTotalMinor = calc.taxableVatTotalMinor;
          vatTotalCzkMinor = calc.vatTotalCzkMinor;
        } else {
          // Zdrojové zaokrouhlení řádků se liší (např. o 1 haléř): sestavíme rozpis DPH přímo
          // z uložených řádků a zdaněných odpočtů záloh přes sdílenou logiku § 37a(3) (včetně LIFO historického kurzu).
          const toCzkImp = (m: number) => convertMinorToCzk(m, impCurrency, rateNumeric, rateAmount);
          const byRate = new Map<
            number,
            { baseMinor: number; vatMinor: number; totalMinor: number }
          >();
          for (const it of inv.items) {
            const rate = inv.vatMode === "standard" ? it.vatRate : 0;
            const cur = byRate.get(rate) ?? { baseMinor: 0, vatMinor: 0, totalMinor: 0 };
            cur.baseMinor += it.subtotalMinor;
            cur.vatMinor += it.vatMinor;
            cur.totalMinor += it.totalMinor;
            byRate.set(rate, cur);
          }
          const normalizedDeductions =
            inv.vatMode === "standard"
              ? realDeductions
              : realDeductions.map((d) => ({ ...d, taxRate: 0 }));
          const { vatBreakdown: sourceBuckets } = applyAdvanceDeductionsToVatBuckets({
            supplyBuckets: byRate,
            advanceDeductions: normalizedDeductions,
            duzp: inv.duzp,
            currency: impCurrency,
            rateNumeric,
            rateAmount,
          });
          const sourceBaseSum = sourceBuckets.reduce((s, b) => s + b.baseMinor, 0);
          const sourceVatSum = sourceBuckets.reduce((s, b) => s + b.vatMinor, 0);
          const sourceSubtotalCzkSum = sourceBuckets.reduce((s, b) => s + b.baseCzkMinor, 0);
          const diffBaseSum = sourceBuckets.reduce((s, b) => s + b.differenceBaseMinor, 0);
          const diffVatSum = sourceBuckets.reduce((s, b) => s + b.differenceVatMinor, 0);
          const diffVatCzkSum = sourceBuckets.reduce((s, b) => s + b.differenceVatCzkMinor, 0);
          const dedGrossSum = realDeductions.reduce((s, d) => s + d.totalMinor, 0);
          const snap = buildVatBreakdownSnapshot(
            {
              ...calc,
              vatBreakdown: sourceBuckets,
              subtotalMinor: sourceBaseSum,
              vatTotalMinor: sourceVatSum,
              taxableSubtotalMinor: diffBaseSum,
              taxableVatTotalMinor: diffVatSum,
              proformaDeductionMinor: dedGrossSum || inv.proformaDeductionMinor,
              roundingMinor: inv.roundingMinor,
              totalMinor: inv.totalMinor,
              subtotalCzkMinor: sourceSubtotalCzkSum,
              vatTotalCzkMinor: diffVatCzkSum,
              totalCzkMinor: toCzkImp(inv.totalMinor),
            },
            fxMeta,
          );
          vatBreakdownJson = JSON.stringify(snap);
          if (subtotalMinor < sourceBaseSum) {
            subtotalMinor = sourceBaseSum;
          }
          subtotalCzkMinor = sourceSubtotalCzkSum;
          vatTotalMinor = diffVatSum;
          vatTotalCzkMinor = diffVatCzkSum;
        }
      }

      return {
        rows,
        hasRealDeductions: realDeductions.length > 0,
        vatBreakdownJson,
        subtotalMinor,
        subtotalCzkMinor,
        vatTotalMinor,
        vatTotalCzkMinor,
      };
    };

  // 6 + 7 + 7b-1. Atomický import faktur, položek, zálohových odpočtů, plateb, alokací a finalizace
  // historického zůstatku (`legacyPaidMinor`/`legacyPaidAt`) v JEDINÉ transakci pod zámkem firmy
  // a vzestupným zámkem všech dotčených existujících faktur (`ORDER BY id ASC FOR UPDATE`).
  // Nově importované faktury tak nejsou pod PostgreSQL MVCC viditelné žádné souběžné platbě ani
  // stornu dříve, než jsou kompletně zapsány jejich platby a zafixovaný zůstatek.
  if (shouldRunInvoices || shouldRunPayments) {
    type LockedInvRow = typeof invoices.$inferSelect;
    const CHUNK_SIZE = 5000;
    const preparedPayments = nonZeroPayments.map((p) => ({
      p,
      paymentId: deterministicImportUuid(companyId, "payment", p.externalId),
      allocId: deterministicImportUuid(companyId, "payment_alloc", p.externalId),
      candidateInvoiceId: p.invoiceExternalId
        ? (invoiceIdMap.get(p.invoiceExternalId) ??
          deterministicImportUuid(companyId, "invoice", p.invoiceExternalId))
        : null,
      normalizedPaidAt: p.paidAt ? p.paidAt.slice(0, 10) : p.paidAt,
    }));

    await db.transaction(async (tx) => {
      // Serializace souběžných importů dokladů a úhrad v rámci téže firmy
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${companyId}:import_payments`}, 0))`,
      );

      const allAllocIds = shouldRunPayments
        ? [...new Set(preparedPayments.map((rp) => rp.allocId))]
        : [];
      const preAllocRows: Array<{ id: string; invoiceId: string }> = [];
      for (let off = 0; off < allAllocIds.length; off += CHUNK_SIZE) {
        const chunk = allAllocIds.slice(off, off + CHUNK_SIZE);
        const rows = await tx
          .select({ id: paymentAllocations.id, invoiceId: paymentAllocations.invoiceId })
          .from(paymentAllocations)
          .where(inArray(paymentAllocations.id, chunk));
        preAllocRows.push(...rows);
      }

      const existingProformaIds = shouldRunInvoices
        ? (
            await tx
              .select({ id: invoices.id })
              .from(invoices)
              .where(and(eq(invoices.companyId, companyId), eq(invoices.docType, "proforma")))
          ).map((r) => r.id)
        : [];

      const referencedExternalInvoiceIds = shouldRunInvoices
        ? orderedInvoices.flatMap((inv) => [
            ...(inv.relatedExternalId ? [inv.relatedExternalId] : []),
            ...(inv.settledProformaExternalIds ?? []),
            ...(inv.advanceDeductions ?? []).flatMap((d) => [
              ...(d.sourceProformaExternalId ? [d.sourceProformaExternalId] : []),
              ...(d.sourceTaxDocumentExternalId ? [d.sourceTaxDocumentExternalId] : []),
            ]),
          ])
        : [];
      const referencedCandidateIds = referencedExternalInvoiceIds.map(
        (extId) => invoiceIdMap.get(extId) ?? deterministicImportUuid(companyId, "invoice", extId),
      );

      const allLockIds = [
        ...new Set([
          ...(shouldRunInvoices
            ? [...invoiceIdMap.values(), ...existingProformaIds, ...referencedCandidateIds]
            : []),
          ...(shouldRunPayments
            ? [
                ...preparedPayments
                  .map((rp) => rp.candidateInvoiceId)
                  .filter((v): v is string => Boolean(v)),
                ...preAllocRows.map((r) => r.invoiceId),
              ]
            : []),
        ]),
      ].sort();

      const lockedById = new Map<string, LockedInvRow>();
      for (let off = 0; off < allLockIds.length; off += CHUNK_SIZE) {
        const chunk = allLockIds.slice(off, off + CHUNK_SIZE);
        const lockedRows = await tx
          .select()
          .from(invoices)
          .where(and(eq(invoices.companyId, companyId), inArray(invoices.id, chunk)))
          .orderBy(asc(invoices.id))
          .for("update");
        for (const r of lockedRows) {
          lockedById.set(r.id, r);
        }
      }

      if (shouldRunInvoices) {
        // Track used (docType, number) pairs AND deterministic IDs uvnitř transakce pod zámky
        const existingRows = await tx
          .select({
            id: invoices.id,
            docType: invoices.docType,
            number: invoices.number,
            status: invoices.status,
            relatedDocumentId: invoices.relatedDocumentId,
          })
          .from(invoices)
          .where(eq(invoices.companyId, companyId));
        const existingByDocKey = new Map(
          existingRows.map((r) => [`${r.docType}:${r.number}`, r.id]),
        );
        const existingById = new Map(existingRows.map((r) => [r.id, r]));
        const lockedProformaIds = new Set<string>(existingProformaIds);

        const resolveImportInvoiceRef = (extId: string | null | undefined): string | null => {
          if (!extId) return null;
          const inBundle = invoiceIdMap.get(extId);
          if (inBundle) return inBundle;
          const detId = deterministicImportUuid(companyId, "invoice", extId);
          if (lockedById.has(detId) || existingById.has(detId)) {
            return detId;
          }
          return null;
        };
        const lookupDocMeta = (docId: string) =>
          lockedById.get(docId) ?? existingById.get(docId);

        for (const inv of orderedInvoices) {
          const id = invoiceIdMap.get(inv.externalId)!;
          let docNumber = inv.number;
          const resolvedRelatedId = resolveImportInvoiceRef(inv.relatedExternalId);
          const settledProformaRefs = buildSettledProformaRefs(
            inv,
            resolvedRelatedId,
            resolveImportInvoiceRef,
            lookupDocMeta,
          );

          const rateMilli = inv.exchangeRateMilli || 1000;
          const impCurrency = (inv.currency || "CZK").toUpperCase();
          const impRawRate =
            inv.exchangeRate && String(inv.exchangeRate).trim() !== ""
              ? Number(String(inv.exchangeRate).replace(",", "."))
              : NaN;
          const impRateAmount =
            inv.exchangeRateAmount && inv.exchangeRateAmount > 0 ? inv.exchangeRateAmount : 1;
          const hasExactForeignRate =
            impCurrency !== "CZK" &&
            Number.isFinite(impRawRate) &&
            impRawRate > 0 &&
            !(impRawRate === 1 && impRateAmount === 1 && rateMilli === 1000);
          const hasMilliForeignRate = impCurrency !== "CZK" && rateMilli !== 1000;
          const rateNumeric =
            impCurrency === "CZK"
              ? 1
              : hasExactForeignRate
                ? impRawRate
                : hasMilliForeignRate
                  ? rateMilli / 1000
                  : 0;
          const effectiveRateAmount =
            impCurrency === "CZK" ? 1 : hasExactForeignRate ? impRateAmount : 1;
          const exchangeRateStr =
            impCurrency === "CZK"
              ? "1"
              : hasExactForeignRate
                ? String(inv.exchangeRate).trim().replace(",", ".")
                : hasMilliForeignRate
                  ? (rateMilli / 1000).toFixed(4)
                  : "";
          const toImpCzk = (minor: number) =>
            convertMinorToCzk(minor, impCurrency, rateNumeric, effectiveRateAmount);
          const impVatRegime =
            inv.vatMode === "non_vat"
              ? ("non_vat" as const)
              : inv.vatMode === "reverse_charge"
                ? isNonCzechEuVatId(inv.customer.dic || "")
                  ? ("eu_service_rc" as const)
                  : ("domestic_rc_92a" as const)
                : ("domestic" as const);

          // Idempotentní lookup podle deterministického ID (funguje i pro dříve přejmenované `IMP-...` doklady)
          const existingByIdRow = existingById.get(id);
          if (existingByIdRow) {
            const [hasItem] = await tx
              .select({ id: invoiceItems.id })
              .from(invoiceItems)
              .where(eq(invoiceItems.invoiceId, id))
              .limit(1);
            if (!hasItem) report.imported.invoiceItems += await insertItems(tx, inv, id);
            if (
              inv.docType === "invoice" &&
              inv.status === "issued" &&
              (settledProformaRefs.length > 0 || (inv.advanceDeductions?.length ?? 0) > 0)
            ) {
              const lockedSettlement = lockedById.get(id);
              if (
                lockedSettlement &&
                lockedSettlement.docType === "invoice" &&
                lockedSettlement.status === "issued"
              ) {
                const pfIds = settledProformaRefs.map(([pfId]) => pfId);
                const lockedProformas = pfIds
                  .map((pfId) => lockedById.get(pfId))
                  .filter((r): r is LockedInvRow => Boolean(r && r.docType === "proforma"));
                let backfillConflict: string | null = null;
                const lockedPfIds: string[] = [];
                for (const pf of lockedProformas) {
                  const existingSettlement = await findIssuedSettlementForProforma(
                    tx,
                    companyId,
                    pf.id,
                  );
                  if (existingSettlement && existingSettlement.id !== id) {
                    backfillConflict = `Doplnění vazeb vyúčtovací faktury ${lockedSettlement.number} přeskočeno: záloha ${pf.number} je již vyúčtována fakturou č. ${existingSettlement.number}.`;
                    break;
                  }
                  lockedPfIds.push(pf.id);
                }
                if (backfillConflict) {
                  warnings.push(backfillConflict);
                } else {
                  const lockedPfSet = new Set(lockedPfIds);
                  const payload = await buildImportedDeductionPayload(tx, {
                    inv,
                    invoiceId: id,
                    settledProformaRefs,
                    lockedPfSet,
                    resolveRef: resolveImportInvoiceRef,
                    impCurrency,
                    rateNumeric,
                    rateAmount: effectiveRateAmount,
                    exchangeRateStr,
                    impVatRegime,
                  });
                  if (payload.rows.length > 0) {
                    const curDeds = await tx
                      .select({
                        id: invoiceAdvanceDeductions.id,
                        totalMinor: invoiceAdvanceDeductions.totalMinor,
                        sourceProformaId: invoiceAdvanceDeductions.sourceProformaId,
                        sourceTaxDocumentId: invoiceAdvanceDeductions.sourceTaxDocumentId,
                      })
                      .from(invoiceAdvanceDeductions)
                      .where(
                        and(
                          eq(invoiceAdvanceDeductions.companyId, companyId),
                          eq(invoiceAdvanceDeductions.invoiceId, id),
                        ),
                      );
                    const curDedById = new Map(curDeds.map((d) => [d.id, d]));
                    const hasExistingNonZero = curDeds.some((d) => d.totalMinor !== 0);
                    if (payload.hasRealDeductions && !hasExistingNonZero && curDeds.length > 0) {
                      const coveredByReal = new Set(
                        payload.rows
                          .filter((r) => (r.totalMinor ?? 0) !== 0 && r.sourceProformaId)
                          .map((r) => r.sourceProformaId!),
                      );
                      const staleZeroIds = curDeds
                        .filter(
                          (d) =>
                            d.totalMinor === 0 &&
                            d.sourceProformaId &&
                            coveredByReal.has(d.sourceProformaId),
                        )
                        .map((d) => d.id);
                      if (staleZeroIds.length > 0) {
                        await tx
                          .delete(invoiceAdvanceDeductions)
                          .where(
                            and(
                              eq(invoiceAdvanceDeductions.companyId, companyId),
                              inArray(invoiceAdvanceDeductions.id, staleZeroIds),
                            ),
                          );
                      }
                    }
                    for (const row of payload.rows) {
                      const curRow = curDedById.get(row.id);
                      if (curRow) {
                        const linkPatch: Partial<typeof invoiceAdvanceDeductions.$inferInsert> = {};
                        if (!curRow.sourceTaxDocumentId && row.sourceTaxDocumentId) {
                          linkPatch.sourceTaxDocumentId = row.sourceTaxDocumentId;
                        }
                        if (!curRow.sourceProformaId && row.sourceProformaId) {
                          linkPatch.sourceProformaId = row.sourceProformaId;
                        }
                        if (Object.keys(linkPatch).length > 0) {
                          await tx
                            .update(invoiceAdvanceDeductions)
                            .set(linkPatch)
                            .where(
                              and(
                                eq(invoiceAdvanceDeductions.companyId, companyId),
                                eq(invoiceAdvanceDeductions.id, curRow.id),
                              ),
                            );
                        }
                        continue;
                      }
                      if (hasExistingNonZero && (row.totalMinor ?? 0) !== 0) continue;
                      await tx.insert(invoiceAdvanceDeductions).values(row).onConflictDoNothing();
                    }
                  }
                  const invoiceBackfillPatch: Partial<typeof invoices.$inferInsert> = {};
                  if (!lockedSettlement.relatedDocumentId && resolvedRelatedId) {
                    invoiceBackfillPatch.relatedDocumentId = resolvedRelatedId;
                  }
                  if (
                    payload.rows.length > 0 &&
                    payload.vatBreakdownJson &&
                    !lockedSettlement.vatBreakdownJson
                  ) {
                    invoiceBackfillPatch.subtotalMinor = payload.subtotalMinor;
                    invoiceBackfillPatch.vatTotalMinor = payload.vatTotalMinor;
                    invoiceBackfillPatch.proformaDeductionMinor = inv.proformaDeductionMinor;
                    invoiceBackfillPatch.subtotalCzkMinor = payload.subtotalCzkMinor;
                    invoiceBackfillPatch.vatTotalCzkMinor = payload.vatTotalCzkMinor;
                    invoiceBackfillPatch.vatBreakdownJson = payload.vatBreakdownJson;
                  }
                  if (Object.keys(invoiceBackfillPatch).length > 0) {
                    invoiceBackfillPatch.updatedAt = now;
                    await tx
                      .update(invoices)
                      .set(invoiceBackfillPatch)
                      .where(and(eq(invoices.companyId, companyId), eq(invoices.id, id)));
                    lockedById.set(id, {
                      ...lockedSettlement,
                      ...invoiceBackfillPatch,
                    });
                  }
                  if (lockedPfIds.length > 0) {
                    await tx
                      .update(invoices)
                      .set({ quoteStatus: "converted", updatedAt: now })
                      .where(
                        and(
                          eq(invoices.companyId, companyId),
                          eq(invoices.docType, "proforma"),
                          inArray(invoices.id, lockedPfIds),
                        ),
                      );
                  }
                }
              }
            }
            report.skipped.invoices += 1;
            continue;
          }

          const docKey = `${inv.docType}:${docNumber}`;
          const existingId = existingByDocKey.get(docKey);
          if (existingId && existingId !== id) {
            // Collision within the same docType — disambiguate cleanly
            const disambiguated = `IMP-${docNumber}`;
            warnings.push(
              `Doklad ${docNumber} (${inv.docType}) měl kolizi čísla, uložen jako ${disambiguated}.`,
            );
            docNumber = disambiguated;
          }

          const bankSnap = inv.bank?.accountNumber || inv.bank?.iban ? inv.bank : bankFallback;
          const vs = inv.variableSymbol || extractVariableSymbol(docNumber);
          const spayd =
            bankSnap.iban && inv.totalMinor > 0
              ? buildSpayd({
                  iban: bankSnap.iban,
                  amountMinor: inv.totalMinor,
                  currency: inv.currency,
                  dueDate: inv.dueDate,
                  variableSymbol: vs,
                  constantSymbol: inv.constantSymbol,
                  message: `${docNumber}`,
                })
              : "";

          const recurringId =
            (inv.recurringExternalId ? recurringIdMap.get(inv.recurringExternalId) : null) ??
            invoiceToDetectedRecurring.get(inv.externalId) ??
            null;

          const effectivePaidMinor =
            inv.docType === "tax_document" && inv.paidMinor === 0 ? inv.totalMinor : inv.paidMinor;
          const effectivePaidAt =
            inv.paidAt ?? (inv.docType === "tax_document" ? inv.issueDate : null);

          const lockedPfIds: string[] = [];
          let conflictWarning: string | null = null;
          if (settledProformaRefs.length > 0) {
            const pfIds = settledProformaRefs.map(([pfId]) => pfId);
            const lockedProformas = pfIds
              .map((pfId) => lockedById.get(pfId))
              .filter((r): r is LockedInvRow => Boolean(r && r.docType === "proforma"));
            for (const pf of lockedProformas) {
              const existingSettlement = await findIssuedSettlementForProforma(
                tx,
                companyId,
                pf.id,
              );
              if (existingSettlement && existingSettlement.id !== id) {
                conflictWarning = `Vyúčtovací faktura ${docNumber} přeskočena: zálohová faktura ${pf.number} již byla mezitím vyúčtována fakturou č. ${existingSettlement.number}.`;
                break;
              }
              lockedPfIds.push(pf.id);
            }
          }
          if (conflictWarning) {
            // Doklad nebyl vložen — odstraníme z mapy, aby kroky 7/9/10 nevložily neexistující FK!
            invoiceIdMap.delete(inv.externalId);
            warnings.push(conflictWarning);
            report.skipped.invoices += 1;
            continue;
          }

          const lockedPfSet = new Set(lockedPfIds);
          const deductionPayload =
            inv.docType === "invoice" &&
            inv.status === "issued" &&
            (lockedPfIds.length > 0 || (inv.advanceDeductions?.length ?? 0) > 0)
              ? await buildImportedDeductionPayload(tx, {
                  inv,
                  invoiceId: id,
                  settledProformaRefs,
                  lockedPfSet,
                  resolveRef: resolveImportInvoiceRef,
                  impCurrency,
                  rateNumeric,
                  rateAmount: effectiveRateAmount,
                  exchangeRateStr,
                  impVatRegime,
                })
              : null;

          const headerSubtotalMinor = deductionPayload?.subtotalMinor ?? inv.subtotalMinor;
          const headerSubtotalCzkMinor =
            deductionPayload?.subtotalCzkMinor ?? toImpCzk(headerSubtotalMinor);
          const headerVatTotalMinor = deductionPayload?.vatTotalMinor ?? inv.vatTotalMinor;
          const headerVatTotalCzkMinor =
            deductionPayload?.vatTotalCzkMinor ?? toImpCzk(headerVatTotalMinor);

          const header = await tx
            .insert(invoices)
            .values({
              id,
              companyId,
              sequenceId: inv.sequenceExternalId
                ? (seqIdMap.get(inv.sequenceExternalId) ?? null)
                : null,
              contactId: resolveContactId(inv.contactExternalId, inv.customer),
              docType: inv.docType,
              number: docNumber,
              status: inv.status,
              quoteStatus: inv.quoteStatus,
              description: inv.description,
              issueDate: inv.issueDate,
              duzp: inv.duzp,
              dueDate: inv.dueDate,
              paymentMethod: inv.paymentMethod || "bank_transfer",
              variableSymbol: vs,
              constantSymbol: inv.constantSymbol,
              orderNumber: inv.orderNumber,
              discountPercent: inv.discountPercent,
              currency: impCurrency,
              exchangeRateMilli: rateMilli,
              exchangeRate: exchangeRateStr,
              exchangeRateAmount: effectiveRateAmount,
              exchangeRateSource: impCurrency === "CZK" ? "czk" : "import",
              printLanguage: inv.printLanguage,
              priceType: inv.priceType,
              vatMode: inv.vatMode,
              vatRegime: impVatRegime,
              roundToWhole: inv.roundToWhole,
              showQr: Boolean(bankSnap.iban),
              noteBefore: inv.noteBefore,
              noteAfter: inv.noteAfter,
              tagsJson: JSON.stringify(inv.tags),
              relatedDocumentId: resolvedRelatedId,
              proformaDeductionMinor: inv.proformaDeductionMinor,
              recurringId,
              exportedAt: inv.exportedAt,
              supplierSnapshotJson: JSON.stringify(inv.supplier ?? supplierFallback),
              customerSnapshotJson: JSON.stringify(inv.customer),
              bankSnapshotJson: JSON.stringify(bankSnap),
              subtotalMinor: headerSubtotalMinor,
              vatTotalMinor: headerVatTotalMinor,
              roundingMinor: inv.roundingMinor,
              totalMinor: inv.totalMinor,
              subtotalCzkMinor: headerSubtotalCzkMinor,
              vatTotalCzkMinor: headerVatTotalCzkMinor,
              totalCzkMinor: toImpCzk(inv.totalMinor),
              vatBreakdownJson: deductionPayload?.vatBreakdownJson ?? null,
              paidMinor: effectivePaidMinor,
              legacyPaidMinor: effectivePaidMinor === 0 ? 0 : null,
              legacyPaidAt: null,
              pendingImportPaidMinor: shouldRunPayments ? 0 : Math.abs(effectivePaidMinor),
              spaydString: spayd,
              issuedAt: inv.status === "issued" ? `${inv.issueDate}T00:00:00.000Z` : null,
              paidAt: effectivePaidAt ? `${effectivePaidAt}T00:00:00.000Z` : null,
              createdAt: now,
              updatedAt: now,
            })
            .onConflictDoNothing()
            .returning();

          if (header.length === 0) {
            const [actuallyExists] = await tx
              .select({ id: invoices.id })
              .from(invoices)
              .where(and(eq(invoices.companyId, companyId), eq(invoices.id, id)))
              .limit(1);
            if (!actuallyExists) {
              invoiceIdMap.delete(inv.externalId);
            }
            report.skipped.invoices += 1;
            continue;
          }

          const insertedRow = header[0];
          lockedById.set(insertedRow.id, insertedRow);
          if (insertedRow.docType === "proforma") {
            lockedProformaIds.add(insertedRow.id);
          }

          report.imported.invoiceItems += await insertItems(tx, inv, id);
          if (deductionPayload && deductionPayload.rows.length > 0) {
            for (const row of deductionPayload.rows) {
              await tx.insert(invoiceAdvanceDeductions).values(row).onConflictDoNothing();
            }
          }
          if (lockedPfIds.length > 0) {
            await tx
              .update(invoices)
              .set({ quoteStatus: "converted", updatedAt: now })
              .where(
                and(
                  eq(invoices.companyId, companyId),
                  eq(invoices.docType, "proforma"),
                  inArray(invoices.id, lockedPfIds),
                ),
              );
          }

          existingByDocKey.set(`${inv.docType}:${docNumber}`, id);
          existingById.set(id, {
            id,
            docType: inv.docType,
            number: docNumber,
            status: inv.status,
            relatedDocumentId: resolvedRelatedId,
          });
          report.imported.invoices += 1;
        }

        // Atomické sjednocení příznaku quoteStatus pouze pro předem zamčené/právě vložené zálohy
        const proformaIdsToSync = [...lockedProformaIds];
        for (let off = 0; off < proformaIdsToSync.length; off += CHUNK_SIZE) {
          const chunk = proformaIdsToSync.slice(off, off + CHUNK_SIZE);
          await tx
            .update(invoices)
            .set({
              quoteStatus: sql`CASE WHEN EXISTS (
                SELECT 1 FROM invoices s
                WHERE s.company_id = ${invoices.companyId}
                  AND s.doc_type = 'invoice'
                  AND s.status = 'issued'
                  AND s.related_document_id = ${invoices.id}
              ) OR EXISTS (
                SELECT 1 FROM invoice_advance_deductions d
                INNER JOIN invoices s ON s.id = d.invoice_id
                WHERE d.company_id = ${invoices.companyId}
                  AND s.company_id = ${invoices.companyId}
                  AND s.status = 'issued'
                  AND d.source_proforma_id = ${invoices.id}
              ) THEN 'converted' ELSE 'open' END`,
              updatedAt: now,
            })
            .where(
              and(
                eq(invoices.companyId, companyId),
                eq(invoices.docType, "proforma"),
                inArray(invoices.id, chunk),
              ),
            );
        }
      }

      if (shouldRunPayments) {
        // ID vystavených vyúčtovacích faktur z tohoto importního balíčku (pro rozlišení historických
        // zálohových plateb v balíčku od souběžného lokálního vyúčtování, které doběhlo mimo import).
        const importedIssuedInvoiceIds = new Set(
          bundle.invoices
            .filter((inv) => inv.docType === "invoice" && inv.status === "issued")
            .map((inv) =>
              shouldRunInvoices
                ? invoiceIdMap.get(inv.externalId)
                : deterministicImportUuid(companyId, "invoice", inv.externalId),
            )
            .filter((v): v is string => Boolean(v)),
        );

        const resolvedPayments = preparedPayments.map((rp) => {
          const linkedInvoiceId =
            rp.candidateInvoiceId && lockedById.has(rp.candidateInvoiceId)
              ? rp.candidateInvoiceId
              : null;
          if (linkedInvoiceId && rp.p.invoiceExternalId) {
            invoiceIdMap.set(rp.p.invoiceExternalId, linkedInvoiceId);
          }
          return {
            p: rp.p,
            paymentId: rp.paymentId,
            allocId: rp.allocId,
            linkedInvoiceId,
            normalizedPaidAt: rp.normalizedPaidAt,
          };
        });
        const pendingLegacySeedIds = shouldRunInvoices ? [...invoiceIdMap.values()] : [];
        const hydratedPendingLegacyInvoiceIds = new Set<string>();
        const hydratedImportedNetByInvId = new Map<string, number>();

        const isPaymentAllocationProtected = async (
          paymentId: string,
          targetInv: LockedInvRow,
          opts?: { dateOnlyFrom?: string },
        ): Promise<string | null> => {
          const [directTd] = await tx
            .select({ number: invoices.number })
            .from(invoices)
            .where(
              and(
                eq(invoices.companyId, companyId),
                eq(invoices.sourcePaymentId, paymentId),
                eq(invoices.status, "issued"),
              ),
            )
            .limit(1);
          if (directTd) {
            return `navázaný daňový doklad č. ${directTd.number}`;
          }
          if (targetInv.docType === "proforma") {
            const settled = await findIssuedSettlementForProforma(tx, companyId, targetInv.id);
            if (settled) {
              return `vyúčtovací faktura č. ${settled.number}`;
            }
            const pfTds = await tx
              .select({ number: invoices.number, duzp: invoices.duzp })
              .from(invoices)
              .where(
                and(
                  eq(invoices.companyId, companyId),
                  eq(invoices.relatedDocumentId, targetInv.id),
                  eq(invoices.docType, "tax_document"),
                  eq(invoices.status, "issued"),
                ),
              );
            if (pfTds.length > 0) {
              // Při pouhé opravě data nenavázané platby povolíme přepis tehdy, pokud stávající datum
              // platby neodpovídalo žádnému vystavenému DD zálohy (typicky oprava `date_mismatch` pro krok 7b-2).
              if (opts?.dateOnlyFrom) {
                const matchedTd = pfTds.find((td) => td.duzp.slice(0, 10) === opts.dateOnlyFrom);
                if (matchedTd) {
                  return `daňový doklad zálohy č. ${matchedTd.number}`;
                }
              } else {
                return `daňový doklad zálohy č. ${pfTds[0].number}`;
              }
            }
          }
          return null;
        };

        const applyReconciledHeader = async (
          targetInv: LockedInvRow,
          before: { netAllocMinor: number; latestPrimaryPaidAt: string | null },
          deferIfPendingLegacy = false,
        ) => {
          // Odklad do finalizace 7b-1 (v téže transakci!) je povolen pro iniciální hydrataci /
          // nezměněný retry / opravu data na faktuře s `legacyPaidMinor === null` nebo s dosud
          // nepohlceným 2fázovým zůstatkem `pendingImportPaidMinor > 0`. Při odpojení, odebrání
          // z původní faktury, změně částky nebo směru srovnáme hlavičku okamžitě.
          if (
            deferIfPendingLegacy &&
            (targetInv.legacyPaidMinor === null || targetInv.pendingImportPaidMinor > 0)
          ) {
            hydratedPendingLegacyInvoiceIds.add(targetInv.id);
            return;
          }

          const primaryDir = targetInv.totalMinor < 0 ? "out" : "in";
          const after = await computeInvoiceAllocationSummary(tx, companyId, targetInv.id, primaryDir);
          const legacy = resolveLegacyPaidSnapshot(targetInv, before.netAllocMinor);
          const computed = computeReconciledPaidState({
            inv: targetInv,
            legacyMinor: legacy.legacyMinor,
            legacyPaidAt: legacy.legacyPaidAt,
            after,
          });
          const nextPaidAt = formatPaidAtIso(computed.paidAt);
          const nextLegacyPaidAt = formatPaidAtIso(legacy.legacyPaidAt);

          if (
            computed.paidMinor !== targetInv.paidMinor ||
            nextPaidAt !== targetInv.paidAt ||
            legacy.legacyMinor !== targetInv.legacyPaidMinor ||
            nextLegacyPaidAt !== targetInv.legacyPaidAt
          ) {
            await tx
              .update(invoices)
              .set({
                paidMinor: computed.paidMinor,
                paidAt: nextPaidAt,
                legacyPaidMinor: legacy.legacyMinor,
                legacyPaidAt: nextLegacyPaidAt,
                updatedAt: now,
              })
              .where(and(eq(invoices.id, targetInv.id), eq(invoices.companyId, companyId)));
            lockedById.set(targetInv.id, {
              ...targetInv,
              paidMinor: computed.paidMinor,
              paidAt: nextPaidAt,
              legacyPaidMinor: legacy.legacyMinor,
              legacyPaidAt: nextLegacyPaidAt,
            });
          }
        };

        const runOnePayment = async (rp: (typeof resolvedPayments)[number]) => {
          const { p, paymentId, allocId, linkedInvoiceId, normalizedPaidAt } = rp;
          const payCur = (p.currency || "CZK").trim().toUpperCase();

          if (!linkedInvoiceId) {
            // KRITICKÉ: Destruktivní odpárování existující alokace smí proběhnout VÝHRADNĚ tehdy,
            // když zdrojový záznam explicitně udává `p.invoiceExternalId === null`.
            if (p.invoiceExternalId !== null) {
              const inserted = await tx
                .insert(payments)
                .values({
                  id: paymentId,
                  companyId,
                  direction: p.direction,
                  amountMinor: Math.abs(p.amountMinor),
                  currency: payCur,
                  paidAt: normalizedPaidAt,
                  method: p.method || "bank_transfer",
                  variableSymbol: p.variableSymbol,
                  originInvoiceId: null,
                  counterpartySnapshotJson: "",
                  note: p.note,
                  createdAt: now,
                })
                .onConflictDoNothing()
                .returning({ id: payments.id });
              if (inserted.length > 0) report.imported.payments += 1;
              return;
            }

            const [curAlloc] = await tx
              .select({ invoiceId: paymentAllocations.invoiceId })
              .from(paymentAllocations)
              .where(eq(paymentAllocations.id, allocId))
              .limit(1);

            if (!curAlloc) {
              const inserted = await tx
                .insert(payments)
                .values({
                  id: paymentId,
                  companyId,
                  direction: p.direction,
                  amountMinor: Math.abs(p.amountMinor),
                  currency: payCur,
                  paidAt: normalizedPaidAt,
                  method: p.method || "bank_transfer",
                  variableSymbol: p.variableSymbol,
                  originInvoiceId: null,
                  counterpartySnapshotJson: "",
                  note: p.note,
                  createdAt: now,
                })
                .onConflictDoNothing()
                .returning({ id: payments.id });
              if (inserted.length > 0) report.imported.payments += 1;
              return;
            }

            const lockedOld = lockedById.get(curAlloc.invoiceId);
            if (!lockedOld) return;

            const protectedBy = await isPaymentAllocationProtected(paymentId, lockedOld);
            if (protectedBy) {
              warnings.push(
                `Platba ${p.externalId} nebyla odpárována při opakovaném importu: chráněno navázaným dokladem (${protectedBy}).`,
              );
              return;
            }

            const primaryDirOld = lockedOld.totalMinor < 0 ? "out" : "in";
            const beforeOld = await computeInvoiceAllocationSummary(
              tx,
              companyId,
              lockedOld.id,
              primaryDirOld,
            );
            const [otherAllocOnUnlink] = await tx
              .select({ id: paymentAllocations.id })
              .from(paymentAllocations)
              .where(
                and(
                  eq(paymentAllocations.paymentId, paymentId),
                  ne(paymentAllocations.id, allocId),
                ),
              )
              .limit(1);
            await tx.delete(paymentAllocations).where(eq(paymentAllocations.id, allocId));
            if (otherAllocOnUnlink) {
              await tx
                .update(payments)
                .set({
                  originInvoiceId: null,
                  counterpartySnapshotJson: "",
                })
                .where(
                  and(
                    eq(payments.id, paymentId),
                    eq(payments.companyId, companyId),
                    eq(payments.originInvoiceId, lockedOld.id),
                  ),
                );
            } else {
              await tx
                .update(payments)
                .set({
                  direction: p.direction,
                  amountMinor: Math.abs(p.amountMinor),
                  currency: payCur,
                  paidAt: normalizedPaidAt,
                  originInvoiceId: null,
                  counterpartySnapshotJson: "",
                })
                .where(and(eq(payments.id, paymentId), eq(payments.companyId, companyId)));
            }
            await applyReconciledHeader(lockedOld, beforeOld);
            return;
          }

          const lockedInv = lockedById.get(linkedInvoiceId);
          if (!lockedInv) return;

          const invCur = (lockedInv.currency || "CZK").trim().toUpperCase();
          const [[curPay], [curAlloc]] = await Promise.all([
            tx
              .select({
                id: payments.id,
                direction: payments.direction,
                amountMinor: payments.amountMinor,
                currency: payments.currency,
                paidAt: payments.paidAt,
              })
              .from(payments)
              .where(and(eq(payments.id, paymentId), eq(payments.companyId, companyId)))
              .limit(1),
            tx
              .select({
                invoiceId: paymentAllocations.invoiceId,
                amountMinor: paymentAllocations.amountMinor,
              })
              .from(paymentAllocations)
              .where(eq(paymentAllocations.id, allocId))
              .limit(1),
          ]);

          // Stornovaný doklad, koncept ani doklad v jiné měně nesmí přijmout alokaci úhrady —
          // platbu uložíme bez alokace a přidáme varování.
          if (lockedInv.status === "cancelled" || lockedInv.status === "draft" || payCur !== invCur) {
            const insertedUnalloc = await tx
              .insert(payments)
              .values({
                id: paymentId,
                companyId,
                direction: p.direction,
                amountMinor: Math.abs(p.amountMinor),
                currency: payCur,
                paidAt: normalizedPaidAt,
                method: p.method || "bank_transfer",
                variableSymbol: p.variableSymbol,
                originInvoiceId: null,
                counterpartySnapshotJson: "",
                note: p.note,
                createdAt: now,
              })
              .onConflictDoNothing()
              .returning({ id: payments.id });
            const isImported = insertedUnalloc.length > 0;
            if (isImported) report.imported.payments += 1;
            const reasonText =
              lockedInv.status === "cancelled"
                ? "doklad je stornován"
                : lockedInv.status === "draft"
                  ? "doklad je stále ve stavu konceptu"
                  : `nesoulad měny (${payCur}!=${invCur})`;
            warnings.push(
              isImported
                ? `Platba ${p.externalId} byla uložena jako nespárovaná: cílový doklad č. ${lockedInv.number} (${reasonText}).`
                : `Platba ${p.externalId} nebyla přiřazena k cílovému dokladu č. ${lockedInv.number}: ${reasonText}.`,
            );
            return;
          }

          const isChangingCurrency = Boolean(
            curPay && curPay.currency.trim().toUpperCase() !== payCur,
          );
          const targetAmountMinor = Math.abs(p.amountMinor);
          const isMovingAllocation = Boolean(curAlloc && curAlloc.invoiceId !== lockedInv.id);
          const isChangingDirection = Boolean(curPay && curPay.direction !== p.direction);
          const isChangingDate = Boolean(
            curPay && normalizedPaidAt && curPay.paidAt.slice(0, 10) !== normalizedPaidAt,
          );
          const hasIntentionalAllocCap = Boolean(
            curPay &&
              curAlloc &&
              curAlloc.amountMinor < curPay.amountMinor &&
              curPay.amountMinor === targetAmountMinor,
          );
          const isChangingAmount = Boolean(
            curAlloc &&
              !hasIntentionalAllocCap &&
              (curAlloc.amountMinor !== targetAmountMinor ||
                (curPay && curPay.amountMinor !== targetAmountMinor)),
          );

          const effectiveAllocMinor =
            hasIntentionalAllocCap && curAlloc ? curAlloc.amountMinor : targetAmountMinor;
          let hasOtherAllocOnPayment = false;
          let otherAllocSumMinor = 0;
          if (curPay) {
            const otherAllocs = await tx
              .select({ amountMinor: paymentAllocations.amountMinor })
              .from(paymentAllocations)
              .where(
                and(
                  eq(paymentAllocations.paymentId, paymentId),
                  ne(paymentAllocations.id, allocId),
                ),
              );
            hasOtherAllocOnPayment = otherAllocs.length > 0;
            otherAllocSumMinor = otherAllocs.reduce((acc, a) => acc + a.amountMinor, 0);
          }
          if (hasOtherAllocOnPayment && curPay) {
            if (isChangingCurrency) {
              warnings.push(
                `Platba ${p.externalId} nebyla přiřazena k cílovému dokladu č. ${lockedInv.number}: nesoulad měny (${curPay.currency}!=${invCur}).`,
              );
              return;
            }
            if (
              isChangingDirection ||
              isChangingAmount ||
              isChangingDate ||
              curPay.amountMinor !== targetAmountMinor ||
              otherAllocSumMinor + effectiveAllocMinor > curPay.amountMinor
            ) {
              warnings.push(
                `Platba ${p.externalId} nebyla upravena při opakovaném importu: platba má další ruční alokace na jiném dokladu.`,
              );
              return;
            }
          }

          if (isMovingAllocation && curAlloc) {
            const curInv = lockedById.get(curAlloc.invoiceId);
            let movedToIssuedSettlement = false;
            if (
              lockedInv.docType === "proforma" &&
              curInv?.docType === "invoice" &&
              curInv.status === "issued"
            ) {
              const pfSettled = await findIssuedSettlementForProforma(tx, companyId, lockedInv.id);
              movedToIssuedSettlement = Boolean(pfSettled && pfSettled.id === curInv.id);
            }
            if (!curInv || movedToIssuedSettlement) {
              return;
            }
            const protectedOld = await isPaymentAllocationProtected(paymentId, curInv);
            if (protectedOld) {
              warnings.push(
                `Platba ${p.externalId} nebyla přesunuta ani upravena při opakovaném importu: chráněno navázaným dokladem (${protectedOld}).`,
              );
              return;
            }
          } else if (
            (isChangingDirection || isChangingAmount || isChangingDate || isChangingCurrency) &&
            curAlloc
          ) {
            const curInv = lockedById.get(curAlloc.invoiceId);
            if (curInv) {
              const isDateOnlyChange =
                isChangingDate &&
                !isChangingDirection &&
                !isChangingAmount &&
                !isChangingCurrency &&
                Boolean(curPay);
              const protectedCur = await isPaymentAllocationProtected(
                paymentId,
                curInv,
                isDateOnlyChange ? { dateOnlyFrom: curPay!.paidAt.slice(0, 10) } : undefined,
              );
              if (protectedCur) {
                warnings.push(
                  `Platba ${p.externalId} nebyla přesunuta ani upravena při opakovaném importu: chráněno navázaným dokladem (${protectedCur}).`,
                );
                return;
              }
            }
          }

          const isUnchangedExistingAlloc = Boolean(
            curPay &&
              curAlloc &&
              !isMovingAllocation &&
              !isChangingDirection &&
              !isChangingAmount &&
              !isChangingDate &&
              !isChangingCurrency,
          );

          if (lockedInv.docType === "proforma" && !isUnchangedExistingAlloc) {
            const settled = await findIssuedSettlementForProforma(tx, companyId, lockedInv.id);
            if (settled) {
              const settledDuzp = settled.duzp.slice(0, 10);
              let isConcurrentExternalSettlement = false;
              if (!importedIssuedInvoiceIds.has(settled.id)) {
                const [localIssuedAudit] = await tx
                  .select({ id: documentAuditEvents.id })
                  .from(documentAuditEvents)
                  .where(
                    and(
                      eq(documentAuditEvents.companyId, companyId),
                      eq(documentAuditEvents.docKind, "invoice"),
                      eq(documentAuditEvents.documentId, settled.id),
                      eq(documentAuditEvents.action, "issued"),
                    ),
                  )
                  .limit(1);
                isConcurrentExternalSettlement = Boolean(localIssuedAudit);
              }
              const isAfterSettlementDuzp = Boolean(
                normalizedPaidAt && settledDuzp && normalizedPaidAt > settledDuzp,
              );
              if (isConcurrentExternalSettlement || isAfterSettlementDuzp) {
                warnings.push(
                  `Platba ${p.externalId} nebyla přiřazena k již vyúčtované zálohové faktuře (vyúčtováno fakturou č. ${settled.number}).`,
                );
                return;
              }
            }
          }

          const primaryDirTarget = lockedInv.totalMinor < 0 ? "out" : "in";
          const beforeTarget = await computeInvoiceAllocationSummary(
            tx,
            companyId,
            lockedInv.id,
            primaryDirTarget,
          );
          const oldInv =
            isMovingAllocation && curAlloc ? lockedById.get(curAlloc.invoiceId) : undefined;
          const beforeOld = oldInv
            ? await computeInvoiceAllocationSummary(
                tx,
                companyId,
                oldInv.id,
                oldInv.totalMinor < 0 ? "out" : "in",
              )
            : null;

          const insertedPay = await tx
            .insert(payments)
            .values({
              id: paymentId,
              companyId,
              direction: p.direction,
              amountMinor: targetAmountMinor,
              currency: payCur,
              paidAt: normalizedPaidAt,
              method: p.method || "bank_transfer",
              variableSymbol: p.variableSymbol,
              originInvoiceId: lockedInv.id,
              counterpartySnapshotJson: lockedInv.customerSnapshotJson,
              note: p.note,
              createdAt: now,
            })
            .onConflictDoNothing()
            .returning({ id: payments.id });

          const insertedAlloc = await tx
            .insert(paymentAllocations)
            .values({
              id: allocId,
              paymentId,
              invoiceId: lockedInv.id,
              amountMinor: targetAmountMinor,
              createdAt: now,
            })
            .onConflictDoNothing()
            .returning({ id: paymentAllocations.id });

          if (insertedAlloc.length > 0 && lockedInv.pendingImportPaidMinor > 0) {
            const delta = p.direction === primaryDirTarget ? targetAmountMinor : -targetAmountMinor;
            hydratedImportedNetByInvId.set(
              lockedInv.id,
              (hydratedImportedNetByInvId.get(lockedInv.id) ?? 0) + delta,
            );
          }

          if (insertedAlloc.length === 0 && (isMovingAllocation || isChangingAmount)) {
            await tx
              .update(paymentAllocations)
              .set({ invoiceId: lockedInv.id, amountMinor: effectiveAllocMinor })
              .where(eq(paymentAllocations.id, allocId));
          }
          if (insertedPay.length === 0 && !hasOtherAllocOnPayment) {
            await tx
              .update(payments)
              .set({
                direction: p.direction,
                amountMinor: targetAmountMinor,
                currency: payCur,
                paidAt: normalizedPaidAt,
                originInvoiceId: lockedInv.id,
                counterpartySnapshotJson: lockedInv.customerSnapshotJson,
              })
              .where(and(eq(payments.id, paymentId), eq(payments.companyId, companyId)));
          }

          const deferTargetPendingLegacy =
            !isChangingAmount &&
            !isChangingDirection &&
            (!curAlloc || isMovingAllocation || isUnchangedExistingAlloc || isChangingDate);
          await applyReconciledHeader(lockedInv, beforeTarget, deferTargetPendingLegacy);
          if (oldInv && beforeOld) {
            await applyReconciledHeader(oldInv, beforeOld, false);
          }

          if (insertedPay.length > 0 || insertedAlloc.length > 0) {
            report.imported.payments += 1;
          }
        };

        for (const rp of resolvedPayments) {
          await runOnePayment(rp);
        }

        // 7b-1 (ve STEJNÉ transakci pod již drženými zámky!): finalizace `legacyPaidMinor`
        // a případné pohlcení 2fázového `pendingImportPaidMinor` bez dvojího započtení lokální úhrady
        const pendingLegacyFinalIds = [
          ...new Set([...pendingLegacySeedIds, ...hydratedPendingLegacyInvoiceIds]),
        ].sort();
        for (const invId of pendingLegacyFinalIds) {
          const row = lockedById.get(invId);
          if (!row) continue;
          if (row.legacyPaidMinor === null) {
            const primaryDir = row.totalMinor < 0 ? "out" : "in";
            const summary = await computeInvoiceAllocationSummary(tx, companyId, row.id, primaryDir);
            const legMinor = deriveLegacyUnallocatedMinor(row.paidMinor, summary.netAllocMinor);
            const legPaidAt = legMinor > 0 ? formatPaidAtIso(row.paidAt) : null;
            const computed = computeReconciledPaidState({
              inv: row,
              legacyMinor: legMinor,
              legacyPaidAt: legPaidAt,
              after: summary,
            });
            const nextPaidAt = formatPaidAtIso(computed.paidAt);
            const nextPending = Math.max(0, Math.min(row.pendingImportPaidMinor, legMinor));
            await tx
              .update(invoices)
              .set({
                paidMinor: computed.paidMinor,
                paidAt: nextPaidAt,
                legacyPaidMinor: legMinor,
                legacyPaidAt: legPaidAt,
                pendingImportPaidMinor: nextPending,
                updatedAt: now,
              })
              .where(and(eq(invoices.companyId, companyId), eq(invoices.id, row.id)));
          } else if (row.pendingImportPaidMinor > 0) {
            const primaryDir = row.totalMinor < 0 ? "out" : "in";
            const summary = await computeInvoiceAllocationSummary(tx, companyId, row.id, primaryDir);
            const newlyHydratedNet = Math.max(0, hydratedImportedNetByInvId.get(row.id) ?? 0);
            const absorbed = Math.min(
              row.legacyPaidMinor,
              row.pendingImportPaidMinor,
              newlyHydratedNet,
            );
            const legMinor = Math.max(0, row.legacyPaidMinor - absorbed);
            const nextPending = Math.max(0, row.pendingImportPaidMinor - absorbed);
            const legPaidAt = legMinor > 0 ? formatPaidAtIso(row.legacyPaidAt ?? row.paidAt) : null;
            const computed = computeReconciledPaidState({
              inv: row,
              legacyMinor: legMinor,
              legacyPaidAt: legPaidAt,
              after: summary,
            });
            const nextPaidAt = formatPaidAtIso(computed.paidAt);
            await tx
              .update(invoices)
              .set({
                paidMinor: computed.paidMinor,
                paidAt: nextPaidAt,
                legacyPaidMinor: legMinor,
                legacyPaidAt: legPaidAt,
                pendingImportPaidMinor: nextPending,
                updatedAt: now,
              })
              .where(and(eq(invoices.companyId, companyId), eq(invoices.id, row.id)));
          }
        }
      }
    });
  }

  // Pomocné resolvery pro kroky 7b-2, 9 a 10 (i při částečných / selektivních importech,
  // kdy cílová faktura nebo nákup již existují v DB pod deterministickým ID ze staršího běhu).
  const resolveExistingInvoiceId = async (externalId: string | null | undefined): Promise<string | null> => {
    if (!externalId) return null;
    const mapped = invoiceIdMap.get(externalId);
    if (mapped) return mapped;
    const candidateId = deterministicImportUuid(companyId, "invoice", externalId);
    const [found] = await db
      .select({ id: invoices.id })
      .from(invoices)
      .where(and(eq(invoices.companyId, companyId), eq(invoices.id, candidateId)))
      .limit(1);
    if (found) {
      invoiceIdMap.set(externalId, found.id);
      return found.id;
    }
    return null;
  };

  const resolveExistingPurchaseId = async (externalId: string | null | undefined): Promise<string | null> => {
    if (!externalId) return null;
    const mapped = purchaseIdMap.get(externalId);
    if (mapped) return mapped;
    const candidateId = deterministicImportUuid(companyId, "purchase", externalId);
    const [found] = await db
      .select({ id: purchases.id })
      .from(purchases)
      .where(and(eq(purchases.companyId, companyId), eq(purchases.id, candidateId)))
      .limit(1);
    if (found) {
      purchaseIdMap.set(externalId, found.id);
      return found.id;
    }
    return null;
  };

  // 7b-2. Propojení importovaných daňových dokladů k přijaté platbě se zdrojovou platbou (`sourcePaymentId`)
  // po zapsání plateb a finalizaci zůstatků, v jednotném zámkovém pořadí [faktury -> platba] s ověřením slotů.
  if (bundle.invoices.length > 0) {
    for (const inv of bundle.invoices) {
      if (inv.docType !== "tax_document" || !inv.sourcePaymentExternalId) continue;
      const tdId = await resolveExistingInvoiceId(inv.externalId);
      if (!tdId) continue;
      const candidatePayId = deterministicImportUuid(
        companyId,
        "payment",
        inv.sourcePaymentExternalId,
      );
      const [tdMeta] = await db
        .select({
          id: invoices.id,
          docType: invoices.docType,
          status: invoices.status,
          relatedDocumentId: invoices.relatedDocumentId,
          sourcePaymentId: invoices.sourcePaymentId,
        })
        .from(invoices)
        .where(and(eq(invoices.companyId, companyId), eq(invoices.id, tdId)))
        .limit(1);
      if (
        !tdMeta ||
        tdMeta.docType !== "tax_document" ||
        tdMeta.status !== "issued" ||
        tdMeta.sourcePaymentId ||
        !tdMeta.relatedDocumentId
      ) {
        continue;
      }

      let linkResult: "linked" | "skip" | "conflict" | "slot_mismatch" | "date_mismatch" | "no_alloc" =
        "skip";
      try {
        linkResult = await db.transaction(async (tx) => {
          // Zámkové pořadí shodné s `reverseInvoicePayment` i `cancelIssuedDocument`: nejprve faktury
          // v deterministickém pořadí podle ID (proforma + daňový doklad), teprve poté řádek platby.
          const lockInvoiceIds = [...new Set([tdMeta.relatedDocumentId!, tdId])].sort();
          const lockedInvRows = await tx
            .select()
            .from(invoices)
            .where(and(eq(invoices.companyId, companyId), inArray(invoices.id, lockInvoiceIds)))
            .orderBy(asc(invoices.id))
            .for("update");
          const lockedById = new Map(lockedInvRows.map((r) => [r.id, r]));
          const tdRow = lockedById.get(tdId);
          const pfRow = lockedById.get(tdMeta.relatedDocumentId!);
          if (
            !tdRow ||
            !pfRow ||
            tdRow.docType !== "tax_document" ||
            tdRow.status !== "issued" ||
            tdRow.sourcePaymentId ||
            tdRow.relatedDocumentId !== pfRow.id
          ) {
            return "skip" as const;
          }

          const [lockedPay] = await tx
            .select({ id: payments.id, direction: payments.direction, paidAt: payments.paidAt })
            .from(payments)
            .where(and(eq(payments.companyId, companyId), eq(payments.id, candidatePayId)))
            .for("update");
          if (!lockedPay || lockedPay.direction !== "in") {
            return options.importPayments !== false ? ("no_alloc" as const) : ("skip" as const);
          }

          const [otherTd] = await tx
            .select({ id: invoices.id })
            .from(invoices)
            .where(
              and(
                eq(invoices.companyId, companyId),
                eq(invoices.sourcePaymentId, lockedPay.id),
                eq(invoices.status, "issued"),
                ne(invoices.id, tdRow.id),
              ),
            )
            .limit(1);
          if (otherTd) {
            return "conflict" as const;
          }

          const incomingAllocs = await tx
            .select({
              paymentId: payments.id,
              amountMinor: paymentAllocations.amountMinor,
              paidAt: payments.paidAt,
            })
            .from(paymentAllocations)
            .innerJoin(payments, eq(paymentAllocations.paymentId, payments.id))
            .where(
              and(
                eq(payments.companyId, companyId),
                eq(payments.direction, "in"),
                eq(paymentAllocations.invoiceId, pfRow.id),
              ),
            );
          const allocByPayId = new Map<string, { paymentId: string; amountMinor: number; paidAt: string }>();
          for (const a of incomingAllocs) {
            const amt = Math.max(0, a.amountMinor);
            const prev = allocByPayId.get(a.paymentId);
            if (prev) {
              prev.amountMinor += amt;
            } else {
              allocByPayId.set(a.paymentId, {
                paymentId: a.paymentId,
                amountMinor: amt,
                paidAt: a.paidAt,
              });
            }
          }
          const matchingAlloc = allocByPayId.get(lockedPay.id);
          if (!matchingAlloc) {
            return "no_alloc" as const;
          }
          if (matchingAlloc.paidAt.slice(0, 10) !== tdRow.duzp.slice(0, 10)) {
            return "date_mismatch" as const;
          }

          const activeTaxDocs = await tx
            .select({
              id: invoices.id,
              number: invoices.number,
              duzp: invoices.duzp,
              totalMinor: invoices.totalMinor,
              roundingMinor: invoices.roundingMinor,
              vatBreakdownJson: invoices.vatBreakdownJson,
              sourcePaymentId: invoices.sourcePaymentId,
            })
            .from(invoices)
            .where(
              and(
                eq(invoices.companyId, companyId),
                eq(invoices.relatedDocumentId, pfRow.id),
                eq(invoices.docType, "tax_document"),
                eq(invoices.status, "issued"),
              ),
            );

          const tdIdsMissingSnap = activeTaxDocs
            .filter((d) => {
              const parsed = parseVatBreakdownSnapshot(d.vatBreakdownJson);
              return !parsed || parsed.vatBreakdown.length === 0;
            })
            .map((d) => d.id);
          const tdItemsByInv = new Map<string, Array<{ totalMinor: number }>>();
          if (tdIdsMissingSnap.length > 0) {
            const itemRows = await tx
              .select({ invoiceId: invoiceItems.invoiceId, totalMinor: invoiceItems.totalMinor })
              .from(invoiceItems)
              .where(inArray(invoiceItems.invoiceId, tdIdsMissingSnap));
            for (const r of itemRows) {
              const list = tdItemsByInv.get(r.invoiceId) ?? [];
              list.push({ totalMinor: r.totalMinor });
              tdItemsByInv.set(r.invoiceId, list);
            }
          }

          const tdGross = resolveTaxDocumentGrossMinor(tdRow, tdItemsByInv.get(tdRow.id));
          if (tdGross <= 0 || matchingAlloc.amountMinor < tdGross) {
            return "slot_mismatch" as const;
          }

          const slots = [...allocByPayId.values()];
          const pfSummary = await computeInvoiceAllocationSummary(tx, companyId, pfRow.id, "in");
          const pfLegacy = resolveLegacyPaidSnapshot(pfRow, pfSummary.netAllocMinor);
          if (pfLegacy.legacyMinor > 0 && pfLegacy.legacyPaidAt) {
            slots.push({
              paymentId: `legacy:${pfRow.id}`,
              amountMinor: pfLegacy.legacyMinor,
              paidAt: pfLegacy.legacyPaidAt,
            });
          }

          const slotCheck = reconcileProformaTaxDocsToSlots(
            slots,
            activeTaxDocs.map((d) => ({
              id: d.id,
              number: d.number,
              duzp: d.duzp,
              totalMinor: resolveTaxDocumentGrossMinor(d, tdItemsByInv.get(d.id)),
              sourcePaymentId: d.id === tdRow.id ? lockedPay.id : d.sourcePaymentId,
            })),
          );
          if (!slotCheck.ok) {
            return "slot_mismatch" as const;
          }

          await tx
            .update(invoices)
            .set({ sourcePaymentId: lockedPay.id, updatedAt: now })
            .where(and(eq(invoices.companyId, companyId), eq(invoices.id, tdRow.id)));
          return "linked" as const;
        });
      } catch (err) {
        if (isUniqueViolation(err)) {
          linkResult = "conflict";
        } else {
          throw err;
        }
      }

      if (linkResult === "conflict") {
        warnings.push(
          `Daňový doklad ${inv.number} nebyl navázán na platbu ${inv.sourcePaymentExternalId}: platba je již navázána na jiný daňový doklad.`,
        );
      } else if (linkResult === "slot_mismatch") {
        warnings.push(
          `Daňový doklad ${inv.number} nebyl navázán na platbu ${inv.sourcePaymentExternalId}: částka nebo rozložení úhrad zálohy nepokrývá všechny vystavené daňové doklady.`,
        );
      } else if (linkResult === "date_mismatch") {
        warnings.push(
          `Daňový doklad ${inv.number} nebyl navázán na platbu ${inv.sourcePaymentExternalId}: datum úhrady platby se neshoduje s DUZP daňového dokladu.`,
        );
      } else if (linkResult === "no_alloc") {
        warnings.push(
          `Daňový doklad ${inv.number} nebyl navázán na platbu ${inv.sourcePaymentExternalId}: platba není alokována k příslušné zálohové faktuře.`,
        );
      }
    }
  }

  // 8. Purchases (Received invoices & receipts)
  if (options.importPurchases !== false && bundle.purchases.length > 0) {
    const existingPurchases = await db
      .select({ id: purchases.id, number: purchases.number })
      .from(purchases)
      .where(eq(purchases.companyId, companyId));
    const existingPurchaseByNumber = new Map(existingPurchases.map((p) => [p.number, p.id]));
    const existingPurchaseById = new Set(existingPurchases.map((p) => p.id));

    for (const pur of bundle.purchases) {
      const id = deterministicImportUuid(companyId, "purchase", pur.externalId);
      if (existingPurchaseById.has(id)) {
        purchaseIdMap.set(pur.externalId, id);
        continue;
      }
      let purNumber = pur.number;
      const collisionId = existingPurchaseByNumber.get(purNumber);
      if (collisionId && collisionId !== id) {
        let candidate = `IMP-${purNumber}`;
        let suffix = 2;
        while (existingPurchaseByNumber.has(candidate)) {
          candidate = `IMP-${purNumber}-${suffix++}`;
        }
        warnings.push(`Přijatý doklad ${purNumber} měl kolizi čísla, uložen jako ${candidate}.`);
        purNumber = candidate;
      }
      const purCur = (pur.currency || "CZK").trim().toUpperCase();
      const purRawRate =
        pur.exchangeRate && String(pur.exchangeRate).trim() !== ""
          ? Number(String(pur.exchangeRate).replace(",", "."))
          : NaN;
      const purAmt = pur.exchangeRateAmount && pur.exchangeRateAmount > 0 ? pur.exchangeRateAmount : 1;
      const purHasFx =
        purCur === "CZK" ||
        (Number.isFinite(purRawRate) && purRawRate > 0 && !(purRawRate === 1 && purAmt === 1));
      const purRateNum = purCur === "CZK" ? 1 : purHasFx ? purRawRate : 0;
      const purRateStr =
        purCur === "CZK" ? "1" : purHasFx ? String(pur.exchangeRate).trim().replace(",", ".") : "";
      const purToCzk = (minor: number) => convertMinorToCzk(minor, purCur, purRateNum, purAmt);
      const inserted = await db
        .insert(purchases)
        .values({
          id,
          companyId,
          docType: pur.docType,
          number: purNumber,
          externalNumber: pur.externalNumber,
          supplierId: resolveContactId(pur.supplierExternalId, pur.supplier),
          supplierSnapshotJson: JSON.stringify(pur.supplier),
          description: pur.description,
          receivedDate: pur.receivedDate,
          issueDate: pur.issueDate,
          duzp: pur.duzp,
          dueDate: pur.dueDate,
          variableSymbol: pur.variableSymbol,
          paymentMethod: pur.paymentMethod || "bank_transfer",
          currency: purCur,
          exchangeRate: purRateStr,
          exchangeRateAmount: purAmt,
          vatMode: pur.vatMode,
          subtotalMinor: pur.subtotalMinor,
          vatTotalMinor: pur.vatTotalMinor,
          totalMinor: pur.totalMinor,
          subtotalCzkMinor: purToCzk(pur.subtotalMinor),
          vatTotalCzkMinor: purToCzk(pur.vatTotalMinor),
          totalCzkMinor: purToCzk(pur.totalMinor),
          paidMinor: pur.paidMinor,
          paidAt: pur.paidAt ? pur.paidAt.slice(0, 10) : null,
          itemsJson: JSON.stringify(pur.items),
          note: pur.note,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing()
        .returning({ id: purchases.id });
      if (inserted.length > 0) {
        purchaseIdMap.set(pur.externalId, id);
        existingPurchaseByNumber.set(purNumber, id);
        existingPurchaseById.add(id);
        report.imported.purchases += 1;
      } else {
        const [existsNow] = await db
          .select({ id: purchases.id })
          .from(purchases)
          .where(and(eq(purchases.companyId, companyId), eq(purchases.id, id)))
          .limit(1);
        if (existsNow) {
          purchaseIdMap.set(pur.externalId, existsNow.id);
          existingPurchaseById.add(existsNow.id);
        }
      }
    }
  }

  // 9. Bank transactions
  if (options.importBankTransactions !== false && bundle.bankTransactions.length > 0) {
    for (const tx of bundle.bankTransactions) {
      const id = deterministicImportUuid(companyId, "bank_tx", tx.externalId);
      const matchedInvoiceId = await resolveExistingInvoiceId(tx.matchedInvoiceExternalId);
      const matchedPurchaseId = await resolveExistingPurchaseId(tx.matchedPurchaseExternalId);

      const inserted = await db
        .insert(bankTransactions)
        .values({
          id,
          companyId,
          bankAccountId: tx.bankAccountExternalId
            ? (bankIdMap.get(tx.bankAccountExternalId) ?? null)
            : null,
          direction: tx.direction,
          amountMinor: tx.amountMinor,
          currency: tx.currency || "CZK",
          bookedAt: tx.bookedAt,
          counterpartyName: tx.counterpartyName,
          counterpartyAccount: tx.counterpartyAccount,
          variableSymbol: tx.variableSymbol,
          note: tx.note,
          // Nikdy neukládáme `matched` bez platné vazby na existující fakturu či nákup
          matchStatus: matchedInvoiceId || matchedPurchaseId ? "matched" : "unmatched",
          matchedInvoiceId,
          matchedPurchaseId,
          paymentId: null,
          createdAt: now,
        })
        .onConflictDoNothing()
        .returning({ id: bankTransactions.id });

      if (inserted.length > 0) {
        report.imported.bankTransactions += 1;
      } else {
        // Oprava případného staršího osiřelého příznaku `matched` s nulovými vazbami při opakovaném importu
        await db
          .update(bankTransactions)
          .set({ matchStatus: "unmatched" })
          .where(
            and(
              eq(bankTransactions.companyId, companyId),
              eq(bankTransactions.id, id),
              eq(bankTransactions.matchStatus, "matched"),
              sql`${bankTransactions.matchedInvoiceId} IS NULL`,
              sql`${bankTransactions.matchedPurchaseId} IS NULL`,
              sql`${bankTransactions.paymentId} IS NULL`,
            ),
          );
      }
    }
  }

  // 10. Cash registers & vouchers
  if (options.importCash !== false && bundle.cashRegisters.length > 0) {
    for (const cr of bundle.cashRegisters) {
      const id = deterministicImportUuid(companyId, "cash_register", cr.externalId);
      const inserted = await db
        .insert(cashRegisters)
        .values({
          id,
          companyId,
          name: cr.name,
          currency: cr.currency || "CZK",
          initialBalanceMinor: cr.initialBalanceMinor,
          isDefault: cr.isDefault,
          createdAt: now,
        })
        .onConflictDoNothing()
        .returning({ id: cashRegisters.id });
      cashRegIdMap.set(cr.externalId, id);
      if (inserted.length > 0) report.imported.cashRegisters += 1;
    }

    const defaultCashRegId = cashRegIdMap.values().next().value as string | undefined;
    for (const cv of bundle.cashVouchers) {
      const cashRegisterId =
        (cv.cashRegisterExternalId ? cashRegIdMap.get(cv.cashRegisterExternalId) : null) ??
        defaultCashRegId;
      if (!cashRegisterId) continue;
      const id = deterministicImportUuid(companyId, "cash_voucher", cv.externalId);
      const cvInvoiceId = await resolveExistingInvoiceId(cv.invoiceExternalId);
      const cvPurchaseId = await resolveExistingPurchaseId(cv.purchaseExternalId);
      const cvCur = (cv.currency || "CZK").trim().toUpperCase();
      const cvRawRate =
        cv.exchangeRate && String(cv.exchangeRate).trim() !== ""
          ? Number(String(cv.exchangeRate).replace(",", "."))
          : NaN;
      const cvAmt = cv.exchangeRateAmount && cv.exchangeRateAmount > 0 ? cv.exchangeRateAmount : 1;
      const cvHasFx =
        cvCur === "CZK" ||
        (Number.isFinite(cvRawRate) && cvRawRate > 0 && !(cvRawRate === 1 && cvAmt === 1));
      const cvRateStr =
        cvCur === "CZK" ? "1" : cvHasFx ? String(cv.exchangeRate).trim().replace(",", ".") : "";
      const cvItemsJson = cv.items && cv.items.length > 0 ? JSON.stringify(cv.items) : "";
      const inserted = await db
        .insert(cashVouchers)
        .values({
          id,
          companyId,
          cashRegisterId,
          number: cv.number,
          direction: cv.direction,
          amountMinor: cv.amountMinor,
          vatRate: cv.vatRate ?? 0,
          subtotalMinor: cv.subtotalMinor ?? cv.amountMinor,
          vatMinor: cv.vatMinor ?? 0,
          itemsJson: cvItemsJson,
          currency: cvCur,
          exchangeRate: cvRateStr,
          exchangeRateAmount: cvAmt,
          issuedAt: cv.issuedAt,
          counterpartyName: cv.counterpartyName,
          description: cv.description,
          invoiceId: cvInvoiceId,
          purchaseId: cvPurchaseId,
          createdAt: now,
        })
        .onConflictDoNothing()
        .returning({ id: cashVouchers.id });
      if (inserted.length > 0) {
        report.imported.cashVouchers += 1;
      } else {
        // Při opakovaném importu doplníme dříve nevyplněné DPH/kurz/položky u starších záznamů
        const [existingVch] = await db
          .select({
            id: cashVouchers.id,
            status: cashVouchers.status,
            amountMinor: cashVouchers.amountMinor,
            subtotalMinor: cashVouchers.subtotalMinor,
            vatMinor: cashVouchers.vatMinor,
            vatRate: cashVouchers.vatRate,
            itemsJson: cashVouchers.itemsJson,
            currency: cashVouchers.currency,
            exchangeRate: cashVouchers.exchangeRate,
            exchangeRateAmount: cashVouchers.exchangeRateAmount,
            exchangeRateSource: cashVouchers.exchangeRateSource,
          })
          .from(cashVouchers)
          .where(and(eq(cashVouchers.companyId, companyId), eq(cashVouchers.id, id)))
          .limit(1);
        if (existingVch && existingVch.status !== "cancelled") {
          const patch: Partial<typeof cashVouchers.$inferInsert> = {};
          const incomingSub = cv.subtotalMinor ?? cv.amountMinor;
          const incomingVat = cv.vatMinor ?? 0;
          const incomingAmountsConsistent = incomingSub + incomingVat === existingVch.amountMinor;
          const needsVatBackfill =
            existingVch.subtotalMinor === 0 &&
            existingVch.vatMinor === 0 &&
            existingVch.vatRate === 0 &&
            (incomingSub !== 0 || incomingVat !== 0 || (cv.vatRate ?? 0) !== 0) &&
            incomingAmountsConsistent;
          if (needsVatBackfill) {
            patch.vatRate = cv.vatRate ?? 0;
            patch.subtotalMinor = incomingSub;
            patch.vatMinor = incomingVat;
          } else {
            if (
              existingVch.vatRate === 0 &&
              (cv.vatRate ?? 0) > 0 &&
              incomingAmountsConsistent
            ) {
              patch.vatRate = cv.vatRate;
            }
            if (
              existingVch.vatMinor === 0 &&
              existingVch.subtotalMinor === existingVch.amountMinor &&
              incomingVat !== 0 &&
              incomingAmountsConsistent
            ) {
              patch.subtotalMinor = incomingSub;
              patch.vatMinor = incomingVat;
            }
          }
          if (!existingVch.itemsJson && cvItemsJson) {
            patch.itemsJson = cvItemsJson;
          }
          if (
            cvCur !== "CZK" &&
            existingVch.currency.trim().toUpperCase() === cvCur &&
            cvHasFx &&
            !resolveTaxDocHistoricalRate(existingVch, cvCur).historicalRate
          ) {
            patch.exchangeRate = cvRateStr;
            patch.exchangeRateAmount = cvAmt;
          }
          if (Object.keys(patch).length > 0) {
            await db
              .update(cashVouchers)
              .set(patch)
              .where(
                and(
                  eq(cashVouchers.companyId, companyId),
                  eq(cashVouchers.id, id),
                  ne(cashVouchers.status, "cancelled"),
                ),
              );
          }
        }
      }
    }
  }

  // Switch active company to the imported company
  await db
    .insert(userPreferences)
    .values({
      userId,
      activeCompanyId: companyId,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: userPreferences.userId,
      set: { activeCompanyId: companyId, updatedAt: now },
    });

  const sequenceRows = await db
    .select()
    .from(numberSequences)
    .where(eq(numberSequences.companyId, companyId));
  report.nextInvoiceNumber = previewNextNumber(sequenceRows, {
    companyId,
    docType: "invoice",
    year: Number(todayIso().slice(0, 4)),
  }).number;

  return report;
}
