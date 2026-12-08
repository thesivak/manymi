import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { and, asc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import {
  documentAuditEvents,
  emailLogs,
  invoiceAdvanceDeductions,
  invoiceItems,
  invoices,
  invoiceTemplates,
} from "@/db/schema";
import { getAuthContext } from "@/lib/auth";
import { addDaysIso, parseEmailRecipients, todayIso } from "@/lib/domain/czech";
import {
  convertToInvoiceDraft,
  createCorrectiveDocumentDraft,
  createOrIssueDocument,
  DocumentDomainError,
  issueAdvanceTaxDocument,
  type BankSnapshotInput,
  type CustomerSnapshotInput,
} from "@/lib/domain/documents";
import {
  DOC_TYPE_LABELS,
  formatCzk,
  parseVatBreakdownSnapshot,
  resolveTaxDocHistoricalRate,
  type PriceType,
  type SalesDocType,
  type VatMode,
} from "@/lib/domain/money";
import type { LineTaxCategory, VatRegime } from "@/lib/domain/tax";
import { sendTransactionalEmail, type SendEmailResult } from "@/lib/mailer";
import { findIssuedSettlementForProforma } from "@/lib/domain/settlement";
import { generateInvoicePdfBuffer } from "@/lib/pdf/invoice-pdf";
import { loadCompanyLogo } from "@/lib/company-logo-db";
import { requireWriteAccess } from "@/lib/permissions";

const actionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("duplicate") }),
  z.object({
    action: z.literal("credit_note"),
    reason: z.string().trim().optional().default(""),
    correctionType: z.enum(["base_42", "tax_43"]).optional().default("base_42"),
  }),
  z.object({
    action: z.literal("debit_note"),
    reason: z.string().trim().optional().default(""),
    correctionType: z.enum(["base_42", "tax_43"]).optional().default("base_42"),
  }),
  z.object({ action: z.literal("convert_to_invoice") }),
  z.object({
    action: z.literal("tax_document"),
    paymentId: z.string().optional(),
  }),
  z.object({ action: z.literal("save_template"), name: z.string().trim().min(1) }),
  z.object({
    action: z.literal("send_email"),
    kind: z.enum(["invoice", "reminder", "thank_you", "quote", "accountant"]).default("invoice"),
    recipientEmail: z.string().trim().min(1, "Zadejte platný e-mail příjemce."),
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
  const forbidden = requireWriteAccess(ctx);
  if (forbidden) return forbidden;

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

  const items = await db
    .select()
    .from(invoiceItems)
    .where(eq(invoiceItems.invoiceId, src.id))
    .orderBy(asc(invoiceItems.position));

  const today = todayIso();
  const now = new Date().toISOString();
  const input = parsed.data;

  if (input.action === "quote_status") {
    if (src.docType !== "quote") {
      return NextResponse.json(
        { error: "Stav nabídky lze měnit pouze u cenové nabídky." },
        { status: 400 },
      );
    }
    await db
      .update(invoices)
      .set({ quoteStatus: input.quoteStatus, updatedAt: now })
      .where(and(eq(invoices.id, src.id), eq(invoices.companyId, ctx.activeCompany.id)));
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
          taxCategory: it.taxCategory,
        })),
      ),
      noteBefore: src.noteBefore,
      noteAfter: src.noteAfter,
      createdAt: now,
    });
    return NextResponse.json({ ok: true, templateId: tplId }, { status: 201 });
  }

  if (input.action === "send_email") {
    if (src.status !== "issued") {
      return NextResponse.json(
        { error: "E-mailem lze odeslat pouze vystavený doklad (nikoli koncept nebo storno)." },
        { status: 409 },
      );
    }

    const proformaSettlement =
      src.docType === "proforma"
        ? await findIssuedSettlementForProforma(db, ctx.activeCompany.id, src.id)
        : null;
    if (input.kind === "reminder" && src.docType === "proforma" && proformaSettlement) {
      return NextResponse.json(
        {
          error:
            "K vyúčtované zálohové faktuře nelze odeslat upomínku — odešlete ji ke konečné faktuře.",
        },
        { status: 409 },
      );
    }

    const customer = JSON.parse(src.customerSnapshotJson) as { name?: string };
    const docLabel = DOC_TYPE_LABELS[(src.docType as SalesDocType) ?? "invoice"]?.short ?? "Doklad";
    const defaultSubject =
      input.kind === "reminder"
        ? `Upomínka k úhradě faktury ${src.number}`
        : input.kind === "thank_you"
          ? `Děkujeme za úhradu faktury ${src.number}`
          : `${docLabel} ${src.number} — ${ctx.activeCompany.name}`;
    const remainingMinor =
      src.totalMinor > 0 ? Math.max(0, src.totalMinor - src.paidMinor) : src.totalMinor;
    const defaultBody =
      input.kind === "reminder"
        ? `Dobrý den,\n\ndovolujeme si připomenout neuhrazenou fakturu ${src.number} (zbývá k úhradě ${formatCzk(remainingMinor, { currency: src.currency })}, VS ${src.variableSymbol}).\n\nS pozdravem,\n${ctx.activeCompany.name}`
        : `Dobrý den${customer.name ? ` (${customer.name})` : ""},\n\nzasíláme doklad ${src.number} na částku ${formatCzk(src.totalMinor, { currency: src.currency })}${src.paidMinor > 0 && remainingMinor < src.totalMinor ? ` (zbývá k úhradě ${formatCzk(remainingMinor, { currency: src.currency })})` : ""}.\n\nS pozdravem,\n${ctx.activeCompany.name}`;

    const finalSubject = input.subject || defaultSubject;
    const finalBody = input.body || defaultBody;

    let pdfAttachment:
      | { filename: string; contentType: string; contentBase64: string }
      | undefined;
    let pdfError = "";
    if (input.kind !== "thank_you") {
      try {
        const deductions = await db
          .select()
          .from(invoiceAdvanceDeductions)
          .where(
            and(
              eq(invoiceAdvanceDeductions.invoiceId, src.id),
              eq(invoiceAdvanceDeductions.companyId, ctx.activeCompany.id),
            ),
          );
        const dedTaxDocIds = [
          ...new Set(
            deductions.map((d) => d.sourceTaxDocumentId).filter((v): v is string => Boolean(v)),
          ),
        ];
        const dedTaxDocRows =
          dedTaxDocIds.length > 0
            ? await db
                .select({
                  id: invoices.id,
                  exchangeRate: invoices.exchangeRate,
                  exchangeRateAmount: invoices.exchangeRateAmount,
                  exchangeRateMilli: invoices.exchangeRateMilli,
                  exchangeRateSource: invoices.exchangeRateSource,
                })
                .from(invoices)
                .where(
                  and(eq(invoices.companyId, ctx.activeCompany.id), inArray(invoices.id, dedTaxDocIds)),
                )
            : [];
        const dedTaxDocById = new Map(dedTaxDocRows.map((r) => [r.id, r]));
        const effectiveQuoteStatus =
          src.docType === "proforma"
            ? proformaSettlement
              ? "converted"
              : "open"
            : src.quoteStatus;
        const pdfBuf = await generateInvoicePdfBuffer({
          number: src.number,
          status: src.status,
          quoteStatus: effectiveQuoteStatus,
          paidMinor: src.paidMinor,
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
          specificSymbol: src.specificSymbol,
          orderNumber: src.orderNumber,
          discountPercent: src.discountPercent,
          currency: src.currency,
          exchangeRate: src.exchangeRate,
          exchangeRateAmount: src.exchangeRateAmount,
          exchangeRateDate: src.exchangeRateDate,
          exchangeRateSource: src.exchangeRateSource,
          exchangeRateMilli: src.exchangeRateMilli,
          vatMode: src.vatMode as VatMode,
          vatRegime: (src.vatRegime as VatRegime) || undefined,
          pdpCode: src.pdpCode,
          vatClause: src.vatClause,
          originalDocumentNumber: src.originalDocumentNumber,
          originalDuzp: src.originalDuzp,
          correctionReason: src.correctionReason,
          roundToWhole: src.roundToWhole,
          showQr: src.showQr,
          spaydString: src.spaydString,
          noteBefore: src.noteBefore,
          noteAfter: src.noteAfter,
          supplier: JSON.parse(src.supplierSnapshotJson),
          customer: JSON.parse(src.customerSnapshotJson),
          bank: JSON.parse(src.bankSnapshotJson),
          logo: await loadCompanyLogo(ctx.activeCompany.id),
          storedBreakdown: parseVatBreakdownSnapshot(src.vatBreakdownJson),
          advanceDeductions: deductions.map((d) => {
            const td = d.sourceTaxDocumentId ? dedTaxDocById.get(d.sourceTaxDocumentId) : undefined;
            const hist = resolveTaxDocHistoricalRate(td, src.currency);
            return {
              ...d,
              targetTaxRate: d.targetTaxRate ?? undefined,
              hasHistoricalCzk: Boolean(d.hasHistoricalCzk),
              ...hist,
            };
          }),
          items: items.map((it) => ({
            description: it.description,
            quantityMilli: it.quantityMilli,
            unit: it.unit,
            unitPriceMinor: it.unitPriceMinor,
            priceType: (it.priceType as PriceType) || "without_vat",
            vatRate: it.vatRate,
            taxCategory: (it.taxCategory as LineTaxCategory) || "standard",
            subtotalMinor: it.subtotalMinor,
            vatMinor: it.vatMinor,
            totalMinor: it.totalMinor,
          })),
        });
        const safeNum = src.number.replace(/[^A-Za-z0-9_-]/g, "_");
        pdfAttachment = {
          filename: `faktura-${safeNum}.pdf`,
          contentType: "application/pdf",
          contentBase64: pdfBuf.toString("base64"),
        };
      } catch (err) {
        console.error("[send_email] PDF generation failed", { invoiceId: src.id, err });
        pdfError =
          "PDF dokladu se nepodařilo vygenerovat, e-mail nebyl odeslán. Zkuste to prosím znovu.";
      }
    }

    const parsedRecipients = parseEmailRecipients(input.recipientEmail);
    if (!parsedRecipients.ok) {
      return NextResponse.json({ error: parsedRecipients.error }, { status: 400 });
    }
    const recipients = parsedRecipients.recipients;

    if (pdfError) {
      const failedLogId = crypto.randomUUID();
      await db.insert(emailLogs).values({
        id: failedLogId,
        companyId: ctx.activeCompany.id,
        documentId: src.id,
        documentNumber: src.number,
        kind: input.kind,
        recipientEmail: recipients.join("; "),
        subject: finalSubject,
        body: finalBody,
        status: "failed",
        sentAt: now,
      });
      return NextResponse.json(
        { error: pdfError, emailLogId: failedLogId, status: "failed" },
        { status: 500 },
      );
    }

    const perRecipientResults: Array<{
      recipient: string;
      logId: string;
      delivery: SendEmailResult;
      sentAt: string;
    }> = [];

    for (const recipient of recipients) {
      const logId = crypto.randomUUID();
      await db.insert(emailLogs).values({
        id: logId,
        companyId: ctx.activeCompany.id,
        documentId: src.id,
        documentNumber: src.number,
        kind: input.kind,
        recipientEmail: recipient,
        subject: finalSubject,
        body: finalBody,
        status: "sending",
        sentAt: now,
      });

      let delivery: SendEmailResult;
      try {
        delivery = await sendTransactionalEmail({
          to: recipient,
          subject: finalSubject,
          text: finalBody,
          fromName: ctx.activeCompany.name,
          replyTo: ctx.activeCompany.email || undefined,
          replyToName: ctx.activeCompany.name,
          attachments: pdfAttachment ? [pdfAttachment] : undefined,
        });
      } catch (err) {
        console.error("[send_email] provider call failed", { invoiceId: src.id, recipient, err });
        delivery = {
          delivered: false,
          provider: "none",
          status: "failed",
          detail: "Odeslání e-mailu selhalo.",
        };
      }

      const sentTime = new Date().toISOString();
      await db
        .update(emailLogs)
        .set({ status: delivery.status, sentAt: sentTime })
        .where(and(eq(emailLogs.id, logId), eq(emailLogs.companyId, ctx.activeCompany.id)));

      perRecipientResults.push({ recipient, logId, delivery, sentAt: sentTime });
    }

    const succeeded = perRecipientResults.filter((r) => r.delivery.status !== "failed");
    const failed = perRecipientResults.filter((r) => r.delivery.status === "failed");
    const firstLogId = perRecipientResults[0]?.logId;
    const sentTime = perRecipientResults.at(-1)?.sentAt ?? new Date().toISOString();

    if (succeeded.length === 0) {
      return NextResponse.json(
        {
          error: failed[0]?.delivery.detail || "Odeslání e-mailu selhalo.",
          emailLogId: firstLogId,
          emailLogIds: perRecipientResults.map((r) => r.logId),
          delivered: false,
          status: "failed",
        },
        { status: 502 },
      );
    }

    // Zaznamenat doručení dokladu (sentAt zamkne tiché storno — pro opravu je pak nutný dobropis)
    if (input.kind === "invoice" || input.kind === "quote" || input.kind === "accountant") {
      await db
        .update(invoices)
        .set({ sentAt: src.sentAt ?? sentTime, updatedAt: sentTime })
        .where(and(eq(invoices.id, src.id), eq(invoices.companyId, ctx.activeCompany.id)));
      await db.insert(documentAuditEvents).values({
        id: crypto.randomUUID(),
        companyId: ctx.activeCompany.id,
        docKind: "invoice",
        documentId: src.id,
        action: "sent",
        actorUserId: ctx.userId,
        actorLabel: ctx.userEmail || "web",
        reason: "",
        detailJson: JSON.stringify({
          recipientEmail: succeeded.map((r) => r.recipient).join("; "),
          recipients: succeeded.map((r) => r.recipient),
          kind: input.kind,
        }),
        createdAt: sentTime,
      });
    }

    const allDelivered = succeeded.every((r) => r.delivery.delivered) && failed.length === 0;
    const aggregateStatus =
      failed.length === 0
        ? (succeeded[0]?.delivery.status ?? "sent")
        : "partial_failure";
    const detail =
      perRecipientResults.length === 1
        ? perRecipientResults[0].delivery.detail
        : failed.length > 0
          ? `E-mail odeslán ${succeeded.length} z ${perRecipientResults.length} příjemců (selhalo: ${failed.map((f) => f.recipient).join(", ")}).`
          : allDelivered
            ? `E-mail byl odeslán ${succeeded.length} příjemcům: ${succeeded.map((r) => r.recipient).join(", ")}.`
            : `E-mail zaznamenán pro ${succeeded.length} příjemců (poskytovatel e-mailů není nakonfigurován).`;

    return NextResponse.json(
      {
        ok: true,
        emailLogId: firstLogId,
        emailLogIds: perRecipientResults.map((r) => r.logId),
        recipients: succeeded.map((r) => r.recipient),
        failedRecipients: failed.map((r) => r.recipient),
        delivered: allDelivered,
        status: aggregateStatus,
        detail,
      },
      { status: 201 },
    );
  }

  try {
    if (input.action === "credit_note" || input.action === "debit_note") {
      const created = await createCorrectiveDocumentDraft({
        company: ctx.activeCompany,
        sourceInvoiceId: src.id,
        docType: input.action,
        reason: input.reason,
        correctionType: input.correctionType,
        actorUserId: ctx.userId,
        actorLabel: ctx.userEmail || "web",
      });
      return NextResponse.json({ ok: true, ...created }, { status: 201 });
    }

    if (input.action === "tax_document") {
      const created = await issueAdvanceTaxDocument({
        company: ctx.activeCompany,
        proformaId: src.id,
        paymentId: input.paymentId,
        actorUserId: ctx.userId,
        actorLabel: ctx.userEmail || "web",
      });
      return NextResponse.json({ ok: true, ...created, docType: "tax_document" }, { status: 201 });
    }

    if (input.action === "convert_to_invoice") {
      const created = await convertToInvoiceDraft({
        company: ctx.activeCompany,
        sourceId: src.id,
        actorUserId: ctx.userId,
        actorLabel: ctx.userEmail || "web",
      });
      return NextResponse.json({ ok: true, ...created, docType: "invoice" }, { status: 201 });
    }

    // duplicate -> nový KONCEPT bez spotřebování číselné řady
    if (src.docType === "tax_document") {
      return NextResponse.json(
        {
          error:
            "Daňový doklad k přijaté platbě nelze duplikovat — vystavte nový daňový doklad přímo z přijaté úhrady na zálohové faktuře.",
        },
        { status: 400 },
      );
    }
    const dueDate = addDaysIso(today, ctx.activeCompany.defaultDueDays);
    const bank = JSON.parse(src.bankSnapshotJson) as BankSnapshotInput;
    const customer = JSON.parse(src.customerSnapshotJson) as CustomerSnapshotInput;

    const duplicated = await createOrIssueDocument({
      company: ctx.activeCompany,
      actorUserId: ctx.userId,
      actorLabel: ctx.userEmail || "web",
      action: "draft",
      docType: (src.docType as SalesDocType) || "invoice",
      contactId: src.contactId,
      saveContact: false,
      description: src.description,
      customer,
      issueDate: today,
      duzp: today,
      dueDate,
      paymentMethod: (src.paymentMethod as "bank_transfer" | "cash" | "card") || "bank_transfer",
      bankAccountNumber: bank.accountNumber,
      bankIban: bank.iban,
      bankSwift: bank.swift,
      constantSymbol: src.constantSymbol,
      specificSymbol: src.specificSymbol,
      orderNumber: src.orderNumber,
      discountPercent: src.discountPercent,
      currency: src.currency,
      exchangeRateSource: "cnb",
      printLanguage: src.printLanguage === "en" ? "en" : "cs",
      priceType: src.priceType === "with_vat" ? "with_vat" : "without_vat",
      vatMode: src.vatMode as VatMode,
      vatRegime: (src.vatRegime as VatRegime) || undefined,
      pdpCode: src.pdpCode,
      roundToWhole: src.roundToWhole,
      showQr: src.showQr,
      noteBefore: src.noteBefore,
      noteAfter: src.noteAfter,
      items: items.map((it) => ({
        description: it.description,
        quantityMilli: it.quantityMilli,
        unit: it.unit,
        unitPriceMinor: it.unitPriceMinor,
        priceType: (it.priceType as PriceType) || "without_vat",
        catalogItemId: it.catalogItemId,
        vatRate: it.vatRate,
        taxCategory: (it.taxCategory as LineTaxCategory) || "standard",
        pdpCode: it.pdpCode,
      })),
    });

    return NextResponse.json(
      { ok: true, id: duplicated.id, number: duplicated.number, docType: duplicated.docType },
      { status: 201 },
    );
  } catch (err) {
    if (err instanceof DocumentDomainError) {
      return NextResponse.json(
        { error: err.message, warnings: err.warnings },
        { status: err.status },
      );
    }
    throw err;
  }
}
