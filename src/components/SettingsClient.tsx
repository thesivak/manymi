"use client";

import { downloadAccountingExport, type AccountingExportRequest } from "@/lib/pohoda-export-client";
import { usesVatClassification } from "@/lib/domain/vat-classification";
import { PohodaVatMapCard } from "@/components/PohodaVatMapCard";
import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { CheckCircle2, Copy, Download, KeyRound, Loader2, Search } from "lucide-react";
import {
  czechAccountToIban,
  DEFAULT_NUMBER_PATTERN,
  formatIban,
  formatInvoiceNumber,
  validateIco,
  type NumberPattern,
} from "@/lib/domain/czech";
import { formatDateCz } from "@/lib/domain/money";
import {
  COMPANY_VAT_STATUS_LABELS,
  normalizeCompanyVatStatus,
  type CompanyVatStatus,
} from "@/lib/domain/tax";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { CompanyLogoUploader } from "@/components/CompanyLogoUploader";
import { IdokladImportWizard } from "@/components/IdokladImportWizard";
import { EetSettingsInfo } from "@/components/EetSettingsInfo";
import { McpConnectGuide } from "@/components/McpConnectGuide";
import type { BankAccount, ClosedPeriod, Company, NumberSequence } from "@/db/schema";
import type { EmailProviderInfo } from "@/lib/mailer";
import { companyLogoUrl } from "@/lib/company-logo";

interface ApiKeySummary {
  id: string;
  name: string;
  keyPrefix: string;
  lastUsedAt: string | null;
  createdAt: string;
}

interface McpToolSummary {
  name: string;
  description: string;
}

interface InvitationRow {
  id: string;
  email: string;
  role: string;
  status: string;
  createdAt: string;
}

type SettingsTab = "company" | "bank" | "sequences" | "export" | "companies" | "eet" | "mcp";

interface SettingsClientProps {
  initialTab?: SettingsTab;
  company: Company;
  companies: Company[];
  bankAccounts: BankAccount[];
  sequences: NumberSequence[];
  closedPeriods?: ClosedPeriod[];
  apiKeys: ApiKeySummary[];
  invitations?: InvitationRow[];
  mcpTools: McpToolSummary[];
  emailProvider?: EmailProviderInfo;
  /** Jen vlastník smí měnit nastavení firmy, API klíče a pozvánky (API vrací 403). */
  isOwner: boolean;
}

const SEQUENCE_DOC_TYPE_LABELS: Record<string, string> = {
  invoice: "Vydaná faktura",
  proforma: "Zálohová faktura",
  tax_document: "Daňový doklad k platbě",
  credit_note: "Dobropis",
  debit_note: "Vrubopis",
  quote: "Cenová nabídka",
  sales_receipt: "Prodejka",
  received_invoice: "Přijatá faktura",
  receipt: "Účtenka (nákup)",
  cash_in: "Příjmový pokladní doklad",
  cash_out: "Výdajový pokladní doklad",
};

const NUMBER_PATTERN_LABELS: Record<NumberPattern, string> = {
  "yyyy-n": "Rok 2026 + pořadí",
  "yy-n": "Rok 26 + pořadí",
  "n-yyyy": "Pořadí + rok 2026",
  "n-yy": "Pořadí + rok 26",
  n: "Jen pořadí",
};

