import crypto from "node:crypto";
import { bankAuditEvents } from "@/db/schema";
import type { DbTx } from "./domain/settlement";

export async function auditBank(tx: DbTx, companyId: string, transactionId: string, action: string, actor: string, detail: unknown) {
  await tx.insert(bankAuditEvents).values({
    id: crypto.randomUUID(), companyId, transactionId, action, actor,
    detailJson: JSON.stringify(detail), createdAt: new Date().toISOString(),
  });
}
