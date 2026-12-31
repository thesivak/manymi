import { and, desc, eq, gte, isNotNull, lte } from "drizzle-orm";
import { db } from "@/db";
import { cashVouchers, invoices, payments, type Company } from "@/db/schema";
import { recordDocumentAudit } from "@/lib/domain/documents";
import {
  EET_NOT_IN_FORCE_ERROR,
  EET_RECORD_KIND_LABELS,
  isEetInForce,
  paymentMethodLabel,
  type EetRecord,
} from "@/lib/domain/eet";
import { escCsv } from "@/lib/domain/exports";
import { SettlementError } from "@/lib/domain/settlement";

function partyName(snapshotJson: string | null | undefined): string {
  try {
    return (JSON.parse(snapshotJson || "{}") as { name?: string }).name ?? "";
  } catch {
    return "";
  }
}

/** Prodejka v evidenci EET; koncept ještě není tržba (`issuedAt` je NULL). */
const issuedEetReceipt = and(
  eq(invoices.docType, "sales_receipt"),
  eq(invoices.subjectToEet, true),
  isNotNull(invoices.issuedAt),
);

/** Úhrady, prodejky a pokladní doklady označené jako podléhající EET, nejnovější první. */
export async function loadEetRecords(
  companyId: Company["id"],
  range: { from?: string; to?: string } = {},
): Promise<EetRecord[]> {
  const { from, to } = range;
  const [paid, receipts, vouchers] = await Promise.all([
    db
      .select({
        payment: payments,
        documentNumber: invoices.number,
        invoiceStatus: invoices.status,
      })
      .from(payments)
      .leftJoin(invoices, and(eq(payments.originInvoiceId, invoices.id), eq(invoices.companyId, companyId)))
      .where(
        and(
          eq(payments.companyId, companyId),
          eq(payments.subjectToEet, true),
          ...(from ? [gte(payments.paidAt, from)] : []),
          ...(to ? [lte(payments.paidAt, to)] : []),
        ),
      )
      .orderBy(desc(payments.paidAt), desc(payments.createdAt)),
    db
      .select({
        id: invoices.id,
        number: invoices.number,
        status: invoices.status,
        issueDate: invoices.issueDate,
        paymentMethod: invoices.paymentMethod,
        paymentChannel: invoices.paymentChannel,
        totalMinor: invoices.totalMinor,
        currency: invoices.currency,
        customerSnapshotJson: invoices.customerSnapshotJson,
      })
      .from(invoices)
      .where(
        and(
          eq(invoices.companyId, companyId),
          issuedEetReceipt,
          ...(from ? [gte(invoices.issueDate, from)] : []),
          ...(to ? [lte(invoices.issueDate, to)] : []),
        ),
      ),
    db
      .select()
      .from(cashVouchers)
      .where(
        and(
          eq(cashVouchers.companyId, companyId),
          eq(cashVouchers.subjectToEet, true),
          ...(from ? [gte(cashVouchers.issuedAt, from)] : []),
          ...(to ? [lte(cashVouchers.issuedAt, to)] : []),
        ),
      ),
  ]);

  const records: EetRecord[] = [
    ...paid.map(({ payment: p, documentNumber, invoiceStatus }) => ({
      kind: "payment" as const,
      id: p.id,
      date: p.paidAt.slice(0, 10),
      documentNumber: documentNumber ?? p.variableSymbol,
      invoiceId: documentNumber ? p.originInvoiceId : null,
      counterparty: partyName(p.counterpartySnapshotJson),
      method: p.method,
      channel: p.channel,
      amountMinor: p.direction === "out" ? -p.amountMinor : p.amountMinor,
      currency: p.currency,
      cancelled: invoiceStatus === "cancelled",
      note: p.note,
    })),
    ...receipts.map((r) => ({
      kind: "sales_receipt" as const,
      id: r.id,
      date: r.issueDate,
      documentNumber: r.number,
      invoiceId: r.id,
      counterparty: partyName(r.customerSnapshotJson),
      method: r.paymentMethod,
      channel: r.paymentChannel,
      amountMinor: r.totalMinor,
      currency: r.currency,
      cancelled: r.status === "cancelled",
      note: "",
    })),
    ...vouchers.map((v) => ({
      kind: "cash_voucher" as const,
      id: v.id,
      date: v.issuedAt.slice(0, 10),
      documentNumber: v.number,
      invoiceId: null,
      counterparty: v.counterpartyName,
      method: "cash",
      channel: null,
      amountMinor: v.direction === "out" ? -v.amountMinor : v.amountMinor,
      currency: v.currency,
      cancelled: v.status === "cancelled",
      note: v.description,
    })),
  ];
  return records.sort((a, b) => b.date.localeCompare(a.date) || b.documentNumber.localeCompare(a.documentNumber));
}

