"use client";

import { downloadAccountingExport } from "@/lib/pohoda-export-client";
import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { ArrowUpDown, ChevronDown, Download, Plus } from "lucide-react";
import { toast } from "sonner";
import {
  DOC_TYPE_LABELS,
  formatCzk,
  formatDateCz,
  resolveStoredCzkMinor,
  type SalesDocType,
} from "@/lib/domain/money";
import type { DerivedInvoiceStatus, InvoiceStatusInfo } from "@/lib/domain/invoice-status";
import type {
  BankAccount,
  CatalogItem,
  InvoiceTemplate,
  NumberSequence,
  RecurringInvoice,
} from "@/db/schema";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ConfirmDialog, useConfirm } from "@/components/ui/confirm-dialog";
import { Checkbox } from "@/components/ui/checkbox";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { recordInvoicePaymentWithBankCheck } from "@/lib/invoice-payment-client";
import { StatusBadge } from "./StatusBadge";
import { RecurringInvoicesPanel } from "./RecurringInvoicesPanel";

/** Kolik řádků tabulky vykreslit najednou (další po kliknutí na „Zobrazit další“). */
const ROWS_PAGE_SIZE = 100;

/** Sortable column headers keep the table-head typography (11px, uppercase, muted). */
const SORT_HEAD_BUTTON_CLASS =
  "h-auto p-0 text-[11px] font-semibold uppercase tracking-[0.06em] text-inherit no-underline hover:text-foreground hover:opacity-100";

export interface InvoiceListRow {
  id: string;
  docType: SalesDocType;
  number: string;
  description: string;
  status: string;
  quoteStatus: string;
  issueDate: string;
  dueDate: string;
  currency: string;
  exchangeRateMilli: number;
  exchangeRate?: number;
  exchangeRateAmount?: number;
  exchangeRateSource?: string | null;
  totalMinor: number;
  totalCzkMinor?: number;
  paidMinor: number;
  exportedAt: string | null;
  customerName: string;
  customerIco: string;
  customerEmail: string;
  derived: InvoiceStatusInfo;
}

type SectionTab =
  | "invoice"
  | "proforma"
  | "tax_document"
  | "credit_note"
  | "quote"
  | "sales_receipt"
  | "recurring"
  | "templates";

type StatusFilter = "all" | DerivedInvoiceStatus;

const SECTION_TABS: Array<{ key: SectionTab; label: string }> = [
  { key: "invoice", label: "Faktury" },
  { key: "proforma", label: "Zálohy" },
  { key: "tax_document", label: "Daňové doklady" },
  { key: "credit_note", label: "Opravné doklady" },
  { key: "quote", label: "Nabídky" },
  { key: "sales_receipt", label: "Prodejky" },
  { key: "recurring", label: "Pravidelné" },
  { key: "templates", label: "Šablony" },
];

const STATUS_FILTERS: Array<{ key: StatusFilter; label: string }> = [
  { key: "all", label: "Vše" },
  { key: "draft", label: "Koncepty" },
  { key: "sent", label: "Čeká na úhradu" },
  { key: "partial", label: "Částečně" },
  { key: "overdue", label: "Po splatnosti" },
  { key: "paid", label: "Zaplacené" },
  { key: "cancelled", label: "Stornované" },
];

