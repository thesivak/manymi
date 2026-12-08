/**
 * Kontrola denního limitu plateb v hotovosti dle § 4 zákona č. 254/2004 Sb. (270 000 Kč/den).
 *
 * Zákon sčítá všechny hotovostní platby uskutečněné během jednoho kalendářního dne mezi
 * týmž poskytovatelem a týmž příjemcem (včetně cizích měn přepočtených kurzem ČNB k datu platby).
 * Interní převody banka ↔ pokladna (bez protistrany / s označením interního převodu) pod limit nespadají.
 */

import { and, eq, inArray, ne, sql } from "drizzle-orm";
import {
  bankTransactions,
  cashRegisters,
  cashVouchers,
  invoices,
  paymentAllocations,
  payments,
  purchases,
} from "@/db/schema";
import { resolveCnbQuoteForDate } from "./cnb";
import { convertMinorToCzk, formatCzk } from "./money";
import { CASH_PAYMENT_LIMIT_CZK_MINOR } from "./tax";
import type { DbTransaction } from "./numbering";

export function normalizePartyIco(raw: string | null | undefined): string {
  const digits = (raw ?? "").replace(/\D/g, "");
  return /^\d{8}$/.test(digits) ? digits : "";
}

export function normalizePartyKey(raw: string): string {
  const cleaned = raw
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[.,'"„“‚‘()\-–—/]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  // Sjednocení rozdílného zápisu českých právních forem („s. r. o.“ / „s.r.o.“ / „sro“, „a. s.“ / „as“ atd.)
  return cleaned
    .replace(/\bs r o\b/g, "sro")
    .replace(/\ba s\b/g, "as")
    .replace(/\bv o s\b/g, "vos")
    .replace(/\bk s\b/g, "ks")
    .replace(/\bz s\b/g, "zs")
    .replace(/\bo p s\b/g, "ops")
    .replace(/\bspol sro\b/g, "sro")
    .replace(/\s+/g, " ")
    .trim();
}

export interface DailyCashEntry {
  counterpartyName: string;
  counterpartyIco?: string;
  amountCzkMinor: number;
  direction: "in" | "out";
}

function sameCashCounterparty(
  a: { nameKey: string; ico: string },
  b: { nameKey: string; ico: string },
): boolean {
  if (a.ico && b.ico) return a.ico === b.ico;
  return a.nameKey === b.nameKey;
}

/**
 * Čistá vyhodnocovací funkce denního hotovostního limitu (§ 4 zák. č. 254/2004 Sb.).
 * Testovatelná přímo v unit testech bez potřeby živé DB.
 */
export function evaluateDailyCashLimit(params: {
  date: string;
  direction: "in" | "out";
  counterpartyName?: string;
  counterpartyIco?: string;
  newAmountCzkMinor: number;
  existingSameDayEntries: DailyCashEntry[];
  isInternalTransfer?: boolean;
}): { ok: true; totalTodayCzkMinor: number } | { ok: false; error: string } {
  if (params.isInternalTransfer) {
    return { ok: true, totalTodayCzkMinor: 0 };
  }

  const newCzk = Math.abs(params.newAmountCzkMinor);
  if (newCzk > CASH_PAYMENT_LIMIT_CZK_MINOR) {
    return {
      ok: false,
      error: `Hotovostní platba (${formatCzk(newCzk)}) přesahuje zákonný denní limit 270 000 Kč (§ 4 zákona č. 254/2004 Sb.). Použijte bezhotovostní převod.`,
    };
  }

  const rawPartyKey = normalizePartyKey(params.counterpartyName ?? "");
  // Bez uvedené protistrany nelze obejít denní limit § 4 zák. 254/2004 Sb. rozdělením plateb:
  // všechny nepojmenované hotovostní doklady téhož dne a směru sčítáme společně.
  const targetParty = {
    nameKey: rawPartyKey || "__unnamed__",
    ico: normalizePartyIco(params.counterpartyIco),
  };

  let existingCzk = 0;
  for (const entry of params.existingSameDayEntries) {
    if (entry.direction !== params.direction) continue;
    const entryParty = {
      nameKey: normalizePartyKey(entry.counterpartyName) || "__unnamed__",
      ico: normalizePartyIco(entry.counterpartyIco),
    };
    if (!sameCashCounterparty(targetParty, entryParty)) continue;
    existingCzk += Math.abs(entry.amountCzkMinor);
  }

  const totalTodayCzkMinor = existingCzk + newCzk;
  if (totalTodayCzkMinor > CASH_PAYMENT_LIMIT_CZK_MINOR) {
    const partyDesc = rawPartyKey
      ? `vůči „${params.counterpartyName}“`
      : targetParty.ico
        ? `vůči IČO ${targetParty.ico}`
        : "bez uvedené protistrany (zadejte protistranu pro oddělené sledování limitu)";
    return {
      ok: false,
      error: `Denní součet hotovostních plateb ${partyDesc} k ${params.date} (${formatCzk(totalTodayCzkMinor)}) přesahuje zákonný limit 270 000 Kč (§ 4 zákona č. 254/2004 Sb.).`,
    };
  }

  return { ok: true, totalTodayCzkMinor };
}

export async function convertCashAmountToCzkForDate(
  amountMinor: number,
  currency: string,
  paymentDate: string,
): Promise<number> {
  const cur = (currency || "CZK").trim().toUpperCase();
  const absMinor = Math.abs(amountMinor);
  if (cur === "CZK" || absMinor === 0) return absMinor;
  const quote = await resolveCnbQuoteForDate(cur, paymentDate.slice(0, 10));
  return convertMinorToCzk(absMinor, cur, quote.rateNumeric, quote.amount);
}

function extractPartyIdentity(snapshotJson: string | null | undefined): {
  name: string;
  ico: string;
} {
  if (!snapshotJson) return { name: "", ico: "" };
  try {
    const parsed = JSON.parse(snapshotJson) as { name?: string; ico?: string };
    return {
      name: parsed.name ?? "",
      ico: normalizePartyIco(parsed.ico),
    };
  } catch {
    return { name: "", ico: "" };
  }
}

/**
 * Zkontroluje denní součet hotovostních plateb v Kč vůči jedné protistraně v rámci transakce.
 * Serializuje souběžné kontroly přes transakční advisory lock (`pg_advisory_xact_lock`)
 * a agreguje všechny 4 zdroje hotovosti: pokladní doklady, hotovostní úhrady faktur,
 * hotovostní nákupy a hotovostní prodejky (`sales_receipt`).
 */
export async function checkDailyCashLimit(
  tx: DbTransaction,
  params: {
    companyId: string;
    date: string;
    amountMinor: number;
    currency: string;
    direction: "in" | "out";
    counterpartyName?: string;
    counterpartyIco?: string;
    isInternalTransfer?: boolean;
  },
): Promise<{ ok: true; totalTodayCzkMinor: number } | { ok: false; error: string }> {
  if (params.isInternalTransfer) {
    return { ok: true, totalTodayCzkMinor: 0 };
  }

  const day = params.date.slice(0, 10);
  const cnbCache = new Map<string, { rateNumeric: number; amount: number }>();
  const convertForDayStrict = async (amountMinor: number, currency: string): Promise<number> => {
    const cur = (currency || "CZK").trim().toUpperCase();
    const absMinor = Math.abs(amountMinor);
    if (cur === "CZK" || absMinor === 0) return absMinor;
    let quote = cnbCache.get(cur);
    if (!quote) {
      const resolved = await resolveCnbQuoteForDate(cur, day);
      quote = { rateNumeric: resolved.rateNumeric, amount: resolved.amount };
      cnbCache.set(cur, quote);
    }
    return convertMinorToCzk(absMinor, cur, quote.rateNumeric, quote.amount);
  };

  let newAmountCzk: number;
  try {
    newAmountCzk = await convertForDayStrict(params.amountMinor, params.currency);
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof Error
          ? `Nelze ověřit hotovostní limit 270 000 Kč pro měnu ${params.currency}: ${err.message}`
          : "Nelze ověřit hotovostní limit 270 000 Kč pro cizí měnu.",
    };
  }

  // Jednotlivá platba sama o sobě přesahuje 270 000 Kč (rychlé zamítnutí bez zámků)
  if (newAmountCzk > CASH_PAYMENT_LIMIT_CZK_MINOR) {
    return {
      ok: false,
      error: `Hotovostní platba (${formatCzk(newAmountCzk)}) přesahuje zákonný denní limit 270 000 Kč (§ 4 zákona č. 254/2004 Sb.). Použijte bezhotovostní převod.`,
    };
  }

  const targetParty = {
    nameKey: normalizePartyKey(params.counterpartyName ?? "") || "__unnamed__",
    ico: normalizePartyIco(params.counterpartyIco),
  };

  // Serializace na úrovni firma + den + směr brání souběžnému obejití limitu variantami názvu či IČO.
  const lockKey = `cash_limit:${params.companyId}:${day}:${params.direction}`;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);

  // Sčítáme (s normalizací data LEFT(col, 10) = day pro zpětnou kompatibilitu s ISO timestampy):
  // 1) pokladní doklady téhož dne a směru (mimo stornovaných a mimo interní převody)
  // 2) hotovostní úhrady faktur (payments.direction je 'in' | 'out', sčítáme alokaci aby se vícenásobné alokace nezdvojily)
  // 3) při směru 'out': hotovostní přijaté faktury / účtenky uhrazené téhož dne
  // 4) při směru 'in': hotovostní prodejky (sales_receipt) vystavené téhož dne
  const [
    sameDayVouchers,
    sameDayInvoiceCashPayments,
    sameDayCashPurchases,
    sameDayLegacyCashPurchases,
    sameDayCashReceipts,
  ] = await Promise.all([
    tx
      .select({
        amountMinor: cashVouchers.amountMinor,
        counterpartyName: cashVouchers.counterpartyName,
        direction: cashVouchers.direction,
        voucherCurrency: cashVouchers.currency,
        registerCurrency: cashRegisters.currency,
        invoiceId: cashVouchers.invoiceId,
        purchaseId: cashVouchers.purchaseId,
      })
      .from(cashVouchers)
      .innerJoin(cashRegisters, eq(cashVouchers.cashRegisterId, cashRegisters.id))
      .where(
        and(
          eq(cashVouchers.companyId, params.companyId),
          sql`LEFT(${cashVouchers.issuedAt}, 10) = ${day}`,
          eq(cashVouchers.direction, params.direction),
          ne(cashVouchers.status, "cancelled"),
          eq(cashVouchers.isInternalTransfer, false),
        ),
      ),
    tx
      .select({
        paymentId: payments.id,
        paymentAmountMinor: payments.amountMinor,
        purchaseId: payments.purchaseId,
        originInvoiceId: payments.originInvoiceId,
        paymentCounterpartySnapshotJson: payments.counterpartySnapshotJson,
        invoiceId: paymentAllocations.invoiceId,
        allocAmountMinor: paymentAllocations.amountMinor,
        currency: payments.currency,
        direction: payments.direction,
        customerSnapshotJson: invoices.customerSnapshotJson,
        bankMatchedInvoiceId: bankTransactions.matchedInvoiceId,
      })
      .from(payments)
      .leftJoin(paymentAllocations, eq(paymentAllocations.paymentId, payments.id))
      .leftJoin(
        invoices,
        and(
          eq(paymentAllocations.invoiceId, invoices.id),
          eq(invoices.companyId, params.companyId),
        ),
      )
      .leftJoin(
        bankTransactions,
        and(
          eq(bankTransactions.paymentId, payments.id),
          eq(bankTransactions.companyId, params.companyId),
        ),
      )
      .where(
        and(
          eq(payments.companyId, params.companyId),
          sql`LEFT(${payments.paidAt}, 10) = ${day}`,
          eq(payments.method, "cash"),
          eq(payments.direction, params.direction),
        ),
      ),
    params.direction === "out"
      ? tx
          .select({
            purchaseId: purchases.id,
            amountMinor: payments.amountMinor,
            currency: payments.currency,
            supplierSnapshotJson: purchases.supplierSnapshotJson,
          })
          .from(payments)
          .innerJoin(purchases, eq(payments.purchaseId, purchases.id))
          .where(
            and(
              eq(payments.companyId, params.companyId),
              eq(purchases.companyId, params.companyId),
              sql`LEFT(${payments.paidAt}, 10) = ${day}`,
              eq(payments.method, "cash"),
              eq(payments.direction, "out"),
              ne(purchases.status, "cancelled"),
            ),
          )
      : Promise.resolve([]),
    // Zpětná kompatibilita pro importované / starší hotovostní nákupy bez navázaného řádku v tabulce payments
    params.direction === "out"
      ? tx
          .select({
            id: purchases.id,
            paidMinor: purchases.paidMinor,
            currency: purchases.currency,
            supplierSnapshotJson: purchases.supplierSnapshotJson,
          })
          .from(purchases)
          .where(
            and(
              eq(purchases.companyId, params.companyId),
              eq(purchases.paymentMethod, "cash"),
              sql`LEFT(COALESCE(${purchases.paidAt}, ${purchases.issueDate}), 10) = ${day}`,
              ne(purchases.status, "cancelled"),
            ),
          )
      : Promise.resolve([]),
    params.direction === "in"
      ? tx
          .select({
            totalMinor: invoices.totalMinor,
            currency: invoices.currency,
            customerSnapshotJson: invoices.customerSnapshotJson,
          })
          .from(invoices)
          .where(
            and(
              eq(invoices.companyId, params.companyId),
              eq(invoices.docType, "sales_receipt"),
              eq(invoices.paymentMethod, "cash"),
              sql`LEFT(${invoices.issueDate}, 10) = ${day}`,
              eq(invoices.status, "issued"),
            ),
          )
      : Promise.resolve([]),
  ]);

  const entries: DailyCashEntry[] = [];
  const countedCashMinorByPurchaseId = new Map<string, number>();
  const countedPurchaseCashByKey = new Map<string, number>();

  const pushIfMatching = async (item: {
    counterpartyName: string;
    counterpartyIco?: string;
    amountMinor: number;
    currency: string;
    direction: "in" | "out";
  }): Promise<string | null> => {
    const entryParty = {
      nameKey: normalizePartyKey(item.counterpartyName) || "__unnamed__",
      ico: normalizePartyIco(item.counterpartyIco),
    };
    if (!sameCashCounterparty(targetParty, entryParty)) return null;
    try {
      // § 4 zákona č. 254/2004 Sb.: všechny cizoměnové položky dne se přepočítávají kurzem ČNB k datu platby.
      const czk = await convertForDayStrict(item.amountMinor, item.currency);
      entries.push({
        counterpartyName: item.counterpartyName,
        counterpartyIco: item.counterpartyIco,
        amountCzkMinor: czk,
        direction: item.direction,
      });
      return null;
    } catch (err) {
      return err instanceof Error
        ? `Nelze ověřit hotovostní limit 270 000 Kč pro existující položku v měně ${item.currency}: ${err.message}`
        : `Nelze ověřit hotovostní limit 270 000 Kč pro měnu ${item.currency}.`;
    }
  };

  for (const pur of sameDayCashPurchases) {
    if (pur.amountMinor <= 0) continue;
    countedCashMinorByPurchaseId.set(
      pur.purchaseId,
      (countedCashMinorByPurchaseId.get(pur.purchaseId) ?? 0) + Math.abs(pur.amountMinor),
    );
    const party = extractPartyIdentity(pur.supplierSnapshotJson);
    const partyKey = normalizePartyKey(party.name) || "__unnamed__";
    const cur = (pur.currency || "CZK").trim().toUpperCase();
    const dedupKey = `${pur.purchaseId}:out:${cur}:${partyKey}`;
    countedPurchaseCashByKey.set(
      dedupKey,
      (countedPurchaseCashByKey.get(dedupKey) ?? 0) + Math.abs(pur.amountMinor),
    );
    const err = await pushIfMatching({
      counterpartyName: party.name,
      counterpartyIco: party.ico,
      amountMinor: pur.amountMinor,
      currency: pur.currency,
      direction: "out",
    });
    if (err) return { ok: false, error: err };
  }

  // Zpětná kompatibilita: pokud má hotovostní nákup vyšší `paidMinor` než součet všech
  // evidovaných plateb v `payments` napříč všemi dny (např. importovaný zůstatek), započteme nealokovaný rozdíl.
  const recordedPurchasePaymentsById = new Map<string, number>();
  if (sameDayLegacyCashPurchases.length > 0) {
    const legacyPurIds = sameDayLegacyCashPurchases.map((p) => p.id);
    const purPayRows = await tx
      .select({
        purchaseId: payments.purchaseId,
        amountMinor: payments.amountMinor,
      })
      .from(payments)
      .where(
        and(
          eq(payments.companyId, params.companyId),
          inArray(payments.purchaseId, legacyPurIds),
        ),
      );
    for (const r of purPayRows) {
      if (!r.purchaseId) continue;
      recordedPurchasePaymentsById.set(
        r.purchaseId,
        (recordedPurchasePaymentsById.get(r.purchaseId) ?? 0) + Math.abs(r.amountMinor),
      );
    }
  }

  for (const legacyPur of sameDayLegacyCashPurchases) {
    const alreadyCountedSameDay = countedCashMinorByPurchaseId.get(legacyPur.id) ?? 0;
    const totalRecordedPayments = Math.max(
      alreadyCountedSameDay,
      recordedPurchasePaymentsById.get(legacyPur.id) ?? 0,
    );
    const legacyRemainder = Math.max(0, legacyPur.paidMinor - totalRecordedPayments);
    if (legacyRemainder <= 0) continue;
    countedCashMinorByPurchaseId.set(legacyPur.id, alreadyCountedSameDay + legacyRemainder);
    const party = extractPartyIdentity(legacyPur.supplierSnapshotJson);
    const partyKey = normalizePartyKey(party.name) || "__unnamed__";
    const cur = (legacyPur.currency || "CZK").trim().toUpperCase();
    const dedupKey = `${legacyPur.id}:out:${cur}:${partyKey}`;
    countedPurchaseCashByKey.set(
      dedupKey,
      (countedPurchaseCashByKey.get(dedupKey) ?? 0) + legacyRemainder,
    );
    const err = await pushIfMatching({
      counterpartyName: party.name,
      counterpartyIco: party.ico,
      amountMinor: legacyRemainder,
      currency: legacyPur.currency,
      direction: "out",
    });
    if (err) return { ok: false, error: err };
  }

  // Každou hotovostní platbu v `payments` (mimo nákupů započtených výše) počítáme JEDNOU v její
  // PLNÉ částce `payments.amountMinor` — i tehdy, když část platby zůstala jako přeplatek nebo
  // byla její alokace snížena při přesunu po-DUZP platby na menší konečnou fakturu.
  // Protistranu přednostně bereme z uloženého `payments.counterpartySnapshotJson`, aby editace
  // odběratele na konceptu konečné faktury nikdy nepřiřadila starou platbu jinému subjektu.
  const paymentsGrouped = new Map<
    string,
    {
      amountMinor: number;
      currency: string;
      direction: "in" | "out";
      originParty: { name: string; ico: string };
      invoiceParty: { name: string; ico: string };
      originInvoiceId: string | null;
      allocMinorByInvoiceId: Map<string, number>;
      fallbackInvoiceId: string | null;
    }
  >();
  for (const p of sameDayInvoiceCashPayments) {
    if (p.purchaseId) continue; // Nákupní hotovostní platby byly započteny výše v sameDayCashPurchases
    const dir = p.direction === "out" ? "out" : "in";
    const existing = paymentsGrouped.get(p.paymentId);
    const originPartyFromRow = extractPartyIdentity(p.paymentCounterpartySnapshotJson);
    const invoicePartyFromRow = extractPartyIdentity(p.customerSnapshotJson);
    const allocAmt = Math.abs(p.allocAmountMinor ?? 0);
    if (!existing) {
      const allocMap = new Map<string, number>();
      if (p.invoiceId) allocMap.set(p.invoiceId, allocAmt);
      paymentsGrouped.set(p.paymentId, {
        amountMinor: Math.abs(p.paymentAmountMinor),
        currency: p.currency,
        direction: dir,
        originParty: originPartyFromRow,
        invoiceParty: invoicePartyFromRow,
        originInvoiceId: p.originInvoiceId ?? null,
        allocMinorByInvoiceId: allocMap,
        fallbackInvoiceId: p.originInvoiceId ?? p.bankMatchedInvoiceId ?? null,
      });
    } else {
      if (p.invoiceId) {
        existing.allocMinorByInvoiceId.set(
          p.invoiceId,
          (existing.allocMinorByInvoiceId.get(p.invoiceId) ?? 0) + allocAmt,
        );
      }
      if (!existing.originParty.name && !existing.originParty.ico && (originPartyFromRow.name || originPartyFromRow.ico)) {
        existing.originParty = originPartyFromRow;
      }
      if (!existing.invoiceParty.name && !existing.invoiceParty.ico && (invoicePartyFromRow.name || invoicePartyFromRow.ico)) {
        existing.invoiceParty = invoicePartyFromRow;
      }
      if (!existing.originInvoiceId && p.originInvoiceId) {
        existing.originInvoiceId = p.originInvoiceId;
      }
      if (!existing.fallbackInvoiceId && (p.originInvoiceId || p.bankMatchedInvoiceId)) {
        existing.fallbackInvoiceId = p.originInvoiceId ?? p.bankMatchedInvoiceId ?? null;
      }
    }
  }

  // Pokud platba nemá uloženého původního plátce ani připojenou fakturu, dohledáme přes fallbackInvoiceId
  const fallbackIds = [
    ...new Set(
      [...paymentsGrouped.values()]
        .filter(
          (g) =>
            !g.originParty.name &&
            !g.originParty.ico &&
            !g.invoiceParty.name &&
            !g.invoiceParty.ico &&
            g.fallbackInvoiceId,
        )
        .map((g) => g.fallbackInvoiceId!),
    ),
  ];
  const fallbackPartyByInv = new Map<string, { name: string; ico: string }>();
  if (fallbackIds.length > 0) {
    const invRows = await tx
      .select({ id: invoices.id, customerSnapshotJson: invoices.customerSnapshotJson })
      .from(invoices)
      .where(
        and(
          eq(invoices.companyId, params.companyId),
          inArray(invoices.id, fallbackIds),
        ),
      );
    for (const r of invRows) {
      fallbackPartyByInv.set(r.id, extractPartyIdentity(r.customerSnapshotJson));
    }
  }

  // Sdílený strop deduplikace pokladních dokladů na jednu platbu:
  // - pro každou aktuální alokaci nabídneme nejvýše `min(allocMinor, amountMinor)` (dělené platby),
  // - u přesunuté po-DUZP platby nabídneme sdílený zbytek i pro `originInvoiceId` (původní zálohu),
  // - dohromady přes všechny faktury nemůže jedna platba deduplikovat víc než své `amountMinor`.
  type DedupEntry = { pool: { remaining: number }; cap: number };
  const countedInvoiceCashByKey = new Map<string, DedupEntry[]>();
  const registerDedup = (key: string, entry: DedupEntry) => {
    const list = countedInvoiceCashByKey.get(key) ?? [];
    list.push(entry);
    countedInvoiceCashByKey.set(key, list);
  };

  for (const grp of paymentsGrouped.values()) {
    if (grp.amountMinor <= 0) continue;
    const party =
      grp.originParty.name || grp.originParty.ico
        ? grp.originParty
        : grp.invoiceParty.name || grp.invoiceParty.ico
          ? grp.invoiceParty
          : (grp.fallbackInvoiceId ? fallbackPartyByInv.get(grp.fallbackInvoiceId) : undefined) ?? {
              name: "",
              ico: "",
            };
    const partyKey = normalizePartyKey(party.name) || "__unnamed__";
    const cur = (grp.currency || "CZK").trim().toUpperCase();
    const pool = { remaining: grp.amountMinor };

    let totalAllocatedOnAll = 0;
    for (const [invId, allocMinor] of grp.allocMinorByInvoiceId.entries()) {
      totalAllocatedOnAll += allocMinor;
      const cap = Math.min(allocMinor, grp.amountMinor);
      if (cap > 0) {
        registerDedup(`${invId}:${grp.direction}:${cur}:${partyKey}`, { pool, cap });
      }
    }
    if (grp.originInvoiceId) {
      // Pokud byla alokace vyúčtováním kompletně přesunuta pryč z původní zálohy (`originInvoiceId`),
      // pokladní doklad navázaný na původní zálohu deduplikujeme až do plné výše sdíleného poolu.
      // Jinak (např. dělená platba napříč více fakturami) nabídneme originu nejvýše nealokovaný přeplatek,
      // aby cizí pokladní doklad na originu nemohl zmizet.
      const movedOffOrigin = !grp.allocMinorByInvoiceId.has(grp.originInvoiceId);
      const originExtraCap = movedOffOrigin
        ? grp.amountMinor
        : Math.max(0, grp.amountMinor - totalAllocatedOnAll);
      if (originExtraCap > 0) {
        registerDedup(`${grp.originInvoiceId}:${grp.direction}:${cur}:${partyKey}`, {
          pool,
          cap: originExtraCap,
        });
      }
    }

    const err = await pushIfMatching({
      counterpartyName: party.name,
      counterpartyIco: party.ico,
      amountMinor: grp.amountMinor,
      currency: grp.currency,
      direction: grp.direction,
    });
    if (err) return { ok: false, error: err };
  }

  for (const v of sameDayVouchers) {
    const dir = v.direction === "out" ? "out" : "in";
    // Respektujeme vlastní měnu pokladního dokladu (importovaný doklad se může lišit od výchozí měny pokladny).
    const vCur = (v.voucherCurrency || v.registerCurrency || "CZK").trim().toUpperCase();
    const vPartyKey = normalizePartyKey(v.counterpartyName) || "__unnamed__";
    let uncountedVoucherMinor = Math.abs(v.amountMinor);

    // Pokladní doklad navázaný na nákup či fakturu deduplikujeme JEN do výše odpovídající
    // již započtené hotovostní úhrady pro týž doklad, směr, měnu i protistranu.
    if (v.purchaseId) {
      const pKey = `${v.purchaseId}:${dir}:${vCur}:${vPartyKey}`;
      const alreadyCounted = countedPurchaseCashByKey.get(pKey) ?? 0;
      if (alreadyCounted > 0) {
        const deduct = Math.min(alreadyCounted, uncountedVoucherMinor);
        countedPurchaseCashByKey.set(pKey, alreadyCounted - deduct);
        uncountedVoucherMinor -= deduct;
      }
    }
    if (v.invoiceId && uncountedVoucherMinor > 0) {
      const iKey = `${v.invoiceId}:${dir}:${vCur}:${vPartyKey}`;
      const dedupEntries = countedInvoiceCashByKey.get(iKey);
      if (dedupEntries) {
        for (const entry of dedupEntries) {
          if (uncountedVoucherMinor <= 0) break;
          const avail = Math.min(entry.cap, entry.pool.remaining);
          if (avail <= 0) continue;
          const deduct = Math.min(avail, uncountedVoucherMinor);
          entry.cap -= deduct;
          entry.pool.remaining -= deduct;
          uncountedVoucherMinor -= deduct;
        }
      }
    }
    if (uncountedVoucherMinor <= 0) continue;
    const err = await pushIfMatching({
      counterpartyName: v.counterpartyName,
      amountMinor: uncountedVoucherMinor,
      currency: vCur,
      direction: dir,
    });
    if (err) return { ok: false, error: err };
  }

  for (const rc of sameDayCashReceipts) {
    if (rc.totalMinor === 0) continue;
    const party = extractPartyIdentity(rc.customerSnapshotJson);
    const err = await pushIfMatching({
      counterpartyName: party.name,
      counterpartyIco: party.ico,
      amountMinor: rc.totalMinor,
      currency: rc.currency,
      direction: "in",
    });
    if (err) return { ok: false, error: err };
  }

  return evaluateDailyCashLimit({
    date: day,
    direction: params.direction,
    counterpartyName: params.counterpartyName,
    counterpartyIco: params.counterpartyIco,
    newAmountCzkMinor: newAmountCzk,
    existingSameDayEntries: entries,
    isInternalTransfer: params.isInternalTransfer,
  });
}
