import crypto from "node:crypto";
import { NextResponse } from "next/server";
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
import { getAuthContext } from "@/lib/auth";
import {
  addDaysIso,
  buildSpayd,
  czechAccountToIban,
  extractVariableSymbol,
  todayIso,
} from "@/lib/domain/czech";
import {
  calculateInvoiceTotals,
  formatCzk,
  type PriceType,
  type VatMode,
} from "@/lib/domain/money";
import {
  advanceRecurringDate,
  computeRecurringDuzp,
  expandRecurringPlaceholders,
  isScheduleFinished,
  normalizeStartDate,
} from "@/lib/domain/recurring";
import {
  allocateDocumentNumber,
  checkRequestedSequence,
  isUniqueViolation,
  NumberingError,
} from "@/lib/domain/numbering";
import { sendTransactionalEmail, type SendEmailResult } from "@/lib/mailer";
import { assertCompanyRefs, dbCompanyRefLookup, normalizeRefId } from "@/lib/permissions";
import { generateInvoicePdfBuffer } from "@/lib/pdf/invoice-pdf";

interface RecurringItemInput {
  description: string;
  quantityMilli: number;
  unit: string;
  unitPriceMinor: number;
  priceType?: PriceType;
  vatRate: number;
  catalogItemId?: string | null;
}

/** Chyba generování z pravidelného vzoru s HTTP stavem pro API. */
class RecurringRunError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

function errorResponseFor(err: unknown): NextResponse | null {
  if (err instanceof NumberingError || err instanceof RecurringRunError) {
    return NextResponse.json({ error: err.message }, { status: err.status });
  }
  if (isUniqueViolation(err)) {
    return NextResponse.json(
      { error: "Doklad s tímto číslem už existuje. Zkontrolujte číselnou řadu v nastavení." },
      { status: 409 },
    );
  }
  return null;
}

/**
 * Vystaví doklad z pravidelného vzoru. Číslo, hlavička, položky i posun plánu se zapisují
 * v jedné transakci nad zamčeným řádkem vzoru (souběžné spuštění nevystaví doklad dvakrát).
 * S `onlyIfDue` vrací null, pokud vzor mezitím přestal být splatný. E-maily až po commitu.
 */
