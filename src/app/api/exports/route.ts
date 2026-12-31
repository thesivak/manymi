import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { and, asc, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { db } from "@/db";
import {
  cashRegisters,
  cashVouchers,
  contacts,
  invoiceAdvanceDeductions,
  invoiceItems,
  invoices,
  purchases,
} from "@/db/schema";
import { getAuthContext, getReadOnlyAuthContext, type AuthContext } from "@/lib/auth";
import {
  buildInvoicesCsv,
  buildPohodaXml,
  buildVatLinesCsv,
  findUnmappedPohodaLines,
  type ExportableInvoice,
  type ExportablePurchase,
} from "@/lib/domain/exports";
import { CnbRateError, resolveCnbQuoteForDate } from "@/lib/domain/cnb";
import { recordDocumentAudit } from "@/lib/domain/documents";
import { resolveTaxDocHistoricalRate, type VatMode } from "@/lib/domain/money";
import type { LineTaxCategory, VatRegime } from "@/lib/domain/tax";
import { parsePohodaVatMap } from "@/lib/domain/vat-classification";
import { requireWriteAccess } from "@/lib/permissions";

class ExportValidationError extends Error {
  readonly status: number;
  /** Strojově čitelný důvod a podrobnosti pro klienta. */
  readonly detail?: Record<string, unknown>;
  constructor(message: string, status = 409, detail?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.detail = detail;
  }
}

async function buildAccountingExportResponse(
  ctx: AuthContext,
  opts: {
    format: string;
    from: string;
    to: string;
    scope: "sales" | "all";
    dateField: "duzp" | "issueDate";
    markExported: boolean;
    /** Exportovat i položky, jejichž členění DPH nemá zkratku POHODY. */
    allowUnmapped: boolean;
  },
): Promise<NextResponse> {
  const { format, from, to, scope, dateField, markExported, allowUnmapped } = opts;
  const vatMap = parsePohodaVatMap(ctx.activeCompany.pohodaVatMapJson);
  const companyId = ctx.activeCompany.id;

  const loadSnapshot = async (runner: typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0]) => {
    const baseQuery = runner
      .select()
      .from(invoices)
      .where(
        and(
          eq(invoices.companyId, companyId),
          eq(invoices.status, "issued"),
          ne(invoices.docType, "quote"),
        ),
      )
      .orderBy(markExported ? asc(invoices.id) : desc(invoices.duzp), desc(invoices.issueDate));

    const issuedRows = markExported ? await baseQuery.for("update") : await baseQuery;

    // Do účetního exportu patří POUZE vystavené doklady (žádné koncepty, storna ani cenové nabídky).
    const filtered = issuedRows
      .filter((inv) => {
        if (inv.status !== "issued" || inv.docType === "quote") return false;
        const refDate = dateField === "issueDate" ? inv.issueDate : inv.duzp;
        if (from && refDate < from) return false;
        if (to && refDate > to) return false;
        return true;
      })
      .sort((a, b) => b.duzp.localeCompare(a.duzp) || b.issueDate.localeCompare(a.issueDate));

    const ids = filtered.map((i) => i.id);
    const [allItems, allDeductions, allPurchases, allVouchers, allRegisters] = await Promise.all([
      ids.length > 0
        ? runner
            .select()
            .from(invoiceItems)
            .where(inArray(invoiceItems.invoiceId, ids))
            .orderBy(asc(invoiceItems.position))
        : Promise.resolve([]),
      ids.length > 0
        ? runner
            .select()
            .from(invoiceAdvanceDeductions)
            .where(
              and(
                eq(invoiceAdvanceDeductions.companyId, companyId),
                inArray(invoiceAdvanceDeductions.invoiceId, ids),
              ),
            )
        : Promise.resolve([]),
      (format === "pohoda" && scope === "all") || format === "vat-lines"
        ? runner
            .select()
            .from(purchases)
            .where(eq(purchases.companyId, companyId))
            .orderBy(desc(purchases.duzp))
        : Promise.resolve([]),
      format === "pohoda" && scope === "all"
        ? runner
            .select()
            .from(cashVouchers)
            .where(eq(cashVouchers.companyId, companyId))
            .orderBy(desc(cashVouchers.issuedAt))
        : Promise.resolve([]),
      format === "pohoda" && scope === "all"
        ? runner
            .select({ id: cashRegisters.id, name: cashRegisters.name, currency: cashRegisters.currency })
            .from(cashRegisters)
            .where(eq(cashRegisters.companyId, companyId))
        : Promise.resolve([]),
    ]);

    const sourceDocIds = [
      ...new Set(
        allDeductions
          .flatMap((d) => [d.sourceProformaId, d.sourceTaxDocumentId])
          .filter((v): v is string => Boolean(v)),
      ),
    ];
    const sourceDocRows =
      sourceDocIds.length > 0
        ? await runner
            .select({
              id: invoices.id,
              number: invoices.number,
              exchangeRate: invoices.exchangeRate,
              exchangeRateAmount: invoices.exchangeRateAmount,
              exchangeRateMilli: invoices.exchangeRateMilli,
              exchangeRateSource: invoices.exchangeRateSource,
            })
            .from(invoices)
            .where(and(eq(invoices.companyId, companyId), inArray(invoices.id, sourceDocIds)))
        : [];

    return {
      filtered,
      ids,
      allItems,
      allDeductions,
      sourceDocRows,
      allPurchases,
      allVouchers,
      allRegisters,
    };
  };

  type CachedVoucherQuote = { rate: string; amount: number } | null;
  class VoucherFxCacheMissError extends Error {
    missing: Array<{ currency: string; date: string }>;
    constructor(missing: Array<{ currency: string; date: string }>) {
      super("Missing prefetched ČNB voucher quotes");
      this.missing = missing;
    }
  }

  const buildPayloadFromSnapshot = async (
    snap: Awaited<ReturnType<typeof loadSnapshot>>,
    opts?: { lockedVoucherQuoteCache?: Map<string, CachedVoucherQuote> },
  ): Promise<{ body: string; contentType: string; filename: string }> => {
    const {
      filtered,
      allItems,
      allDeductions,
      sourceDocRows,
      allPurchases,
      allVouchers,
      allRegisters,
    } = snap;
    const registerById = new Map(allRegisters.map((r) => [r.id, r]));
    const sourceDocById = new Map(sourceDocRows.map((r) => [r.id, r]));

    const itemsByInv = new Map<string, typeof allItems>();
    for (const it of allItems) {
      const arr = itemsByInv.get(it.invoiceId) ?? [];
      arr.push(it);
      itemsByInv.set(it.invoiceId, arr);
    }
    const deductionsByInv = new Map<string, typeof allDeductions>();
    for (const d of allDeductions) {
      const arr = deductionsByInv.get(d.invoiceId) ?? [];
      arr.push(d);
      deductionsByInv.set(d.invoiceId, arr);
    }

    const exportable: ExportableInvoice[] = filtered.map((inv) => ({
      ...inv,
      vatMode: inv.vatMode as VatMode,
      vatRegime: (inv.vatRegime as VatRegime) || undefined,
      supplier: JSON.parse(inv.supplierSnapshotJson),
      customer: JSON.parse(inv.customerSnapshotJson),
      bank: JSON.parse(inv.bankSnapshotJson),
      advanceDeductions: (deductionsByInv.get(inv.id) ?? []).map((d) => {
        const pf = d.sourceProformaId ? sourceDocById.get(d.sourceProformaId) : undefined;
        const td = d.sourceTaxDocumentId ? sourceDocById.get(d.sourceTaxDocumentId) : undefined;
        const hist = resolveTaxDocHistoricalRate(td, inv.currency);
        return {
          ...d,
          targetTaxRate: d.targetTaxRate ?? undefined,
          sourceProformaNumber: pf?.number ?? null,
          hasHistoricalCzk: Boolean(d.hasHistoricalCzk),
          ...hist,
        };
      }),
      items: (itemsByInv.get(inv.id) ?? []).map((it) => ({
        ...it,
        taxCategory: (it.taxCategory as LineTaxCategory) || "standard",
      })),
    }));

    const exportablePurchases: ExportablePurchase[] = allPurchases
      .filter((p) => {
        if (p.status === "cancelled") return false;
        const refDate = dateField === "issueDate" ? p.issueDate : p.duzp;
        if (from && refDate < from) return false;
        if (to && refDate > to) return false;
        return true;
      })
      .map((p) => ({
        ...p,
        supplier: JSON.parse(p.supplierSnapshotJson),
      }));

    // Filtrujeme před řešením kurzů ČNB přesně stejnou množinu samostatných pokladních dokladů,
    // která se skutečně exportuje do Pohody (navázané doklady se do XML negenerují).
    const filteredVouchers = allVouchers.filter((v) => {
      if (v.status === "cancelled" || v.invoiceId || v.purchaseId) return false;
      if (from && v.issuedAt < from) return false;
      if (to && v.issuedAt > to) return false;
      return true;
    });
    // U starších cizoměnových pokladních dokladů bez uloženého kurzu doplníme datovaný kurz ČNB;
    // zachováme platný uložený kurz (včetně 1 pro vícenásobné jednotky, např. 1 / 100 HUF).
    // Uvnitř `markExported` transakce pod zámkem `FOR UPDATE` (`lockedVoucherQuoteCache`) nikdy
    // nevoláme síťový ČNB dotaz — při cache miss (nově vložený doklad) transakci přerušíme a
    // chybějící kurz dotáhneme mimo zámky před opakováním transakce.
    const lockedCache = opts?.lockedVoucherQuoteCache;
    if (lockedCache) {
      const missingQuotes: Array<{ currency: string; date: string }> = [];
      const missingSeen = new Set<string>();
      for (const v of filteredVouchers) {
        const reg = registerById.get(v.cashRegisterId);
        const cur = (v.currency || reg?.currency || "CZK").trim().toUpperCase();
        const hasExplicitRate = Boolean(resolveTaxDocHistoricalRate(v, cur).historicalRate);
        if (cur !== "CZK" && !hasExplicitRate) {
          const key = `${cur}:${v.issuedAt}`;
          if (!lockedCache.has(key) && !missingSeen.has(key)) {
            missingSeen.add(key);
            missingQuotes.push({ currency: cur, date: v.issuedAt });
          }
        }
      }
      if (missingQuotes.length > 0) {
        throw new VoucherFxCacheMissError(missingQuotes);
      }
    }
    const exportableVouchers = await Promise.all(
      filteredVouchers.map(async (v) => {
        const reg = registerById.get(v.cashRegisterId);
        const cur = (v.currency || reg?.currency || "CZK").trim().toUpperCase();
        const cashAccountIds = (reg?.name || (cur === "CZK" ? "POKLADNA" : `POK-${cur}`)).slice(0, 10).trim();
        const hasExplicitRate = Boolean(resolveTaxDocHistoricalRate(v, cur).historicalRate);
        if (cur !== "CZK" && !hasExplicitRate) {
          if (lockedCache) {
            const cached = lockedCache.get(`${cur}:${v.issuedAt}`);
            if (!cached) {
              return { ...v, cashAccountIds, exchangeRate: "", exchangeRateAmount: 1 };
            }
            return {
              ...v,
              cashAccountIds,
              exchangeRate: cached.rate,
              exchangeRateAmount: cached.amount,
              exchangeRateSource: "cnb",
            };
          }
          try {
            const q = await resolveCnbQuoteForDate(cur, v.issuedAt, {
              skipPersist: !markExported,
            });
            return {
              ...v,
              cashAccountIds,
              exchangeRate: q.rate,
              exchangeRateAmount: q.amount,
              exchangeRateSource: "cnb",
            };
          } catch (err) {
            if (err instanceof CnbRateError && err.status === 400) {
              return { ...v, cashAccountIds, exchangeRate: "", exchangeRateAmount: 1 };
            }
            throw err;
          }
        }
        return { ...v, cashAccountIds };
      }),
    );

    // Řádkový přehled členění je v měně dokladu, kurz nepotřebuje.
    if (format === "vat-lines") {
      return {
        body: buildVatLinesCsv(exportable, exportablePurchases, vatMap),
        contentType: "text/csv; charset=utf-8",
        filename: "manymi-cleneni-dph.csv",
      };
    }

    // Ochrana před tichým exportem nulových CZK částek nebo chybně přepočtených záloh:
    // žádný cizoměnový doklad ani zdaněná cizoměnová záloha bez ověřeného kurzu nesmí projít
    // do účetního exportu ani získat nevratný zámek `exportedAt`.
    const missingFxDocs: string[] = [];
    for (const inv of exportable) {
      const cur = (inv.currency || "CZK").trim().toUpperCase();
      if (cur !== "CZK") {
        if (!resolveTaxDocHistoricalRate(inv, cur).historicalRate) {
          missingFxDocs.push(`${inv.number} (${cur})`);
        }
        for (const d of inv.advanceDeductions ?? []) {
          if (!d.wasTaxed || d.totalMinor === 0) continue;
          const hasStoredCzk =
            Boolean(d.hasHistoricalCzk) &&
            ((d.baseCzkMinor ?? 0) !== 0 ||
              (d.vatCzkMinor ?? 0) !== 0 ||
              (d.baseMinor === 0 && d.vatMinor === 0));
          const hasRate = typeof d.historicalRate === "number" && d.historicalRate > 0;
          if (!hasStoredCzk && !hasRate) {
            missingFxDocs.push(
              `${inv.number} (zdaněná záloha ${d.sourceNumber || "bez čísla"} bez historického kurzu)`,
            );
          }
        }
      }
    }
    if (format === "pohoda" && scope === "all") {
      for (const pur of exportablePurchases) {
        const cur = (pur.currency || "CZK").trim().toUpperCase();
        if (cur !== "CZK" && !resolveTaxDocHistoricalRate(pur, cur).historicalRate) {
          missingFxDocs.push(`${pur.number} (${cur})`);
        }
      }
      for (const v of exportableVouchers) {
        const cur = (v.currency || "CZK").trim().toUpperCase();
        if (cur !== "CZK" && !resolveTaxDocHistoricalRate(v, cur).historicalRate) {
          missingFxDocs.push(`${v.number} (${cur})`);
        }
      }
    }
    if (missingFxDocs.length > 0) {
      throw new ExportValidationError(
        `Následující cizoměnové doklady nemají ověřený směnný kurz — před účetním exportem jej doplňte: ${missingFxDocs.join(", ")}.`,
        409,
      );
    }

    if (format === "pohoda") {
      const unmapped = allowUnmapped
        ? []
        : findUnmappedPohodaLines(exportable, exportablePurchases, vatMap);
      if (unmapped.length > 0) {
        const codes = [...new Set(unmapped.map((l) => l.code))].join(", ");
        throw new ExportValidationError(
          `Členění DPH ${codes} nemá v Nastavení zkratku pro POHODU, do XML by se nezapsalo.`,
          409,
          { code: "pohoda_vat_unmapped", lines: unmapped },
        );
      }
      const xml = buildPohodaXml(
        ctx.activeCompany.ico,
        exportable,
        scope === "all"
          ? { purchases: exportablePurchases, cashVouchers: exportableVouchers, vatMap }
          : { vatMap },
      );
      return {
        body: xml,
        contentType: "application/xml; charset=utf-8",
        filename: "manymi-pohoda-export.xml",
      };
    }

    const csv = buildInvoicesCsv(exportable);
    return {
      body: csv,
      contentType: "text/csv; charset=utf-8",
      filename: "manymi-faktury.csv",
    };
  };

  try {
    // Při `markExported` + `scope === "all"` přednačteme případné chybějící ČNB kurzy cizoměnových
    // pokladních dokladů PŘED otevřením uzamykací transakce (`FOR UPDATE`), aby HTTP volání na ČNB
    // nikdy nedrželo řádkové zámky vystavených faktur.
    const prefetchedVoucherQuotes = new Map<string, CachedVoucherQuote>();
    const fetchQuotesOutsideLocks = async (pairs: Array<{ currency: string; date: string }>) => {
      for (const pair of pairs) {
        const key = `${pair.currency}:${pair.date}`;
        if (prefetchedVoucherQuotes.has(key)) continue;
        try {
          const q = await resolveCnbQuoteForDate(pair.currency, pair.date);
          prefetchedVoucherQuotes.set(key, { rate: q.rate, amount: q.amount });
        } catch (err) {
          if (err instanceof CnbRateError && err.status === 400) {
            prefetchedVoucherQuotes.set(key, null);
            continue;
          }
          throw err;
        }
      }
    };

    if (markExported && format === "pohoda" && scope === "all") {
      const [preVouchers, preRegs] = await Promise.all([
        db
          .select({
            cashRegisterId: cashVouchers.cashRegisterId,
            status: cashVouchers.status,
            invoiceId: cashVouchers.invoiceId,
            purchaseId: cashVouchers.purchaseId,
            currency: cashVouchers.currency,
            exchangeRate: cashVouchers.exchangeRate,
            exchangeRateAmount: cashVouchers.exchangeRateAmount,
            exchangeRateSource: cashVouchers.exchangeRateSource,
            issuedAt: cashVouchers.issuedAt,
          })
          .from(cashVouchers)
          .where(eq(cashVouchers.companyId, companyId)),
        db
          .select({ id: cashRegisters.id, currency: cashRegisters.currency })
          .from(cashRegisters)
          .where(eq(cashRegisters.companyId, companyId)),
      ]);
      const preRegMap = new Map(preRegs.map((r) => [r.id, r]));
      const initialPairs: Array<{ currency: string; date: string }> = [];
      for (const v of preVouchers) {
        if (v.status === "cancelled" || v.invoiceId || v.purchaseId) continue;
        if (from && v.issuedAt < from) continue;
        if (to && v.issuedAt > to) continue;
        const cur = (v.currency || preRegMap.get(v.cashRegisterId)?.currency || "CZK")
          .trim()
          .toUpperCase();
        if (cur === "CZK" || resolveTaxDocHistoricalRate(v, cur).historicalRate) continue;
        initialPairs.push({ currency: cur, date: v.issuedAt });
      }
      await fetchQuotesOutsideLocks(initialPairs);
    }

    // Pokud uživatel explicitně žádá označení exportu (zámek storna), sestavíme kompletní
    // výstup (včetně přísné kontroly kurzů ČNB) PŘED zápisem `exportedAt` a auditních záznamů
    // uvnitř jediné transakce, aby selhání ČNB či generování nikdy trvale nezamklo doklady.
    const runLockedExport = async (): Promise<{
      body: string;
      contentType: string;
      filename: string;
    }> => {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          return await db.transaction(async (tx) => {
            const snap = await loadSnapshot(tx);
            const payload = await buildPayloadFromSnapshot(snap, {
              lockedVoucherQuoteCache:
                format === "pohoda" && scope === "all" ? prefetchedVoucherQuotes : undefined,
            });
            if (snap.ids.length > 0) {
              const now = new Date().toISOString();
              await tx
                .update(invoices)
                .set({ exportedAt: sql`COALESCE(${invoices.exportedAt}, ${now})` })
                .where(
                  and(
                    inArray(invoices.id, snap.ids),
                    eq(invoices.companyId, companyId),
                    eq(invoices.status, "issued"),
                  ),
                );
              for (const docId of snap.ids) {
                await recordDocumentAudit(tx, {
                  companyId,
                  documentId: docId,
                  action: "exported",
                  actorUserId: ctx.userId,
                  actorLabel: ctx.userEmail || "export",
                  detail: { format: format === "pohoda" ? "pohoda" : "csv", scope },
                  now,
                });
              }
            }
            return payload;
          });
        } catch (err) {
          if (err instanceof VoucherFxCacheMissError && attempt < 2) {
            await fetchQuotesOutsideLocks(err.missing);
            continue;
          }
          throw err;
        }
      }
      throw new Error("Opakovaný pokus o přednačtení kurzů ČNB pro pokladní doklady selhal.");
    };

    const built = markExported
      ? await runLockedExport()
      : await buildPayloadFromSnapshot(await loadSnapshot(db));

    return new NextResponse(built.body, {
      status: 200,
      headers: {
        "Content-Type": built.contentType,
        "Content-Disposition": `attachment; filename="${built.filename}"`,
      },
    });
  } catch (err) {
    if (err instanceof ExportValidationError) {
      return NextResponse.json({ error: err.message, ...err.detail }, { status: err.status });
    }
    if (!(err instanceof CnbRateError)) {
      console.error("[exports] Failed to build accounting export:", err);
    }
    const msg =
      err instanceof CnbRateError
        ? `Export se nepodařilo sestavit (nedostupný kurz ČNB): ${err.message}`
        : "Export se nepodařilo sestavit. Zkuste to prosím znovu.";
    return NextResponse.json({ error: msg }, { status: 503 });
  }
}

