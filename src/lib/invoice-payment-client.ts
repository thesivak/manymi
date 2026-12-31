"use client";

import type { ConfirmOptions } from "@/components/ui/confirm-dialog";
import { formatCzk, formatDateCz } from "@/lib/domain/money";

interface WaitingMovement {
  id: string;
  bookedAt: string;
  amountMinor: number;
  currency: string;
  counterpartyName: string;
}

export type InvoicePaymentResult =
  | { ok: true; paired: boolean }
  | { ok: false; cancelled?: boolean; error?: string };

async function post(url: string, body: unknown) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { res, json: await res.json().catch(() => ({})) };
}

/**
 * Zapíše ruční úhradu dokladu. Pokud na účtu čeká nespárovaná platba se stejným VS,
 * nabídne místo ruční úhrady spárování s ní (jinak by úhrada vznikla dvakrát).
 */
export async function recordInvoicePaymentWithBankCheck(
  invoiceId: string,
  payload: Record<string, unknown>,
  confirm: (options: ConfirmOptions) => Promise<boolean>,
): Promise<InvoicePaymentResult> {
  const url = `/api/invoices/${invoiceId}/payments`;
  let { res, json } = await post(url, payload);
  if (res.status === 409 && json.code === "unmatched_bank_movement" && Array.isArray(json.movements) && json.movements.length > 0) {
    const movements = json.movements as WaitingMovement[];
    if (movements.length === 1) {
      const m = movements[0];
      const desc = [formatDateCz(m.bookedAt), formatCzk(m.amountMinor, { currency: m.currency }), m.counterpartyName].filter(Boolean).join(" · ");
      const pairIt = await confirm({
        title: "Na účtu čeká platba k tomuto dokladu",
        description: `Nespárovaná platba se stejným variabilním symbolem: ${desc}. Doporučujeme doklad spárovat s ní místo ruční úhrady.`,
        confirmLabel: "Spárovat s platbou",
        cancelLabel: "Nespárovat",
      });
      if (pairIt) {
        const pair = await post("/api/bank", {
          kind: "pair_manual", transactionId: m.id, invoiceId,
          // Volba z formuláře se spárováním nesmí ztratit; datum platby určuje bankovní pohyb.
          channel: payload.channel ?? null, subjectToEet: payload.subjectToEet ?? null,
        });
        if (!pair.res.ok) return { ok: false, error: pair.json.error ?? "Platbu se nepodařilo spárovat." };
        return { ok: true, paired: true };
      }
    }
    const manual = await confirm({
      title: "Zapsat úhradu přesto ručně?",
      description: movements.length === 1
        ? "Bankovní platba pak zůstane nespárovaná."
        : `Na účtu čekají ${movements.length} nespárované platby se stejným variabilním symbolem. Doporučujeme je spárovat ve Finance → Banka a párování.`,
      confirmLabel: "Zapsat ručně",
    });
    if (!manual) return { ok: false, cancelled: true };
    ({ res, json } = await post(url, { ...payload, ignoreBankMovements: true }));
  }
  if (!res.ok) return { ok: false, error: json.error };
  return { ok: true, paired: false };
}