async function generateInvoiceFromRecurring(
  recInput: RecurringInvoice,
  company: Company,
  issueDate: string,
  opts: { onlyIfDue?: boolean } = {},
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

    // Uložená řada se použije jen pro stejný typ a rok; jinak výchozí řada pro rok vystavení
    // (vzor žije přes více let — řada z loňska by jinak blokovala lednové vystavení).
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
      .where(and(eq(invoices.companyId, company.id), eq(invoices.number, number)));
    if (dup) {
      throw new NumberingError(
        `Doklad s číslem ${number} už existuje. Zkontrolujte číselnou řadu v nastavení.`,
        409,
      );
    }

    const rawItems = JSON.parse(rec.itemsJson || "[]") as RecurringItemInput[];
    const expandedItems = rawItems.map((it) => ({
      ...it,
      description: expandRecurringPlaceholders(it.description, issueDate, number),
      priceType: (it.priceType ?? rec.priceType ?? "without_vat") as PriceType,
    }));

    const dueDate = addDaysIso(issueDate, rec.dueDays);
    const duzp =
      docType === "proforma"
        ? issueDate
        : computeRecurringDuzp(issueDate, rec.duzpMode || "issue_date");

    const totals = calculateInvoiceTotals({
      items: expandedItems,
      vatMode: rec.vatMode as VatMode,
      roundToWhole: company.defaultRounding,
      discountPercent: rec.discountPercent,
      priceType: (rec.priceType as PriceType) || "without_vat",
    });

    const vs = extractVariableSymbol(number);
    const spayd =
      iban && totals.totalMinor > 0
        ? buildSpayd({
            iban,
            amountMinor: totals.totalMinor,
            currency: rec.currency,
            dueDate,
            variableSymbol: vs,
            message: `${docType === "proforma" ? "Zálohová faktura" : "Faktura"} ${number}`,
          })
        : "";

    const description = expandRecurringPlaceholders(rec.description || rec.name, issueDate, number);
    const orderNumber = expandRecurringPlaceholders(rec.orderNumber || "", issueDate, number);
    const noteBefore = expandRecurringPlaceholders(rec.noteBefore || "", issueDate, number);
    const noteAfter = expandRecurringPlaceholders(
      rec.noteAfter || company.defaultNoteAfter || "Děkujeme za spolupráci.",
      issueDate,
      number,
    );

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
      currency: rec.currency,
      printLanguage: rec.printLanguage || "cs",
      priceType: rec.priceType || "without_vat",
      vatMode: rec.vatMode,
      roundToWhole: company.defaultRounding,
      showQr: Boolean(iban),
      noteBefore,
      noteAfter,
      tagsJson: rec.tagsJson || "[]",
      recurringId: rec.id,
      supplierSnapshotJson: JSON.stringify({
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
      }),
      customerSnapshotJson: rec.customerSnapshotJson,
      bankSnapshotJson: JSON.stringify(
        bank
          ? { label: bank.label, accountNumber: bank.accountNumber, iban, swift: bank.swift }
          : { label: "", accountNumber: "", iban: "", swift: "" },
      ),
      subtotalMinor: totals.subtotalMinor,
      vatTotalMinor: totals.vatTotalMinor,
      roundingMinor: totals.roundingMinor,
      totalMinor: totals.totalMinor,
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
            subtotalMinor: calc.subtotalMinor,
            vatMinor: calc.vatMinor,
            totalMinor: calc.totalMinor,
          };
        }),
      );
    }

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
      .where(eq(recurringInvoices.id, rec.id));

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
        vatMode: rec.vatMode as VatMode,
        roundToWhole: company.defaultRounding,
        showQr: Boolean(iban),
        spaydString: spayd,
        noteBefore,
        noteAfter,
        supplier: {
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
        },
        customer: JSON.parse(rec.customerSnapshotJson || "{}"),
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
            vatRate: calc.effectiveVatRate,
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
  for (const to of recipients) {
    // Fail closed: bez přílohy dokladu se e-mail neodesílá, jen se zaznamená jako neúspěšný.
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

  const emailError =
    pdfError ||
    (emailFailedCount > 0
      ? `Doklad ${number} byl vystaven, ale e-mail se nepodařilo odeslat (${emailFailedCount}× selhalo).`
      : "");

  return { invoiceId: invId, number, ...(emailError ? { emailError } : {}) };
}