/**
 * Čistě čtecí (bez vedlejších účinků a bez zápisů v autentizaci) stažení účetního exportu (Pohoda XML / CSV).
 * Označení dokladů jako předaných účetní (trvalý zámek storna) vyžaduje explicitní POST s oprávněním zápisu.
 */
export async function GET(req: Request) {
  const ctx = await getReadOnlyAuthContext();
  if (!ctx) return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });

  const url = new URL(req.url);
  const format = url.searchParams.get("format") || "csv";
  const from = url.searchParams.get("from") || "";
  const to = url.searchParams.get("to") || "";
  const rawScope = url.searchParams.get("scope");
  const includeAllAlias = url.searchParams.get("includeAll") === "1";
  const scope: "sales" | "all" = rawScope === "all" || includeAllAlias ? "all" : "sales";
  const rawDateField = url.searchParams.get("dateField") || url.searchParams.get("dateBasis");
  const dateField: "duzp" | "issueDate" =
    rawDateField === "issueDate" || rawDateField === "issue"
      ? "issueDate"
      : rawDateField === "duzp"
        ? "duzp"
        : ctx.activeCompany.vatPayer
          ? "duzp"
          : "issueDate";

  return buildAccountingExportResponse(ctx, {
    format,
    from,
    to,
    scope,
    dateField,
    markExported: false,
    allowUnmapped: url.searchParams.get("allowUnmapped") === "1",
  });
}

