import Link from "next/link";
import { and, desc, eq, gte, inArray, ne, sql } from "drizzle-orm";
import { db } from "@/db";
import { invoices, purchases, userPreferences } from "@/db/schema";
import { getAuthContext } from "@/lib/auth";
import {
  czechMonthName,
  czechMonthShort,
  formatCzk,
  formatDateCz,
  formatShortDateCz,
  pluralCz,
  resolveInvoiceOutputVatCzkMinor,
  resolveStoredCzkMinor,
} from "@/lib/domain/money";
import {
  normalizeCompanyVatStatus,
  VAT_TURNOVER_THRESHOLDS_CZK_MINOR,
} from "@/lib/domain/tax";
import { deriveInvoiceStatus } from "@/lib/domain/invoice-status";
import { todayIso } from "@/lib/domain/czech";
import { isEetInForce } from "@/lib/domain/eet";
import { hasEetRecords } from "@/lib/eet-records";
import { EetNotice } from "@/components/Eet";
import { StatusBadge } from "@/components/StatusBadge";
import { MonthlyRevenueChart, type MonthlyBarPoint } from "@/components/MonthlyRevenueChart";
import { CompanyOnboardingGuide } from "@/components/CompanyOnboardingGuide";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

export const dynamic = "force-dynamic";

/** Doklady, které přehled počítá do příjmů (stejně jako isRevenueDocType). */
const REVENUE_DOC_TYPES = ["invoice", "credit_note", "debit_note", "sales_receipt"];
/** Doklady, které vstupují do informativního výstupního DPH podle DUZP (isVatOutputDocType). */
const VAT_OUTPUT_DOC_TYPES = ["invoice", "credit_note", "debit_note", "sales_receipt", "tax_document"];
/** Doklady tvořící pohledávky. */
const RECEIVABLE_DOC_TYPES = ["invoice", "debit_note"];

/** Režimy s místem plnění mimo tuzemsko, které nevstupují do obratu pro registraci k DPH (§ 4a ZDPH). */
const OUT_OF_TURNOVER_REGIMES = new Set(["eu_service_rc", "third_country_service"]);

