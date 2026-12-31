import crypto from "node:crypto";
import { and, asc, desc, eq } from "drizzle-orm";
import { db } from "@/db";
import {
  bankAccounts,
  emailLogs,
  invoiceItems,
  invoices,
  numberSequences,
  recurringInvoices,
  type Company,
  type RecurringInvoice,
} from "@/db/schema";
import {
  addDaysIso,
  czechAccountToIban,
} from "@/lib/domain/czech";
import {
  buildPaymentQrPayload,
  buildSupplierSnapshot,
  DocumentDomainError,
  getClosedThroughDuzp,
  recordDocumentAudit,
  resolveDocumentFx,
  resolveEffectiveRegime,
  resolveUniqueAutoVs,
} from "@/lib/domain/documents";
import {
  buildVatBreakdownSnapshot,
  calculateInvoiceTotals,
  formatCzk,
  type PriceType,
  type VatMode,
} from "@/lib/domain/money";
import {
  defaultLineTaxCategoryForRegime,
  getStatutoryVatClauses,
  isVatTaxDocument,
  validateForIssue,
  type LineTaxCategory,
  type VatRegime,
} from "@/lib/domain/tax";
import {
  advanceRecurringDate,
  computeRecurringDuzp,
  expandRecurringPlaceholders,
  isScheduleFinished,
} from "@/lib/domain/recurring";
import {
  allocateDocumentNumber,
  checkRequestedSequence,
  NumberingError,
} from "@/lib/domain/numbering";
import { sendTransactionalEmail, type SendEmailResult } from "@/lib/mailer";
import { defaultSalesVatClassification, findVatClassification, usesVatClassification } from "./vat-classification";
import { dbCompanyRefLookup } from "@/lib/permissions";
import { generateInvoicePdfBuffer } from "@/lib/pdf/invoice-pdf";
import { loadCompanyLogo } from "@/lib/company-logo-db";

export interface RecurringItemInput {
  description: string;
  quantityMilli: number;
  unit: string;
  unitPriceMinor: number;
  priceType?: PriceType;
  vatRate: number;
  taxCategory?: LineTaxCategory;
  vatClassification?: string | null;
  catalogItemId?: string | null;
}

/** Neplatný kód ve vzoru se ignoruje, aby kvůli účetnímu údaji nespadlo pravidelné vystavení. */
function resolveRecurringClassification(
  item: RecurringItemInput,
  ctx: Parameters<typeof defaultSalesVatClassification>[0] & { final: boolean },
): string | null {
  if (!usesVatClassification(ctx.vatStatus)) return null;
  const explicit = findVatClassification("sale", item.vatClassification)?.code ?? null;
  return explicit ?? (ctx.final ? defaultSalesVatClassification(ctx) : null);
}

/** Chyba generování z pravidelného vzoru s HTTP stavem pro API. */
export class RecurringRunError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

/**
 * Vystaví doklad z pravidelného vzoru. Číslo, hlavička, položky i posun plánu se zapisují
 * v jedné transakci nad zamčeným řádkem vzoru (souběžné spuštění nevystaví doklad dvakrát).
 * S `onlyIfDue` vrací null, pokud vzor mezitím přestal být splatný. E-maily až po commitu.
 */
