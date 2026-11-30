import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { and, desc, eq } from "drizzle-orm";
import { db } from "@/db";
import {
  bankAccounts,
  bankTransactions,
  invoices,
  payments,
  purchases,
} from "@/db/schema";
import { getAuthContext } from "@/lib/auth";
import { parseBankCsvStatement } from "@/lib/domain/bank-and-inbox";
import { todayIso } from "@/lib/domain/czech";
import {
  type DbTx,
  SettlementError,
  checkBankPairing,
  documentRemainingMinor,
  invoicePaymentEligibility,
  isValidIsoDate,
  lockInvoice,
  nextPaidState,
  normalizeCurrency,
  purchasePaymentEligibility,
  recordInvoicePayment,
  reverseInvoicePayment,
} from "@/lib/domain/settlement";

/** Tolerance automatického párování (zaokrouhlení / bankovní poplatky) v haléřích. */
const AUTO_PAIR_TOLERANCE_MINOR = 100;
const CSV_INSERT_CHUNK = 500;

type BankTxRow = typeof bankTransactions.$inferSelect;

export async function GET() {
  const ctx = await getAuthContext();
  if (!ctx) return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });

  const [txs, accounts, openInvoices, openPurchases] = await Promise.all([
    db
      .select()
      .from(bankTransactions)
      .where(eq(bankTransactions.companyId, ctx.activeCompany.id))
      .orderBy(desc(bankTransactions.bookedAt), desc(bankTransactions.createdAt)),
    db
      .select()
      .from(bankAccounts)
      .where(eq(bankAccounts.companyId, ctx.activeCompany.id)),
    db
      .select()
      .from(invoices)
      .where(and(eq(invoices.companyId, ctx.activeCompany.id), eq(invoices.status, "issued"))),
    db
      .select()
      .from(purchases)
      .where(eq(purchases.companyId, ctx.activeCompany.id)),
  ]);

  return NextResponse.json({
    transactions: txs,
    bankAccounts: accounts,
    unpaidInvoices: openInvoices
      .filter((i) => i.totalMinor > 0 && invoicePaymentEligibility(i).ok)
      .map((i) => ({
        id: i.id,
        number: i.number,
        variableSymbol: i.variableSymbol,
        currency: normalizeCurrency(i.currency),
        remainingMinor: documentRemainingMinor(i),
        customerName: (JSON.parse(i.customerSnapshotJson) as { name?: string }).name ?? "",
      })),
    unpaidPurchases: openPurchases
      .filter((p) => p.totalMinor > 0 && purchasePaymentEligibility(p).ok)
      .map((p) => ({
        id: p.id,
        number: p.number,
        variableSymbol: p.variableSymbol,
        currency: normalizeCurrency(p.currency),
        remainingMinor: documentRemainingMinor(p),
        supplierName: (JSON.parse(p.supplierSnapshotJson) as { name?: string }).name ?? "",
      })),
  });
}

function settlementErrorResponse(err: unknown) {
  if (err instanceof SettlementError) {
    return NextResponse.json({ error: err.message }, { status: err.status });
  }
  throw err;
}

/** Ověří, že bankovní účet patří aktivní firmě. Prázdná hodnota = bez účtu. */
async function resolveBankAccountId(companyId: string, raw: unknown): Promise<string | null> {
  if (typeof raw !== "string" || !raw) return null;
  const [acc] = await db
    .select({ id: bankAccounts.id })
    .from(bankAccounts)
    .where(and(eq(bankAccounts.id, raw), eq(bankAccounts.companyId, companyId)));
  if (!acc) throw new SettlementError("Bankovní účet nenalezen.", 404);
  return acc.id;
}

/** Zamkne bankovní pohyb firmy a ověří, že ještě není spárovaný. */
async function lockUnmatchedBankTx(tx: DbTx, companyId: string, transactionId: string) {
  const [btx] = await tx
    .select()
    .from(bankTransactions)
    .where(and(eq(bankTransactions.id, transactionId), eq(bankTransactions.companyId, companyId)))
    .for("update");
  if (!btx) throw new SettlementError("Bankovní pohyb nenalezen.", 404);
  // Kontrola před zamčením dokladu — spárovaný pohyb nesmí čekat na zámek dokladu.
  if (btx.matchStatus !== "unmatched" || btx.paymentId) {
    throw new SettlementError("Bankovní pohyb je již spárovaný nebo ignorovaný.", 409);
  }
  return btx;
}

function bankNote(btx: BankTxRow) {
  return `Bankovní pohyb: ${btx.counterpartyName || btx.note || "párování"}`;
}

