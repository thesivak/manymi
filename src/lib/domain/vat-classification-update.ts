/** Dodatečná změna členění DPH na vystaveném nebo přijatém dokladu, s auditní stopou. */
import { and, asc, eq } from "drizzle-orm";
import { db } from "@/db";
import { invoiceItems, invoices, purchases, type Company } from "@/db/schema";
import { DocumentDomainError, getClosedThroughDuzp, recordDocumentAudit } from "./documents";
import { normalizeCompanyVatStatus } from "./tax";
import {
  usesVatClassification,
  validateVatClassification,
  type VatClassificationDirection,
} from "./vat-classification";

export async function updateVatClassification(params: {
  company: Pick<Company, "id" | "vatStatus" | "vatPayer">;
  direction: VatClassificationDirection;
  documentId: string;
  /** Kód každé položky v pořadí na dokladu; null = neurčeno. */
  codes: Array<string | null>;
  /** Kódy, ze kterých uživatel vycházel. Pokud je mezitím změnil někdo jiný, uložení se odmítne. */
  previousCodes: Array<string | null>;
  actorUserId?: string | null;
  actorLabel: string;
}): Promise<{ changed: number }> {
  const { company, direction, documentId, codes, previousCodes } = params;
  if (!usesVatClassification(normalizeCompanyVatStatus(company.vatStatus, company.vatPayer))) {
    throw new DocumentDomainError("Firma je neplátce DPH, členění DPH se u ní neeviduje.", 400);
  }
  for (const code of codes) {
    const error = validateVatClassification(direction, code);
    if (error) throw new DocumentDomainError(error, 400);
  }
  const assertCount = (count: number) => {
    if (count !== codes.length || count !== previousCodes.length) {
      throw new DocumentDomainError("Položky dokladu se mezitím změnily. Obnovte stránku a zkuste to znovu.", 409);
    }
  };

  return db.transaction(async (tx) => {
    const table = direction === "sale" ? invoices : purchases;
    const [doc] = await tx
      .select({ status: table.status, duzp: table.duzp })
      .from(table)
      .where(and(eq(table.id, documentId), eq(table.companyId, company.id)))
      .for("update");
    if (!doc) throw new DocumentDomainError("Doklad nenalezen.", 404);
    if (doc.status === "draft") {
      throw new DocumentDomainError("Členění DPH konceptu změňte přímo v jeho editoru.", 409);
    }
    if (doc.status === "cancelled") {
      throw new DocumentDomainError("Na stornovaném dokladu nelze členění DPH měnit.", 409);
    }
    const closedThrough = await getClosedThroughDuzp(tx, company.id);
    if (closedThrough && doc.duzp <= closedThrough) {
      throw new DocumentDomainError(
        `Období do ${closedThrough} je účetně uzavřeno (uzávěrka). Členění DPH dokladu k DUZP ${doc.duzp} nelze změnit.`,
        409,
      );
    }

    const changes: Array<{ position: number; from: string | null; to: string | null }> = [];
    const track = (position: number, from: string | null) => {
      if (from !== previousCodes[position]) {
        throw new DocumentDomainError("Členění DPH mezitím změnil někdo jiný. Obnovte stránku a zkuste to znovu.", 409);
      }
      const to = codes[position]!;
      if (from !== to) changes.push({ position, from, to });
      return from !== to;
    };
    const now = new Date().toISOString();

    if (direction === "sale") {
      const rows = await tx
        .select({ id: invoiceItems.id, code: invoiceItems.vatClassification })
        .from(invoiceItems)
        .where(eq(invoiceItems.invoiceId, documentId))
        .orderBy(asc(invoiceItems.position));
      assertCount(rows.length);
      for (const [i, row] of rows.entries()) {
        if (track(i, row.code)) {
          await tx.update(invoiceItems).set({ vatClassification: codes[i] }).where(eq(invoiceItems.id, row.id));
        }
      }
    } else {
      const [row] = await tx
        .select({ itemsJson: purchases.itemsJson })
        .from(purchases)
        .where(and(eq(purchases.id, documentId), eq(purchases.companyId, company.id)));
      const items = JSON.parse(row!.itemsJson || "[]") as Array<{ vatClassification?: string | null }>;
      assertCount(items.length);
      const next = items.map((it, i) =>
        track(i, it.vatClassification ?? null) ? { ...it, vatClassification: codes[i] } : it,
      );
      if (changes.length > 0) {
        await tx
          .update(purchases)
          .set({ itemsJson: JSON.stringify(next), updatedAt: now })
          .where(and(eq(purchases.id, documentId), eq(purchases.companyId, company.id)));
      }
    }

    if (changes.length > 0) {
      if (direction === "sale") {
        await tx
          .update(invoices)
          .set({ updatedAt: now })
          .where(and(eq(invoices.id, documentId), eq(invoices.companyId, company.id)));
      }
      await recordDocumentAudit(tx, {
        companyId: company.id,
        docKind: direction === "sale" ? "invoice" : "purchase",
        documentId,
        action: "vat_classification_changed",
        actorUserId: params.actorUserId,
        actorLabel: params.actorLabel,
        detail: { changes },
        now,
      });
    }
    return { changed: changes.length };
  });
}
