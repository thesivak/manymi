"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Download,
  FileArchive,
  KeyRound,
  Loader2,
  RefreshCw,
  Search,
  Sparkles,
  Upload,
  X,
} from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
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
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Hint } from "@/components/ui/tooltip";
import { formatCzk, formatDateCz } from "@/lib/domain/money";
import { formatRecurringIntervalCz } from "@/lib/domain/recurring";
import type { ImportBundleSummary, ManymiImportBundle } from "@/lib/import/bundle";
import type { ImportExecutionReport } from "@/lib/import/runner";

interface IdokladImportWizardProps {
  activeCompanyId: string;
  activeCompanyName: string;
  companies?: Array<{ id: string; name: string; ico: string }>;
  onSuccessToast?: (msg: string) => void;
}

type ImportMode = "files" | "api";

/** Radix Select forbids an empty item value; stands in for `vatPeriod: ""` (auto-detect). */
const VAT_PERIOD_AUTO = "__auto__";

const MODE_ITEM_CLASS =
  "h-auto items-start justify-start gap-3 whitespace-normal rounded-md border-border p-3.5 text-left font-normal hover:border-foreground/50 data-[state=on]:border-foreground data-[state=on]:bg-foreground/5 data-[state=on]:text-foreground [&_svg]:size-5";