/** Spáruje pohyb s vydanou fakturou: úhrada + alokace + přepočet + označení pohybu v jedné transakci. */
async function pairWithInvoice(companyId: string, transactionId: string, invoiceId: string) {
  return db.transaction(async (tx) => {
    const btx = await lockUnmatchedBankTx(tx, companyId, transactionId);
    const inv = await lockInvoice(tx, companyId, invoiceId);
    if (!inv) throw new SettlementError("Faktura nenalezena.", 404);

    const check = checkBankPairing(btx, { kind: "invoice", ...inv });
    if (!check.ok) throw new SettlementError(check.error, 409);

    const now = new Date().toISOString();
    const { paymentId } = await recordInvoicePayment(tx, {
      companyId,
      invoice: inv,
      allocMinor: check.allocMinor,
      // Úhrada eviduje celý bankovní pohyb, k faktuře se alokuje nejvýše zbývající částka.
      paymentAmountMinor: btx.amountMinor,
      currency: btx.currency,
      paidAt: btx.bookedAt,
      method: "bank_transfer",
      variableSymbol: btx.variableSymbol || inv.variableSymbol,
      note: bankNote(btx),
      now,
    });

    await tx
      .update(bankTransactions)
      .set({ matchStatus: "matched", matchedInvoiceId: inv.id, matchedPurchaseId: null, paymentId })
      .where(eq(bankTransactions.id, btx.id));
    return { paymentId, allocMinor: check.allocMinor };
  });
}

/** Spáruje odchozí pohyb s přijatým dokladem (nákupem) v jedné transakci. */
async function pairWithPurchase(companyId: string, transactionId: string, purchaseId: string) {
  return db.transaction(async (tx) => {
    const btx = await lockUnmatchedBankTx(tx, companyId, transactionId);
    const [p] = await tx
      .select()
      .from(purchases)
      .where(and(eq(purchases.id, purchaseId), eq(purchases.companyId, companyId)))
      .for("update");
    if (!p) throw new SettlementError("Doklad nenalezen.", 404);

    const check = checkBankPairing(btx, { kind: "purchase", ...p });
    if (!check.ok) throw new SettlementError(check.error, 409);

    const now = new Date().toISOString();
    const paymentId = crypto.randomUUID();
    // Nákupy nemají tabulku alokací, proto úhrada nese přesně započtenou částku —
    // jen tak lze spárování později přesně vrátit.
    await tx.insert(payments).values({
      id: paymentId,
      companyId,
      direction: "out",
      amountMinor: check.allocMinor,
      currency: normalizeCurrency(btx.currency),
      paidAt: btx.bookedAt,
      method: "bank_transfer",
      variableSymbol: btx.variableSymbol || p.variableSymbol,
      note: `Spárováno s nákupem ${p.number}`,
      createdAt: now,
    });
    const next = nextPaidState(
      { paidMinor: p.paidMinor, paidAt: p.paidAt },
      check.allocMinor,
      [p.paidAt ?? "", btx.bookedAt],
    );
    await tx
      .update(purchases)
      .set({ paidMinor: next.paidMinor, paidAt: next.paidAt, updatedAt: now })
      .where(eq(purchases.id, p.id));
    await tx
      .update(bankTransactions)
      .set({ matchStatus: "matched", matchedPurchaseId: p.id, matchedInvoiceId: null, paymentId })
      .where(eq(bankTransactions.id, btx.id));
    return { paymentId, allocMinor: check.allocMinor };
  });
}

/**
 * Zruší spárování: odstraní úhradu (a alokace), přepočte dotčené doklady a vrátí pohyb
 * do stavu „nespárováno“ — vše v jedné transakci.
 */