function parseSchedulePayload(body: Record<string, unknown>, company: Company, today: string) {
  const startDateRaw =
    typeof body.startDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.startDate)
      ? body.startDate
      : today;
  const issueLastDayOfMonth = Boolean(body.issueLastDayOfMonth);
  const startDate = normalizeStartDate(startDateRaw, issueLastDayOfMonth);
  const docType = body.docType === "proforma" ? "proforma" : "invoice";
  const endMode =
    body.endMode === "after_date" || body.endMode === "after_count" ? body.endMode : "never";
  const endDate =
    endMode === "after_date" &&
    typeof body.endDate === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(body.endDate)
      ? body.endDate
      : null;
  const maxOccurrences =
    endMode === "after_count" ? Math.max(1, Number(body.maxOccurrences) || 1) : null;

  const validVatModes: VatMode[] = ["standard", "non_vat", "reverse_charge"];
  const vatMode = validVatModes.includes(body.vatMode as VatMode)
    ? (body.vatMode as VatMode)
    : company.vatPayer
      ? "standard"
      : "non_vat";

  const tags = Array.isArray(body.tags)
    ? body.tags.map((t) => String(t).trim()).filter(Boolean)
    : [];

  return {
    name: typeof body.name === "string" ? body.name.trim() : "",
    docType,
    sequenceId: normalizeRefId(body.sequenceId),
    contactId: normalizeRefId(body.contactId),
    customerSnapshotJson: JSON.stringify(body.customer ?? {}),
    orderNumber: typeof body.orderNumber === "string" ? body.orderNumber.trim() : "",
    description: typeof body.description === "string" ? body.description.trim() : "",
    frequency:
      typeof body.frequency === "string" &&
      ["daily", "weekly", "monthly", "quarterly", "yearly"].includes(body.frequency)
        ? body.frequency
        : "monthly",
    intervalCount: Math.max(1, Math.floor(Number(body.intervalCount) || 1)),
    startDate,
    nextRunDate: startDate,
    issueLastDayOfMonth,
    endMode,
    endDate,
    maxOccurrences,
    duzpMode: body.duzpMode === "last_day_of_month" ? "last_day_of_month" : "issue_date",
    dueDays: Math.max(
      0,
      Math.min(365, Number.isFinite(Number(body.dueDays)) ? Number(body.dueDays) : company.defaultDueDays),
    ),
    paymentMethod:
      typeof body.paymentMethod === "string" && body.paymentMethod
        ? body.paymentMethod
        : "bank_transfer",
    bankAccountId: normalizeRefId(body.bankAccountId),
    constantSymbol:
      typeof body.constantSymbol === "string" ? body.constantSymbol.trim() : "0308",
    currency: typeof body.currency === "string" && body.currency ? body.currency : "CZK",
    vatMode,
    priceType: body.priceType === "with_vat" ? "with_vat" : "without_vat",
    printLanguage: body.printLanguage === "en" ? "en" : "cs",
    discountPercent: Math.max(0, Math.min(100, Number(body.discountPercent) || 0)),
    itemsJson: JSON.stringify(Array.isArray(body.items) ? body.items : []),
    noteBefore: typeof body.noteBefore === "string" ? body.noteBefore : "",
    noteAfter: typeof body.noteAfter === "string" ? body.noteAfter : "",
    internalNote: typeof body.internalNote === "string" ? body.internalNote : "",
    tagsJson: JSON.stringify(tags),
    sendEmail: Boolean(body.sendEmail),
    sendCopyToSelf: Boolean(body.sendCopyToSelf),
    sendToAccountant: Boolean(body.sendToAccountant),
    sendToOtherEmails:
      typeof body.sendToOtherEmails === "string" ? body.sendToOtherEmails.trim() : "",
  };
}

export async function GET() {
  const ctx = await getAuthContext();
  if (!ctx) return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });

  const list = await db
    .select()
    .from(recurringInvoices)
    .where(eq(recurringInvoices.companyId, ctx.activeCompany.id))
    .orderBy(desc(recurringInvoices.createdAt));

  return NextResponse.json({ data: list });
}