function NumberPatternSelect({
  id,
  value,
  onChange,
  disabled = false,
  className,
  ariaLabel,
}: {
  id?: string;
  value: string;
  onChange: (pattern: NumberPattern) => void;
  disabled?: boolean;
  className?: string;
  ariaLabel?: string;
}) {
  return (
    <Select value={value} onValueChange={(v) => onChange(v as NumberPattern)} disabled={disabled}>
      <SelectTrigger id={id} className={className} aria-label={ariaLabel}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {Object.entries(NUMBER_PATTERN_LABELS).map(([k, lbl]) => (
          <SelectItem key={k} value={k}>
            {lbl}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

const OWNER_ONLY_NOTE = "Tuto část může měnit jen vlastník firmy.";

const INVITATION_STATUS: Record<
  string,
  { label: string; variant: "default" | "outline" | "muted" | "destructive" }
> = {
  pending: { label: "Čeká na přijetí", variant: "outline" },
  accepted: { label: "Přijato", variant: "default" },
  expired: { label: "Vypršela", variant: "muted" },
  invalid: { label: "Neplatná", variant: "destructive" },
};

/** Kolik znaků zápisu v rejstříku se do patičky PDF vejde vždy (i s dlouhým e-mailem na vlastním řádku). */
const REGISTRY_NOTE_SAFE_LENGTH = 200;

function RegistryNoteLength({ note }: { note: string }) {
  const length = note.trim().length;
  if (length <= REGISTRY_NOTE_SAFE_LENGTH) return null;
  return (
    <p role="status" className="text-xs text-destructive">
      Zápis má {length} znaků. Do patičky PDF se spolehlivě vejde {REGISTRY_NOTE_SAFE_LENGTH}, delší text může být
      zkrácený („…“).
    </p>
  );
}

function OwnerOnlyNote() {
  return <p className="text-sm text-muted-foreground">{OWNER_ONLY_NOTE}</p>;
}

export function SettingsClient({
  initialTab = "company",
  company,
  companies,
  bankAccounts,
  sequences,
  closedPeriods = [],
  apiKeys,
  invitations = [],
  mcpTools,
  emailProvider,
  isOwner,
}: SettingsClientProps) {
  const router = useRouter();
  const confirm = useConfirm();
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const [saving, setSaving] = useState(false);
  const [newKeyName, setNewKeyName] = useState("");
  const [createdRawKey, setCreatedRawKey] = useState<string | null>(null);
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<"accountant" | "owner">("accountant");
  const [testMailTo, setTestMailTo] = useState(company.email || "");
  const [sendingTestMail, setSendingTestMail] = useState(false);
  const [importCsvText, setImportCsvText] = useState(
    "Název;IČO;DIČ;Ulice;Město;PSČ;Email\n",
  );

  // Company form
  const initialVatStatus = normalizeCompanyVatStatus(company.vatStatus, company.vatPayer);
  const [comp, setComp] = useState({
    name: company.name,
    ico: company.ico,
    dic: company.dic,
    vatStatus: initialVatStatus as CompanyVatStatus,
    vatPayer: initialVatStatus === "vat_payer",
    vatPeriod: company.vatPeriod,
    street: company.street,
    city: company.city,
    zip: company.zip,
    country: company.country,
    email: company.email,
    phone: company.phone,
    web: company.web,
    registryNote: company.registryNote,
    registryNoteEn: company.registryNoteEn ?? "",
    accountantEmail: company.accountantEmail || "",
    defaultDueDays: company.defaultDueDays,
    defaultVatRate: company.defaultVatRate,
    defaultRounding: company.defaultRounding,
    defaultNoteAfter: company.defaultNoteAfter,
    reminderEnabled: company.reminderEnabled,
    reminderDaysAfter: company.reminderDaysAfter || 7,
    annualPlanCzk: Math.round(company.annualPlanMinor / 100),
  });

  // Period close form
  const [closeDate, setCloseDate] = useState("");
  const [closeNote, setCloseNote] = useState("");
  const [exportDateBasis, setExportDateBasis] = useState<"duzp" | "issue">("duzp");
  const [exportIncludeAll, setExportIncludeAll] = useState(true);
  const [exportMarkLocked, setExportMarkLocked] = useState(false);

  async function downloadExport(format: AccountingExportRequest["format"], markExported: boolean) {
    setSaving(true);
    try {
      const done = await downloadAccountingExport(
        {
          format,
          dateField: exportDateBasis === "issue" ? "issueDate" : "duzp",
          scope: format === "pohoda" && exportIncludeAll ? "all" : "sales",
          markExported,
        },
        confirm,
      );
      if (done && markExported) {
        toast.success("Export stažen a exportované doklady byly označeny jako předané účetní.");
        router.refresh();
      }
    } catch (err) {
      toast.error(err instanceof Error && !(err instanceof TypeError) ? err.message : "Chyba spojení při vytváření exportu.");
    } finally {
      setSaving(false);
    }
  }

  // New number sequence
  const [newSeq, setNewSeq] = useState({
    docType: "invoice",
    name: "",
    prefix: "",
    year: new Date().getFullYear(),
    nextNumber: 1,
    padding: 4,
    pattern: DEFAULT_NUMBER_PATTERN,
    separator: "-",
    isDefault: false,
  });

  // New bank account
  const [newBank, setNewBank] = useState({
    label: "",
    accountNumber: "",
    iban: "",
    swift: "",
    currency: "CZK",
    isDefault: bankAccounts.length === 0,
  });

  // New company (OSVČ / s.r.o.)
  const [newComp, setNewComp] = useState({
    name: "",
    ico: "",
    dic: "",
    vatMode: "none" as "monthly" | "quarterly" | "identified" | "none",
    street: "",
    city: "",
    zip: "",
    registryNote: "",
    accountNumber: "",
    swift: "",
  });
  const [newCompAresStatus, setNewCompAresStatus] = useState<
    "idle" | "loading" | "found" | "error"
  >("idle");
  const [newCompAresMessage, setNewCompAresMessage] = useState("");
  const lastNewCompIcoRef = useRef("");

  async function autofillNewCompanyAres(rawIco: string, force = false) {
    const check = validateIco(rawIco);
    if (!check.valid) {
      setNewCompAresStatus("error");
      setNewCompAresMessage(check.error ?? "Neplatné IČO.");
      return;
    }
    if (!force && lastNewCompIcoRef.current === check.normalized) return;
    lastNewCompIcoRef.current = check.normalized;
    setNewCompAresStatus("loading");
    setNewCompAresMessage("Vyhledávám v ARES…");
    try {
      const res = await fetch(`/api/ares/${check.normalized}`);
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.data) {
        setNewCompAresStatus("error");
        setNewCompAresMessage(json.error ?? "Subjekt nebyl v ARES nalezen.");
        return;
      }
      const d = json.data;
      setNewComp((p) => ({
        ...p,
        ico: d.ico,
        name: d.name || p.name,
        dic: d.dic || "",
        vatMode: d.vatPayer ? "monthly" : "none",
        street: d.street || "",
        city: d.city || "",
        zip: d.zip || "",
        registryNote: d.registryNote || "",
      }));
      setNewCompAresStatus("found");
      setNewCompAresMessage(
        `Načteno z ARES: ${d.name}${d.vatPayer ? " (plátce DPH)" : " (neplátce DPH)"}`,
      );
    } catch {
      setNewCompAresStatus("error");
      setNewCompAresMessage("Nepodařilo se spojit s ARES.");
    }
  }

  useEffect(() => {
    const digits = newComp.ico.replace(/\D/g, "");
    if (digits.length < 8) {
      lastNewCompIcoRef.current = "";
      if (newCompAresStatus !== "idle") {
        setNewCompAresStatus("idle");
        setNewCompAresMessage("");
      }
      return;
    }
    if (digits.length === 8) {
      const check = validateIco(digits);
      if (!check.valid) {
        setNewCompAresStatus("error");
        setNewCompAresMessage(check.error ?? "Neplatné IČO.");
        return;
      }
      const timer = setTimeout(() => {
        void autofillNewCompanyAres(digits);
      }, 220);
      return () => clearTimeout(timer);
    }
  }, [newComp.ico]); // eslint-disable-line react-hooks/exhaustive-deps

  async function autofillCompanyAres() {
    const check = validateIco(comp.ico);
    if (!check.valid) {
      toast.error(check.error ?? "Neplatné IČO.");
      return;
    }
    const res = await fetch(`/api/ares/${check.normalized}`);
    const json = await res.json();
    if (!res.ok) {
      toast.error(json.error ?? "Subjekt nebyl v ARES nalezen.");
      return;
    }
    const d = json.data;
    setComp((p) => ({
      ...p,
      ico: d.ico,
      name: d.name || p.name,
      dic: d.dic || p.dic,
      vatStatus: d.vatPayer ? "vat_payer" : p.vatStatus === "identified_person" ? "identified_person" : "non_vat_payer",
      vatPayer: Boolean(d.vatPayer),
      street: d.street || p.street,
      city: d.city || p.city,
      zip: d.zip || p.zip,
      registryNote: d.registryNote || "",
    }));
    toast.success("Údaje firmy byly doplněny z ARES.");
  }

  async function saveCompany(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: comp.name,
          ico: comp.ico,
          dic: comp.dic,
          vatStatus: comp.vatStatus,
          vatPayer: comp.vatStatus === "vat_payer",
          vatPeriod: comp.vatStatus === "vat_payer" ? comp.vatPeriod : "none",
          street: comp.street,
          city: comp.city,
          zip: comp.zip,
          country: comp.country,
          email: comp.email,
          phone: comp.phone,
          web: comp.web,
          registryNote: comp.registryNote,
          registryNoteEn: comp.registryNoteEn,
          accountantEmail: comp.accountantEmail,
          defaultDueDays: Number(comp.defaultDueDays) || 14,
          defaultVatRate: Number(comp.defaultVatRate),
          defaultRounding: comp.defaultRounding,
          defaultNoteAfter: comp.defaultNoteAfter,
          reminderEnabled: comp.reminderEnabled,
          reminderDaysAfter: Math.max(1, Number(comp.reminderDaysAfter) || 7),
          annualPlanMinor: Math.max(0, Math.round(Number(comp.annualPlanCzk) || 0) * 100),
        }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        toast.error(d.error ?? "Nepodařilo se uložit nastavení.");
      } else {
        toast.success("Nastavení firmy bylo uloženo.");
        router.refresh();
      }
    } finally {
      setSaving(false);
    }
  }

  async function addBankAccount(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    try {
      const res = await fetch("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: "add_bank",
          label: newBank.label || `Bankovní účet ${newBank.currency}`,
          accountNumber: newBank.accountNumber || newBank.iban,
          iban: newBank.iban,
          swift: newBank.swift,
          currency: newBank.currency,
          isDefault: newBank.isDefault,
        }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        toast.error(d.error ?? "Nepodařilo se přidat účet.");
      } else {
        setNewBank({ label: "", accountNumber: "", iban: "", swift: "", currency: "CZK", isDefault: false });
        toast.success("Bankovní účet byl přidán.");
        router.refresh();
      }
    } catch {
      toast.error("Chyba spojení se serverem.");
    } finally {
      setSaving(false);
    }
  }

  async function bankAction(kind: "set_default_bank" | "delete_bank", id: string) {
    const res = await fetch("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind, id }),
    });
    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      toast.error(d.error ?? "Akce s bankovním účtem se nezdařila.");
      return;
    }
    toast.success(kind === "set_default_bank" ? "Výchozí účet změněn." : "Účet odstraněn.");
    router.refresh();
  }

  async function saveSequence(seq: NumberSequence, changes: SequenceChanges) {
    const res = await fetch("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        kind: "upsert_sequence",
        id: seq.id,
        docType: seq.docType,
        name: seq.name,
        year: seq.year,
        ...changes,
      }),
    });
    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      toast.error(d.error ?? "Číselnou řadu se nepodařilo uložit.");
      return;
    }
    toast.success("Číselná řada byla uložena.");
    router.refresh();
  }

  async function addSequence(e: React.FormEvent) {
    e.preventDefault();
    if (!newSeq.name.trim()) return;
    setSaving(true);
    try {
      const res = await fetch("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: "upsert_sequence",
          docType: newSeq.docType,
          name: newSeq.name.trim(),
          prefix: newSeq.prefix.trim(),
          year: Number(newSeq.year) || new Date().getFullYear(),
          nextNumber: Math.max(1, Number(newSeq.nextNumber) || 1),
          padding: newSeq.padding,
          pattern: newSeq.pattern,
          separator: newSeq.separator,
          isDefault: newSeq.isDefault,
        }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(d.error ?? "Číselnou řadu se nepodařilo přidat.");
        return;
      }
      setNewSeq((p) => ({ ...p, name: "", prefix: "" }));
      toast.success("Nová číselná řada byla přidána.");
      router.refresh();
    } finally {
      setSaving(false);
    }
  }

  async function closePeriodSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!closeDate) return;
    setSaving(true);
    try {
      const res = await fetch("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: "close_period",
          closedThroughDuzp: closeDate,
          note: closeNote.trim(),
        }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(d.error ?? "Uzávěrku se nepodařilo uložit.");
      } else {
        setCloseDate("");
        setCloseNote("");
        toast.success(`Období do DUZP ${formatDateCz(d.closedThroughDuzp)} bylo uzavřeno.`);
        router.refresh();
      }
    } finally {
      setSaving(false);
    }
  }

  async function reopenPeriod(id: string) {
    setSaving(true);
    try {
      const res = await fetch("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "reopen_period", id }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        toast.error(d.error ?? "Uzávěrku se nepodařilo zrušit.");
      } else {
        toast.success("Uzávěrka období byla zrušena.");
        router.refresh();
      }
    } finally {
      setSaving(false);
    }
  }

  async function createNewCompany(e: React.FormEvent) {
    e.preventDefault();
    if (!newComp.name.trim()) return;
    setSaving(true);
    try {
      const vatPayer = newComp.vatMode === "monthly" || newComp.vatMode === "quarterly";
      const vatStatus: CompanyVatStatus = vatPayer
        ? "vat_payer"
        : newComp.vatMode === "identified"
          ? "identified_person"
          : "non_vat_payer";
      const res = await fetch("/api/companies", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: newComp.name,
          ico: newComp.ico,
          dic: vatStatus !== "non_vat_payer" ? newComp.dic : "",
          vatStatus,
          vatPayer,
          vatPeriod: vatPayer ? newComp.vatMode : "none",
          street: newComp.street,
          city: newComp.city,
          zip: newComp.zip,
          registryNote: newComp.registryNote,
          accountNumber: newComp.accountNumber,
          swift: newComp.swift,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(json.error ?? "Nepodařilo se vytvořit firmu.");
      } else {
        setNewComp({
          name: "",
          ico: "",
          dic: "",
          vatMode: "none",
          street: "",
          city: "",
          zip: "",
          registryNote: "",
          accountNumber: "",
          swift: "",
        });
        setNewCompAresStatus("idle");
        setNewCompAresMessage("");
        lastNewCompIcoRef.current = "";
        toast.success("Nová firma byla vytvořena a nastavena jako aktivní.");
        router.refresh();
      }
    } finally {
      setSaving(false);
    }
  }

  const previewIban = czechAccountToIban(newBank.accountNumber);
  const previewNewCompIban = czechAccountToIban(newComp.accountNumber);

  return (
    <div className="container pb-16">
      <div className="page-head">
        <div>
          <p className="eyebrow">Konfigurace fakturace</p>
          <h1 className="display h-page">Nastavení</h1>
        </div>
      </div>

      <div className="mb-6">
        <Tabs value={tab} onValueChange={(v) => setTab(v as SettingsTab)}>
          <TabsList>
            {(
              [
                ["company", "Firma a fakturace", null],
                ["bank", "Bankovní účty", bankAccounts.length],
                ["sequences", "Číselné řady", sequences.length],
                ["export", "Export & import", null],
                ["companies", "Moje firmy", companies.length],
                ["eet", "EET", null],
                ["mcp", "MCP & API", apiKeys.length],
              ] as const
            ).map(([key, label, count]) => (
              <TabsTrigger key={key} value={key}>
                {label}
                {count !== null && (
                  <span className="text-xs text-muted-foreground num">{count}</span>
                )}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      </div>

      {tab === "company" && (
        <form onSubmit={saveCompany} className="max-w-2xl space-y-4 pt-2">
          {!isOwner && <OwnerOnlyNote />}
          <fieldset disabled={!isOwner} className="min-w-0 space-y-4">
            <CompanyLogoUploader
              logoUrl={companyLogoUrl(company)}
              companyName={company.name}
              disabled={!isOwner}
              onMessage={(message) => toast.success(message)}
            />

            <div className="space-y-1.5">
              <Label htmlFor="s-ico">IČO</Label>
              <div className="flex gap-2.5">
                <Input
                  id="s-ico"
                  className="num"
                  value={comp.ico}
                  onChange={(e) => setComp((p) => ({ ...p, ico: e.target.value }))}
                />
                <Button type="button" variant="outline" onClick={autofillCompanyAres}>
                  <Search className="size-4" />
                  Načíst z ARES
                </Button>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="s-name">Název firmy</Label>
                <Input
                  id="s-name"
                  required
                  value={comp.name}
                  onChange={(e) => setComp((p) => ({ ...p, name: e.target.value }))}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="s-dic">DIČ</Label>
                <Input
                  id="s-dic"
                  className="num"
                  value={comp.dic}
                  onChange={(e) => setComp((p) => ({ ...p, dic: e.target.value }))}
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <div className="space-y-1.5">
                <Label htmlFor="s-street">Ulice</Label>
                <Input
                  id="s-street"
                  value={comp.street}
                  onChange={(e) => setComp((p) => ({ ...p, street: e.target.value }))}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="s-city">Obec</Label>
                <Input
                  id="s-city"
                  value={comp.city}
                  onChange={(e) => setComp((p) => ({ ...p, city: e.target.value }))}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="s-zip">PSČ</Label>
                <Input
                  id="s-zip"
                  className="num"
                  value={comp.zip}
                  onChange={(e) => setComp((p) => ({ ...p, zip: e.target.value }))}
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <div className="space-y-1.5">
                <Label htmlFor="s-email">Kontaktní e-mail</Label>
                <Input
                  id="s-email"
                  type="email"
                  value={comp.email}
                  onChange={(e) => setComp((p) => ({ ...p, email: e.target.value }))}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="s-acc-email">E-mail účetního</Label>
                <Input
                  id="s-acc-email"
                  type="email"
                  placeholder="ucetni@kancelar.cz"
                  value={comp.accountantEmail}
                  onChange={(e) => setComp((p) => ({ ...p, accountantEmail: e.target.value }))}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="s-phone">Telefon</Label>
                <Input
                  id="s-phone"
                  className="num"
                  value={comp.phone}
                  onChange={(e) => setComp((p) => ({ ...p, phone: e.target.value }))}
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="s-reg">Zápis v obchodním rejstříku (patička PDF)</Label>
              <Input
                id="s-reg"
                value={comp.registryNote}
                onChange={(e) => setComp((p) => ({ ...p, registryNote: e.target.value }))}
                placeholder="Zapsána v OR u MS v Praze, oddíl C, vložka …"
              />
              <RegistryNoteLength note={comp.registryNote} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="s-reg-en">Zápis v rejstříku anglicky (volitelné)</Label>
              <Input
                id="s-reg-en"
                value={comp.registryNoteEn}
                onChange={(e) => setComp((p) => ({ ...p, registryNoteEn: e.target.value }))}
                placeholder="Registered in the Commercial Register kept by …"
              />
              <RegistryNoteLength note={comp.registryNoteEn} />
              <p className="text-xs text-muted-foreground">
                Pro patičku anglických dokladů. Bez vyplnění se přeloží běžná znění zápisu, jiný text zůstane česky.
              </p>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <div className="space-y-1.5">
                <Label htmlFor="s-due">Výchozí splatnost (dny)</Label>
                <Input
                  id="s-due"
                  type="number"
                  className="num"
                  value={comp.defaultDueDays}
                  onChange={(e) => setComp((p) => ({ ...p, defaultDueDays: Number(e.target.value) }))}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="s-vatrate">Výchozí sazba DPH</Label>
                <Select
                  disabled={!isOwner}
                  value={String(comp.defaultVatRate)}
                  onValueChange={(v) => setComp((p) => ({ ...p, defaultVatRate: Number(v) }))}
                >
                  <SelectTrigger id="s-vatrate" className="num">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="21">21 %</SelectItem>
                    <SelectItem value="12">12 %</SelectItem>
                    <SelectItem value="0">0 %</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="s-plan">Roční plán fakturace (Kč)</Label>
                <Input
                  id="s-plan"
                  type="number"
                  className="num"
                  value={comp.annualPlanCzk}
                  onChange={(e) => setComp((p) => ({ ...p, annualPlanCzk: Number(e.target.value) }))}
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-4 pt-1 pb-2 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="s-vatstatus">Daňový status firmy (ZDPH)</Label>
                <Select
                  disabled={!isOwner}
                  value={comp.vatStatus}
                  onValueChange={(v) => {
                    const next = v as CompanyVatStatus;
                    setComp((p) => ({
                      ...p,
                      vatStatus: next,
                      vatPayer: next === "vat_payer",
                    }));
                  }}
                >
                  <SelectTrigger id="s-vatstatus">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="vat_payer">{COMPANY_VAT_STATUS_LABELS.vat_payer}</SelectItem>
                    <SelectItem value="identified_person">
                      {COMPANY_VAT_STATUS_LABELS.identified_person}
                    </SelectItem>
                    <SelectItem value="non_vat_payer">
                      {COMPANY_VAT_STATUS_LABELS.non_vat_payer}
                    </SelectItem>
                  </SelectContent>
                </Select>
              </div>
              {comp.vatStatus === "vat_payer" && (
                <div className="space-y-1.5">
                  <Label htmlFor="s-vatperiod">Zdaňovací období DPH</Label>
                  <Select
                    disabled={!isOwner}
                    value={comp.vatPeriod === "quarterly" ? "quarterly" : "monthly"}
                    onValueChange={(v) => setComp((p) => ({ ...p, vatPeriod: v }))}
                  >
                    <SelectTrigger id="s-vatperiod">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="monthly">Měsíční plátce</SelectItem>
                      <SelectItem value="quarterly">Čtvrtletní plátce</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-6 pt-1 pb-2">
              <label className="inline-flex items-center gap-2 text-sm cursor-pointer">
                <Checkbox
                  disabled={!isOwner}
                  checked={comp.defaultRounding}
                  onCheckedChange={(c) => setComp((p) => ({ ...p, defaultRounding: c === true }))}
                />
                Výchozí zaokrouhlování CZK na celé koruny
              </label>
              <label className="inline-flex items-center gap-2 text-sm cursor-pointer">
                <Checkbox
                  disabled={!isOwner}
                  checked={comp.reminderEnabled}
                  onCheckedChange={(c) => setComp((p) => ({ ...p, reminderEnabled: c === true }))}
                />
                Automatické upomínky po splatnosti
              </label>
              {comp.reminderEnabled && (
                <label className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                  po
                  <Input
                    type="number"
                    min={1}
                    max={90}
                    className="h-8 w-16 num text-right"
                    value={comp.reminderDaysAfter}
                    onChange={(e) =>
                      setComp((p) => ({ ...p, reminderDaysAfter: Number(e.target.value) || 7 }))
                    }
                  />
                  dnech
                </label>
              )}
            </div>

            {isOwner && (
              <Button type="submit" disabled={saving}>
                {saving ? "Ukládám…" : "Uložit nastavení firmy"}
              </Button>
            )}
          </fieldset>

          {emailProvider && (
            <Card className="mt-8 border-foreground">
              <CardHeader className="pb-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <CardTitle className="text-base">Odesílání e-mailů (faktury a upomínky)</CardTitle>
                    <CardDescription className="mt-0.5">
                      Odesílatel:{" "}
                      <span className="mono font-medium text-foreground">
                        {comp.name || company.name} &lt;{emailProvider.fromEmail}&gt;
                      </span>{" "}
                      · Odpovědi zákazníků chodí na firemní e-mail ({comp.email || "není vyplněn"}).
                    </CardDescription>
                  </div>
                  <Badge variant={emailProvider.configured ? "default" : "outline"}>
                    {emailProvider.configured
                      ? `Aktivní: ${emailProvider.providerLabel}`
                      : "Neaktivní (pouze historie)"}
                  </Badge>
                </div>
              </CardHeader>
              <CardContent>
                <div className="flex flex-wrap items-end gap-2.5">
                  <div className="min-w-[240px] flex-1 space-y-1">
                    <Label htmlFor="test-mail-to" className="text-xs">
                      Odeslat testovací e-mail na adresu
                    </Label>
                    <Input
                      id="test-mail-to"
                      type="email"
                      placeholder="vas@email.cz"
                      value={testMailTo}
                      onChange={(e) => setTestMailTo(e.target.value)}
                    />
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={sendingTestMail || !testMailTo.trim()}
                    onClick={async () => {
                      setSendingTestMail(true);
                      try {
                        const res = await fetch("/api/emails", {
                          method: "POST",
                          headers: { "Content-Type": "application/json" },
                          body: JSON.stringify({ to: testMailTo.trim() }),
                        });
                        const json = await res.json();
                        const message =
                          json.detail ??
                          json.error ??
                          (res.ok ? "Testovací e-mail odeslán." : "Odeslání selhalo.");
                        if (res.ok) toast.success(message);
                        else toast.error(message);
                      } finally {
                        setSendingTestMail(false);
                      }
                    }}
                  >
                    {sendingTestMail ? "Odesílám…" : "Odeslat testovací e-mail"}
                  </Button>
                </div>
              </CardContent>
            </Card>
          )}
        </form>
      )}

      {tab === "bank" && (
        <div className="space-y-7 pt-2">
          {!isOwner && <OwnerOnlyNote />}
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Název</TableHead>
                <TableHead>Číslo účtu</TableHead>
                <TableHead>IBAN</TableHead>
                <TableHead>SWIFT</TableHead>
                <TableHead className="text-right">Akce</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {bankAccounts.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={5} className="text-muted-foreground">
                    Zatím nemáte zadaný žádný bankovní účet. Přidejte jej níže pro generování QR
                    plateb.
                  </TableCell>
                </TableRow>
              ) : (
                bankAccounts.map((acc) => (
                  <TableRow key={acc.id}>
                    <TableCell>
                      <span className="inline-flex items-center gap-2 font-semibold">
                        <span>{acc.label}</span>
                        <span className="rounded-[2px] border border-border px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wider text-muted-foreground num">
                          {acc.currency || "CZK"}
                        </span>
                      </span>
                      {acc.isDefault && (
                        <span className="block text-xs text-muted-foreground">Výchozí účet</span>
                      )}
                    </TableCell>
                    <TableCell className="num whitespace-nowrap">{acc.accountNumber}</TableCell>
                    <TableCell className="num whitespace-nowrap">
                      {acc.iban ? formatIban(acc.iban) : "—"}
                    </TableCell>
                    <TableCell className="mono">{acc.swift || "—"}</TableCell>
                    <TableCell className="text-right">
                      {!isOwner ? (
                        <span className="text-xs text-muted-foreground">—</span>
                      ) : (
                        <div className="inline-flex items-center gap-3 text-xs">
                          {!acc.isDefault && (
                            <Button
                              type="button"
                              variant="link"
                              className="h-auto p-0 text-xs font-normal text-muted-foreground no-underline hover:text-foreground hover:opacity-100"
                              onClick={() => bankAction("set_default_bank", acc.id)}
                            >
                              Nastavit výchozí
                            </Button>
                          )}
                          <Button
                            type="button"
                            variant="link"
                            className="h-auto p-0 text-xs font-normal text-destructive no-underline hover:underline hover:opacity-100"
                            onClick={() => bankAction("delete_bank", acc.id)}
                          >
                            Smazat
                          </Button>
                        </div>
                      )}
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>

          {isOwner && (
            <Card className="max-w-2xl border-foreground">
              <CardHeader className="pb-4">
                <CardTitle className="text-lg">Přidat bankovní účet</CardTitle>
              </CardHeader>
              <CardContent>
                <form onSubmit={addBankAccount} className="space-y-4">
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label htmlFor="b-label">Název</Label>
                      <Input
                        id="b-label"
                        required
                        placeholder="Fio podnikatelský"
                        value={newBank.label}
                        onChange={(e) => setNewBank((p) => ({ ...p, label: e.target.value }))}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="b-currency">Měna účtu</Label>
                      <Select
                        value={newBank.currency}
                        onValueChange={(v) => setNewBank((p) => ({ ...p, currency: v }))}
                      >
                        <SelectTrigger id="b-currency">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="CZK">CZK (Kč)</SelectItem>
                          <SelectItem value="EUR">EUR (€)</SelectItem>
                          <SelectItem value="USD">USD ($)</SelectItem>
                          <SelectItem value="GBP">GBP (£)</SelectItem>
                          <SelectItem value="PLN">PLN (zł)</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                  </div>
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                    <div className="space-y-1.5">
                      <Label htmlFor="b-num">Číslo účtu (nebo IBAN)</Label>
                      <Input
                        id="b-num"
                        className="num"
                        required={!newBank.iban.trim()}
                        placeholder="19-2000145399/0800"
                        value={newBank.accountNumber}
                        onChange={(e) => setNewBank((p) => ({ ...p, accountNumber: e.target.value }))}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="b-iban">IBAN (volitelné pro CZK)</Label>
                      <Input
                        id="b-iban"
                        className="mono"
                        placeholder="CZ65 0800 0000 1920 0014 5399"
                        value={newBank.iban}
                        onChange={(e) => setNewBank((p) => ({ ...p, iban: e.target.value }))}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="b-swift">SWIFT / BIC</Label>
                      <Input
                        id="b-swift"
                        className="mono"
                        placeholder="FIOBCZPPXXX"
                        value={newBank.swift}
                        onChange={(e) => setNewBank((p) => ({ ...p, swift: e.target.value }))}
                      />
                    </div>
                  </div>
                  {previewIban && (
                    <p className="text-xs text-muted-foreground mono">
                      Automatický IBAN: {formatIban(previewIban)}
                    </p>
                  )}
                  <Button type="submit" disabled={saving}>
                    Přidat účet
                  </Button>
                </form>
              </CardContent>
            </Card>
          )}
        </div>
      )}

      {tab === "sequences" && (
        <div className="space-y-6 pt-2">
          {!isOwner && <OwnerOnlyNote />}
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Název řady</TableHead>
                <TableHead>Typ dokladu</TableHead>
                <TableHead>Rok</TableHead>
                <TableHead>Prefix</TableHead>
                <TableHead>Formát</TableHead>
                <TableHead>Oddělovač</TableHead>
                <TableHead>Číslic</TableHead>
                <TableHead>Další pořadí</TableHead>
                <TableHead>Náhled dalšího čísla</TableHead>
                <TableHead className="text-right">Akce</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {sequences.map((seq) => (
                <SequenceRow
                  // Po uložení nebo importu řádek převezme aktuální hodnoty ze serveru.
                  key={[seq.id, seq.prefix, seq.pattern, seq.separator, seq.padding, seq.nextNumber].join("|")}
                  seq={seq}
                  onSave={saveSequence}
                  readOnly={!isOwner}
                />
              ))}
            </TableBody>
          </Table>

          {isOwner && (
            <Card className="max-w-2xl border-foreground">
              <CardHeader className="pb-3">
                <CardTitle className="text-base">Přidat číselnou řadu</CardTitle>
                <CardDescription>
                  Vytvořte oddělenou řadu pro faktury, zálohy, dobropisy, vrubopisy, přijaté doklady
                  nebo pokladnu.
                </CardDescription>
              </CardHeader>
              <CardContent>
                <form onSubmit={addSequence} className="space-y-3">
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="space-y-1">
                      <Label htmlFor="ns-doctype">Typ dokladu</Label>
                      <Select
                        value={newSeq.docType}
                        onValueChange={(v) => setNewSeq((p) => ({ ...p, docType: v }))}
                      >
                        <SelectTrigger id="ns-doctype">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {Object.entries(SEQUENCE_DOC_TYPE_LABELS).map(([k, lbl]) => (
                            <SelectItem key={k} value={k}>
                              {lbl}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="ns-name">Název řady</Label>
                      <Input
                        id="ns-name"
                        required
                        placeholder="např. Dobropisy 2026"
                        value={newSeq.name}
                        onChange={(e) => setNewSeq((p) => ({ ...p, name: e.target.value }))}
                      />
                    </div>
                  </div>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <div className="space-y-1">
                      <Label htmlFor="ns-prefix">Prefix</Label>
                      <Input
                        id="ns-prefix"
                        placeholder="DOB"
                        value={newSeq.prefix}
                        onChange={(e) => setNewSeq((p) => ({ ...p, prefix: e.target.value }))}
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="ns-year">Rok</Label>
                      <Input
                        id="ns-year"
                        type="number"
                        className="num"
                        value={newSeq.year}
                        onChange={(e) => setNewSeq((p) => ({ ...p, year: Number(e.target.value) }))}
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="ns-next">Počáteční číslo</Label>
                      <Input
                        id="ns-next"
                        type="number"
                        min={1}
                        className="num"
                        value={newSeq.nextNumber}
                        onChange={(e) =>
                          setNewSeq((p) => ({ ...p, nextNumber: Math.max(1, Number(e.target.value) || 1) }))
                        }
                      />
                    </div>
                  </div>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <div className="space-y-1">
                      <Label htmlFor="ns-pattern">Formát čísla</Label>
                      <NumberPatternSelect
                        id="ns-pattern"
                        value={newSeq.pattern}
                        onChange={(pattern) => setNewSeq((p) => ({ ...p, pattern }))}
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="ns-separator">Oddělovač</Label>
                      <Input
                        id="ns-separator"
                        maxLength={8}
                        disabled={newSeq.pattern === "n"}
                        value={newSeq.pattern === "n" ? "" : newSeq.separator}
                        onChange={(e) => setNewSeq((p) => ({ ...p, separator: e.target.value }))}
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="ns-padding">Počet číslic</Label>
                      <Input
                        id="ns-padding"
                        type="number"
                        min={1}
                        max={8}
                        className="num"
                        value={newSeq.padding}
                        onChange={(e) =>
                          setNewSeq((p) => ({ ...p, padding: clampPadding(e.target.value) }))
                        }
                      />
                    </div>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    Náhled prvního čísla:{" "}
                    <strong className="num text-foreground">
                      {formatInvoiceNumber(
                        newSeq.prefix.trim(),
                        newSeq.year,
                        newSeq.nextNumber,
                        newSeq.padding,
                        newSeq.separator,
                        newSeq.pattern,
                      )}
                    </strong>
                  </p>
                  <label className="inline-flex items-center gap-2 text-xs cursor-pointer">
                    <Checkbox
                      checked={newSeq.isDefault}
                      onCheckedChange={(c) => setNewSeq((p) => ({ ...p, isDefault: c === true }))}
                    />
                    Nastavit jako výchozí řadu pro tento typ dokladu a rok
                  </label>
                  <div>
                    <Button type="submit" disabled={saving}>
                      Přidat řadu
                    </Button>
                  </div>
                </form>
              </CardContent>
            </Card>
          )}
        </div>
      )}

      {tab === "export" && (
        <div className="space-y-8 pt-2">
          <IdokladImportWizard
            activeCompanyId={company.id}
            activeCompanyName={company.name}
            companies={companies.map((c) => ({ id: c.id, name: c.name, ico: c.ico }))}
            onSuccessToast={(msg) => toast.success(msg)}
          />

          <Separator className="h-[1.5px] bg-foreground" />

          <div className="grid grid-cols-1 gap-8 lg:grid-cols-2">
            <div className="space-y-4">
              <h2 className="h3">Účetní exporty</h2>
              <p className="text-sm text-muted-foreground leading-relaxed">
                Exportujte vystavené doklady pro vaši účetní nebo účetní software (Stormware Pohoda
                XML, CSV pro Excel nebo jednotlivé faktury v ISDOC 6.0.2 XML). Koncepty, nabídky a
                storna se do účetního exportu nezahrnují; daňové doklady k přijatým zálohám se do
                Pohody exportují jako interní doklady.
              </p>
              <div className="flex flex-wrap items-center gap-4 text-xs">
                <div className="inline-flex items-center gap-1.5">
                  <label htmlFor="export-date-basis">Období dle:</label>
                  <Select
                    value={exportDateBasis}
                    onValueChange={(v) => setExportDateBasis(v as "duzp" | "issue")}
                  >
                    <SelectTrigger id="export-date-basis" className="h-8 w-36 text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="duzp">DUZP (pro DPH)</SelectItem>
                      <SelectItem value="issue">Data vystavení</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <label className="inline-flex items-center gap-2 cursor-pointer">
                  <Checkbox
                    checked={exportIncludeAll}
                    onCheckedChange={(c) => setExportIncludeAll(c === true)}
                  />
                  Včetně přijatých faktur a pokladny (Pohoda)
                </label>
                {isOwner && (
                  <label className="inline-flex items-center gap-2 cursor-pointer">
                    <Checkbox
                      checked={exportMarkLocked}
                      onCheckedChange={(c) => setExportMarkLocked(c === true)}
                    />
                    Označit jako předané účetní (zamkne storno)
                  </label>
                )}
              </div>
              <div className="flex flex-wrap gap-3">
                {isOwner && exportMarkLocked ? (
                  <>
                    <Button
                      type="button"
                      disabled={saving}
                      onClick={() => void downloadExport("pohoda", true)}
                    >
                      <Download className="size-4" />
                      Stáhnout Pohoda XML a zamknout
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      disabled={saving}
                      onClick={() => void downloadExport("csv", true)}
                    >
                      <Download className="size-4" />
                      Stáhnout CSV a zamknout
                    </Button>
                  </>
                ) : (
                  <>
                    <Button type="button" disabled={saving} onClick={() => void downloadExport("pohoda", false)}>
                      <Download className="size-4" />
                      Stáhnout Pohoda XML
                    </Button>
                    <Button asChild variant="outline">
                      <a
                        href={`/api/exports?format=csv&dateField=${
                          exportDateBasis === "issue" ? "issueDate" : "duzp"
                        }`}
                      >
                        <Download className="size-4" />
                        Stáhnout CSV (Excel)
                      </a>
                    </Button>
                  </>
                )}
                {usesVatClassification(initialVatStatus) && (
                  <Button
                    type="button"
                    variant="outline"
                    disabled={saving}
                    onClick={() => void downloadExport("vat-lines", false)}
                  >
                    <Download className="size-4" />
                    Členění DPH po položkách (CSV)
                  </Button>
                )}
              </div>

              {usesVatClassification(initialVatStatus) && (
                <PohodaVatMapCard mapJson={company.pohodaVatMapJson} isOwner={isOwner} />
              )}

              <Card className="mt-4 border-foreground">
                <CardHeader className="pb-3">
                  <CardTitle className="text-base">Uzávěrka období (zámek dle DUZP)</CardTitle>
                  <CardDescription>
                    Po podání přiznání k DPH zamkněte období — aplikace zablokuje vystavování nebo
                    storno dokladů se starším DUZP.
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-3">
                  {closedPeriods.length > 0 && (
                    <ul className="space-y-1.5 text-xs">
                      {closedPeriods.map((cp) => (
                        <li
                          key={cp.id}
                          className="flex items-center justify-between gap-2 border-b border-border pb-1.5"
                        >
                          <span className="num">
                            Uzavřeno do <strong>{formatDateCz(cp.closedThroughDuzp)}</strong>
                            {cp.note ? ` · ${cp.note}` : ""}
                          </span>
                          {isOwner && (
                            <Button
                              type="button"
                              variant="link"
                              className="h-auto p-0 text-xs font-normal text-muted-foreground no-underline hover:text-destructive hover:opacity-100"
                              disabled={saving}
                              onClick={() => reopenPeriod(cp.id)}
                            >
                              Odemknout
                            </Button>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                  {isOwner && (
                    <form onSubmit={closePeriodSubmit} className="flex flex-wrap items-end gap-2.5">
                      <div className="space-y-1">
                        <Label htmlFor="cp-date" className="text-xs">
                          Uzavřít do DUZP
                        </Label>
                        <Input
                          id="cp-date"
                          type="date"
                          className="h-8 num"
                          required
                          value={closeDate}
                          onChange={(e) => setCloseDate(e.target.value)}
                        />
                      </div>
                      <div className="flex-1 min-w-36 space-y-1">
                        <Label htmlFor="cp-note" className="text-xs">
                          Poznámka (volitelné)
                        </Label>
                        <Input
                          id="cp-note"
                          className="h-8"
                          placeholder="např. Podané DPH Q1/2026"
                          value={closeNote}
                          onChange={(e) => setCloseNote(e.target.value)}
                        />
                      </div>
                      <Button type="submit" size="sm" variant="outline" disabled={saving}>
                        Uzavřít období
                      </Button>
                    </form>
                  )}
                </CardContent>
              </Card>
            </div>

            <Card className="border-foreground">
              <CardHeader className="pb-3">
                <CardTitle className="text-lg">Rychlý import kontaktů z CSV</CardTitle>
                <CardDescription>
                  Vložení jednoduché tabulky kontaktů (Název;IČO;DIČ;Ulice;Město;PSČ;Email):
                </CardDescription>
              </CardHeader>
              <CardContent>
                <form
                  onSubmit={async (e) => {
                    e.preventDefault();
                    setSaving(true);
                    try {
                      const res = await fetch("/api/exports", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ csvText: importCsvText }),
                      });
                      const json = await res.json();
                      if (!res.ok) toast.error(json.error ?? "Import se nezdařil.");
                      else {
                        toast.success(`Naimportováno ${json.imported} kontaktů.`);
                        router.refresh();
                      }
                    } finally {
                      setSaving(false);
                    }
                  }}
                  className="space-y-3"
                >
                  <Textarea
                    className="mono text-xs"
                    rows={5}
                    value={importCsvText}
                    onChange={(e) => setImportCsvText(e.target.value)}
                  />
                  <Button type="submit" variant="outline" disabled={saving}>
                    Importovat kontakty
                  </Button>
                </form>
              </CardContent>
            </Card>
          </div>
        </div>
      )}

      {tab === "companies" && (
        <div className="space-y-8 pt-2">
          <div>
            <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="h3 mb-1">Moje firmy a OSVČ</h2>
                <p className="text-sm text-muted-foreground">
                  Pod jedním přihlášením můžete spravovat více subjektů (např. vlastní OSVČ i s.r.o.).
                  Každý subjekt má oddělené faktury, číselné řady, bankovní účty i kontakty.
                </p>
              </div>
              <Button type="button" variant="outline" onClick={() => setTab("export")}>
                Importovat firmu z iDokladu
              </Button>
            </div>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Firma / OSVČ</TableHead>
                  <TableHead>IČO</TableHead>
                  <TableHead>Režim DPH</TableHead>
                  <TableHead className="text-right">Stav</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {companies.map((c) => (
                  <TableRow key={c.id}>
                    <TableCell>
                      <span className="block font-semibold">{c.name}</span>
                      {c.city && <span className="block text-xs text-muted-foreground">{c.city}</span>}
                    </TableCell>
                    <TableCell className="num">{c.ico || "—"}</TableCell>
                    <TableCell>
                      {normalizeCompanyVatStatus(c.vatStatus, c.vatPayer) === "identified_person"
                        ? "Identifikovaná osoba"
                        : !c.vatPayer
                          ? "Neplátce DPH"
                          : c.vatPeriod === "quarterly"
                            ? "Plátce DPH (čtvrtletní)"
                            : "Plátce DPH (měsíční)"}
                    </TableCell>
                    <TableCell className="text-right">
                      <div className="inline-flex items-center gap-3">
                        {c.id === company.id ? (
                          <Badge>Aktivní</Badge>
                        ) : (
                          <Button
                            type="button"
                            variant="link"
                            className="text-xs"
                            onClick={async () => {
                              await fetch("/api/companies/switch", {
                                method: "POST",
                                headers: { "Content-Type": "application/json" },
                                body: JSON.stringify({ companyId: c.id }),
                              });
                              router.refresh();
                            }}
                          >
                            Přepnout
                          </Button>
                        )}
                        {companies.length > 1 && (
                          <Button
                            type="button"
                            variant="link"
                            className="h-auto p-0 text-xs font-normal text-muted-foreground no-underline hover:text-destructive hover:opacity-100"
                            disabled={saving}
                            onClick={async () => {
                              const label = c.ico ? `${c.name} (IČO ${c.ico})` : c.name;
                              if (
                                !(await confirm({
                                  title: "Smazat firmu?",
                                  description: `Opravdu chcete trvale smazat firmu „${label}“ včetně všech jejích dokladů a kontaktů?`,
                                  confirmLabel: "Smazat",
                                  destructive: true,
                                }))
                              ) {
                                return;
                              }
                              setSaving(true);
                              try {
                                let res = await fetch(
                                  `/api/companies?id=${encodeURIComponent(c.id)}`,
                                  { method: "DELETE" },
                                );
                                let json = await res.json().catch(() => ({}));
                                if (res.status === 409) {
                                  if (
                                    await confirm({
                                      title: "Smazat firmu i s doklady?",
                                      description: (
                                        <>
                                          <span className="block">{json.error}</span>
                                          <span className="mt-2 block">
                                            Potvrzujete, že máte všechny účetní a daňové doklady
                                            zálohovány mimo Manymi (archivace 10 let dle § 35 ZDPH)
                                            a chcete firmu přesto smazat?
                                          </span>
                                        </>
                                      ),
                                      confirmLabel: "Přesto smazat",
                                      destructive: true,
                                    })
                                  ) {
                                    res = await fetch(
                                      `/api/companies?id=${encodeURIComponent(c.id)}&confirmArchive=1`,
                                      { method: "DELETE" },
                                    );
                                    json = await res.json().catch(() => ({}));
                                  } else {
                                    return;
                                  }
                                }
                                if (!res.ok) {
                                  toast.error(json.error ?? "Firmu se nepodařilo smazat.");
                                } else {
                                  toast.success(`Firma „${c.name}“ byla smazána.`);
                                  window.location.assign("/nastaveni?tab=companies");
                                }
                              } finally {
                                setSaving(false);
                              }
                            }}
                          >
                            Smazat
                          </Button>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>

          <Card className="max-w-2xl border-foreground">
            <CardHeader className="pb-4">
              <CardTitle className="text-lg">Přidat další firmu nebo OSVČ</CardTitle>
              <CardDescription>
                Zadejte 8místné IČO — název, sídlo, DIČ i režim DPH načteme automaticky z ARES.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <form onSubmit={createNewCompany} className="space-y-4">
                <div className="space-y-1.5">
                  <Label htmlFor="nc-ico">IČO (8 číslic)</Label>
                  <div className="flex gap-2.5">
                    <Input
                      id="nc-ico"
                      className="num"
                      inputMode="numeric"
                      maxLength={8}
                      placeholder="např. 27082440"
                      value={newComp.ico}
                      onChange={(e) =>
                        setNewComp((p) => ({
                          ...p,
                          ico: e.target.value.replace(/[^\d\s]/g, "").slice(0, 8),
                        }))
                      }
                    />
                    <Button
                      type="button"
                      variant="outline"
                      disabled={newCompAresStatus === "loading"}
                      onClick={() => void autofillNewCompanyAres(newComp.ico, true)}
                    >
                      {newCompAresStatus === "loading" ? (
                        <Loader2 className="size-4 animate-spin" />
                      ) : (
                        <Search className="size-4" />
                      )}
                      {newCompAresStatus === "loading" ? "Hledám…" : "Načíst z ARES"}
                    </Button>
                  </div>
                  {newCompAresMessage && (
                    <p
                      className={`flex items-center gap-1.5 text-xs ${
                        newCompAresStatus === "error"
                          ? "text-destructive"
                          : newCompAresStatus === "found"
                            ? "font-semibold text-foreground"
                            : "text-muted-foreground"
                      }`}
                    >
                      {newCompAresStatus === "found" && (
                        <CheckCircle2 className="size-3.5 text-emerald-700" />
                      )}
                      {newCompAresMessage}
                    </p>
                  )}
                </div>

                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="nc-name">Název firmy / jméno OSVČ</Label>
                    <Input
                      id="nc-name"
                      required
                      value={newComp.name}
                      onChange={(e) => setNewComp((p) => ({ ...p, name: e.target.value }))}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="nc-vat">Režim DPH</Label>
                    <Select
                      value={newComp.vatMode}
                      onValueChange={(v) =>
                        setNewComp((p) => ({
                          ...p,
                          vatMode: v as "monthly" | "quarterly" | "identified" | "none",
                        }))
                      }
                    >
                      <SelectTrigger id="nc-vat">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="none">Neplátce DPH</SelectItem>
                        <SelectItem value="identified">Identifikovaná osoba (§ 6g–6i ZDPH)</SelectItem>
                        <SelectItem value="monthly">Plátce DPH (měsíční)</SelectItem>
                        <SelectItem value="quarterly">Plátce DPH (čtvrtletní)</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                </div>

                {newComp.vatMode !== "none" && (
                  <div className="space-y-1.5">
                    <Label htmlFor="nc-dic">DIČ</Label>
                    <Input
                      id="nc-dic"
                      className="num"
                      placeholder="CZ12345678"
                      value={newComp.dic}
                      onChange={(e) => setNewComp((p) => ({ ...p, dic: e.target.value }))}
                    />
                  </div>
                )}

                <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                  <div className="space-y-1.5">
                    <Label htmlFor="nc-street">Ulice</Label>
                    <Input
                      id="nc-street"
                      value={newComp.street}
                      onChange={(e) => setNewComp((p) => ({ ...p, street: e.target.value }))}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="nc-city">Obec</Label>
                    <Input
                      id="nc-city"
                      value={newComp.city}
                      onChange={(e) => setNewComp((p) => ({ ...p, city: e.target.value }))}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="nc-zip">PSČ</Label>
                    <Input
                      id="nc-zip"
                      className="num"
                      value={newComp.zip}
                      onChange={(e) => setNewComp((p) => ({ ...p, zip: e.target.value }))}
                    />
                  </div>
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="nc-reg">Zápis v rejstříku (volitelné)</Label>
                  <Input
                    id="nc-reg"
                    placeholder="Zapsána v OR u MS v Praze, oddíl C, vložka …"
                    value={newComp.registryNote}
                    onChange={(e) => setNewComp((p) => ({ ...p, registryNote: e.target.value }))}
                  />
                </div>

                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="nc-acc">Bankovní účet</Label>
                    <Input
                      id="nc-acc"
                      className="num"
                      placeholder="19-2000145399/0800"
                      value={newComp.accountNumber}
                      onChange={(e) =>
                        setNewComp((p) => ({ ...p, accountNumber: e.target.value }))
                      }
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="nc-swift">SWIFT (volitelné)</Label>
                    <Input
                      id="nc-swift"
                      className="mono"
                      placeholder="FIOBCZPPXXX"
                      value={newComp.swift}
                      onChange={(e) => setNewComp((p) => ({ ...p, swift: e.target.value }))}
                    />
                  </div>
                </div>
                {previewNewCompIban && (
                  <p className="text-xs text-muted-foreground mono">
                    Automatický IBAN: {formatIban(previewNewCompIban)}
                  </p>
                )}

                <Button type="submit" disabled={saving}>
                  {saving ? "Vytvářím…" : "Přidat firmu a přepnout na ni"}
                </Button>
              </form>
            </CardContent>
          </Card>

          <Separator className="h-[1.5px] bg-foreground" />

          <div className="space-y-4">
            <h2 className="h3">Uživatelé a přístup pro účetní</h2>
            {!isOwner && <OwnerOnlyNote />}
            {isOwner && (
              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (!inviteEmail.trim()) return;
                  setSaving(true);
                  try {
                    const res = await fetch("/api/settings/invitations", {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({ email: inviteEmail.trim(), role: inviteRole }),
                    });
                    const json = await res.json();
                    if (!res.ok) toast.error(json.error ?? "Pozvánku se nepodařilo odeslat.");
                    else {
                      setInviteEmail("");
                      toast.success("Pozvánka byla vytvořena.");
                      router.refresh();
                    }
                  } finally {
                    setSaving(false);
                  }
                }}
                className="flex max-w-2xl flex-wrap gap-2.5"
              >
                <Input
                  type="email"
                  className="flex-1 min-w-56"
                  required
                  placeholder="ucetni@kancelar.cz"
                  value={inviteEmail}
                  onChange={(e) => setInviteEmail(e.target.value)}
                />
                <Select
                  value={inviteRole}
                  onValueChange={(v) => setInviteRole(v as "accountant" | "owner")}
                >
                  <SelectTrigger className="w-56" aria-label="Role">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="accountant">Účetní (čtení + export)</SelectItem>
                    <SelectItem value="owner">Vlastník (plný přístup)</SelectItem>
                  </SelectContent>
                </Select>
                <Button type="submit" variant="outline" disabled={saving}>
                  Pozvat
                </Button>
              </form>
            )}

            {invitations.length > 0 && (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>E-mail</TableHead>
                    <TableHead>Role</TableHead>
                    <TableHead>Stav</TableHead>
                    <TableHead className="text-right">Akce</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {invitations.map((inv) => (
                    <TableRow key={inv.id}>
                      <TableCell className="font-semibold">{inv.email}</TableCell>
                      <TableCell>{inv.role === "owner" ? "Vlastník" : "Účetní"}</TableCell>
                      <TableCell>
                        <Badge variant={INVITATION_STATUS[inv.status]?.variant ?? "outline"}>
                          {INVITATION_STATUS[inv.status]?.label ?? "Neplatná"}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-right">
                        {isOwner ? (
                          <Button
                            type="button"
                            variant="link"
                            className="h-auto p-0 text-xs font-normal text-muted-foreground no-underline hover:text-destructive hover:opacity-100"
                            onClick={async () => {
                              const res = await fetch(`/api/settings/invitations?id=${inv.id}`, {
                                method: "DELETE",
                              });
                              if (!res.ok) {
                                const d = await res.json().catch(() => ({}));
                                toast.error(d.error ?? "Pozvánku se nepodařilo zrušit.");
                                return;
                              }
                              router.refresh();
                            }}
                          >
                            {inv.status === "pending" ? "Zrušit" : "Odstranit"}
                          </Button>
                        ) : (
                          <span className="text-xs text-muted-foreground">—</span>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </div>
        </div>
      )}

      {tab === "eet" && <EetSettingsInfo />}

      {tab === "mcp" && (
        <div className="space-y-8 pt-2">
          <div className="grid grid-cols-1 gap-8 lg:grid-cols-2">
            <div className="space-y-4">
              <h2 className="h3">MCP server pro AI agenty</h2>
              <p className="text-sm text-muted-foreground leading-relaxed">
                AI asistenti mohou přes MCP číst přehled, vyhledávat v ARES, vystavovat faktury,
                evidovat přijaté faktury a zapisovat úhrady. Připojují se API klíčem firmy: vygenerujte ho zde a vložte do
                konfigurace klienta (Codex, Claude Code, Claude Desktop, Cursor, T3 Code…), viz
                vpravo.
              </p>

              {!isOwner && <OwnerOnlyNote />}
              {isOwner && (
                <Card className="border-foreground">
                  <CardContent className="pt-6">
                    <form
                      onSubmit={async (e) => {
                        e.preventDefault();
                        if (!newKeyName.trim()) return;
                        setSaving(true);
                        try {
                          const res = await fetch("/api/settings/api-keys", {
                            method: "POST",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ name: newKeyName.trim() }),
                          });
                          const json = await res.json();
                          if (!res.ok) {
                            toast.error(json.error ?? "Nepodařilo se vytvořit klíč.");
                          } else {
                            setCreatedRawKey(json.rawKey);
                            setNewKeyName("");
                            toast.success("MCP API klíč byl vygenerován.");
                            router.refresh();
                          }
                        } finally {
                          setSaving(false);
                        }
                      }}
                      className="space-y-3"
                    >
                      <div className="space-y-1.5">
                        <Label htmlFor="mcp-key-name">Nový API klíč</Label>
                        <Input
                          id="mcp-key-name"
                          required
                          placeholder="např. Claude Desktop nebo T3 Code"
                          value={newKeyName}
                          onChange={(e) => setNewKeyName(e.target.value)}
                        />
                      </div>
                      <Button type="submit" disabled={saving}>
                        <KeyRound className="size-4" />
                        {saving ? "Generuji…" : "Vygenerovat MCP klíč"}
                      </Button>
                    </form>
                  </CardContent>
                </Card>
              )}

              {createdRawKey && (
                <Alert>
                  <AlertTitle>Uložte si klíč — zobrazí se pouze jednou</AlertTitle>
                  <AlertDescription>
                    <p className="mono text-xs break-all my-2 text-foreground">{createdRawKey}</p>
                    <Button
                      type="button"
                      variant="link"
                      onClick={() => {
                        navigator.clipboard?.writeText(createdRawKey);
                        toast.success("Klíč zkopírován do schránky.");
                      }}
                    >
                      <Copy className="size-3.5" />
                      Kopírovat klíč
                    </Button>
                  </AlertDescription>
                </Alert>
              )}
            </div>

            <div className="space-y-5">
              <McpConnectGuide onToast={toast} />

              <div>
                <h3 className="mb-2.5 text-sm font-bold">
                  Dostupné MCP nástroje ({mcpTools.length})
                </h3>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Nástroj</TableHead>
                      <TableHead>Popis</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {mcpTools.map((t) => (
                      <TableRow key={t.name}>
                        <TableCell className="mono whitespace-nowrap font-semibold text-xs">
                          {t.name}
                        </TableCell>
                        <TableCell className="text-xs text-muted-foreground">
                          {t.description}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </div>
          </div>

          <div>
            <h3 className="mb-3 text-sm font-bold">Aktivní klíče ({apiKeys.length})</h3>
            {apiKeys.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                Zatím nemáte vygenerovaný žádný MCP API klíč.
              </p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Název</TableHead>
                    <TableHead>Prefix</TableHead>
                    <TableHead>Vytvořeno</TableHead>
                    <TableHead>Poslední použití</TableHead>
                    <TableHead className="text-right">Akce</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {apiKeys.map((k) => (
                    <TableRow key={k.id}>
                      <TableCell className="font-semibold">{k.name}</TableCell>
                      <TableCell className="mono text-xs">{k.keyPrefix}…</TableCell>
                      <TableCell className="num text-xs">{formatDateCz(k.createdAt)}</TableCell>
                      <TableCell className="num text-xs text-muted-foreground">
                        {k.lastUsedAt ? formatDateCz(k.lastUsedAt) : "Zatím nepoužit"}
                      </TableCell>
                      <TableCell className="text-right">
                        {isOwner ? (
                          <Button
                            type="button"
                            variant="link"
                            className="h-auto p-0 text-xs font-normal text-muted-foreground no-underline hover:text-destructive hover:opacity-100"
                            onClick={async () => {
                              const res = await fetch(`/api/settings/api-keys?id=${k.id}`, {
                                method: "DELETE",
                              });
                              if (!res.ok) {
                                const d = await res.json().catch(() => ({}));
                                toast.error(d.error ?? "Klíč se nepodařilo zneplatnit.");
                                return;
                              }
                              toast.success(`Klíč „${k.name}“ byl zneplatněn.`);
                              router.refresh();
                            }}
                          >
                            Zneplatnit
                          </Button>
                        ) : (
                          <span className="text-xs text-muted-foreground">—</span>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

type SequenceChanges = Pick<
  NumberSequence,
  "prefix" | "separator" | "padding" | "pattern" | "nextNumber"
>;

function clampPadding(value: string): number {
  return Math.min(8, Math.max(1, Math.trunc(Number(value)) || 1));
}

function SequenceRow({
  seq,
  onSave,
  readOnly = false,
}: {
  seq: NumberSequence;
  onSave: (seq: NumberSequence, changes: SequenceChanges) => Promise<void>;
  readOnly?: boolean;
}) {
  const [prefix, setPrefix] = useState(seq.prefix);
  const [separator, setSeparator] = useState(seq.separator);
  const [padding, setPadding] = useState(seq.padding);
  const [pattern, setPattern] = useState(seq.pattern);
  const [nextNumber, setNextNumber] = useState(seq.nextNumber);

  return (
    <TableRow>
      <TableCell className="font-semibold">{seq.name}</TableCell>
      <TableCell className="text-xs text-muted-foreground">
        {SEQUENCE_DOC_TYPE_LABELS[seq.docType] ?? seq.docType}
      </TableCell>
      <TableCell className="num">{seq.year}</TableCell>
      <TableCell>
        <Input
          className="h-8 w-24"
          disabled={readOnly}
          value={prefix}
          onChange={(e) => setPrefix(e.target.value)}
        />
      </TableCell>
      <TableCell>
        <NumberPatternSelect
          ariaLabel={`Formát čísla řady ${seq.name}`}
          className="h-8 w-44"
          disabled={readOnly}
          value={pattern}
          onChange={setPattern}
        />
      </TableCell>
      <TableCell>
        <Input
          aria-label={`Oddělovač řady ${seq.name}`}
          className="h-8 w-16"
          maxLength={8}
          disabled={readOnly || pattern === "n"}
          value={pattern === "n" ? "" : separator}
          onChange={(e) => setSeparator(e.target.value)}
        />
      </TableCell>
      <TableCell>
        <Input
          aria-label={`Počet číslic řady ${seq.name}`}
          type="number"
          min={1}
          max={8}
          className="h-8 w-16 num text-right"
          disabled={readOnly}
          value={padding}
          onChange={(e) => setPadding(clampPadding(e.target.value))}
        />
      </TableCell>
      <TableCell>
        <Input
          type="number"
          min={1}
          className="h-8 w-24 num text-right"
          disabled={readOnly}
          value={nextNumber}
          onChange={(e) => setNextNumber(Math.max(1, Number(e.target.value) || 1))}
        />
      </TableCell>
      <TableCell className="num font-bold">
        {formatInvoiceNumber(prefix, seq.year, nextNumber, padding, separator, pattern)}
      </TableCell>
      <TableCell className="text-right">
        {readOnly ? (
          <span className="text-xs text-muted-foreground">—</span>
        ) : (
          <Button
            type="button"
            variant="link"
            className="text-xs"
            onClick={() => onSave(seq, { prefix, separator, padding, pattern, nextNumber })}
          >
            Uložit
          </Button>
        )}
      </TableCell>
    </TableRow>
  );
}