export default async function DashboardPage() {
  const ctx = await getAuthContext();
  if (!ctx) return null;

  const company = ctx.activeCompany;
  const today = todayIso();
  const currentYear = Number(today.slice(0, 4));
  const currentMonth = Number(today.slice(5, 7)); // 1..12
  const currentDay = Number(today.slice(8, 10));
  const monthPrefix = `${currentYear}-${String(currentMonth).padStart(2, "0")}`;
  const prevMonthDate = new Date(Date.UTC(currentYear, currentMonth - 2, 1));
  const prevMonthPrefix = `${prevMonthDate.getUTCFullYear()}-${String(
    prevMonthDate.getUTCMonth() + 1,
  ).padStart(2, "0")}`;

  // Jen řádky, které přehled opravdu potřebuje (místo všech dokladů firmy od založení):
  // doklady od začátku roku / minulého měsíce, neuhrazené faktury a posledních 6 dokladů.
  const periodStart = `${prevMonthPrefix < `${currentYear}-01` ? prevMonthPrefix : `${currentYear}-01`}-01`;
  const invoiceColumns = {
    id: invoices.id,
    docType: invoices.docType,
    number: invoices.number,
    status: invoices.status,
    issueDate: invoices.issueDate,
    duzp: invoices.duzp,
    dueDate: invoices.dueDate,
    currency: invoices.currency,
    exchangeRate: invoices.exchangeRate,
    exchangeRateAmount: invoices.exchangeRateAmount,
    exchangeRateMilli: invoices.exchangeRateMilli,
    exchangeRateSource: invoices.exchangeRateSource,
    vatRegime: invoices.vatRegime,
    proformaDeductionMinor: invoices.proformaDeductionMinor,
    subtotalMinor: invoices.subtotalMinor,
    subtotalCzkMinor: invoices.subtotalCzkMinor,
    totalMinor: invoices.totalMinor,
    totalCzkMinor: invoices.totalCzkMinor,
    vatTotalMinor: invoices.vatTotalMinor,
    vatTotalCzkMinor: invoices.vatTotalCzkMinor,
    paidMinor: invoices.paidMinor,
    paidAt: invoices.paidAt,
    customerSnapshotJson: invoices.customerSnapshotJson,
  };
  const [
    periodInvoices,
    monthVatDuzpRows,
    yearTurnoverRows,
    openReceivables,
    recentRows,
    anyInvoice,
    purchaseStats,
    preferences,
    hasEet,
  ] = await Promise.all([
    db
      .select(invoiceColumns)
      .from(invoices)
      .where(
        and(
          eq(invoices.companyId, company.id),
          eq(invoices.status, "issued"),
          gte(invoices.issueDate, periodStart),
          inArray(invoices.docType, REVENUE_DOC_TYPES),
        ),
      ),
    // Informativní DPH na výstupu vždy seskupujeme podle DUZP vč. daňových dokladů k platbě (§ 21 ZDPH).
    db
      .select({
        currency: invoices.currency,
        exchangeRate: invoices.exchangeRate,
        exchangeRateAmount: invoices.exchangeRateAmount,
        exchangeRateMilli: invoices.exchangeRateMilli,
        exchangeRateSource: invoices.exchangeRateSource,
        proformaDeductionMinor: invoices.proformaDeductionMinor,
        vatBreakdownJson: invoices.vatBreakdownJson,
        vatTotalMinor: invoices.vatTotalMinor,
        vatTotalCzkMinor: invoices.vatTotalCzkMinor,
      })
      .from(invoices)
      .where(
        and(
          eq(invoices.companyId, company.id),
          eq(invoices.status, "issued"),
          inArray(invoices.docType, VAT_OUTPUT_DOC_TYPES),
          sql`${invoices.duzp} like ${`${monthPrefix}%`}`,
        ),
      ),
    // Obrat pro registraci k DPH dle § 4a a § 6 ZDPH — za kalendářní rok podle DUZP, bez služeb s místem plnění mimo tuzemsko.
    db
      .select({
        currency: invoices.currency,
        exchangeRate: invoices.exchangeRate,
        exchangeRateAmount: invoices.exchangeRateAmount,
        exchangeRateMilli: invoices.exchangeRateMilli,
        exchangeRateSource: invoices.exchangeRateSource,
        vatRegime: invoices.vatRegime,
        subtotalMinor: invoices.subtotalMinor,
        subtotalCzkMinor: invoices.subtotalCzkMinor,
      })
      .from(invoices)
      .where(
        and(
          eq(invoices.companyId, company.id),
          eq(invoices.status, "issued"),
          inArray(invoices.docType, REVENUE_DOC_TYPES),
          sql`${invoices.duzp} like ${`${currentYear}-%`}`,
        ),
      ),
    db
      .select(invoiceColumns)
      .from(invoices)
      .where(
        and(
          eq(invoices.companyId, company.id),
          eq(invoices.status, "issued"),
          inArray(invoices.docType, RECEIVABLE_DOC_TYPES),
          ne(invoices.totalMinor, invoices.paidMinor),
        ),
      ),
    db
      .select(invoiceColumns)
      .from(invoices)
      .where(and(eq(invoices.companyId, company.id), inArray(invoices.docType, REVENUE_DOC_TYPES)))
      .orderBy(desc(invoices.issueDate), desc(invoices.createdAt))
      .limit(6),
    db.select({ id: invoices.id }).from(invoices).where(eq(invoices.companyId, company.id)).limit(1),
    // Součty nákladů v CZK (bez stornovaných nákupů a bez tichého 1:1 přepočtu cizí měny).
    db
      .select({
        monthExpensesMinor: sql<string>`coalesce(sum(case when upper(${purchases.currency}) = 'CZK' then coalesce(nullif(${purchases.totalCzkMinor}, 0), ${purchases.totalMinor}) when trim(replace(${purchases.exchangeRate}, ',', '.')) ~ '^[0-9]+(\\.[0-9]+)?$' then case when trim(replace(${purchases.exchangeRate}, ',', '.'))::numeric > 0 and (coalesce(${purchases.exchangeRateSource}, '') in ('manual', 'fixed', 'inherited') or not (trim(replace(${purchases.exchangeRate}, ',', '.'))::numeric = 1 and greatest(1, coalesce(${purchases.exchangeRateAmount}, 1)) = 1)) then coalesce(nullif(${purchases.totalCzkMinor}, 0), round(${purchases.totalMinor}::numeric * trim(replace(${purchases.exchangeRate}, ',', '.'))::numeric / greatest(1, coalesce(${purchases.exchangeRateAmount}, 1)))) else 0 end else 0 end) filter (where ${purchases.issueDate} like ${`${monthPrefix}%`}), 0)`,
        unpaidPayablesMinor: sql<string>`coalesce(sum(case when upper(${purchases.currency}) = 'CZK' then greatest(0, ${purchases.totalMinor} - ${purchases.paidMinor}) when trim(replace(${purchases.exchangeRate}, ',', '.')) ~ '^[0-9]+(\\.[0-9]+)?$' then case when trim(replace(${purchases.exchangeRate}, ',', '.'))::numeric > 0 and (coalesce(${purchases.exchangeRateSource}, '') in ('manual', 'fixed', 'inherited') or not (trim(replace(${purchases.exchangeRate}, ',', '.'))::numeric = 1 and greatest(1, coalesce(${purchases.exchangeRateAmount}, 1)) = 1)) then round(greatest(0, ${purchases.totalMinor} - ${purchases.paidMinor})::numeric * trim(replace(${purchases.exchangeRate}, ',', '.'))::numeric / greatest(1, coalesce(${purchases.exchangeRateAmount}, 1))) else 0 end else 0 end), 0)`,
      })
      .from(purchases)
      .where(and(eq(purchases.companyId, company.id), ne(purchases.status, "cancelled"))),
    db
      .select({ eetNoticeDismissedAt: userPreferences.eetNoticeDismissedAt })
      .from(userPreferences)
      .where(eq(userPreferences.userId, ctx.userId)),
    hasEetRecords(company.id),
  ]);
  const showEetNotice = !preferences[0]?.eetNoticeDismissedAt && (isEetInForce(today) || hasEet);
  const hasAnyInvoice = anyInvoice.length > 0;

  if (!company.ico.trim() && !hasAnyInvoice) {
    return <CompanyOnboardingGuide company={company} />;
  }

  const monthExpensesMinor = Number(purchaseStats[0]?.monthExpensesMinor ?? 0);
  const unpaidPayablesMinor = Number(purchaseStats[0]?.unpaidPayablesMinor ?? 0);

  const enrich = (inv: (typeof periodInvoices)[number]) => {
    const fx = {
      currency: inv.currency,
      exchangeRate: inv.exchangeRate,
      exchangeRateAmount: inv.exchangeRateAmount,
      exchangeRateMilli: inv.exchangeRateMilli,
      exchangeRateSource: inv.exchangeRateSource,
    };
    const totalCzkMinor = resolveStoredCzkMinor({
      ...fx,
      minor: inv.totalMinor,
      storedCzkMinor: inv.totalCzkMinor,
    });
    // Pro vyúčtovací faktury se zálohou (§ 37a) počítáme do výnosů plnou hodnotu plnění, ne jen doplatek 0 Kč.
    const revenueCzkMinor =
      inv.proformaDeductionMinor > 0
        ? resolveStoredCzkMinor({
            ...fx,
            minor: inv.totalMinor + inv.proformaDeductionMinor,
            storedCzkMinor: null,
          })
        : totalCzkMinor;
    return {
      ...inv,
      customer: JSON.parse(inv.customerSnapshotJson) as { name: string; ico?: string },
      derived: deriveInvoiceStatus(inv, today),
      subtotalCzkMinor: resolveStoredCzkMinor({
        ...fx,
        minor: inv.subtotalMinor,
        storedCzkMinor: inv.subtotalCzkMinor,
      }),
      totalCzkMinor,
      revenueCzkMinor,
      vatTotalCzkMinor: resolveStoredCzkMinor({
        ...fx,
        minor: inv.vatTotalMinor,
        storedCzkMinor: inv.vatTotalCzkMinor,
      }),
    };
  };

  const activeIssued = periodInvoices.map(enrich);
  const receivableIssued = openReceivables.map(enrich);

  const thisMonthIssued = activeIssued.filter((i) => i.issueDate.startsWith(monthPrefix));
  const prevMonthIssued = activeIssued.filter((i) => i.issueDate.startsWith(prevMonthPrefix));
  const thisYearIssued = activeIssued.filter((i) =>
    i.issueDate.startsWith(`${currentYear}-`),
  );

  const monthTotalMinor = thisMonthIssued.reduce((a, i) => a + i.revenueCzkMinor, 0);
  const monthVatOutputMinor = monthVatDuzpRows.reduce(
    (a, r) => a + resolveInvoiceOutputVatCzkMinor(r),
    0,
  );
  const prevMonthTotalMinor = prevMonthIssued.reduce((a, i) => a + i.revenueCzkMinor, 0);
  const yearTotalMinor = thisYearIssued.reduce((a, i) => a + i.revenueCzkMinor, 0);
  const yearTurnoverBaseMinor = yearTurnoverRows.reduce((a, r) => {
    if (OUT_OF_TURNOVER_REGIMES.has(r.vatRegime)) return a;
    return (
      a +
      resolveStoredCzkMinor({
        minor: r.subtotalMinor,
        storedCzkMinor: r.subtotalCzkMinor,
        currency: r.currency,
        exchangeRate: r.exchangeRate,
        exchangeRateAmount: r.exchangeRateAmount,
        exchangeRateMilli: r.exchangeRateMilli,
        exchangeRateSource: r.exchangeRateSource,
      })
    );
  }, 0);
  const vatStatus = normalizeCompanyVatStatus(company.vatStatus, company.vatPayer);
  const vatLimitLower = VAT_TURNOVER_THRESHOLDS_CZK_MINOR.standard;
  const vatLimitUpper = VAT_TURNOVER_THRESHOLDS_CZK_MINOR.immediate;
  const vatLimitPct = Math.min(100, Math.round((yearTurnoverBaseMinor / vatLimitLower) * 100));

  const unpaidInvoices = receivableIssued.filter((i) => i.derived.remainingMinor > 0);
  const unpaidTotalMinor = unpaidInvoices.reduce(
    (a, i) =>
      a +
      resolveStoredCzkMinor({
        minor: i.derived.remainingMinor,
        storedCzkMinor: null,
        currency: i.currency,
        exchangeRate: i.exchangeRate,
        exchangeRateAmount: i.exchangeRateAmount,
        exchangeRateMilli: i.exchangeRateMilli,
        exchangeRateSource: i.exchangeRateSource,
      }),
    0,
  );
  const overdueInvoices = receivableIssued.filter((i) => i.derived.derived === "overdue");
  const overdueTotalMinor = overdueInvoices.reduce(
    (a, i) =>
      a +
      resolveStoredCzkMinor({
        minor: i.derived.remainingMinor,
        storedCzkMinor: null,
        currency: i.currency,
        exchangeRate: i.exchangeRate,
        exchangeRateAmount: i.exchangeRateAmount,
        exchangeRateMilli: i.exchangeRateMilli,
        exchangeRateSource: i.exchangeRateSource,
      }),
    0,
  );

  const oldestOverdue = [...overdueInvoices].sort(
    (a, b) => b.derived.daysOverdue - a.derived.daysOverdue,
  )[0];
  const nextDueInvoice = [...unpaidInvoices]
    .filter((i) => i.derived.daysOverdue === 0)
    .sort((a, b) => a.dueDate.localeCompare(b.dueDate))[0];

  const uniqueCustomersThisMonth = new Set(
    thisMonthIssued.map((i) => i.customer.ico || i.customer.name),
  ).size;

  const monthPctChange =
    prevMonthTotalMinor > 0
      ? Math.round(((monthTotalMinor - prevMonthTotalMinor) / prevMonthTotalMinor) * 100)
      : null;

  const planMinor = Math.max(company.annualPlanMinor || 250000000, 100);
  const planRatio = Math.min(100, Math.round((yearTotalMinor / planMinor) * 100));
  const overdueShare =
    unpaidTotalMinor > 0 ? Math.round((overdueTotalMinor / unpaidTotalMinor) * 100) : 0;
  const monthMeterPct =
    prevMonthTotalMinor > 0
      ? Math.min(100, Math.round((monthTotalMinor / Math.max(prevMonthTotalMinor, monthTotalMinor)) * 100))
      : monthTotalMinor > 0
        ? 100
        : 0;
  const unpaidMeterPct =
    yearTotalMinor > 0
      ? Math.min(100, Math.round((unpaidTotalMinor / Math.max(monthTotalMinor, unpaidTotalMinor)) * 100))
      : 0;

  // Monthly chart points for currentYear
  const monthlyPoints: MonthlyBarPoint[] = Array.from({ length: 12 }, (_, idx) => {
    const mStr = `${currentYear}-${String(idx + 1).padStart(2, "0")}`;
    const rows = thisYearIssued.filter((i) => i.issueDate.startsWith(mStr));
    return {
      monthIndex: idx,
      shortLabel: czechMonthShort(idx),
      fullLabel: czechMonthName(idx),
      totalMinor: rows.reduce((a, r) => a + r.revenueCzkMinor, 0),
      count: rows.length,
      isFuture: idx + 1 > currentMonth,
      isCurrent: idx + 1 === currentMonth,
    };
  });

  const elapsedMonths = monthlyPoints.slice(0, currentMonth);
  const nonZeroElapsed = elapsedMonths.filter((m) => m.totalMinor > 0);
  const averageMinor =
    nonZeroElapsed.length > 0
      ? Math.round(
          nonZeroElapsed.reduce((a, m) => a + m.totalMinor, 0) / nonZeroElapsed.length,
        )
      : 0;

  const recentInvoices = recentRows.map(enrich);
  const monthName = czechMonthName(currentMonth - 1);

  return (
    <div className="container">
      {showEetNotice && <EetNotice canDismiss={!ctx.impersonating} />}
      <section className="hero">
        <p className="eyebrow num">
          Přehled · {monthName.toLowerCase()} {currentYear} · stav k {formatShortDateCz(today)}
        </p>

        {!hasAnyInvoice ? (
          <>
            <h1 className="display h-hero hero__title">
              Připraveno k fakturaci.
              <br />
              Zatím bez vystavených dokladů.
            </h1>
            <p className="lead hero__lead">
              Vystavte svou první fakturu s živým A4 náhledem, QR platbou a automatickým ověřením
              odběratele v ARES.
            </p>
            <div className="actions">
              <Button asChild size="lg">
                <Link href="/faktury/nova">Vystavit první fakturu</Link>
              </Button>
            </div>
          </>
        ) : (
          <>
            <h1 className="display h-hero hero__title num">
              {monthName}: {formatCzk(monthTotalMinor)} vyfakturováno.
              <br />
              {overdueTotalMinor > 0
                ? `${formatCzk(overdueTotalMinor)} je po splatnosti.`
                : "Všechny splatné faktury jsou v pořádku."}
            </h1>
            <p className="lead hero__lead">
              Za {currentDay} dní jste vystavili{" "}
              {pluralCz(thisMonthIssued.length, "fakturu", "faktury", "faktur")} pro{" "}
              {pluralCz(uniqueCustomersThisMonth, "odběratele", "odběratele", "odběratelů")}.{" "}
              {oldestOverdue
                ? `Po splatnosti ${
                    overdueInvoices.length >= 2 && overdueInvoices.length <= 4
                      ? "čekají"
                      : "čeká"
                  } ${pluralCz(overdueInvoices.length, "faktura", "faktury", "faktur")} — nejstarší ${pluralCz(
                    oldestOverdue.derived.daysOverdue,
                    "den",
                    "dny",
                    "dní",
                  )} (${oldestOverdue.customer.name}).`
                : "Žádná faktura není po splatnosti."}
            </p>
            <div className="actions">
              <Button asChild size="lg">
                <Link href="/faktury/nova">Vystavit fakturu</Link>
              </Button>
              {overdueInvoices.length > 0 ? (
                <Button asChild variant="link">
                  <Link href="/faktury?stav=overdue">
                    Zobrazit po splatnosti ({overdueInvoices.length})
                  </Link>
                </Button>
              ) : (
                <Button asChild variant="link">
                  <Link href="/faktury">Přejít na faktury</Link>
                </Button>
              )}
            </div>
          </>
        )}
      </section>

      <Separator className="h-[1.5px] bg-foreground" />

      <section className="kpi-grid" aria-label="Klíčové ukazatele">
        <div className="kpi">
          <div className="kpi__label">Fakturováno tento měsíc</div>
          <div className="kpi__value num">
            {formatCzk(monthTotalMinor, { includeCurrency: false })}
            <span className="kpi__unit">Kč</span>
          </div>
          <div className="meter">
            <div className="meter__fill" style={{ width: `${monthMeterPct}%` }} />
          </div>
          <div className="kpi__meta num">
            {pluralCz(thisMonthIssued.length, "doklad", "doklady", "dokladů")}
            {monthPctChange !== null
              ? ` · ${monthPctChange >= 0 ? "+" : "\u2212"}${Math.abs(monthPctChange)}\u00A0% proti minulému měsíci`
              : ""}
          </div>
        </div>

        <div className="kpi">
          <div className="kpi__label">Čeká na úhradu</div>
          <div className="kpi__value num">
            {formatCzk(unpaidTotalMinor, { includeCurrency: false })}
            <span className="kpi__unit">Kč</span>
          </div>
          <div className="meter">
            <div className="meter__fill" style={{ width: `${unpaidMeterPct}%` }} />
          </div>
          <div className="kpi__meta num">
            {pluralCz(unpaidInvoices.length, "faktura", "faktury", "faktur")}
            {nextDueInvoice ? ` · nejbližší splatnost ${formatShortDateCz(nextDueInvoice.dueDate)}` : ""}
          </div>
        </div>

        <div className="kpi">
          <div className="kpi__label">
            <span className="dot dot--danger" aria-hidden="true" />
            Po splatnosti
          </div>
          <div className="kpi__value num">
            {formatCzk(overdueTotalMinor, { includeCurrency: false })}
            <span className="kpi__unit">Kč</span>
          </div>
          <div className="meter">
            <div className="meter__fill" style={{ width: `${overdueShare}%` }} />
          </div>
          <div className="kpi__meta num">
            {pluralCz(overdueInvoices.length, "faktura", "faktury", "faktur")} · {overdueShare} % neuhrazených
          </div>
        </div>

        <div className="kpi">
          <div className="kpi__label">Letos celkem</div>
          <div className="kpi__value num">
            {formatCzk(yearTotalMinor, { includeCurrency: false })}
            <span className="kpi__unit">Kč</span>
          </div>
          <div className="meter">
            <div className="meter__fill" style={{ width: `${planRatio}%` }} />
          </div>
          <div className="kpi__meta num">
            {planRatio} % ročního plánu {formatCzk(planMinor)}
          </div>
        </div>
      </section>

      <section className="section split">
        <div>
          <h2 className="display h2">
            Fakturace
            <br />
            po měsících
          </h2>
          <p className="text-2" style={{ marginTop: 16 }}>
            Částky včetně DPH podle data vystavení. Najetím na sloupec zobrazíte detail
            jednotlivého měsíce a počet vystavených dokladů.
          </p>

          {vatStatus === "vat_payer" ? (
            <Alert className="mt-6">
              <AlertTitle className="num">
                Bilance za {monthName.toLowerCase()}: {formatCzk(monthTotalMinor - monthExpensesMinor)}
              </AlertTitle>
              <AlertDescription className="num">
                Příjmy {formatCzk(monthTotalMinor)} · Náklady {formatCzk(monthExpensesMinor)} ·
                Neuhrazené závazky {formatCzk(unpaidPayablesMinor)} · Informativní DPH na výstupu dle
                DUZP {formatCzk(monthVatOutputMinor)}.
              </AlertDescription>
            </Alert>
          ) : (
            <Alert
              className="mt-6"
              variant={yearTurnoverBaseMinor >= vatLimitLower ? "destructive" : "default"}
            >
              <AlertTitle className="num">
                {vatStatus === "identified_person" ? "Identifikovaná osoba" : "Neplátce DPH"} · Obrat{" "}
                {currentYear}: {formatCzk(yearTurnoverBaseMinor)} ({vatLimitPct} % limitu 2 mil. Kč)
              </AlertTitle>
              <AlertDescription className="num">
                {yearTurnoverBaseMinor >= vatLimitUpper
                  ? `Překročen horní limit ${formatCzk(vatLimitUpper)} (§ 6 ZDPH) — plátcem DPH se stáváte následující den.`
                  : yearTurnoverBaseMinor >= vatLimitLower
                    ? `Překročen limit ${formatCzk(vatLimitLower)} (§ 6 ZDPH) — plátcem DPH se stáváte od 1. 1. ${currentYear + 1} (překročení ${formatCzk(vatLimitUpper)} znamená registraci ihned).`
                    : `Sledujte roční obrat dle § 6 ZDPH: limit ${formatCzk(vatLimitLower)} (plátce od 1. 1. příštího roku) a ${formatCzk(vatLimitUpper)} (plátce ihned).`}
              </AlertDescription>
            </Alert>
          )}
        </div>

        <MonthlyRevenueChart
          year={currentYear}
          points={monthlyPoints}
          averageMinor={averageMinor}
        />
      </section>

      <section className="section pt-6">
        <div className="mb-4 flex items-baseline justify-between gap-4">
          <h2 className="h3">Poslední faktury</h2>
          <Button asChild variant="link">
            <Link href="/faktury">Zobrazit všechny faktury</Link>
          </Button>
        </div>

        {recentInvoices.length === 0 ? (
          <div className="rounded-[3px] border border-border bg-card p-8">
            <p className="text-sm text-muted-foreground">Zatím nemáte žádné faktury.</p>
          </div>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Číslo</TableHead>
                <TableHead>Odběratel</TableHead>
                <TableHead>Vystaveno</TableHead>
                <TableHead>Splatnost</TableHead>
                <TableHead className="text-right">Částka</TableHead>
                <TableHead>Stav</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {recentInvoices.map((inv) => (
                <TableRow key={inv.id}>
                  <TableCell className="num whitespace-nowrap">
                    <Link href={`/faktury/${inv.id}`} className="font-semibold hover:underline">
                      {inv.number}
                    </Link>
                  </TableCell>
                  <TableCell>
                    <Link href={`/faktury/${inv.id}`} className="block font-semibold hover:underline">
                      {inv.customer.name || (inv.docType === "sales_receipt" ? "Koncový zákazník" : "—")}
                    </Link>
                    {inv.customer.ico && (
                      <span className="block text-xs text-muted-foreground num">
                        IČO {inv.customer.ico}
                      </span>
                    )}
                  </TableCell>
                  <TableCell className="num whitespace-nowrap">{formatDateCz(inv.issueDate)}</TableCell>
                  <TableCell className="num whitespace-nowrap">
                    {inv.status === "draft" || inv.docType === "sales_receipt" || inv.docType === "tax_document"
                      ? "—"
                      : formatDateCz(inv.dueDate)}
                    <span
                      className={`block text-xs ${
                        inv.derived.isDangerSubtext ? "font-medium text-destructive" : "text-muted-foreground"
                      }`}
                    >
                      {inv.derived.dueSubtext}
                    </span>
                  </TableCell>
                  <TableCell className="text-right font-bold num whitespace-nowrap">
                    {formatCzk(inv.totalMinor, { currency: inv.currency })}
                  </TableCell>
                  <TableCell>
                    <StatusBadge status={inv.derived.derived} label={inv.derived.label} />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </section>
    </div>
  );
}