export async function generateInvoiceFromRecurring(
  recInput: RecurringInvoice,
  company: Company,
  issueDate: string,
  opts: { onlyIfDue?: boolean; actorLabel?: string } = {},
): Promise<{ invoiceId: string; number: string; emailError?: string } | null> {
  const now = new Date().toISOString();
  const year = Number(issueDate.slice(0, 4));
  const docType = recInput.docType === "proforma" ? "proforma" : "invoice";

  // Účet ze vzoru (jen v rámci firmy), jinak výchozí účet v deterministickém pořadí.
  const accounts = await db
    .select()
    .from(bankAccounts)
    .where(eq(bankAccounts.companyId, company.id))
    .orderBy(desc(bankAccounts.isDefault), asc(bankAccounts.createdAt), asc(bankAccounts.id));
  const bank =
    (recInput.bankAccountId ? accounts.find((b) => b.id === recInput.bankAccountId) : undefined) ??
    accounts[0];
  const iban = bank ? bank.iban || czechAccountToIban(bank.accountNumber, bank.bankCode) : "";

  // Starší vzory mohly uložit kontakt jiné firmy; takový odkaz se do faktury nepřenese.
  const contactId =
    recInput.contactId && (await dbCompanyRefLookup("contact", recInput.contactId, company.id))
      ? recInput.contactId
      : null;

  const invId = crypto.randomUUID();
  const currency = (recInput.currency || "CZK").trim().toUpperCase();
  const duzpPre =
    docType === "proforma"
      ? issueDate
      : computeRecurringDuzp(issueDate, recInput.duzpMode || "issue_date");
  const custSnapPre = JSON.parse(recInput.customerSnapshotJson || "{}") as {
    name?: string;
    ico?: string;
    dic?: string;
    street?: string;
    city?: string;
    zip?: string;
    country?: string;
    email?: string;
  };
  const explicitRegime =
    recInput.vatRegime && recInput.vatRegime !== "domestic"
      ? (recInput.vatRegime as VatRegime)
      : undefined;
  const { vatStatus, vatRegime, vatMode: effectiveVatMode } = resolveEffectiveRegime(
    company,
    explicitRegime,
    recInput.vatMode as VatMode,
    custSnapPre.country,
    custSnapPre.dic,
  );
  // Pokud je DUZP v budoucnosti (např. duzpMode = "last_day_of_month" k 1. dni měsíce),
  // ČNB kurz pro budoucí datum ještě neexistuje — použijeme kurz platný k datu vystavení.
  const fxLookupDate = duzpPre > issueDate ? issueDate : duzpPre;
  const fx = await resolveDocumentFx({
    currency,
    duzp: fxLookupDate,
    exchangeRateSource: "cnb",
    strict: isVatTaxDocument(docType, vatStatus, vatRegime) || currency !== "CZK",
  });
  const effectiveRound = currency === "CZK" ? company.defaultRounding : false;
  const supplierSnapshot = buildSupplierSnapshot(company);

  const res = await db.transaction(async (tx) => {
    const [rec] = await tx
      .select()
      .from(recurringInvoices)
      .where(
        and(eq(recurringInvoices.id, recInput.id), eq(recurringInvoices.companyId, company.id)),
      )
      .for("update");
    if (!rec) throw new RecurringRunError("Pravidelná faktura nenalezena.", 404);
    if (
      opts.onlyIfDue &&
      (!rec.active || rec.nextRunDate > issueDate || isScheduleFinished(rec))
    ) {
      return null;
    }

    let sequenceId: string | null = null;
    if (rec.sequenceId) {
      const [stored] = await tx
        .select()
        .from(numberSequences)
        .where(
          and(eq(numberSequences.id, rec.sequenceId), eq(numberSequences.companyId, company.id)),
        );
      if (!checkRequestedSequence(stored, { companyId: company.id, docType, year })) {
        sequenceId = stored.id;
      }
    }
    const allocated = await allocateDocumentNumber(tx, {
      companyId: company.id,
      docType,
      issueDate,
      sequenceId,
    });
    const number = allocated.number;
    const [dup] = await tx
      .select({ id: invoices.id })
      .from(invoices)
      .where(
        and(
          eq(invoices.companyId, company.id),
          eq(invoices.docType, docType),
          eq(invoices.number, number),
        ),
      );
    if (dup) {
      throw new NumberingError(
        `Doklad s číslem ${number} už existuje. Zkontrolujte číselnou řadu v nastavení.`,
        409,
      );
    }

    const rawItems = JSON.parse(rec.itemsJson || "[]") as RecurringItemInput[];
    const expandedItems = rawItems.map((it) => {
      const taxCategory: LineTaxCategory =
        it.taxCategory ?? defaultLineTaxCategoryForRegime(vatRegime, it.vatRate);
      return {
        ...it,
        description: expandRecurringPlaceholders(it.description, issueDate, number),
        priceType: (it.priceType ?? rec.priceType ?? "without_vat") as PriceType,
        taxCategory,
      };
    });

    const dueDate = addDaysIso(issueDate, rec.dueDays);
    const duzp = duzpPre;

    const totals = calculateInvoiceTotals({
      items: expandedItems,
      vatMode: effectiveVatMode,
      vatRegime,
      roundToWhole: effectiveRound,
      discountPercent: rec.discountPercent,
      priceType: (rec.priceType as PriceType) || "without_vat",
      currency,
      exchangeRate: fx.rateNumeric,
      exchangeRateAmount: fx.amount,
    });

    const closedThrough = await getClosedThroughDuzp(tx, company.id);
    const validation = validateForIssue({
      docType,
      vatStatus,
      vatRegime,
      pdpCode: rec.pdpCode || "",
      issueDate,
      duzp,
      dueDate,
      paymentMethod: rec.paymentMethod || "bank_transfer",
      currency,
      exchangeRate: fx.rateNumeric,
      exchangeRateAmount: fx.amount,
      exchangeRateDate: fx.date || null,
      exchangeRateSource: fx.source,
      totalMinor: totals.totalMinor,
      totalCzkMinor: totals.totalCzkMinor,
      supplier: supplierSnapshot,
      customer: {
        name: custSnapPre.name ?? "",
        ico: custSnapPre.ico ?? "",
        dic: custSnapPre.dic ?? "",
        street: custSnapPre.street ?? "",
        city: custSnapPre.city ?? "",
        zip: custSnapPre.zip ?? "",
        country: custSnapPre.country,
      },
      closedThroughDuzp: closedThrough,
      items: expandedItems,
    });
    if (!validation.ok) {
      throw new DocumentDomainError(validation.errors[0], 400);
    }

    const vs = await resolveUniqueAutoVs(tx, company.id, number, docType);
    const spayd = buildPaymentQrPayload({
      showQr: Boolean(iban),
      docType,
      paymentMethod: rec.paymentMethod || "bank_transfer",
      iban,
      swift: bank?.swift ?? "",
      supplierName: supplierSnapshot.name,
      amountMinor: totals.totalMinor,
      currency,
      dueDate,
      variableSymbol: vs,
      constantSymbol: rec.constantSymbol || "0308",
      number,
    });

    const description = expandRecurringPlaceholders(rec.description || rec.name, issueDate, number);
    const orderNumber = expandRecurringPlaceholders(rec.orderNumber || "", issueDate, number);
    const noteBefore = expandRecurringPlaceholders(rec.noteBefore || "", issueDate, number);
    const noteAfter = expandRecurringPlaceholders(
      rec.noteAfter || company.defaultNoteAfter || "Děkujeme za spolupráci.",
      issueDate,
      number,
    );
    const vatClause = getStatutoryVatClauses(
      vatStatus,
      vatRegime,
      expandedItems.map((i) => i.taxCategory),
      rec.printLanguage === "en" ? "en" : "cs",
      rec.pdpCode || "",
    ).join(" ");
    const vatSnapshot = buildVatBreakdownSnapshot(totals, {
      currency,
      exchangeRate: fx.rate,
      exchangeRateAmount: fx.amount,
      exchangeRateDate: fx.date || null,
    });

    await tx.insert(invoices).values({
      id: invId,
      companyId: company.id,
      sequenceId: allocated.sequenceId,
      contactId,
      docType,
      number,
      status: "issued",
      description,
      issueDate,
      duzp,
      dueDate,
      paymentMethod: rec.paymentMethod || "bank_transfer",
      variableSymbol: vs,
      constantSymbol: rec.constantSymbol || "0308",
      orderNumber,
      discountPercent: rec.discountPercent,
      currency,
      exchangeRateMilli: fx.milli,
      exchangeRate: fx.rate,
      exchangeRateAmount: fx.amount,
      exchangeRateDate: fx.date || null,
      exchangeRateSource: fx.source,
      printLanguage: rec.printLanguage || "cs",
      priceType: rec.priceType || "without_vat",
      vatMode: effectiveVatMode,
      vatRegime,
      pdpCode: rec.pdpCode || "",
      vatClause,
      roundToWhole: effectiveRound,
      showQr: Boolean(iban),
      noteBefore,
      noteAfter,
      tagsJson: rec.tagsJson || "[]",
      recurringId: rec.id,
      supplierSnapshotJson: JSON.stringify(supplierSnapshot),
      customerSnapshotJson: rec.customerSnapshotJson,
      bankSnapshotJson: JSON.stringify(
        bank
          ? { label: bank.label, accountNumber: bank.accountNumber, iban, swift: bank.swift }
          : { label: "", accountNumber: "", iban: "", swift: "" },
      ),
      subtotalMinor: totals.subtotalMinor,
      vatTotalMinor: totals.taxableVatTotalMinor,
      roundingMinor: totals.roundingMinor,
      totalMinor: totals.totalMinor,
      subtotalCzkMinor: totals.subtotalCzkMinor,
      vatTotalCzkMinor: totals.vatTotalCzkMinor,
      totalCzkMinor: totals.totalCzkMinor,
      vatBreakdownJson: JSON.stringify(vatSnapshot),
      paidMinor: 0,
      spaydString: spayd,
      issuedAt: now,
      createdAt: now,
      updatedAt: now,
    });

    if (expandedItems.length > 0) {
      await tx.insert(invoiceItems).values(
        expandedItems.map((it, i) => {
          const calc = totals.items[i];
          return {
            id: crypto.randomUUID(),
            invoiceId: invId,
            position: i,
            description: it.description,
            quantityMilli: it.quantityMilli,
            unit: it.unit,
            unitPriceMinor: it.unitPriceMinor,
            priceType: it.priceType,
            catalogItemId: it.catalogItemId ?? null,
            vatRate: calc.effectiveVatRate,
            taxCategory: calc.taxCategory,
            // Záloha drží jen výslovnou volbu, členění se určí až na daňovém dokladu.
            vatClassification: resolveRecurringClassification(it, {
              final: docType !== "proforma",
              vatStatus,
              vatRegime,
              taxCategory: calc.taxCategory,
              vatRate: calc.effectiveVatRate,
            }),
            subtotalMinor: calc.subtotalMinor,
            vatMinor: calc.vatMinor,
            totalMinor: calc.totalMinor,
          };
        }),
      );
    }

    await recordDocumentAudit(tx, {
      companyId: company.id,
      documentId: invId,
      action: "issued",
      actorLabel: opts.actorLabel ?? "recurring",
      detail: { number, docType, recurringId: rec.id, currency, exchangeRate: fx.rate },
      now,
    });

    const newIssuedCount = (rec.issuedCount ?? 0) + 1;
    const nextRunDate = advanceRecurringDate(
      rec.nextRunDate || issueDate,
      rec.frequency,
      rec.intervalCount,
      rec.issueLastDayOfMonth,
    );
    const finished = isScheduleFinished({
      endMode: rec.endMode,
      endDate: rec.endDate,
      maxOccurrences: rec.maxOccurrences,
      issuedCount: newIssuedCount,
      nextRunDate,
    });

    await tx
      .update(recurringInvoices)
      .set({
        lastRunAt: now,
        issuedCount: newIssuedCount,
        nextRunDate,
        active: finished ? false : rec.active,
        updatedAt: now,
      })
      .where(and(eq(recurringInvoices.id, rec.id), eq(recurringInvoices.companyId, company.id)));

    return {
      rec,
      number,
      dueDate,
      duzp,
      totals,
      vs,
      spayd,
      description,
      orderNumber,
      noteBefore,
      noteAfter,
      expandedItems,
      vatClause,
      vatSnapshot,
    };
  });
  if (!res) return null;

  const {
    rec,
    number,
    dueDate,
    duzp,
    totals,
    vs,
    spayd,
    description,
    orderNumber,
    noteBefore,
    noteAfter,
    expandedItems,
    vatClause,
    vatSnapshot,
  } = res;

  // Build recipient list matching iDoklad's 4 checkboxes
  const recipients = new Set<string>();
  const cust = JSON.parse(rec.customerSnapshotJson || "{}") as { email?: string; name?: string };
  if (rec.sendEmail && cust.email?.trim()) recipients.add(cust.email.trim());
  if (rec.sendCopyToSelf && company.email?.trim()) recipients.add(company.email.trim());
  if (rec.sendToAccountant && company.accountantEmail?.trim()) {
    recipients.add(company.accountantEmail.trim());
  }
  if (rec.sendToOtherEmails?.trim()) {
    for (const part of rec.sendToOtherEmails.split(/[,;\s]+/)) {
      const cleaned = part.trim();
      if (cleaned.includes("@")) recipients.add(cleaned);
    }
  }

  const subject = `${docType === "proforma" ? "Zálohová faktura" : "Faktura"} ${number} — ${company.name}`;
  const mailBody = `Dobrý den,\n\nvystavili jsme pravidelný doklad ${number} (${description}) na částku ${formatCzk(totals.totalMinor, { currency: rec.currency })} se splatností ${dueDate}.\n\nS pozdravem,\n${company.name}`;

  let pdfAttachment:
    | { filename: string; contentType: string; contentBase64: string }
    | undefined;
  let pdfError = "";
  if (recipients.size > 0) {
    try {
      const pdfBuf = await generateInvoicePdfBuffer({
        number,
        docType,
        status: "issued",
        printLanguage: rec.printLanguage === "en" ? "en" : "cs",
        priceType: rec.priceType === "with_vat" ? "with_vat" : "without_vat",
        proformaDeductionMinor: 0,
        issueDate,
        duzp,
        dueDate,
        paymentMethod: rec.paymentMethod || "bank_transfer",
        variableSymbol: vs,
        constantSymbol: rec.constantSymbol || "0308",
        orderNumber,
        discountPercent: rec.discountPercent,
        currency: rec.currency,
        exchangeRate: fx.rateNumeric,
        exchangeRateAmount: fx.amount,
        exchangeRateDate: fx.date,
        exchangeRateSource: fx.source,
        vatMode: effectiveVatMode,
        vatRegime,
        pdpCode: rec.pdpCode || "",
        vatClause,
        storedBreakdown: vatSnapshot,
        roundToWhole: effectiveRound,
        showQr: Boolean(iban),
        spaydString: spayd,
        noteBefore,
        noteAfter,
        supplier: supplierSnapshot,
        customer: JSON.parse(rec.customerSnapshotJson || "{}"),
        logo: await loadCompanyLogo(company.id),
        bank: bank
          ? { label: bank.label, accountNumber: bank.accountNumber, iban, swift: bank.swift }
          : { label: "", accountNumber: "", iban: "", swift: "" },
        items: expandedItems.map((it, i) => {
          const calc = totals.items[i];
          return {
            description: it.description,
            quantityMilli: it.quantityMilli,
            unit: it.unit,
            unitPriceMinor: it.unitPriceMinor,
            priceType: it.priceType,
            vatRate: calc.effectiveVatRate,
            taxCategory: calc.taxCategory,
            subtotalMinor: calc.subtotalMinor,
            vatMinor: calc.vatMinor,
            totalMinor: calc.totalMinor,
          };
        }),
      });
      const safeNum = number.replace(/[^A-Za-z0-9_-]/g, "_");
      pdfAttachment = {
        filename: `faktura-${safeNum}.pdf`,
        contentType: "application/pdf",
        contentBase64: pdfBuf.toString("base64"),
      };
    } catch (err) {
      console.error("[recurring] PDF generation failed", { invoiceId: invId, err });
      pdfError = `Doklad ${number} byl vystaven, ale jeho PDF se nepodařilo vygenerovat, takže e-mail nebyl odeslán. Odešlete ho prosím ručně z detailu dokladu.`;
    }
  }

  let emailFailedCount = 0;
  let anySent = false;
  for (const to of recipients) {
    let status: SendEmailResult["status"] = "failed";
    if (!pdfError) {
      try {
        const result = await sendTransactionalEmail({
          to,
          subject,
          text: mailBody,
          fromName: company.name,
          replyTo: company.email || undefined,
          replyToName: company.name,
          attachments: pdfAttachment ? [pdfAttachment] : undefined,
        });
        status = result.status;
      } catch (err) {
        console.error("[recurring] provider call failed", { invoiceId: invId, err });
      }
    }
    if (status === "sent") anySent = true;
    if (status === "failed") emailFailedCount += 1;
    await db.insert(emailLogs).values({
      id: crypto.randomUUID(),
      companyId: company.id,
      documentId: invId,
      documentNumber: number,
      kind: "invoice",
      recipientEmail: to,
      subject,
      body: mailBody,
      status,
      sentAt: now,
    });
  }

  // Poznamenat trvalý příznak sentAt + auditní událost při úspěšném odeslání (ochrana proti tichému stornu)
  if (anySent) {
    await db.transaction(async (tx) => {
      await tx
        .update(invoices)
        .set({ sentAt: now, updatedAt: now })
        .where(and(eq(invoices.id, invId), eq(invoices.companyId, company.id)));
      await recordDocumentAudit(tx, {
        companyId: company.id,
        documentId: invId,
        action: "sent",
        actorLabel: opts.actorLabel ?? "recurring",
        detail: { recipients: [...recipients] },
        now,
      });
    });
  }

  const emailError =
    pdfError ||
    (emailFailedCount > 0
      ? `Doklad ${number} byl vystaven, ale e-mail se nepodařilo odeslat (${emailFailedCount}× selhalo).`
      : "");

  return { invoiceId: invId, number, ...(emailError ? { emailError } : {}) };
}