/** Má firma aspoň jednu úhradu, prodejku nebo pokladní doklad označený jako podléhající EET? */
export async function hasEetRecords(companyId: Company["id"]): Promise<boolean> {
  const found = await Promise.all([
    db
      .select({ id: payments.id })
      .from(payments)
      .where(and(eq(payments.companyId, companyId), eq(payments.subjectToEet, true)))
      .limit(1),
    db
      .select({ id: invoices.id })
      .from(invoices)
      .where(and(eq(invoices.companyId, companyId), issuedEetReceipt))
      .limit(1),
    db
      .select({ id: cashVouchers.id })
      .from(cashVouchers)
      .where(and(eq(cashVouchers.companyId, companyId), eq(cashVouchers.subjectToEet, true)))
      .limit(1),
  ]);
  return found.some((rows) => rows.length > 0);
}

/** CSV pro český Excel (UTF-8 s BOM, středník), stejný formát jako ostatní exporty. */
export function buildEetCsv(records: EetRecord[]): string {
  const header = ["Datum platby", "Druh", "Doklad", "Protistrana", "Způsob úhrady", "Částka", "Měna", "Stav dokladu", "Poznámka"];
  const rows = records.map((r) => [
    r.date,
    EET_RECORD_KIND_LABELS[r.kind],
    r.documentNumber,
    r.counterparty,
    paymentMethodLabel(r.method, r.channel),
    (r.amountMinor / 100).toFixed(2).replace(".", ","),
    r.currency,
    r.cancelled ? "stornováno" : "platný",
    r.note,
  ]);
  return `\uFEFF${[header, ...rows].map((row) => row.map(escCsv).join(";")).join("\n")}\n`;
}

/** Ruční změna příznaku „podléhá EET“; rozhodnutí se zapíše do auditní stopy dokladu. */
export async function setSubjectToEet(params: {
  companyId: Company["id"];
  kind: EetRecord["kind"];
  id: string;
  subjectToEet: boolean;
  actorUserId: string;
  actorLabel: string;
}): Promise<void> {
  const { companyId, kind, id, subjectToEet } = params;
  await db.transaction(async (tx) => {
    const audit = (docKind: "invoice" | "cash_voucher", documentId: string, from: boolean | null, paymentId?: string) =>
      recordDocumentAudit(tx, {
        companyId,
        docKind,
        documentId,
        action: "eet_changed",
        actorUserId: params.actorUserId,
        actorLabel: params.actorLabel,
        detail: { from, to: subjectToEet, ...(paymentId ? { paymentId } : {}) },
      });
    const assertInForce = (date: string) => {
      if (subjectToEet && !isEetInForce(date)) throw new SettlementError(EET_NOT_IN_FORCE_ERROR);
    };

    if (kind === "payment") {
      const [p] = await tx
        .select()
        .from(payments)
        .where(and(eq(payments.id, id), eq(payments.companyId, companyId)))
        .for("update");
      if (!p) throw new SettlementError("Úhrada nenalezena.", 404);
      if (p.purchaseId || !p.originInvoiceId) {
        throw new SettlementError("Příznak EET se týká jen úhrad vydaných dokladů.", 409);
      }
      if (p.subjectToEet === subjectToEet) return;
      assertInForce(p.paidAt);
      await tx
        .update(payments)
        .set({ subjectToEet })
        .where(and(eq(payments.id, p.id), eq(payments.companyId, companyId)));
      await audit("invoice", p.originInvoiceId, p.subjectToEet, p.id);
      return;
    }

    if (kind === "sales_receipt") {
      const [r] = await tx
        .select()
        .from(invoices)
        .where(and(eq(invoices.id, id), eq(invoices.companyId, companyId)))
        .for("update");
      if (!r) throw new SettlementError("Prodejka nenalezena.", 404);
      if (r.docType !== "sales_receipt" || r.status === "draft") {
        throw new SettlementError("Příznak EET na dokladu má jen vystavená prodejka; u faktury ho nastavte u úhrady.", 409);
      }
      if (r.subjectToEet === subjectToEet) return;
      assertInForce(r.issueDate);
      await tx
        .update(invoices)
        .set({ subjectToEet, updatedAt: new Date().toISOString() })
        .where(and(eq(invoices.id, r.id), eq(invoices.companyId, companyId)));
      await audit("invoice", r.id, r.subjectToEet);
      return;
    }

    const [v] = await tx
      .select()
      .from(cashVouchers)
      .where(and(eq(cashVouchers.id, id), eq(cashVouchers.companyId, companyId)))
      .for("update");
    if (!v) throw new SettlementError("Pokladní doklad nenalezen.", 404);
    if (subjectToEet && v.isInternalTransfer) {
      throw new SettlementError("Interní převod (banka ↔ pokladna) nepodléhá EET.", 409);
    }
    if (v.subjectToEet === subjectToEet) return;
    assertInForce(v.issuedAt);
    await tx
      .update(cashVouchers)
      .set({ subjectToEet })
      .where(and(eq(cashVouchers.id, v.id), eq(cashVouchers.companyId, companyId)));
    await audit("cash_voucher", v.id, v.subjectToEet);
  });
}