export async function POST(req: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return NextResponse.json({ error: "Neplatný požadavek." }, { status: 400 });

  const now = new Date().toISOString();
  const today = todayIso();

  // 1. Run single recurring schedule now
  if (body.action === "run_now" && typeof body.id === "string") {
    const [rec] = await db
      .select()
      .from(recurringInvoices)
      .where(
        and(
          eq(recurringInvoices.id, body.id),
          eq(recurringInvoices.companyId, ctx.activeCompany.id),
        ),
      );
    if (!rec) {
      return NextResponse.json({ error: "Pravidelná faktura nenalezena." }, { status: 404 });
    }
    try {
      const created = await generateInvoiceFromRecurring(rec, ctx.activeCompany, today);
      return NextResponse.json({ ok: true, ...created }, { status: 201 });
    } catch (err) {
      const res = errorResponseFor(err);
      if (res) return res;
      throw err;
    }
  }

  // 2. Duplicate recurring template (iDoklad "Kopírovat vzor")
  if (body.action === "duplicate" && typeof body.id === "string") {
    const [rec] = await db
      .select()
      .from(recurringInvoices)
      .where(
        and(
          eq(recurringInvoices.id, body.id),
          eq(recurringInvoices.companyId, ctx.activeCompany.id),
        ),
      );
    if (!rec) {
      return NextResponse.json({ error: "Pravidelná faktura nenalezena." }, { status: 404 });
    }
    const copyId = crypto.randomUUID();
    await db.insert(recurringInvoices).values({
      ...rec,
      id: copyId,
      name: `${rec.name} (kopie)`,
      issuedCount: 0,
      lastRunAt: null,
      active: true,
      createdAt: now,
      updatedAt: now,
    });
    return NextResponse.json({ ok: true, id: copyId }, { status: 201 });
  }

  // 3. Run all due active recurring schedules (nextRunDate <= today)
  if (body.action === "run_due") {
    const all = await db
      .select()
      .from(recurringInvoices)
      .where(
        and(
          eq(recurringInvoices.companyId, ctx.activeCompany.id),
          eq(recurringInvoices.active, true),
        ),
      );
    const due = all.filter((r) => r.nextRunDate <= today && !isScheduleFinished(r));
    const generated: Array<{ invoiceId: string; number: string; emailError?: string }> = [];
    const failed: Array<{ recurringId: string; name: string; error: string }> = [];
    for (const rec of due) {
      try {
        const created = await generateInvoiceFromRecurring(rec, ctx.activeCompany, today, {
          onlyIfDue: true,
        });
        if (created) generated.push(created);
      } catch (err) {
        if (!errorResponseFor(err)) throw err;
        failed.push({
          recurringId: rec.id,
          name: rec.name,
          error: isUniqueViolation(err)
            ? "Doklad s tímto číslem už existuje."
            : (err as Error).message,
        });
      }
    }
    return NextResponse.json(
      { ok: failed.length === 0, count: generated.length, generated, failed },
      { status: 201 },
    );
  }

  // 4. Create new recurring invoice schedule
  const payload = parseSchedulePayload(body, ctx.activeCompany, today);
  if (!payload.name) {
    return NextResponse.json({ error: "Zadejte název vzoru pravidelné faktury." }, { status: 400 });
  }
  const invalidRef = await assertCompanyRefs(ctx.activeCompany.id, {
    contact: payload.contactId,
    bankAccount: payload.bankAccountId,
    sequence: payload.sequenceId,
  });
  if (invalidRef) return invalidRef;

  const id = crypto.randomUUID();
  await db.insert(recurringInvoices).values({
    id,
    companyId: ctx.activeCompany.id,
    ...payload,
    description: payload.description || payload.name,
    issuedCount: 0,
    active: true,
    createdAt: now,
    updatedAt: now,
  });

  return NextResponse.json({ id }, { status: 201 });
}

export async function PATCH(req: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body.id !== "string") {
    return NextResponse.json({ error: "Chybí id." }, { status: 400 });
  }

  const now = new Date().toISOString();

  // Quick toggle active/paused
  if (typeof body.active === "boolean" && Object.keys(body).length <= 2) {
    await db
      .update(recurringInvoices)
      .set({ active: body.active, updatedAt: now })
      .where(
        and(
          eq(recurringInvoices.id, body.id),
          eq(recurringInvoices.companyId, ctx.activeCompany.id),
        ),
      );
    return NextResponse.json({ ok: true });
  }

  // Full edit of recurring schedule
  const today = todayIso();
  const payload = parseSchedulePayload(body, ctx.activeCompany, today);
  if (!payload.name) {
    return NextResponse.json({ error: "Zadejte název vzoru pravidelné faktury." }, { status: 400 });
  }
  const invalidRef = await assertCompanyRefs(ctx.activeCompany.id, {
    contact: payload.contactId,
    bankAccount: payload.bankAccountId,
    sequence: payload.sequenceId,
  });
  if (invalidRef) return invalidRef;

  await db
    .update(recurringInvoices)
    .set({
      ...payload,
      description: payload.description || payload.name,
      active: typeof body.active === "boolean" ? body.active : true,
      updatedAt: now,
    })
    .where(
      and(
        eq(recurringInvoices.id, body.id),
        eq(recurringInvoices.companyId, ctx.activeCompany.id),
      ),
    );

  return NextResponse.json({ ok: true });
}

export async function DELETE(req: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  const id = new URL(req.url).searchParams.get("id");
  if (!id) return NextResponse.json({ error: "Chybí id." }, { status: 400 });

  await db
    .delete(recurringInvoices)
    .where(and(eq(recurringInvoices.id, id), eq(recurringInvoices.companyId, ctx.activeCompany.id)));
  return NextResponse.json({ ok: true });
}
