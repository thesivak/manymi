/**
 * Historie plateb na detailu dokladu. Vlastní úhrady dokladu (lze je odebrat) a u daňového
 * dokladu k platbě / vyúčtování zálohy navíc úhrady zdrojové zálohové faktury (jen ke čtení).
 */
import { and, asc, eq } from "drizzle-orm";
import { db } from "@/db";
import { invoices, paymentAllocations, payments } from "@/db/schema";
import { paymentHistorySourceId } from "@/lib/domain/derived-document";

export interface RecordedPayment {
  paymentId: string;
  amountMinor: number;
  paidAt: string;
  method: string;
  note: string;
}

export interface PaymentHistory {
  own: RecordedPayment[];
  /** Úhrady zdrojové zálohy; null, pokud doklad žádný zdroj úhrad nemá. */
  source: { id: string; number: string; payments: RecordedPayment[] } | null;
}

async function allocationsOf(companyId: string, invoiceId: string): Promise<RecordedPayment[]> {
  return db
    .select({
      paymentId: payments.id,
      amountMinor: paymentAllocations.amountMinor,
      paidAt: payments.paidAt,
      method: payments.method,
      note: payments.note,
    })
    .from(paymentAllocations)
    .innerJoin(payments, eq(paymentAllocations.paymentId, payments.id))
    .where(and(eq(paymentAllocations.invoiceId, invoiceId), eq(payments.companyId, companyId)))
    .orderBy(asc(payments.paidAt), asc(payments.createdAt));
}

export async function loadPaymentHistory(
  companyId: string,
  inv: { id: string; docType: string; relatedDocumentId: string | null; proformaDeductionMinor: number },
): Promise<PaymentHistory> {
  const sourceId = paymentHistorySourceId(inv);
  const [own, sourceDoc] = await Promise.all([
    allocationsOf(companyId, inv.id),
    sourceId
      ? db
          .select({ id: invoices.id, number: invoices.number, docType: invoices.docType })
          .from(invoices)
          .where(and(eq(invoices.id, sourceId), eq(invoices.companyId, companyId)))
          .then((rows) => rows[0] ?? null)
      : Promise.resolve(null),
  ]);
  // Úhrady zdroje ukazujeme jen u skutečné zálohové faktury téže firmy.
  if (!sourceDoc || sourceDoc.docType !== "proforma") return { own, source: null };
  return {
    own,
    source: {
      id: sourceDoc.id,
      number: sourceDoc.number,
      payments: await allocationsOf(companyId, sourceDoc.id),
    },
  };
}
