import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import {
  emailLogs,
  invoiceItems,
  invoices,
  invoiceTemplates,
  paymentAllocations,
  payments,
} from "@/db/schema";
import { getAuthContext } from "@/lib/auth";
import {
  addDaysIso,
  buildSpayd,
  extractVariableSymbol,
  todayIso,
} from "@/lib/domain/czech";
import {
  calculateInvoiceTotals,
  DOC_TYPE_LABELS,
  formatCzk,
  type PriceType,
  type SalesDocType,
  type VatMode,
} from "@/lib/domain/money";
import {
  allocateDocumentNumber,
  isUniqueViolation,
  NumberingError,
} from "@/lib/domain/numbering";
import { sendTransactionalEmail, type SendEmailResult } from "@/lib/mailer";
import { generateInvoicePdfBuffer } from "@/lib/pdf/invoice-pdf";
import { lockInvoice } from "@/lib/domain/settlement";
import { AdvanceInvoiceError, advanceDerivationAmount, advancePaymentTotals, advancePaymentDate } from "@/lib/domain/advance-invoices";

const actionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("duplicate") }),
  z.object({ action: z.literal("credit_note"), reason: z.string().optional().default("Opravný daňový doklad") }),
  z.object({ action: z.literal("convert_to_invoice") }),
  z.object({ action: z.literal("tax_document") }),
  z.object({ action: z.literal("save_template"), name: z.string().trim().min(1) }),
  z.object({
    action: z.literal("send_email"),
    kind: z.enum(["invoice", "reminder", "thank_you", "quote", "accountant"]).default("invoice"),
    recipientEmail: z.string().trim().email("Zadejte platný e-mail příjemce."),
    subject: z.string().trim().optional(),
    body: z.string().trim().optional(),
  }),
  z.object({
    action: z.literal("quote_status"),
    quoteStatus: z.enum(["open", "accepted", "rejected", "converted"]),
  }),
]);