/**
 * - `action === "export"`: autorizovaný účetní export s atomickým označením `exportedAt` (zámek storna).
 * - Jinak: import kontaktů z CSV (Název;IČO;DIČ;Ulice;Město;PSČ;Email).
 */
export async function POST(req: Request) {
  const ctx = await getAuthContext();
  if (!ctx) return NextResponse.json({ error: "Nepřihlášený uživatel." }, { status: 401 });
  const forbidden = requireWriteAccess(ctx);
  if (forbidden) return forbidden;

  const body = (await req.json().catch(() => null)) as {
    action?: string;
    format?: string;
    from?: string;
    to?: string;
    scope?: string;
    dateField?: string;
    markExported?: boolean;
    allowUnmapped?: boolean;
    csvText?: string;
  } | null;

  if (body?.action === "export") {
    const markExported = body.markExported === true;
    if (markExported && ctx.impersonating) {
      return NextResponse.json(
        { error: "Během impersonace (jen pro čtení) nelze doklady označit jako exportované." },
        { status: 403 },
      );
    }
    const format = body.format === "pohoda" ? "pohoda" : "csv";
    const scope: "sales" | "all" = body.scope === "all" ? "all" : "sales";
    const dateField: "duzp" | "issueDate" =
      body.dateField === "issueDate" || body.dateField === "issue"
        ? "issueDate"
        : body.dateField === "duzp"
          ? "duzp"
          : ctx.activeCompany.vatPayer
            ? "duzp"
            : "issueDate";
    return buildAccountingExportResponse(ctx, {
      format,
      from: typeof body.from === "string" ? body.from : "",
      to: typeof body.to === "string" ? body.to : "",
      scope,
      dateField,
      markExported,
      allowUnmapped: body.allowUnmapped === true,
    });
  }

  if (!body?.csvText?.trim()) {
    return NextResponse.json({ error: "Vložte CSV data k importu." }, { status: 400 });
  }

  const lines = body.csvText
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) {
    return NextResponse.json(
      { error: "CSV musí obsahovat hlavičku a alespoň jeden řádek." },
      { status: 400 },
    );
  }

  const sep = lines[0].includes(";") ? ";" : ",";
  const now = new Date().toISOString();
  let imported = 0;

  for (const line of lines.slice(1)) {
    const cols = line.split(sep).map((c) => c.replace(/^"|"$/g, "").trim());
    const name = cols[0] ?? "";
    if (!name) continue;
    const ico = cols[1] ?? "";
    const dic = cols[2] ?? "";
    await db.insert(contacts).values({
      id: crypto.randomUUID(),
      companyId: ctx.activeCompany.id,
      name,
      ico,
      dic,
      vatPayer: Boolean(dic),
      street: cols[3] ?? "",
      city: cols[4] ?? "",
      zip: cols[5] ?? "",
      country: "Česká republika",
      email: cols[6] ?? "",
      createdAt: now,
      updatedAt: now,
    });
    imported += 1;
  }

  return NextResponse.json({ ok: true, imported }, { status: 201 });
}