export function IdokladImportWizard({
  activeCompanyId,
  activeCompanyName,
  companies = [],
  onSuccessToast,
}: IdokladImportWizardProps) {
  const router = useRouter();

  const [mode, setMode] = useState<ImportMode>("files");
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState("");

  // Mode 1: File upload (all iDoklad plans)
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [fileCompany, setFileCompany] = useState({
    ico: "",
    name: "",
    dic: "",
    vatPeriod: "" as "" | "monthly" | "quarterly" | "none",
    street: "",
    city: "",
    zip: "",
    email: "",
  });
  const [aresLoading, setAresLoading] = useState(false);

  // Mode 2: iDoklad API v3 (Oblíbený / Prémiový)
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");

  // Preview state
  const [previewSummary, setPreviewSummary] = useState<ImportBundleSummary | null>(null);
  const [previewBundle, setPreviewBundle] = useState<ManymiImportBundle | null>(null);
  const [targetMode, setTargetMode] = useState<"new_company" | "existing_company">("new_company");
  const [targetCompanyId, setTargetCompanyId] = useState(activeCompanyId);
  const [matchedCompanyName, setMatchedCompanyName] = useState<string | null>(null);
  const [companyNameOverride, setCompanyNameOverride] = useState("");

  // Module toggles
  const [opts, setOpts] = useState({
    importBankAccounts: true,
    importSequences: true,
    importContacts: true,
    importCatalog: true,
    importInvoices: true,
    importRecurring: true,
    importPayments: true,
    importPurchases: true,
    importBankTransactions: true,
    importCash: true,
  });
  const [selectedRecurringIds, setSelectedRecurringIds] = useState<string[]>([]);

  // Final report
  const [report, setReport] = useState<ImportExecutionReport | null>(null);

  function addFiles(list: FileList | null) {
    if (!list) return;
    const incoming = Array.from(list);
    setSelectedFiles((prev) => {
      const seen = new Set(prev.map((f) => `${f.name}:${f.size}`));
      const merged = [...prev];
      for (const f of incoming) {
        const key = `${f.name}:${f.size}`;
        if (!seen.has(key)) {
          merged.push(f);
          seen.add(key);
        }
      }
      return merged;
    });
  }

  async function lookupAres() {
    const digits = fileCompany.ico.replace(/\D/g, "");
    if (digits.length !== 8) {
      setError("Pro načtení z ARES zadejte 8místné IČO.");
      return;
    }
    setError("");
    setAresLoading(true);
    try {
      const res = await fetch(`/api/ares/${digits}`);
      const json = await res.json();
      if (!res.ok) {
        setError(json.error ?? "Subjekt nebyl v ARES nalezen.");
        return;
      }
      setFileCompany((p) => ({
        ...p,
        ico: json.ico ?? digits,
        name: json.name ?? p.name,
        dic: json.dic ?? p.dic,
        vatPeriod: json.vatPayer ? (p.vatPeriod && p.vatPeriod !== "none" ? p.vatPeriod : "monthly") : "none",
        street: json.street ?? p.street,
        city: json.city ?? p.city,
        zip: json.zip ?? p.zip,
      }));
    } finally {
      setAresLoading(false);
    }
  }

  function applyPreviewResponse(summary: ImportBundleSummary, bundle: ManymiImportBundle) {
    setPreviewSummary(summary);
    setPreviewBundle(bundle);
    setCompanyNameOverride(summary.company.name);
    setSelectedRecurringIds(summary.recurringPreview.map((r) => r.externalId));
    setReport(null);

    const importedIco = (summary.company.ico || "").replace(/\D/g, "");
    const existingMatch = importedIco
      ? companies.find((c) => c.ico.replace(/\D/g, "") === importedIco)
      : undefined;
    if (existingMatch) {
      setTargetMode("existing_company");
      setTargetCompanyId(existingMatch.id);
      setMatchedCompanyName(`${existingMatch.name} (${existingMatch.ico})`);
    } else {
      setTargetMode("new_company");
      setTargetCompanyId(activeCompanyId);
      setMatchedCompanyName(null);
    }
  }

  async function handlePreviewFiles(e: React.FormEvent) {
    e.preventDefault();
    if (selectedFiles.length === 0) {
      setError("Vyberte alespoň jeden exportovaný soubor z iDokladu.");
      return;
    }
    setError("");
    setLoadingPreview(true);
    try {
      const fd = new FormData();
      for (const f of selectedFiles) fd.append("files", f);
      if (fileCompany.name.trim()) fd.append("companyName", fileCompany.name.trim());
      if (fileCompany.ico.trim()) fd.append("companyIco", fileCompany.ico.trim());
      if (fileCompany.dic.trim()) fd.append("companyDic", fileCompany.dic.trim());
      if (fileCompany.vatPeriod) fd.append("vatPeriod", fileCompany.vatPeriod);
      if (fileCompany.street.trim()) fd.append("street", fileCompany.street.trim());
      if (fileCompany.city.trim()) fd.append("city", fileCompany.city.trim());
      if (fileCompany.zip.trim()) fd.append("zip", fileCompany.zip.trim());
      if (fileCompany.email.trim()) fd.append("email", fileCompany.email.trim());

      const res = await fetch("/api/import/idoklad/preview", {
        method: "POST",
        body: fd,
      });
      const json = await res.json();
      if (!res.ok) {
        setError(json.error ?? "Nepodařilo se analyzovat soubory.");
        return;
      }
      applyPreviewResponse(json.summary, json.bundle);
    } catch {
      setError("Chyba spojení při analýze souborů.");
    } finally {
      setLoadingPreview(false);
    }
  }

  async function handlePreviewApi(e: React.FormEvent) {
    e.preventDefault();
    if (!clientId.trim() || !clientSecret.trim()) {
      setError("Vyplňte Client ID i Client Secret z iDokladu.");
      return;
    }
    setError("");
    setLoadingPreview(true);
    try {
      const res = await fetch("/api/import/idoklad/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          source: "api",
          clientId: clientId.trim(),
          clientSecret: clientSecret.trim(),
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        setError(json.error ?? "Nepodařilo se načíst data z iDoklad API.");
        return;
      }
      applyPreviewResponse(json.summary, json.bundle);
    } catch {
      setError("Chyba spojení s iDoklad API.");
    } finally {
      setLoadingPreview(false);
    }
  }

  async function handleExecuteImport() {
    if (!previewBundle) return;
    setError("");
    setImporting(true);
    try {
      const res = await fetch("/api/import/idoklad", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          bundle: previewBundle,
          options: {
            ...opts,
            targetMode,
            existingCompanyId: targetMode === "existing_company" ? targetCompanyId : undefined,
            companyNameOverride: companyNameOverride.trim() || undefined,
            selectedRecurringExternalIds: selectedRecurringIds,
          },
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        setError(json.error ?? "Import do Manymi selhal.");
        return;
      }
      setReport(json.report as ImportExecutionReport);
      setClientSecret("");
      onSuccessToast?.(`Firma „${json.report.companyName}“ byla úspěšně importována z iDokladu.`);
      router.refresh();
    } catch {
      setError("Chyba spojení během zápisu importovaných dat.");
    } finally {
      setImporting(false);
    }
  }

  function downloadBundleJson() {
    if (!previewBundle) return;
    const blob = new Blob([JSON.stringify(previewBundle, null, 2)], {
      type: "application/json;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `manymi-idoklad-${previewBundle.company.ico || "backup"}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  function toggleRecurring(id: string) {
    setSelectedRecurringIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  }

  return (
    <Card className="border-foreground">
      <CardHeader className="pb-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <CardTitle className="text-lg">Kompletní import firmy z iDokladu</CardTitle>
            <CardDescription className="mt-1">
              Přeneste celou firmu, historické faktury, kontakty, nákupy, banku i{" "}
              <strong>pravidelné faktury</strong> — buď ze souborů (funguje na všech tarifech
              iDokladu bez API), nebo přímo jedním kliknutím přes iDoklad API v3.
            </CardDescription>
          </div>
          <Badge variant="outline" className="mono text-[11px]">
            Zdarma · Základní · Oblíbený · Prémiový
          </Badge>
        </div>
      </CardHeader>

      <CardContent className="space-y-6">
        {error && (
          <Alert className="border-destructive bg-destructive/5 text-destructive">
            <AlertTriangle className="size-4" />
            <AlertTitle>Import se nezdařil</AlertTitle>
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        {/* Mode Switcher */}
        {!report && (
          <ToggleGroup
            type="single"
            aria-label="Způsob importu"
            className="grid grid-cols-1 items-stretch gap-2 sm:grid-cols-2"
            value={mode}
            onValueChange={(v) => {
              if (v) setMode(v as ImportMode);
              setError("");
            }}
          >
            <ToggleGroupItem value="files" className={MODE_ITEM_CLASS}>
              <FileArchive className="mt-0.5 size-5 shrink-0" />
              <div>
                <div className="flex items-center gap-2 text-sm font-semibold">
                  Import ze souborů
                  <Badge variant="secondary" className="text-[10px]">
                    Všechny tarify
                  </Badge>
                </div>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  Pohoda XML / ZIP, iDoklad Excel (.xlsx) / CSV, ISDOC nebo JSON záloha. Pravidelné
                  faktury načteme z exportu i automaticky rozpoznáme z historie.
                </p>
              </div>
            </ToggleGroupItem>

            <ToggleGroupItem value="api" className={MODE_ITEM_CLASS}>
              <KeyRound className="mt-0.5 size-5 shrink-0" />
              <div>
                <div className="flex items-center gap-2 text-sm font-semibold">
                  Přímý import přes API v3
                  <Badge variant="outline" className="text-[10px]">
                    Oblíbený / Prémiový
                  </Badge>
                </div>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  1 kliknutí přes Client ID a Client Secret. Přesný přenos 1:1 včetně všech
                  pravidelných šablon, e-mailů, bankovních účtů, řad i úhrad.
                </p>
              </div>
            </ToggleGroupItem>
          </ToggleGroup>
        )}

        {/* STEP 1A: File Upload Form */}
        {!report && mode === "files" && (
          <form onSubmit={handlePreviewFiles} className="space-y-4">
            <div className="rounded-md border border-dashed border-foreground/40 bg-muted/30 p-4 text-xs text-muted-foreground">
              <p className="font-semibold text-foreground">
                Jak exportovat data z iDokladu (bez placeného API):
              </p>
              <ol className="mt-1.5 list-decimal space-y-1 pl-4">
                <li>
                  <strong>Doklady + položky + DPH:</strong> v iDokladu otevřete{" "}
                  <span className="mono">Nastavení → Aplikace → Export</span> (formát Pohoda) a
                  stáhněte <span className="mono">.zip</span> / <span className="mono">.xml</span>.
                </li>
                <li>
                  <strong>Pravidelné faktury, kontakty, ceník, banka:</strong> na příslušném
                  seznamu klikněte na ikonu <strong>Export → XLSX / CSV</strong>.
                </li>
                <li>
                  Nahrajte <strong>všechny soubory najednou</strong> níže — Manymi je sloučí,
                  propojí a navíc automaticky rozpozná opakující se faktury z historie.
                </li>
              </ol>
            </div>

            <div className="space-y-2">
              <Label htmlFor="idoklad-files">Exportované soubory (.zip, .xml, .isdoc, .xlsx, .csv, .json)</Label>
              <label
                htmlFor="idoklad-files"
                className="flex cursor-pointer flex-col items-center justify-center gap-2 rounded-md border border-dashed border-foreground/50 px-4 py-6 text-center transition-colors hover:bg-muted/40"
              >
                <Upload className="size-5 text-muted-foreground" />
                <span className="text-sm font-medium">
                  Klikněte nebo přetáhněte soubory z iDokladu
                </span>
                <span className="text-xs text-muted-foreground">
                  Můžete vybrat více souborů najednou (max. 25 MB celkem)
                </span>
                <input
                  id="idoklad-files"
                  type="file"
                  multiple
                  accept=".zip,.xml,.isdoc,.xlsx,.csv,.json"
                  className="hidden"
                  onChange={(e) => addFiles(e.target.files)}
                />
              </label>

              {selectedFiles.length > 0 && (
                <div className="space-y-1.5 pt-1">
                  {selectedFiles.map((f, idx) => (
                    <div
                      key={`${f.name}-${idx}`}
                      className="flex items-center justify-between rounded border border-border px-3 py-1.5 text-xs"
                    >
                      <span className="mono truncate font-medium">{f.name}</span>
                      <div className="flex items-center gap-2">
                        <span className="text-muted-foreground">
                          {(f.size / 1024).toFixed(1)} kB
                        </span>
                        <Hint label="Odebrat soubor">
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            onClick={() =>
                              setSelectedFiles((prev) => prev.filter((_, i) => i !== idx))
                            }
                            className="size-6 text-muted-foreground hover:bg-transparent hover:text-destructive [&_svg]:size-3.5"
                            aria-label="Odebrat soubor"
                          >
                            <X />
                          </Button>
                        </Hint>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="rounded-md border border-border p-3.5 space-y-3">
              <p className="text-xs font-semibold">
                Údaje firmy (volitelné — doplní se automaticky z Pohoda/ISDOC XML nebo přes ARES)
              </p>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div className="space-y-1">
                  <Label htmlFor="imp-ico" className="text-xs">IČO</Label>
                  <div className="flex gap-1.5">
                    <Input
                      id="imp-ico"
                      className="num h-8 text-xs"
                      maxLength={8}
                      placeholder="12345678"
                      value={fileCompany.ico}
                      onChange={(e) =>
                        setFileCompany((p) => ({
                          ...p,
                          ico: e.target.value.replace(/\D/g, "").slice(0, 8),
                        }))
                      }
                    />
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-8 px-2.5 text-xs"
                      disabled={aresLoading}
                      onClick={() => void lookupAres()}
                    >
                      {aresLoading ? <Loader2 className="size-3.5 animate-spin" /> : <Search className="size-3.5" />}
                      ARES
                    </Button>
                  </div>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="imp-name" className="text-xs">Název firmy / OSVČ</Label>
                  <Input
                    id="imp-name"
                    className="h-8 text-xs"
                    placeholder="Jan Novák"
                    value={fileCompany.name}
                    onChange={(e) => setFileCompany((p) => ({ ...p, name: e.target.value }))}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="imp-vat" className="text-xs">Režim DPH</Label>
                  <Select
                    value={fileCompany.vatPeriod || VAT_PERIOD_AUTO}
                    onValueChange={(v) =>
                      setFileCompany((p) => ({
                        ...p,
                        vatPeriod: (v === VAT_PERIOD_AUTO ? "" : v) as
                          | ""
                          | "monthly"
                          | "quarterly"
                          | "none",
                      }))
                    }
                  >
                    <SelectTrigger id="imp-vat" className="h-9 py-1 text-xs leading-normal">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={VAT_PERIOD_AUTO}>Automaticky ze souborů</SelectItem>
                      <SelectItem value="monthly">Plátce DPH (měsíční)</SelectItem>
                      <SelectItem value="quarterly">Plátce DPH (čtvrtletní)</SelectItem>
                      <SelectItem value="none">Neplátce DPH</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>
            </div>

            <Button type="submit" disabled={loadingPreview || selectedFiles.length === 0}>
              {loadingPreview ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  Analyzuji soubory a hledám pravidelné faktury…
                </>
              ) : (
                <>
                  Analyzovat a zobrazit náhled
                  <ArrowRight className="size-4" />
                </>
              )}
            </Button>
          </form>
        )}

        {/* STEP 1B: iDoklad API v3 Form */}
        {!report && mode === "api" && (
          <form onSubmit={handlePreviewApi} className="space-y-4">
            <div className="rounded-md border border-border bg-muted/30 p-3.5 text-xs text-muted-foreground">
              Klíče najdete v iDokladu v sekci{" "}
              <a
                href="https://app.idoklad.cz/Settings/System/Api"
                target="_blank"
                rel="noreferrer"
                className="font-semibold text-foreground underline"
              >
                Nastavení → Aplikace → API
              </a>
              . Klíče použijeme pouze jednorázově pro stažení dat a <strong>nikam je neukládáme</strong>.
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="idoklad-client-id">Client ID</Label>
                <Input
                  id="idoklad-client-id"
                  className="mono text-xs"
                  placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
                  value={clientId}
                  onChange={(e) => setClientId(e.target.value)}
                  autoComplete="off"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="idoklad-client-secret">Client Secret</Label>
                <Input
                  id="idoklad-client-secret"
                  type="password"
                  className="mono text-xs"
                  placeholder="••••••••-••••-••••-••••-••••••••••••"
                  value={clientSecret}
                  onChange={(e) => setClientSecret(e.target.value)}
                  autoComplete="off"
                />
              </div>
            </div>

            <Button type="submit" disabled={loadingPreview}>
              {loadingPreview ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  Připojuji se k iDoklad API v3 a stahuji přehled…
                </>
              ) : (
                <>
                  Ověřit a načíst náhled z iDokladu
                  <ArrowRight className="size-4" />
                </>
              )}
            </Button>
          </form>
        )}

        {/* STEP 2: Preview & Confirmation */}
        {!report && previewSummary && previewBundle && (
          <div className="space-y-5 border-t border-foreground pt-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-base font-bold">
                  Náhled importu: {previewSummary.company.name}
                </h3>
                <p className="text-xs text-muted-foreground">
                  {previewSummary.company.ico ? `IČO ${previewSummary.company.ico}` : "IČO nevyplněno"}
                  {previewSummary.company.dic ? ` · DIČ ${previewSummary.company.dic}` : ""}
                  {previewSummary.dateRange.earliest
                    ? ` · Období ${formatDateCz(previewSummary.dateRange.earliest)} – ${formatDateCz(previewSummary.dateRange.latest ?? previewSummary.dateRange.earliest)}`
                    : ""}
                  {previewSummary.currencies.length > 0
                    ? ` · Měny: ${previewSummary.currencies.join(", ")}`
                    : ""}
                </p>
              </div>
              <Button type="button" variant="outline" size="sm" onClick={downloadBundleJson}>
                <Download className="size-3.5" />
                Stáhnout JSON zálohu
              </Button>
            </div>

            {/* Entity counts grid */}
            <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
              <StatTile label="Vydané doklady" value={previewSummary.counts.totalSalesDocs} sub={`${previewSummary.counts.issuedInvoices} faktur · ${previewSummary.counts.proformaInvoices} záloh · ${previewSummary.counts.quotes} nabídek`} />
              <StatTile label="Pravidelné faktury" value={previewSummary.counts.recurringInvoices} sub={previewSummary.counts.recurringDetectedFromHistory > 0 ? `z toho ${previewSummary.counts.recurringDetectedFromHistory} z historie` : "přesné šablony"} highlight />
              <StatTile label="Kontakty & Ceník" value={previewSummary.counts.contacts} sub={`${previewSummary.counts.catalogItems} položek ceníku`} />
              <StatTile label="Nákup & Banka" value={previewSummary.counts.purchases} sub={`${previewSummary.counts.bankTransactions} bank. pohybů · ${previewSummary.counts.payments} úhrad`} />
            </div>

            {/* Target company + checkboxes */}
            <div className="grid grid-cols-1 gap-4 rounded-md border border-border p-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="imp-target">Kam data importovat</Label>
                <Select
                  value={targetMode}
                  onValueChange={(v) => setTargetMode(v as "new_company" | "existing_company")}
                >
                  <SelectTrigger id="imp-target">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="existing_company">
                      Sloučit do existující firmy{matchedCompanyName ? " (shodné IČO — doporučeno)" : ""}
                    </SelectItem>
                    <SelectItem value="new_company">
                      Vytvořit novou firmu a přepnout na ni{!matchedCompanyName ? " (doporučeno)" : ""}
                    </SelectItem>
                  </SelectContent>
                </Select>
                {matchedCompanyName && targetMode === "existing_company" && (
                  <p className="text-xs text-muted-foreground">
                    Nalezena existující firma se stejným IČO: <strong>{matchedCompanyName}</strong>.
                    Import data idempotentně sloučí bez vytvoření duplicity.
                  </p>
                )}
              </div>
              {targetMode === "existing_company" ? (
                <div className="space-y-1.5">
                  <Label htmlFor="imp-existing-comp">Cílová firma v Manymi</Label>
                  <Select value={targetCompanyId} onValueChange={setTargetCompanyId}>
                    <SelectTrigger id="imp-existing-comp">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {(companies.length > 0
                        ? companies
                        : [{ id: activeCompanyId, name: activeCompanyName, ico: "" }]
                      ).map((c) => (
                        <SelectItem key={c.id} value={c.id}>
                          {c.name}
                          {c.ico ? ` (${c.ico})` : ""}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              ) : (
                <div className="space-y-1.5">
                  <Label htmlFor="imp-comp-name">Název nové firmy v Manymi</Label>
                  <Input
                    id="imp-comp-name"
                    value={companyNameOverride}
                    onChange={(e) => setCompanyNameOverride(e.target.value)}
                  />
                </div>
              )}
            </div>

            <div className="flex flex-wrap gap-3 text-xs">
              {[
                { key: "importContacts", label: `Kontakty (${previewSummary.counts.contacts})` },
                { key: "importCatalog", label: `Ceník (${previewSummary.counts.catalogItems})` },
                { key: "importInvoices", label: `Prodejní doklady (${previewSummary.counts.totalSalesDocs})` },
                { key: "importRecurring", label: `Pravidelné faktury (${selectedRecurringIds.length}/${previewSummary.counts.recurringInvoices})` },
                { key: "importPayments", label: `Úhrady (${previewSummary.counts.payments})` },
                { key: "importPurchases", label: `Přijaté faktury (${previewSummary.counts.purchases})` },
                { key: "importBankTransactions", label: `Bankovní pohyby (${previewSummary.counts.bankTransactions})` },
                { key: "importBankAccounts", label: `Bankovní účty (${previewSummary.counts.bankAccounts})` },
                { key: "importSequences", label: `Číselné řady (${previewSummary.counts.sequences})` },
              ].map((item) => (
                <label
                  key={item.key}
                  className="flex cursor-pointer items-center gap-1.5 rounded border border-border px-2.5 py-1.5"
                >
                  <Checkbox
                    checked={opts[item.key as keyof typeof opts]}
                    onCheckedChange={(c) =>
                      setOpts((p) => ({ ...p, [item.key]: c === true }))
                    }
                  />
                  <span>{item.label}</span>
                </label>
              ))}
            </div>

            {/* Recurring Invoices Review Table */}
            {previewSummary.recurringPreview.length > 0 && opts.importRecurring && (
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <h4 className="flex items-center gap-1.5 text-sm font-semibold">
                    <RefreshCw className="size-4" />
                    Pravidelné faktury k přenosu ({selectedRecurringIds.length} vybráno)
                  </h4>
                  <span className="text-xs text-muted-foreground">
                    Během importu se nikdy automaticky neodesílají e-maily
                  </span>
                </div>
                <div className="overflow-x-auto rounded-md border border-border">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead className="w-8" />
                        <TableHead>Název vzoru</TableHead>
                        <TableHead>Odběratel</TableHead>
                        <TableHead>Periodicita</TableHead>
                        <TableHead>Další vystavení</TableHead>
                        <TableHead className="text-right">Částka</TableHead>
                        <TableHead>Zdroj</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {previewSummary.recurringPreview.map((r) => (
                        <TableRow key={r.externalId}>
                          <TableCell>
                            <Checkbox
                              aria-label={`Přenést pravidelnou fakturu ${r.name}`}
                              checked={selectedRecurringIds.includes(r.externalId)}
                              onCheckedChange={() => toggleRecurring(r.externalId)}
                            />
                          </TableCell>
                          <TableCell className="font-medium">
                            <span className="block">{r.name}</span>
                            {r.description && r.description !== r.name && (
                              <span className="block text-xs text-muted-foreground">
                                {r.description}
                              </span>
                            )}
                          </TableCell>
                          <TableCell className="text-xs">{r.customerName}</TableCell>
                          <TableCell className="text-xs">
                            {formatRecurringIntervalCz(r.frequency, r.intervalCount)}
                          </TableCell>
                          <TableCell className="num text-xs">
                            {formatDateCz(r.nextRunDate)}
                          </TableCell>
                          <TableCell className="num text-right text-xs font-semibold">
                            {formatCzk(r.totalMinor, { currency: r.currency })}
                          </TableCell>
                          <TableCell>
                            {r.detectedFromHistory ? (
                              <Badge variant="secondary" className="gap-1 text-[10px]">
                                <Sparkles className="size-3" />
                                Z historie ({r.matchedCount}×)
                              </Badge>
                            ) : (
                              <Badge variant="outline" className="text-[10px]">
                                Z iDokladu
                              </Badge>
                            )}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              </div>
            )}

            {previewSummary.warnings.length > 0 && (
              <Alert>
                <AlertTriangle className="size-4" />
                <AlertTitle>Poznámky k analýze ({previewSummary.warnings.length})</AlertTitle>
                <AlertDescription>
                  <ul className="mt-1 list-disc space-y-0.5 pl-4 text-xs">
                    {previewSummary.warnings.slice(0, 8).map((w, i) => (
                      <li key={i}>{w}</li>
                    ))}
                  </ul>
                </AlertDescription>
              </Alert>
            )}

            <div className="flex flex-wrap items-center gap-3">
              <Button type="button" onClick={handleExecuteImport} disabled={importing}>
                {importing ? (
                  <>
                    <Loader2 className="size-4 animate-spin" />
                    Importuji historii a pravidelné faktury…
                  </>
                ) : (
                  <>
                    Spustit import do Manymi
                    <ArrowRight className="size-4" />
                  </>
                )}
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={importing}
                onClick={() => {
                  setPreviewSummary(null);
                  setPreviewBundle(null);
                }}
              >
                Zrušit náhled
              </Button>
            </div>
          </div>
        )}

        {/* STEP 3: Completion Summary */}
        {report && (
          <div className="space-y-4 rounded-md border border-emerald-700 bg-emerald-50/60 p-4 dark:bg-emerald-950/20">
            <div className="flex items-start gap-3">
              <CheckCircle2 className="mt-0.5 size-5 shrink-0 text-emerald-700" />
              <div className="space-y-1">
                <h3 className="text-base font-bold">
                  Import firmy „{report.companyName}“ dokončen
                </h3>
                <p className="text-xs text-muted-foreground">
                  {report.createdNewCompany
                    ? "Byla založena nová firma a automaticky nastavena jako aktivní."
                    : "Data byla idempotentně sloučena do vybrané firmy."}
                </p>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
              <div><strong>{report.imported.invoices}</strong> dokladů ({report.imported.invoiceItems} položek)</div>
              <div><strong>{report.imported.recurringInvoices}</strong> pravidelných faktur</div>
              <div><strong>{report.imported.contacts}</strong> kontaktů</div>
              <div><strong>{report.imported.catalogItems}</strong> položek ceníku</div>
              <div><strong>{report.imported.payments}</strong> úhrad</div>
              <div><strong>{report.imported.purchases}</strong> přijatých faktur</div>
              <div><strong>{report.imported.bankTransactions}</strong> bank. pohybů</div>
              <div><strong>{report.imported.bankAccounts}</strong> účtů · <strong>{report.imported.sequences}</strong> řad</div>
            </div>

            {report.nextInvoiceNumber && (
              <p className="text-sm">
                Příští vydaná faktura dostane číslo <strong>{report.nextInvoiceNumber}</strong>.
              </p>
            )}

            {report.warnings.length > 0 && (
              <Alert>
                <AlertTitle>Ke kontrole ({report.warnings.length})</AlertTitle>
                <AlertDescription>
                  <ul className="max-h-48 list-disc space-y-1 overflow-y-auto pl-4">
                    {report.warnings.map((w, i) => (
                      <li key={i}>{w}</li>
                    ))}
                  </ul>
                </AlertDescription>
              </Alert>
            )}

            {report.skipped.invoices > 0 && (
              <p className="text-xs text-muted-foreground">
                Přeskočeno {report.skipped.invoices} již dříve importovaných dokladů.
              </p>
            )}

            <div className="flex flex-wrap gap-2.5 pt-1">
              <Button
                type="button"
                onClick={() => {
                  router.push("/");
                  router.refresh();
                }}
              >
                Přejít na přehled firmy
                <ArrowRight className="size-4" />
              </Button>
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  router.push("/faktury?tab=recurring");
                  router.refresh();
                }}
              >
                Zkontrolovat pravidelné faktury
              </Button>
              <Button
                type="button"
                variant="ghost"
                onClick={() => {
                  setReport(null);
                  setPreviewSummary(null);
                  setPreviewBundle(null);
                  setSelectedFiles([]);
                }}
              >
                Další import
              </Button>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function StatTile({
  label,
  value,
  sub,
  highlight = false,
}: {
  label: string;
  value: number;
  sub: string;
  highlight?: boolean;
}) {
  return (
    <div
      className={`rounded-md border p-3 ${
        highlight ? "border-foreground bg-foreground/5" : "border-border"
      }`}
    >
      <div className="text-[11px] uppercase tracking-wider text-muted-foreground">{label}</div>
      <div className="num mt-0.5 text-2xl font-bold">{value}</div>
      <div className="mt-0.5 text-[11px] text-muted-foreground">{sub}</div>
    </div>
  );
}