async function unpairTransaction(companyId: string, transactionId: string) {
  return db.transaction(async (tx) => {
    const [btx] = await tx
      .select()
      .from(bankTransactions)
      .where(and(eq(bankTransactions.id, transactionId), eq(bankTransactions.companyId, companyId)))
      .for("update");
    if (!btx) throw new SettlementError("Bankovní pohyb nenalezen.", 404);

    const reset = {
      matchStatus: "unmatched",
      matchedInvoiceId: null,
      matchedPurchaseId: null,
      paymentId: null,
    };

    if (!btx.paymentId) {
      if (btx.matchStatus === "unmatched") {
        throw new SettlementError("Bankovní pohyb není spárovaný.", 409);
      }
      await tx.update(bankTransactions).set(reset).where(eq(bankTransactions.id, btx.id));
      return;
    }

    if (btx.matchedPurchaseId) {
      const [p] = await tx
        .select()
        .from(purchases)
        .where(and(eq(purchases.id, btx.matchedPurchaseId), eq(purchases.companyId, companyId)))
        .for("update");
      const [payment] = await tx
        .select()
        .from(payments)
        .where(and(eq(payments.id, btx.paymentId), eq(payments.companyId, companyId)))
        .for("update");
      if (p && payment) {
        const next = nextPaidState(
          { paidMinor: p.paidMinor, paidAt: p.paidAt },
          -payment.amountMinor,
          [],
        );
        await tx
          .update(purchases)
          .set({ paidMinor: next.paidMinor, paidAt: next.paidAt, updatedAt: new Date().toISOString() })
          .where(eq(purchases.id, p.id));
      }
      await tx.update(bankTransactions).set(reset).where(eq(bankTransactions.id, btx.id));
      if (payment) await tx.delete(payments).where(eq(payments.id, payment.id));
      return;
    }

    // Úhrada vydaných dokladů: smaže úhradu, přepočte všechny doklady a resetuje pohyb.
    await reverseInvoicePayment(tx, companyId, btx.paymentId);
  });
}

export async function POST(req: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return NextResponse.json({ error: "Neplatný požadavek." }, { status: 400 });

  const now = new Date().toISOString();
  const companyId = ctx.activeCompany.id;

  try {
    if (body.kind === "add_manual") {
      const amountMinor = Number(body.amountMinor);
      if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
        return NextResponse.json({ error: "Částka pohybu musí být kladná." }, { status: 400 });
      }
      const bookedAt =
        typeof body.bookedAt === "string" && body.bookedAt ? body.bookedAt : todayIso();
      if (!isValidIsoDate(bookedAt)) {
        return NextResponse.json({ error: "Neplatné datum pohybu." }, { status: 400 });
      }
      const currency = normalizeCurrency(typeof body.currency === "string" ? body.currency : "");
      if (!/^[A-Z]{3}$/.test(currency)) {
        return NextResponse.json({ error: "Neplatná měna pohybu." }, { status: 400 });
      }
      const bankAccountId = await resolveBankAccountId(companyId, body.bankAccountId);
      const id = crypto.randomUUID();
      await db.insert(bankTransactions).values({
        id,
        companyId,
        bankAccountId,
        direction: body.direction === "debit" ? "debit" : "credit",
        amountMinor,
        currency,
        bookedAt,
        counterpartyName: String(body.counterpartyName ?? "").trim(),
        counterpartyAccount: String(body.counterpartyAccount ?? "").trim(),
        variableSymbol: String(body.variableSymbol ?? "").replace(/\D/g, "").slice(0, 10),
        note: String(body.note ?? "").trim(),
        matchStatus: "unmatched",
        createdAt: now,
      });
      return NextResponse.json({ id }, { status: 201 });
    }

    if (body.kind === "import_csv") {
      const csvText = typeof body.csvText === "string" ? body.csvText : "";
      const parsed = parseBankCsvStatement(csvText);
      if (parsed.length === 0) {
        return NextResponse.json(
          { error: "V CSV výpisu nebyly rozpoznány žádné platné pohyby." },
          { status: 400 },
        );
      }
      const bankAccountId = await resolveBankAccountId(companyId, body.bankAccountId);
      const rows = parsed.map((row) => ({
        id: crypto.randomUUID(),
        companyId,
        bankAccountId,
        direction: row.direction,
        amountMinor: row.amountMinor,
        currency: normalizeCurrency(row.currency),
        bookedAt: row.bookedAt,
        counterpartyName: row.counterpartyName,
        counterpartyAccount: row.counterpartyAccount,
        variableSymbol: row.variableSymbol,
        note: row.note,
        matchStatus: "unmatched",
        createdAt: now,
      }));
      await db.transaction(async (tx) => {
        for (let i = 0; i < rows.length; i += CSV_INSERT_CHUNK) {
          await tx.insert(bankTransactions).values(rows.slice(i, i + CSV_INSERT_CHUNK));
        }
      });
      return NextResponse.json({ ok: true, imported: parsed.length }, { status: 201 });
    }

    if (body.kind === "auto_pair") {
      const [unmatched, openInvs, openPurch] = await Promise.all([
        db
          .select()
          .from(bankTransactions)
          .where(
            and(
              eq(bankTransactions.companyId, companyId),
              eq(bankTransactions.matchStatus, "unmatched"),
            ),
          ),
        db
          .select()
          .from(invoices)
          .where(and(eq(invoices.companyId, companyId), eq(invoices.status, "issued"))),
        db
          .select()
          .from(purchases)
          .where(eq(purchases.companyId, companyId)),
      ]);

      let matchedCount = 0;
      const usedInv = new Set<string>();
      const usedPurch = new Set<string>();
      // Vyžaduje shodu VS, směru, měny a částky (v toleranci) se zbývající částkou dokladu.
      const isCandidate = (
        btx: BankTxRow,
        doc: Parameters<typeof checkBankPairing>[1] & { variableSymbol: string },
      ) => {
        if (doc.variableSymbol !== btx.variableSymbol) return false;
        const check = checkBankPairing(btx, doc);
        return (
          check.ok &&
          Math.abs(check.remainingMinor - btx.amountMinor) <= AUTO_PAIR_TOLERANCE_MINOR
        );
      };

      for (const btx of unmatched) {
        if (!btx.variableSymbol || btx.paymentId) continue;
        try {
          if (btx.direction === "credit") {
            // Automaticky jen jednoznačná shoda; víc kandidátů nechá pohyb k ručnímu spárování.
            const candidates = openInvs.filter(
              (i) => !usedInv.has(i.id) && isCandidate(btx, { kind: "invoice", ...i }),
            );
            const match = candidates.length === 1 ? candidates[0] : undefined;
            if (match) {
              usedInv.add(match.id);
              await pairWithInvoice(companyId, btx.id, match.id);
              matchedCount += 1;
            }
          } else {
            const candidatesP = openPurch.filter(
              (p) => !usedPurch.has(p.id) && isCandidate(btx, { kind: "purchase", ...p }),
            );
            const matchP = candidatesP.length === 1 ? candidatesP[0] : undefined;
            if (matchP) {
              usedPurch.add(matchP.id);
              await pairWithPurchase(companyId, btx.id, matchP.id);
              matchedCount += 1;
            }
          }
        } catch (err) {
          // Souběžná změna (pohyb/doklad mezitím spárován či uhrazen) — pohyb přeskočíme.
          if (!(err instanceof SettlementError)) throw err;
        }
      }

      return NextResponse.json({ ok: true, matchedCount });
    }

    if (body.kind === "pair_manual" && typeof body.transactionId === "string") {
      if (typeof body.invoiceId === "string" && body.invoiceId) {
        const result = await pairWithInvoice(companyId, body.transactionId, body.invoiceId);
        return NextResponse.json({ ok: true, ...result });
      }
      if (typeof body.purchaseId === "string" && body.purchaseId) {
        const result = await pairWithPurchase(companyId, body.transactionId, body.purchaseId);
        return NextResponse.json({ ok: true, ...result });
      }
      return NextResponse.json({ error: "Chybí doklad ke spárování." }, { status: 400 });
    }

    if (body.kind === "unpair" && typeof body.transactionId === "string") {
      await unpairTransaction(companyId, body.transactionId);
      return NextResponse.json({ ok: true });
    }
  } catch (err) {
    return settlementErrorResponse(err);
  }

  return NextResponse.json({ error: "Neznámá bankovní akce." }, { status: 400 });
}