export async function POST(
  req: Request,
  context: { params: Promise<{ id: string }> },
) {
  const ctx = await getAuthContext();
  if (!ctx) {
    return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  }
  const { id } = await context.params;
  const [src] = await db
    .select()
    .from(invoices)
    .where(and(eq(invoices.id, id), eq(invoices.companyId, ctx.activeCompany.id)));
  if (!src) {
    return NextResponse.json({ error: "Doklad nenalezen." }, { status: 404 });
  }

  const body = await req.json().catch(() => null);
  const parsed = actionSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? "Neplatný požadavek." },
      { status: 400 },
    );
  }

  const items = parsed.data.action === "save_template" || parsed.data.action === "send_email" ? await db
    .select()
    .from(invoiceItems)
    .where(eq(invoiceItems.invoiceId, src.id))
    .orderBy(asc(invoiceItems.position)) : [];

  const today = todayIso();
  const now = new Date().toISOString();
  const input = parsed.data;

  if (input.action === "quote_status") {
    await db
      .update(invoices)
      .set({ quoteStatus: input.quoteStatus, updatedAt: now })
      .where(eq(invoices.id, src.id));
    return NextResponse.json({ ok: true, quoteStatus: input.quoteStatus });
  }

  if (input.action === "save_template") {
    const tplId = crypto.randomUUID();
    await db.insert(invoiceTemplates).values({
      id: tplId,
      companyId: ctx.activeCompany.id,
      name: input.name,
      docType: src.docType,
      contactId: src.contactId,
      customerSnapshotJson: src.customerSnapshotJson,
      description: src.description,
      dueDays: ctx.activeCompany.defaultDueDays,
      paymentMethod: src.paymentMethod,
      currency: src.currency,
      vatMode: src.vatMode,
      priceType: src.priceType,
      discountPercent: src.discountPercent,
      itemsJson: JSON.stringify(
        items.map((it) => ({
          description: it.description,
          quantityMilli: it.quantityMilli,
          unit: it.unit,
          unitPriceMinor: it.unitPriceMinor,
          priceType: it.priceType,
          vatRate: it.vatRate,
        })),
      ),
      noteBefore: src.noteBefore,
      noteAfter: src.noteAfter,
      createdAt: now,
    });
    return NextResponse.json({ ok: true, templateId: tplId }, { status: 201 });
  }

  if (input.action === "send_email") {
    const customer = JSON.parse(src.customerSnapshotJson) as { name?: string };
    const defaultSubject =
      input.kind === "reminder"
        ? `Upomínka k úhradě faktury ${src.number}`
        : input.kind === "thank_you"
          ? `Děkujeme za úhradu faktury ${src.number}`
          : `${DOC_TYPE_LABELS[(src.docType as SalesDocType) ?? "invoice"].short} ${src.number} — ${ctx.activeCompany.name}`;
    const defaultBody =
      input.kind === "reminder"
        ? `Dobrý den,\n\ndovolujeme si připomenout neuhrazenou fakturu ${src.number} na částku ${formatCzk(src.totalMinor, { currency: src.currency })} (VS ${src.variableSymbol}).\n\nS pozdravem,\n${ctx.activeCompany.name}`
        : `Dobrý den${customer.name ? ` (${customer.name})` : ""},\n\nzasíláme doklad ${src.number} na částku ${formatCzk(src.totalMinor, { currency: src.currency })}.\n\nS pozdravem,\n${ctx.activeCompany.name}`;

    const finalSubject = input.subject || defaultSubject;
    const finalBody = input.body || defaultBody;

    let pdfAttachment:
      | { filename: string; contentType: string; contentBase64: string }
      | undefined;
    let pdfError = "";
    if (input.kind !== "thank_you") {
      try {
        const pdfBuf = await generateInvoicePdfBuffer({
          number: src.number,
          docType: (src.docType as SalesDocType) || "invoice",
          printLanguage: src.printLanguage === "en" ? "en" : "cs",
          priceType: src.priceType === "with_vat" ? "with_vat" : "without_vat",
          proformaDeductionMinor: src.proformaDeductionMinor,
          issueDate: src.issueDate,
          duzp: src.duzp,
          dueDate: src.dueDate,
          paymentMethod: src.paymentMethod,
          variableSymbol: src.variableSymbol,
          constantSymbol: src.constantSymbol,
          orderNumber: src.orderNumber,
          discountPercent: src.discountPercent,
          currency: src.currency,
          vatMode: src.vatMode as VatMode,
          roundToWhole: src.roundToWhole,
          showQr: src.showQr,
          spaydString: src.spaydString,
          noteBefore: src.noteBefore,
          noteAfter: src.noteAfter,
          supplier: JSON.parse(src.supplierSnapshotJson),
          customer: JSON.parse(src.customerSnapshotJson),
          bank: JSON.parse(src.bankSnapshotJson),
          items,
        });
        const safeNum = src.number.replace(/[^A-Za-z0-9_-]/g, "_");
        pdfAttachment = {
          filename: `faktura-${safeNum}.pdf`,
          contentType: "application/pdf",
          contentBase64: pdfBuf.toString("base64"),
        };
      } catch (err) {
        console.error("[send_email] PDF generation failed", { invoiceId: src.id, err });
        pdfError = "PDF dokladu se nepodařilo vygenerovat, e-mail nebyl odeslán. Zkuste to prosím znovu.";
      }
    }

    // Záznam vzniká před odesláním a po něm se aktualizuje skutečným výsledkem (N13).
    const logId = crypto.randomUUID();
    await db.insert(emailLogs).values({
      id: logId,
      companyId: ctx.activeCompany.id,
      documentId: src.id,
      documentNumber: src.number,
      kind: input.kind,
      recipientEmail: input.recipientEmail,
      subject: finalSubject,
      body: finalBody,
      status: pdfError ? "failed" : "sending",
      sentAt: now,
    });

    // Fail closed: bez přílohy dokladu se e-mail neodesílá.
    if (pdfError) {
      return NextResponse.json(
        { error: pdfError, emailLogId: logId, status: "failed" },
        { status: 500 },
      );
    }

    let delivery: SendEmailResult;
    try {
      delivery = await sendTransactionalEmail({
        to: input.recipientEmail,
        subject: finalSubject,
        text: finalBody,
        fromName: ctx.activeCompany.name,
        replyTo: ctx.activeCompany.email || undefined,
        replyToName: ctx.activeCompany.name,
        attachments: pdfAttachment ? [pdfAttachment] : undefined,
      });
    } catch (err) {
      console.error("[send_email] provider call failed", { invoiceId: src.id, err });
      delivery = {
        delivered: false,
        provider: "none",
        status: "failed",
        detail: "Odeslání e-mailu selhalo.",
      };
    }

    await db
      .update(emailLogs)
      .set({ status: delivery.status, sentAt: new Date().toISOString() })
      .where(and(eq(emailLogs.id, logId), eq(emailLogs.companyId, ctx.activeCompany.id)));

    if (delivery.status === "failed") {
      return NextResponse.json(
        {
          error: delivery.detail || "Odeslání e-mailu selhalo.",
          emailLogId: logId,
          delivered: false,
          status: delivery.status,
        },
        { status: 502 },
      );
    }

    return NextResponse.json(
      {
        ok: true,
        emailLogId: logId,
        delivered: delivery.delivered,
        status: delivery.status,
        detail: delivery.detail,
      },
      { status: 201 },
    );
  }

  // Document derivation actions: duplicate | credit_note | convert_to_invoice | tax_document
  const targetDocType: SalesDocType =
    input.action === "duplicate"
      ? (src.docType as SalesDocType)
      : input.action === "credit_note"
        ? "credit_note"
        : input.action === "tax_document"
          ? "tax_document"
          : "invoice";

  const newId = crypto.randomUUID();
  const dueDate = addDaysIso(today, ctx.activeCompany.defaultDueDays);
  const sourceId = src.id;

  const newStatus = input.action === "duplicate" ? "draft" : "issued";

  let newNumber: string;
  try {
    // Číslo, hlavička, položky a změna zdroje v jedné transakci (N01/E04).
    newNumber = await db.transaction(async (tx) => {
      // Stejný zámek jako u úhrad: souběžné odvození nesmí přečerpat zálohu.
      const src = await lockInvoice(tx, ctx.activeCompany.id, sourceId);
      if (!src) throw new AdvanceInvoiceError("Doklad nenalezen.", 404);
      const bank = JSON.parse(src.bankSnapshotJson) as { iban?: string };
      const sourceItems = await tx.select().from(invoiceItems)
        .where(eq(invoiceItems.invoiceId, src.id)).orderBy(asc(invoiceItems.position));
      const related = await tx.select().from(invoices).where(and(
        eq(invoices.companyId, ctx.activeCompany.id),
        eq(invoices.relatedDocumentId, src.id),
      ));
      const deductionOrPayment = input.action === "tax_document" || input.action === "convert_to_invoice"
        ? advanceDerivationAmount(input.action, src, ctx.activeCompany.vatPayer, related)
        : 0;

      let derivedItems = sourceItems.map((it) => ({
        description: it.description,
        quantityMilli: it.quantityMilli,
        unit: it.unit,
        unitPriceMinor: input.action === "credit_note" ? -Math.abs(it.unitPriceMinor) : it.unitPriceMinor,
        priceType: (it.priceType as PriceType) ?? "without_vat",
        vatRate: it.vatRate,
        catalogItemId: it.catalogItemId,
      }));

      const proformaDeductionMinor =
        input.action === "convert_to_invoice" && src.docType === "proforma" && deductionOrPayment > 0
          ? deductionOrPayment
          : 0;

      let totals = calculateInvoiceTotals({
        items: derivedItems,
        vatMode: src.vatMode as VatMode,
        roundToWhole: src.roundToWhole,
        discountPercent: src.discountPercent,
        priceType: (src.priceType as PriceType) ?? "without_vat",
        proformaDeductionMinor,
      });

      const isTaxDocument = input.action === "tax_document";
      let documentDate = today;
      if (isTaxDocument) {
        const allocations = await tx.select({ amountMinor: paymentAllocations.amountMinor, paidAt: payments.paidAt })
          .from(paymentAllocations).innerJoin(payments, eq(paymentAllocations.paymentId, payments.id))
          .where(and(eq(paymentAllocations.invoiceId, src.id), eq(payments.companyId, ctx.activeCompany.id)));
        documentDate = advancePaymentDate(src, allocations, related);
      }
      if (isTaxDocument) {
        const payment = advancePaymentTotals(totals.vatBreakdown, deductionOrPayment, src.vatMode as VatMode);
        derivedItems = payment.items;
        totals = payment.totals;
      }

      const allocated = await allocateDocumentNumber(tx, {
        companyId: ctx.activeCompany.id,
        docType: targetDocType,
        issueDate: documentDate,
      });
      const { sequenceId, number } = allocated;
      const vs = extractVariableSymbol(number);

      const spayd =
        bank.iban && totals.totalMinor > 0 && targetDocType !== "credit_note" && targetDocType !== "quote"
          ? buildSpayd({
              iban: bank.iban,
              amountMinor: totals.totalMinor,
              currency: src.currency,
              dueDate,
              variableSymbol: vs,
              constantSymbol: src.constantSymbol,
              message: `${DOC_TYPE_LABELS[targetDocType].short} ${number}`,
            })
          : "";

      await tx.insert(invoices).values({
        id: newId,
        companyId: ctx.activeCompany.id,
        sequenceId,
        contactId: src.contactId,
        docType: targetDocType,
        number,
        status: newStatus,
        quoteStatus: "open",
        description:
          input.action === "credit_note"
            ? `Dobropis k faktuře ${src.number}`
            : input.action === "tax_document"
              ? `Daňový doklad k záloze ${src.number}`
              : src.description,
        issueDate: documentDate,
        duzp: documentDate,
        dueDate,
        paymentMethod: src.paymentMethod,
        variableSymbol: vs,
        constantSymbol: src.constantSymbol,
        orderNumber: src.orderNumber,
        discountPercent: isTaxDocument ? 0 : src.discountPercent,
        currency: src.currency,
        exchangeRateMilli: src.exchangeRateMilli,
        printLanguage: src.printLanguage,
        priceType: src.priceType,
        vatMode: src.vatMode,
        roundToWhole: isTaxDocument ? false : src.roundToWhole,
        showQr: targetDocType !== "credit_note" && targetDocType !== "quote",
        noteBefore:
          input.action === "credit_note"
            ? `Opravný daňový doklad k původní faktuře č. ${src.number}. ${input.reason}`
            : proformaDeductionMinor > 0
              ? `Vyúčtování zálohové faktury č. ${src.number} (odpočet zaplacené zálohy ${formatCzk(proformaDeductionMinor, { currency: src.currency })}).`
              : src.noteBefore,
        noteAfter: src.noteAfter,
        tagsJson: src.tagsJson,
        relatedDocumentId: input.action === "duplicate" ? null : src.id,
        proformaDeductionMinor,
        supplierSnapshotJson: src.supplierSnapshotJson,
        customerSnapshotJson: src.customerSnapshotJson,
        bankSnapshotJson: src.bankSnapshotJson,
        subtotalMinor: totals.subtotalMinor,
        vatTotalMinor: totals.vatTotalMinor,
        roundingMinor: totals.roundingMinor,
        totalMinor: totals.totalMinor,
        paidMinor: targetDocType === "tax_document" ? totals.totalMinor : 0,
        spaydString: spayd,
        issuedAt: newStatus === "issued" ? now : null,
        paidAt: targetDocType === "tax_document" ? documentDate : null,
        createdAt: now,
        updatedAt: now,
      });

      if (derivedItems.length > 0) {
        await tx.insert(invoiceItems).values(
          derivedItems.map((it, i) => {
            const calc = totals.items[i];
            return {
              id: crypto.randomUUID(),
              invoiceId: newId,
              position: i,
              description: it.description,
              quantityMilli: it.quantityMilli,
              unit: it.unit,
              unitPriceMinor: it.unitPriceMinor,
              priceType: it.priceType,
              catalogItemId: it.catalogItemId,
              vatRate: calc.effectiveVatRate,
              subtotalMinor: calc.subtotalMinor,
              vatMinor: calc.vatMinor,
              totalMinor: calc.totalMinor,
            };
          }),
        );
      }

      if (input.action === "convert_to_invoice" && src.docType === "quote") {
        await tx
          .update(invoices)
          .set({ quoteStatus: "converted", updatedAt: now })
          .where(eq(invoices.id, src.id));
      }

      return number;
    });
  } catch (err) {
    if (err instanceof AdvanceInvoiceError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    if (err instanceof NumberingError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    if (isUniqueViolation(err)) {
      return NextResponse.json(
        { error: "Doklad s tímto číslem už existuje. Zkontrolujte číselnou řadu v nastavení." },
        { status: 409 },
      );
    }
    throw err;
  }

  return NextResponse.json(
    { ok: true, id: newId, number: newNumber, docType: targetDocType },
    { status: 201 },
  );
}