export function InvoicesClient({
  initialRows,
  initialRecurring,
  initialTemplates,
  contacts,
  sequences = [],
  bankAccounts = [],
  catalogItems = [],
  company = {
    email: "",
    accountantEmail: "",
    vatPayer: true,
    defaultDueDays: 14,
    defaultRounding: false,
    defaultNoteAfter: "Děkujeme za spolupráci.",
  },
}: {
  initialRows: InvoiceListRow[];
  initialRecurring: RecurringInvoice[];
  initialTemplates: InvoiceTemplate[];
  contacts: Array<{
    id: string;
    name: string;
    ico: string;
    dic?: string;
    street?: string;
    city?: string;
    zip?: string;
    email: string;
    defaultLanguage?: string | null;
  }>;
  sequences?: NumberSequence[];
  bankAccounts?: BankAccount[];
  catalogItems?: CatalogItem[];
  company?: {
    email: string;
    accountantEmail: string;
    vatPayer: boolean;
    defaultDueDays: number;
    defaultRounding: boolean;
    defaultNoteAfter: string;
  };
}) {
  const router = useRouter();
  const confirm = useConfirm();
  const searchParams = useSearchParams();
  const initialStav = (searchParams.get("stav") as StatusFilter) || "all";
  const initialTyp = (searchParams.get("typ") as SectionTab) || "invoice";

  const [section, setSection] = useState<SectionTab>(
    SECTION_TABS.some((t) => t.key === initialTyp) ? initialTyp : "invoice",
  );
  const [filter, setFilter] = useState<StatusFilter>(
    STATUS_FILTERS.some((f) => f.key === initialStav) ? initialStav : "all",
  );
  const [query, setQuery] = useState("");
  const [sortBy, setSortBy] = useState<"issueDate" | "dueDate" | "totalMinor">("issueDate");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("desc");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [deleteTemplateTarget, setDeleteTemplateTarget] = useState<InvoiceTemplate | null>(null);
  const [deleteDraftTarget, setDeleteDraftTarget] = useState<InvoiceListRow | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (
        e.key === "/" &&
        document.activeElement?.tagName !== "INPUT" &&
        document.activeElement?.tagName !== "TEXTAREA"
      ) {
        e.preventDefault();
        searchRef.current?.focus();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const sectionCounts = useMemo(() => {
    const map: Record<SectionTab, number> = {
      invoice: 0,
      proforma: 0,
      tax_document: 0,
      credit_note: 0,
      quote: 0,
      sales_receipt: 0,
      recurring: initialRecurring.length,
      templates: initialTemplates.length,
    };
    for (const r of initialRows) {
      const k = (
        r.docType === "debit_note"
          ? "credit_note"
          : r.docType in map
            ? r.docType
            : "invoice"
      ) as SectionTab;
      map[k] += 1;
    }
    return map;
  }, [initialRows, initialRecurring.length, initialTemplates.length]);

  const docsInSection = useMemo(
    () =>
      initialRows.filter((r) =>
        section === "credit_note"
          ? r.docType === "credit_note" || r.docType === "debit_note"
          : r.docType === section,
      ),
    [initialRows, section],
  );

  const statusCounts = useMemo(() => {
    const map: Record<StatusFilter, number> = {
      all: docsInSection.length,
      draft: 0,
      sent: 0,
      partial: 0,
      overdue: 0,
      paid: 0,
      cancelled: 0,
    };
    for (const r of docsInSection) map[r.derived.derived] += 1;
    return map;
  }, [docsInSection]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = docsInSection.filter((r) => {
      if (filter !== "all" && r.derived.derived !== filter) return false;
      if (!q) return true;
      return (
        r.number.toLowerCase().includes(q) ||
        r.customerName.toLowerCase().includes(q) ||
        r.description.toLowerCase().includes(q) ||
        r.customerIco.includes(q)
      );
    });
    return [...list].sort((a, b) => {
      const mul = sortDir === "asc" ? 1 : -1;
      if (sortBy === "totalMinor") return (a.totalMinor - b.totalMinor) * mul;
      return a[sortBy].localeCompare(b[sortBy]) * mul;
    });
  }, [docsInSection, filter, query, sortBy, sortDir]);

  // Vykreslujeme po stránkách: u tisíců dokladů by tabulka se všemi řádky měla megabajty HTML
  // a zpomalila načtení i psaní do hledání. Filtry, hledání, součty i „Vybrat vše“ dál
  // pracují nad všemi doklady. Při změně filtru nebo řazení se začíná znovu od první stránky.
  const pagingKey = `${section}|${filter}|${query}|${sortBy}|${sortDir}`;
  const [paging, setPaging] = useState({ key: pagingKey, count: ROWS_PAGE_SIZE });
  const visibleCount = paging.key === pagingKey ? paging.count : ROWS_PAGE_SIZE;
  const visibleRows = useMemo(() => filtered.slice(0, visibleCount), [filtered, visibleCount]);

  const summary = useMemo(() => {
    let total = 0;
    let unpaid = 0;
    let overdue = 0;
    for (const r of filtered) {
      if (r.status === "cancelled") continue;
      const fx = {
        currency: r.currency,
        exchangeRate: r.exchangeRate,
        exchangeRateAmount: r.exchangeRateAmount,
        exchangeRateMilli: r.exchangeRateMilli,
        exchangeRateSource: r.exchangeRateSource,
      };
      total += resolveStoredCzkMinor({ ...fx, minor: r.totalMinor, storedCzkMinor: r.totalCzkMinor });
      if (r.status === "issued") {
        const remCzk = resolveStoredCzkMinor({ ...fx, minor: r.derived.remainingMinor, storedCzkMinor: null });
        unpaid += remCzk;
        if (r.derived.derived === "overdue") overdue += remCzk;
      }
    }
    return { total, unpaid, overdue };
  }, [filtered]);

  function toggleSort(col: "issueDate" | "dueDate" | "totalMinor") {
    if (sortBy === col) setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    else {
      setSortBy(col);
      setSortDir("desc");
    }
  }

  function toggleSelect(id: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function runBulk(action: "mark_paid" | "clear_export_flag") {
    if (selectedIds.size === 0) return;
    setBusyId("bulk");
    try {
      const res = await fetch("/api/invoices/bulk", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, ids: [...selectedIds] }),
      });
      const json = await res.json();
      if (res.ok) {
        setSelectedIds(new Set());
        const skipped: string[] = Array.isArray(json.skippedForBank) ? json.skippedForBank : [];
        toast.success(
          action === "mark_paid"
            ? `Označeno jako zaplacené: ${json.count} dokladů.${skipped.length ? ` Přeskočeno ${skipped.join(", ")} — na účtu čeká platba se stejným VS, spárujte ji ve Finance.` : ""}`
            : `Příznak exportu smazán u ${json.count} dokladů.`,
        );
        router.refresh();
      }
    } finally {
      setBusyId(null);
    }
  }

  async function markFullyPaid(row: InvoiceListRow) {
    if (row.derived.remainingMinor <= 0) return;
    setBusyId(row.id);
    try {
      const result = await recordInvoicePaymentWithBankCheck(row.id, {
        amountMinor: row.derived.remainingMinor,
        method: "bank_transfer",
        note: "Ručně označeno jako zaplacené",
      }, confirm);
      if (result.ok) {
        toast.success(result.paired
          ? `Doklad ${row.number} byl spárován s platbou z banky.`
          : `Doklad ${row.number} byl označen jako zaplacený.`);
        router.refresh();
      } else if (!result.cancelled) {
        toast.error(result.error ?? "Doklad se nepodařilo označit jako zaplacený.");
      }
    } finally {
      setBusyId(null);
    }
  }

  async function sendQuickReminder(row: InvoiceListRow) {
    const email = row.customerEmail?.trim();
    if (!email) {
      toast.error(`Odběratel faktury ${row.number} nemá e-mail. Doplňte ho v kontaktech nebo pošlete upomínku z detailu.`);
      return;
    }
    setBusyId(row.id);
    try {
      const res = await fetch(`/api/invoices/${row.id}/actions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "send_email",
          kind: "reminder",
          recipientEmail: email,
        }),
      });
      if (res.ok) {
        toast.success(`Upomínka k ${row.number} byla zařazena k odeslání na ${email}.`);
        router.refresh();
      } else {
        const json = (await res.json().catch(() => ({}))) as { error?: string };
        toast.error(json.error ?? "Upomínku se nepodařilo odeslat.");
      }
    } finally {
      setBusyId(null);
    }
  }

  const isDocumentSection = section !== "recurring" && section !== "templates";

  return (
    <div className="container pb-16">
      <div className="page-head">
        <div>
          <p className="eyebrow">Prodej a fakturace</p>
          <h1 className="display h-page">
            {SECTION_TABS.find((t) => t.key === section)?.label ?? "Prodej"}
          </h1>
        </div>
        <div className="actions">
          {isDocumentSection && (
            <>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button type="button" variant="outline" size="sm">
                    Exportovat
                    <ChevronDown />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent>
                  <DropdownMenuItem asChild>
                    <a href="/api/exports?format=csv">
                      <Download />
                      Export CSV
                    </a>
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onSelect={() =>
                      void downloadAccountingExport({ format: "pohoda" }, confirm).catch((err: unknown) =>
                        toast.error(
                          err instanceof Error && !(err instanceof TypeError)
                            ? err.message
                            : "Chyba spojení při vytváření exportu.",
                        ),
                      )
                    }
                  >
                    <Download />
                    Pohoda XML
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
              <Button asChild>
                <Link href={`/faktury/nova?docType=${section}`}>
                  <Plus className="size-4" />
                  {section === "invoice" ? "Nová faktura" : `Nový doklad (${DOC_TYPE_LABELS[section].short})`}
                </Link>
              </Button>
            </>
          )}
        </div>
      </div>

      {/* Primary module tabs (all iDoklad sales submodules) */}
      <div className="list-toolbar mb-5 flex flex-wrap items-center justify-between gap-4">
        <Tabs
          value={section}
          onValueChange={(v) => {
            setSection(v as SectionTab);
            setFilter("all");
            setSelectedIds(new Set());
          }}
        >
          <TabsList>
            {SECTION_TABS.map((t) => (
              <TabsTrigger key={t.key} value={t.key}>
                {t.label}
                <span className="text-xs text-muted-foreground num">{sectionCounts[t.key]}</span>
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>

        {isDocumentSection && (
          <div className="list-search relative w-full sm:w-72">
            <Input
              ref={searchRef}
              type="search"
              placeholder="Hledat číslo, odběratele, IČO…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              aria-label="Hledat doklady"
            />
            {!query && (
              <span className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 rounded-[2px] border border-border px-1.5 py-0.5 text-[11px] text-muted-foreground">
                /
              </span>
            )}
            <div className="list-sort">
              <Select
                value={`${sortBy}:${sortDir}`}
                onValueChange={(value) => {
                  const [column, direction] = value.split(":");
                  setSortBy(column as typeof sortBy);
                  setSortDir(direction as typeof sortDir);
                }}
              >
                <SelectTrigger
                  aria-label="Řadit doklady"
                  className="w-auto max-[560px]:w-11 max-[560px]:justify-center max-[560px]:px-0 max-[560px]:[&>span]:sr-only max-[560px]:[&>svg:last-child]:hidden"
                >
                  <ArrowUpDown className="hidden size-4 shrink-0 max-[560px]:block" aria-hidden="true" />
                  <SelectValue />
                </SelectTrigger>
                <SelectContent align="end">
                  <SelectItem value="issueDate:desc">Vystaveno · nejnovější</SelectItem>
                  <SelectItem value="issueDate:asc">Vystaveno · nejstarší</SelectItem>
                  <SelectItem value="dueDate:asc">{section === "quote" ? "Platnost do" : "Splatnost"} · nejbližší</SelectItem>
                  <SelectItem value="dueDate:desc">{section === "quote" ? "Platnost do" : "Splatnost"} · nejpozdější</SelectItem>
                  <SelectItem value="totalMinor:desc">Částka · nejvyšší</SelectItem>
                  <SelectItem value="totalMinor:asc">Částka · nejnižší</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
        )}
      </div>

      {/* RECURRING INVOICES VIEW — full iDoklad parity */}
      {section === "recurring" && (
        <RecurringInvoicesPanel
          initialRecurring={initialRecurring}
          contacts={contacts}
          sequences={sequences}
          bankAccounts={bankAccounts}
          catalogItems={catalogItems}
          company={company}
          onToast={toast}
        />
      )}

      {/* TEMPLATES VIEW */}
      {section === "templates" && (
        <div>
          {initialTemplates.length === 0 ? (
            <Card className="p-9">
              <p className="text-sm text-muted-foreground">
                Zatím nemáte žádnou šablonu. Šablonu vytvoříte z detailu libovolné faktury akcí
                „Uložit jako šablonu“.
              </p>
            </Card>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Název šablony</TableHead>
                  <TableHead>Typ</TableHead>
                  <TableHead>Odběratel</TableHead>
                  <TableHead>Měna</TableHead>
                  <TableHead className="text-right">Akce</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {initialTemplates.map((t) => {
                  const cust = JSON.parse(t.customerSnapshotJson) as { name?: string };
                  return (
                    <TableRow key={t.id}>
                      <TableCell>
                        <span className="block font-semibold">{t.name}</span>
                        {t.description && (
                          <span className="block text-xs text-muted-foreground">
                            {t.description}
                          </span>
                        )}
                      </TableCell>
                      <TableCell>
                        {DOC_TYPE_LABELS[(t.docType as SalesDocType) ?? "invoice"].short}
                      </TableCell>
                      <TableCell>{cust.name || "—"}</TableCell>
                      <TableCell className="num">{t.currency}</TableCell>
                      <TableCell className="text-right">
                        <div className="inline-flex items-center gap-3 text-xs">
                          <Link
                            href={`/faktury/nova?templateId=${t.id}`}
                            className="font-semibold underline underline-offset-4"
                          >
                            Použít šablonu
                          </Link>
                          <Button
                            type="button"
                            variant="link"
                            className="h-auto p-0 text-xs font-normal text-muted-foreground no-underline hover:text-destructive hover:opacity-100"
                            onClick={() => setDeleteTemplateTarget(t)}
                          >
                            Smazat
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </div>
      )}

      {/* SALES DOCUMENTS LIST VIEW */}
      {isDocumentSection && (
        <>
          <div className="mb-3.5 flex flex-wrap items-center justify-between gap-4">
            <ToggleGroup
              type="single"
              variant="default"
              size="sm"
              aria-label="Filtrovat podle stavu"
              className="status-filters gap-1"
              value={filter}
              onValueChange={(v) => v && setFilter(v as StatusFilter)}
            >
              {STATUS_FILTERS.map((f) => (
                <ToggleGroupItem key={f.key} value={f.key}>
                  {f.label} <span className="num opacity-70">({statusCounts[f.key]})</span>
                </ToggleGroupItem>
              ))}
            </ToggleGroup>

            {selectedIds.size > 0 && (
              <div className="list-bulk-actions flex flex-wrap items-center gap-3">
                <span className="text-xs font-semibold num">Vybráno: {selectedIds.size}</span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busyId === "bulk"}
                  onClick={() => runBulk("mark_paid")}
                >
                  Označit zaplacené
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => runBulk("clear_export_flag")}
                >
                  Smazat příznak exportu
                </Button>
              </div>
            )}
          </div>

          <div className="summary-strip num">
            <label className="list-select-all gap-2">
              <Checkbox
                aria-label="Vybrat všechny doklady"
                checked={
                  filtered.length > 0 && filtered.every((row) => selectedIds.has(row.id))
                    ? true
                    : filtered.some((row) => selectedIds.has(row.id))
                      ? "indeterminate"
                      : false
                }
                onCheckedChange={(checked) =>
                  setSelectedIds(checked === true ? new Set(filtered.map((row) => row.id)) : new Set())
                }
              />
              Vybrat vše
            </label>
            <span>
              Zobrazeno <strong>{filtered.length}</strong> dokladů
            </span>
            <span>
              Celkem <strong>{formatCzk(summary.total)}</strong>
            </span>
            <span>
              Neuhrazeno <strong>{formatCzk(summary.unpaid)}</strong>
            </span>
            {summary.overdue > 0 && (
              <span className="text-destructive">
                Po splatnosti <strong>{formatCzk(summary.overdue)}</strong>
              </span>
            )}
          </div>

          {filtered.length === 0 && docsInSection.length > 0 ? (
            <Card className="p-10">
              <p className="mb-1.5 font-semibold">Nic neodpovídá hledání ani filtru.</p>
              <p className="mb-4 text-sm text-muted-foreground">
                Zkuste jiný výraz nebo zobrazte všechny doklady v této sekci.
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  setQuery("");
                  setFilter("all");
                }}
              >
                Zrušit hledání a filtr
              </Button>
            </Card>
          ) : filtered.length === 0 ? (
            <Card className="p-10">
              <p className="mb-1.5 font-semibold">Žádné doklady v této sekci.</p>
              <p className="mb-4 text-sm text-muted-foreground">
                Vystavte nový doklad typu {DOC_TYPE_LABELS[section].short.toLowerCase()}.
              </p>
              <Button asChild variant="outline" size="sm">
                <Link href={`/faktury/nova?docType=${section}`}>
                  <Plus className="size-3.5" />
                  Nový doklad ({DOC_TYPE_LABELS[section].short})
                </Link>
              </Button>
            </Card>
          ) : (
            <Table responsive className="sales-table">
              <TableHeader>
                <TableRow>
                  <TableHead className="w-9 pr-0">
                    <Checkbox
                      aria-label="Vybrat vše"
                      checked={
                        filtered.length > 0 && selectedIds.size === filtered.length
                          ? true
                          : selectedIds.size > 0
                            ? "indeterminate"
                            : false
                      }
                      onCheckedChange={(checked) => {
                        if (checked === true) setSelectedIds(new Set(filtered.map((f) => f.id)));
                        else setSelectedIds(new Set());
                      }}
                    />
                  </TableHead>
                  <TableHead>Číslo</TableHead>
                  <TableHead>Odběratel</TableHead>
                  <TableHead aria-label="Vystaveno" aria-sort={sortBy === "issueDate" ? (sortDir === "asc" ? "ascending" : "descending") : "none"}>
                    <Button
                      type="button"
                      variant="link"
                      onClick={() => toggleSort("issueDate")}
                      className={SORT_HEAD_BUTTON_CLASS}
                    >
                      Vystaveno {sortBy === "issueDate" ? (sortDir === "asc" ? "↑" : "↓") : ""}
                    </Button>
                  </TableHead>
                  <TableHead aria-label={section === "quote" ? "Platnost do" : "Splatnost"} aria-sort={sortBy === "dueDate" ? (sortDir === "asc" ? "ascending" : "descending") : "none"}>
                    <Button
                      type="button"
                      variant="link"
                      onClick={() => toggleSort("dueDate")}
                      className={SORT_HEAD_BUTTON_CLASS}
                    >
                      {section === "quote" ? "Platnost do" : "Splatnost"}{" "}
                      {sortBy === "dueDate" ? (sortDir === "asc" ? "↑" : "↓") : ""}
                    </Button>
                  </TableHead>
                  <TableHead className="text-right" aria-label="Částka" aria-sort={sortBy === "totalMinor" ? (sortDir === "asc" ? "ascending" : "descending") : "none"}>
                    <Button
                      type="button"
                      variant="link"
                      onClick={() => toggleSort("totalMinor")}
                      className={SORT_HEAD_BUTTON_CLASS}
                    >
                      Částka {sortBy === "totalMinor" ? (sortDir === "asc" ? "↑" : "↓") : ""}
                    </Button>
                  </TableHead>
                  <TableHead>Stav</TableHead>
                  <TableHead className="text-right">Akce</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {visibleRows.map((row) => (
                  <TableRow key={row.id}>
                    <TableCell className="pr-0">
                      <Checkbox
                        aria-label={`Vybrat ${row.number}`}
                        checked={selectedIds.has(row.id)}
                        onCheckedChange={() => toggleSelect(row.id)}
                      />
                    </TableCell>
                    <TableCell className="num whitespace-nowrap">
                      <Link
                        href={`/faktury/${row.id}`}
                        className="font-semibold hover:underline"
                        title={row.number}
                      >
                        {row.status === "draft" && /^KONCEPT-/i.test(row.number)
                          ? "Koncept"
                          : row.number}
                      </Link>
                      {row.exportedAt && (
                        <span className="block text-xs text-muted-foreground">exportováno</span>
                      )}
                    </TableCell>
                    <TableCell>
                      <Link
                        href={`/faktury/${row.id}`}
                        className="customer-link hover:underline"
                        title={row.customerName}
                      >
                        <span className="customer-name block font-semibold">{row.customerName}</span>
                        <span className="customer-description block text-xs font-normal text-muted-foreground num" title={row.description}>
                        {[row.customerIco ? `IČO ${row.customerIco}` : null, row.description]
                          .filter(Boolean)
                          .join(" · ")}
                        </span>
                      </Link>
                    </TableCell>
                    <TableCell className="num whitespace-nowrap">
                      {formatDateCz(row.issueDate)}
                    </TableCell>
                    <TableCell className="num whitespace-nowrap">
                      {row.status === "draft" ? "—" : formatDateCz(row.dueDate)}
                      <span
                        className={`block text-xs ${
                          row.derived.isDangerSubtext
                            ? "font-medium text-destructive"
                            : "text-muted-foreground"
                        }`}
                      >
                        {row.derived.dueSubtext}
                      </span>
                    </TableCell>
                    <TableCell className="text-right font-bold num whitespace-nowrap">
                      {formatCzk(row.totalMinor, { currency: row.currency })}
                    </TableCell>
                    <TableCell>
                      {row.docType === "quote" ? (
                        <Badge variant="outline">
                          {row.quoteStatus === "converted"
                            ? "Převedeno"
                            : row.quoteStatus === "accepted"
                              ? "Přijato"
                              : row.quoteStatus === "rejected"
                                ? "Zamítnuto"
                                : "Otevřená"}
                        </Badge>
                      ) : (
                        <StatusBadge status={row.derived.derived} label={row.derived.label} />
                      )}
                    </TableCell>
                    <TableCell className="text-right">
                      <div className="inline-flex items-center gap-3 text-xs">
                        {row.status === "draft" ? (
                          <>
                            <Link
                              href={`/faktury/${row.id}`}
                              className="font-semibold underline underline-offset-4"
                            >
                              Dokončit
                            </Link>
                            <Button
                              type="button"
                              variant="link"
                              className="h-auto p-0 text-xs font-normal text-muted-foreground no-underline hover:text-destructive hover:opacity-100"
                              disabled={busyId === row.id}
                              onClick={() => setDeleteDraftTarget(row)}
                            >
                              Smazat
                            </Button>
                          </>
                        ) : (
                          <>
                            {row.status === "issued" &&
                              row.docType !== "quote" &&
                              row.derived.remainingMinor > 0 && (
                                <Button
                                  type="button"
                                  variant="link"
                                  className="h-auto p-0 text-xs font-normal text-muted-foreground no-underline hover:text-foreground hover:opacity-100"
                                  disabled={busyId === row.id}
                                  onClick={() => markFullyPaid(row)}
                                >
                                  Označit zaplacené
                                </Button>
                              )}
                            {row.derived.derived === "overdue" && row.totalMinor > 0 && (
                              <Button
                                type="button"
                                variant="link"
                                className="h-auto p-0 text-xs"
                                disabled={busyId === row.id}
                                onClick={() => sendQuickReminder(row)}
                              >
                                Upomenout
                              </Button>
                            )}
                          </>
                        )}

                        {row.status === "issued" && (
                          <a
                            href={`/api/invoices/${row.id}/pdf`}
                            target="_blank"
                            rel="noreferrer"
                            className="text-muted-foreground hover:text-foreground"
                          >
                            PDF
                          </a>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
          {filtered.length > visibleRows.length && (
            <div className="mt-4 flex items-center justify-center gap-3 text-sm text-muted-foreground">
              <span className="num">
                Zobrazeno {visibleRows.length} z {filtered.length}
              </span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() =>
                  setPaging({ key: pagingKey, count: visibleCount + ROWS_PAGE_SIZE })
                }
              >
                Zobrazit dalších {Math.min(ROWS_PAGE_SIZE, filtered.length - visibleRows.length)}
              </Button>
            </div>
          )}
        </>
      )}

      <ConfirmDialog
        open={Boolean(deleteTemplateTarget)}
        title="Smazat šablonu?"
        description={
          deleteTemplateTarget ? (
            <>
              Opravdu chcete trvale smazat šablonu{" "}
              <strong className="text-foreground">„{deleteTemplateTarget.name}“</strong>?
            </>
          ) : (
            ""
          )
        }
        confirmLabel="Smazat šablonu"
        busy={Boolean(deleteTemplateTarget && busyId === deleteTemplateTarget.id)}
        onCancel={() => setDeleteTemplateTarget(null)}
        onConfirm={async () => {
          if (!deleteTemplateTarget) return;
          setBusyId(deleteTemplateTarget.id);
          try {
            const res = await fetch(`/api/templates?id=${encodeURIComponent(deleteTemplateTarget.id)}`, {
              method: "DELETE",
            });
            if (!res.ok) {
              const d = await res.json().catch(() => ({}));
              toast.error(d.error ?? "Šablonu se nepodařilo smazat.");
              return;
            }
            setDeleteTemplateTarget(null);
            toast.success("Šablona odstraněna.");
            router.refresh();
          } finally {
            setBusyId(null);
          }
        }}
      />

      <ConfirmDialog
        open={Boolean(deleteDraftTarget)}
        title="Smazat koncept?"
        description={
          deleteDraftTarget ? (
            <>
              Opravdu chcete trvale smazat rozpracovaný koncept pro{" "}
              <strong className="text-foreground">{deleteDraftTarget.customerName}</strong>?
            </>
          ) : (
            ""
          )
        }
        confirmLabel="Smazat koncept"
        busy={Boolean(deleteDraftTarget && busyId === deleteDraftTarget.id)}
        onCancel={() => setDeleteDraftTarget(null)}
        onConfirm={async () => {
          if (!deleteDraftTarget) return;
          setBusyId(deleteDraftTarget.id);
          try {
            const res = await fetch(`/api/invoices/${encodeURIComponent(deleteDraftTarget.id)}`, {
              method: "DELETE",
            });
            if (!res.ok) {
              const d = await res.json().catch(() => ({}));
              toast.error(d.error ?? "Koncept se nepodařilo smazat.");
              return;
            }
            setDeleteDraftTarget(null);
            toast.success("Koncept byl smazán.");
            router.refresh();
          } finally {
            setBusyId(null);
          }
        }}
      />
    </div>
  );
}