/**
 * Smazání bankovního pohybu. Spárovaný pohyb (s evidovanou úhradou) smazat nelze —
 * smazání řádku výpisu nesmí potichu měnit úhrady dokladů. Nejprve je nutné spárování
 * zrušit (POST kind "unpair") nebo odebrat úhradu u dokladu.
 */
export async function DELETE(req: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  const id = new URL(req.url).searchParams.get("id");
  if (!id) return NextResponse.json({ error: "Chybí id." }, { status: 400 });
  const companyId = ctx.activeCompany.id;

  try {
    await db.transaction(async (tx) => {
      const [btx] = await tx
        .select()
        .from(bankTransactions)
        .where(and(eq(bankTransactions.id, id), eq(bankTransactions.companyId, companyId)))
        .for("update");
      if (!btx) throw new SettlementError("Bankovní pohyb nenalezen.", 404);
      if (btx.paymentId) {
        throw new SettlementError(
          "Bankovní pohyb je spárovaný s úhradou dokladu. Nejprve zrušte spárování (nebo odeberte úhradu u dokladu), poté jej lze smazat.",
          409,
        );
      }
      await tx.delete(bankTransactions).where(eq(bankTransactions.id, btx.id));
    });
  } catch (err) {
    return settlementErrorResponse(err);
  }
  return NextResponse.json({ ok: true });
}
