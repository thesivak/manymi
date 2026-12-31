"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { ChevronDown, Upload } from "lucide-react";
import { toast } from "sonner";
import { formatCzk, formatDateCz, parseCzechAmountToMinor } from "@/lib/domain/money";
import { todayIso } from "@/lib/domain/czech";
import { Badge } from "@/components/ui/badge";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { useConfirm } from "@/components/ui/confirm-dialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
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
import { EetField, EetToggle } from "@/components/Eet";
import { EetRecordsPanel } from "@/components/EetRecordsPanel";
import {
  defaultVoucherSubjectToEet,
  EET_CANCELLED_HINT,
  isEetInForce,
  paymentMethodLabel,
  type EetRecord,
} from "@/lib/domain/eet";
import type { LinkablePayment, suggestBankMatch } from "@/lib/domain/bank-matching";
import type { BankAccount, BankTransaction, CashVoucher, Payment, bankAuditEvents } from "@/db/schema";

interface RegisterWithBalance {
  id: string;
  name: string;
  currency: string;
  currentBalanceMinor: number;
}


/** Radix Select nepovoluje prázdnou hodnotu položky — sentinel pro „žádný účet“. */
const NO_ACCOUNT = "__none__";

interface UnpaidInv {
  currency: string;
  id: string;
  number: string;
  variableSymbol: string;
  remainingMinor: number;
  customerName: string;
}

export function FinanceClient({
  transactions,
  accounts, inboundUrl, suggestions, audit, linkable = {},
  unpaidInvoices,
  registers,
  vouchers,
  payments,
  canRecordInternalTransfer = false,
  eetRecords = [],
  initialTab = "bank",
}: {
  transactions: BankTransaction[];
  accounts: BankAccount[];
  inboundUrl: string;
  suggestions: Record<string, ReturnType<typeof suggestBankMatch>>;
  audit: (typeof bankAuditEvents.$inferSelect)[];
  /** Ručně zapsané úhrady (bez pohybu), na které lze nespárovaný příjem napojit. */
  linkable?: Record<string, LinkablePayment[]>;
  unpaidInvoices: UnpaidInv[];
  registers: RegisterWithBalance[];
  vouchers: CashVoucher[];
  payments: Payment[];
  canRecordInternalTransfer?: boolean;
  /** Úhrady, prodejky a pokladní doklady označené jako podléhající EET. */
  eetRecords?: EetRecord[];
  initialTab?: "bank" | "cash" | "payments" | "eet";
}) {
  const router = useRouter();
  const confirm = useConfirm();
  const [tab, setTab] = useState(initialTab);
  const [bankAccountId, setBankAccountId] = useState(accounts[0]?.id ?? "");
  const [busy, setBusy] = useState(false);
  const [voucherError, setVoucherError] = useState("");
  const [onlyUnmatched, setOnlyUnmatched] = useState(false);
  const [stornoTarget, setStornoTarget] = useState<CashVoucher | null>(null);
  const [stornoReason, setStornoReason] = useState("");
  const [showCsv, setShowCsv] = useState(false);
  const [csvText, setCsvText] = useState(
    "Datum;Částka;Měna;VS;Protiúčet;Název protiúčtu;Poznámka\n",
  );
  const [txForm, setTxForm] = useState({
    direction: "credit" as "credit" | "debit",
    amountCzk: "",
    currency: "CZK",
    counterpartyAccount: "",
    variableSymbol: "",
    counterpartyName: "",
    bookedAt: todayIso(),
    note: "",
  });
  const [voucherForm, setVoucherForm] = useState({
    cashRegisterId: registers[0]?.id ?? "",
    direction: "in" as "in" | "out",
    amountCzk: "",
    counterpartyName: "",
    description: "",
    issuedAt: todayIso(),
    isInternalTransfer: false,
  });
  /** Ruční volba „podléhá EET“ u nového pokladního dokladu; null = výchozí. */
  const [voucherEet, setVoucherEet] = useState<boolean | null>(null);
  const voucherSubjectToEet =
    voucherEet ??
    defaultVoucherSubjectToEet({
      direction: voucherForm.direction,
      isInternalTransfer: voucherForm.isInternalTransfer,
      date: voucherForm.issuedAt,
    });

  /** Bankovní akce (párování / zrušení párování): při chybě zobrazí hlášku z API. */
  async function runBankAction(payload: Record<string, unknown>, successMsg: string) {
    setBusy(true);
    try {
      const res = await fetch("/api/bank", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(json.error ?? "Akce se nezdařila.");
        return;
      }
      toast.success(successMsg);
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  async function addManualTx(e: React.FormEvent) {
    e.preventDefault();
    const amountMinor = parseCzechAmountToMinor(txForm.amountCzk);
    if (amountMinor <= 0) return;
    setBusy(true);
    try {
      const res = await fetch("/api/bank", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: "add_manual",
          direction: txForm.direction,
          amountMinor,
          bankAccountId,
          currency: txForm.currency,
          counterpartyAccount: txForm.counterpartyAccount,
          variableSymbol: txForm.variableSymbol,
          counterpartyName: txForm.counterpartyName,
          bookedAt: txForm.bookedAt,
          note: txForm.note,
        }),
      });
      if (!res.ok) {
        const json = await res.json().catch(() => ({}));
        toast.error(json.error ?? "Bankovní pohyb se nepodařilo přidat.");
      } else {
        setTxForm((p) => ({
          ...p,
          amountCzk: "",
          variableSymbol: "",
          counterpartyName: "",
          note: "",
        }));
        toast.success("Bankovní pohyb byl přidán.");
        router.refresh();
      }
    } finally {
      setBusy(false);
    }
  }

  async function importCsv(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await fetch("/api/bank", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "import_csv", csvText, bankAccountId }),
      });
      const json = await res.json();
      if (!res.ok) toast.error(json.error ?? "Import CSV selhal.");
      else {
        setShowCsv(false);
        toast.success(`Naimportováno ${json.imported}, přeskočeno duplicit ${json.duplicates}, spárováno ${json.matchedCount}.`);
        router.refresh();
      }
    } finally {
      setBusy(false);
    }
  }

  async function runAutoPair() {
    setBusy(true);
    try {
      const res = await fetch("/api/bank", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "auto_pair" }),
      });
      const json = await res.json();
      if (!res.ok) {
        toast.error(json.error ?? "Automatické párování selhalo.");
      } else {
        toast.success(`Automaticky spárováno ${json.matchedCount} pohybů podle VS a částky.`);
        router.refresh();
      }
    } finally {
      setBusy(false);
    }
  }

  async function createVoucher(e: React.FormEvent) {
    e.preventDefault();
    setVoucherError("");
    const amountMinor = parseCzechAmountToMinor(voucherForm.amountCzk);
    if (amountMinor <= 0) {
      setVoucherError("Zadejte kladnou částku pokladního dokladu.");
      return;
    }
    setBusy(true);
    try {
      const res = await fetch("/api/cash", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cashRegisterId: voucherForm.cashRegisterId,
          direction: voucherForm.direction,
          amountMinor,
          counterpartyName: voucherForm.isInternalTransfer ? "" : voucherForm.counterpartyName,
          description: voucherForm.description,
          issuedAt: voucherForm.issuedAt,
          isInternalTransfer: canRecordInternalTransfer && voucherForm.isInternalTransfer,
          subjectToEet: !voucherForm.isInternalTransfer && isEetInForce(voucherForm.issuedAt) && voucherSubjectToEet,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (res.ok) {
        setVoucherForm((p) => ({
          ...p,
          amountCzk: "",
          counterpartyName: "",
          description: "",
          isInternalTransfer: false,
        }));
        setVoucherEet(null);
        toast.success(`Pokladní doklad ${json.number} byl vystaven.`);
        router.refresh();
      } else {
        setVoucherError(json.error ?? "Nepodařilo se vystavit pokladní doklad.");
      }
    } catch {
      setVoucherError("Chyba spojení se serverem — pokladní doklad nebyl vystaven.");
    } finally {
      setBusy(false);
    }
  }

  function openStornoDialog(v: CashVoucher) {
    setStornoReason("Chybné zadání");
    setStornoTarget(v);
  }

  async function stornoVoucher(v: CashVoucher, reason: string) {
    setStornoTarget(null);
    const trimmed = reason.trim();
    if (!trimmed) {
      setVoucherError("Pro storno pokladního dokladu zadejte důvod.");
      return;
    }
    setVoucherError("");
    setBusy(true);
    try {
      const res = await fetch(
        `/api/cash?id=${encodeURIComponent(v.id)}&reason=${encodeURIComponent(trimmed)}`,
        { method: "DELETE" },
      );
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setVoucherError(json.error ?? "Storno pokladního dokladu selhalo.");
      } else {
        toast.success(`Pokladní doklad ${v.number} byl stornován.`);
        router.refresh();
      }
    } catch {
      setVoucherError("Chyba spojení se serverem při stornu dokladu.");
    } finally {
      setBusy(false);
    }
  }

  const unmatchedCount = transactions.filter((t) => t.matchStatus === "unmatched").length;
  const visibleTransactions = onlyUnmatched ? transactions.filter((t) => t.matchStatus === "unmatched") : transactions;
  /** Nezaplacené faktury ve měně pohybu; návrhy párování jsou první. */
  const invoicesForTx = (tx: BankTransaction) => {
    const ids = suggestions[tx.id]?.suggestions.map((s) => s.invoiceId) ?? [];
    const position = (id: string) => (ids.includes(id) ? ids.indexOf(id) : ids.length);
    return unpaidInvoices
      .filter((inv) => inv.currency.toUpperCase() === tx.currency.toUpperCase())
      .sort((a, b) => position(a.id) - position(b.id));
  };
  const latestMatches = new Map<string, { excessMinor?: number }>();
  const linkedToExisting = new Set<string>();
  const seenMatch = new Set<string>();
  for (const event of audit) {
    if (["matched_auto", "matched_manual"].includes(event.action) && !latestMatches.has(event.transactionId)) {
      latestMatches.set(event.transactionId, JSON.parse(event.detailJson));
    }
    if (["matched_auto", "matched_manual", "matched_purchase", "linked_payment"].includes(event.action) && !seenMatch.has(event.transactionId)) {
      seenMatch.add(event.transactionId);
      if (event.action === "linked_payment") linkedToExisting.add(event.transactionId);
    }
  }

  return (
    <div className="container pb-16">
      <div className="page-head">
        <div>
          <p className="eyebrow">Banka, pokladna a přehled úhrad</p>
          <h1 className="display h-page">Finance</h1>
        </div>
        <div className="actions">
          {tab === "bank" && (
            <>
              <Button type="button" variant="outline" onClick={() => setShowCsv((v) => !v)}>
                <Upload className="size-4" />
                Import CSV výpisu
              </Button>
              <Button type="button" disabled={busy} onClick={runAutoPair}>
                Automaticky spárovat ({unmatchedCount})
              </Button>
            </>
          )}
        </div>
      </div>

      <div className="mb-6">
        <Tabs value={tab} onValueChange={(v) => setTab(v as typeof tab)}>
          <TabsList>
            <TabsTrigger value="bank">
              Banka a párování{" "}
              <span className="text-xs text-muted-foreground num">{transactions.length}</span>
            </TabsTrigger>
            <TabsTrigger value="cash">
              Pokladna <span className="text-xs text-muted-foreground num">{vouchers.length}</span>
            </TabsTrigger>
            <TabsTrigger value="payments">
              Všechny úhrady{" "}
              <span className="text-xs text-muted-foreground num">{payments.length}</span>
            </TabsTrigger>
            <TabsTrigger value="eet">
              EET <span className="text-xs text-muted-foreground num">{eetRecords.length}</span>
            </TabsTrigger>
          </TabsList>
        </Tabs>
      </div>

      {tab === "bank" && (
        <div className="space-y-6">
          <div className="grid gap-4 border-t border-foreground pt-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="finance-bank-account">Účet pro import a ruční pohyby</Label>
              <Select value={bankAccountId || NO_ACCOUNT} onValueChange={(v) => setBankAccountId(v === NO_ACCOUNT ? "" : v)}>
                <SelectTrigger id="finance-bank-account">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NO_ACCOUNT}>Vyberte účet…</SelectItem>
                  {accounts.map((account) => <SelectItem key={account.id} value={account.id}>{account.label} · {account.accountNumber} · {account.currency}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div className="text-sm text-muted-foreground">
              <p>Účty spravujete v <a className="underline" href="/nastaveni">Nastavení</a>. Import páruje příjmy automaticky v měně dokladu.</p>
              <Collapsible className="mt-2">
                <CollapsibleTrigger className="group inline-flex cursor-pointer items-center gap-1 font-semibold">
                  Příjem oznámení z banky
                  <ChevronDown className="size-4 transition-transform group-data-[state=open]:rotate-180" aria-hidden="true" />
                </CollapsibleTrigger>
                <CollapsibleContent>
                  <p className="mt-2">Firemní endpoint pro Gmail bridge (vyžaduje API klíč z Nastavení → MCP &amp; API):</p>
                  <code className="block break-all text-xs mt-1">{inboundUrl}</code>
                  <p className="mt-2">Endpoint není e-mailová schránka. Gmail bridge musí být nejprve nastaven podle dokumentace. Účet příjemce musí patřit této firmě; každá měna se páruje samostatně.</p>
                </CollapsibleContent>
              </Collapsible>
            </div>
          </div>
          {showCsv && (
            <Card className="border-foreground">
              <CardHeader className="pb-3">
                <CardTitle className="text-base">Import bankovního CSV výpisu</CardTitle>
              </CardHeader>
              <CardContent>
                <form onSubmit={importCsv} className="space-y-3">
                  <p className="text-xs text-muted-foreground">
                    Vložte řádky z CSV (kladná částka = příjem, záporná = výdej):
                  </p>
                  <div className="space-y-1.5">
                    <Label htmlFor="finance-csv-file">Soubor CSV</Label>
                    <Input id="finance-csv-file" type="file" accept=".csv,text/csv" disabled={busy} onChange={async (e) => {
                      const file = e.target.files?.[0];
                      if (!file) return;
                      if (file.size > 1_000_000) { toast.error("CSV je příliš velké (max. 1 MB)."); return; }
                      try { setCsvText(await file.text()); } catch { toast.error("Soubor nelze načíst."); }
                    }} />
                  </div>
                  <Textarea
                    aria-label="Obsah CSV výpisu"
                    className="mono text-xs"
                    rows={5}
                    value={csvText}
                    onChange={(e) => setCsvText(e.target.value)}
                  />
                  <div className="flex items-center gap-3">
                    <Button type="submit" size="sm" disabled={busy}>
                      Importovat pohyby
                    </Button>
                    <Button type="button" variant="ghost" size="sm" onClick={() => setShowCsv(false)}>
                      Zavřít
                    </Button>
                  </div>
                </form>
              </CardContent>
            </Card>
          )}

          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-base">Zapsat bankovní pohyb</CardTitle>
            </CardHeader>
            <CardContent>
              <form
                onSubmit={addManualTx}
                className="grid grid-cols-1 items-center gap-2.5 sm:grid-cols-2 lg:grid-cols-4"
              >
                <Select
                  value={txForm.direction}
                  onValueChange={(v) =>
                    setTxForm((p) => ({ ...p, direction: v as "credit" | "debit" }))
                  }
                >
                  <SelectTrigger className="h-9" aria-label="Směr pohybu">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="credit">Příjem (+)</SelectItem>
                    <SelectItem value="debit">Výdej (−)</SelectItem>
                  </SelectContent>
                </Select>
                <Input
                  className="h-9 num text-right"
                  placeholder="Částka"
                  required
                  value={txForm.amountCzk}
                  onChange={(e) => setTxForm((p) => ({ ...p, amountCzk: e.target.value }))}
                />
                <Input aria-label="Měna pohybu" className="h-9" value={txForm.currency} maxLength={3}
                  onChange={(e) => setTxForm((p) => ({ ...p, currency: e.target.value.toUpperCase() }))} />
                <Input aria-label="Účet protistrany" className="h-9" placeholder="Účet protistrany / IBAN" value={txForm.counterpartyAccount}
                  onChange={(e) => setTxForm((p) => ({ ...p, counterpartyAccount: e.target.value }))} />
                <Input
                  className="h-9 num"
                  placeholder="VS"
                  value={txForm.variableSymbol}
                  onChange={(e) => setTxForm((p) => ({ ...p, variableSymbol: e.target.value }))}
                />
                <Input
                  className="h-9"
                  placeholder="Název protistrany"
                  value={txForm.counterpartyName}
                  onChange={(e) => setTxForm((p) => ({ ...p, counterpartyName: e.target.value }))}
                />
                <Input
                  type="date"
                  className="h-9 num"
                  value={txForm.bookedAt}
                  onChange={(e) => setTxForm((p) => ({ ...p, bookedAt: e.target.value }))}
                />
                <Button type="submit" variant="outline" size="sm" className="h-9" disabled={busy}>
                  Přidat
                </Button>
              </form>
            </CardContent>
          </Card>

          <label className="flex items-center gap-2 text-sm font-semibold">
            <Checkbox checked={onlyUnmatched} onCheckedChange={(c) => setOnlyUnmatched(c === true)} />
            Jen pohyby k ručnímu výběru ({unmatchedCount})
          </label>
          <Table responsive>
            <TableHeader>
              <TableRow>
                <TableHead>Datum</TableHead>
                <TableHead>Protistrana</TableHead>
                <TableHead>VS</TableHead>
                <TableHead className="text-right">Částka</TableHead>
                <TableHead>Párování</TableHead>
                <TableHead className="text-right">Akce</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {visibleTransactions.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={6} className="text-muted-foreground">
                    Zatím nejsou zapsány žádné bankovní pohyby.
                  </TableCell>
                </TableRow>
              ) : (
                visibleTransactions.map((tx) => (
                  <TableRow key={tx.id}>
                    <TableCell className="num whitespace-nowrap">{formatDateCz(tx.bookedAt)}</TableCell>
                    <TableCell className="party-cell">
                      <span className="party-name block font-semibold" title={tx.counterpartyName}>
                        {tx.counterpartyName || "Bankovní pohyb"}
                      </span>
                      {tx.note && <span className="party-description block text-xs text-muted-foreground" title={tx.note}>{tx.note}</span>}
                    </TableCell>
                    <TableCell className="num">{tx.variableSymbol || "—"}</TableCell>
                    <TableCell className="text-right font-bold num whitespace-nowrap">
                      {tx.direction === "credit" ? "+" : "−"}
                      {formatCzk(tx.amountMinor, { currency: tx.currency })}
                    </TableCell>
                    <TableCell>
                      <Badge variant={tx.matchStatus === "matched" ? "default" : tx.matchStatus === "ignored" ? "secondary" : "outline"}>
                        {tx.matchStatus === "matched" ? "Spárováno" : tx.matchStatus === "ignored" ? "Ignorováno" : "K ručnímu výběru"}
                      </Badge>
                      {tx.matchStatus === "unmatched" && tx.direction === "credit" && <p className="text-xs text-muted-foreground mt-1">{tx.possibleDuplicate ? "Možná duplicitní platba — ověřte před ručním spárováním." : (linkable[tx.id]?.length ?? 0) > 0 && !suggestions[tx.id]?.invoiceId ? "Doklad už má ručně zapsanou úhradu — napojte ji na tento pohyb." : tx.manualOnly ? "Pouze ruční párování." : suggestions[tx.id]?.reason}</p>}
                      {tx.matchStatus === "matched" && Boolean(latestMatches.get(tx.id)?.excessMinor) && <p className="text-xs mt-1">Přeplatek: {formatCzk(latestMatches.get(tx.id)!.excessMinor!, { currency: tx.currency })}</p>}
                      {tx.matchStatus === "matched" && <p className="text-xs text-muted-foreground mt-1">{tx.matchedInvoiceId ? <a href={`/faktury/${tx.matchedInvoiceId}`} className="underline">Doklad a úhrada</a> : "Nákup"}</p>}
                    </TableCell>
                    <TableCell className="text-right">
                      {tx.matchStatus === "matched" ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-8 text-xs"
                          disabled={busy}
                          onClick={async () => {
                            const linked = linkedToExisting.has(tx.id);
                            if (
                              !(await confirm(
                                linked
                                  ? {
                                      title: "Odpojit pohyb od úhrady?",
                                      description: "Úhrada u dokladu zůstane zachována, pohyb se vrátí k párování.",
                                      confirmLabel: "Odpojit",
                                    }
                                  : {
                                      title: "Zrušit spárování?",
                                      description:
                                        "Úhrada vzniklá z tohoto pohybu bude odebrána a doklad se vrátí do stavu k úhradě.",
                                      confirmLabel: "Zrušit spárování",
                                      destructive: true,
                                    },
                              ))
                            ) {
                              return;
                            }
                            await runBankAction(
                              { kind: "unpair", transactionId: tx.id },
                              linked ? "Pohyb byl odpojen od úhrady." : "Spárování bylo zrušeno.",
                            );
                          }}
                        >
                          {linkedToExisting.has(tx.id) ? "Odpojit" : "Zrušit spárování"}
                        </Button>
                      ) : tx.matchStatus === "ignored" ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-8 text-xs"
                          disabled={busy}
                          onClick={() => runBankAction({ kind: "unpair", transactionId: tx.id }, "Pohyb je znovu k párování.")}
                        >
                          Obnovit
                        </Button>
                      ) : tx.matchStatus === "unmatched" && !tx.paymentId ? (
                        <div className="flex flex-col items-end gap-1">
                          {tx.direction === "credit" && invoicesForTx(tx).length > 0 && (
                            <Select
                              value=""
                              disabled={busy}
                              onValueChange={async (invoiceId) => {
                                if (!invoiceId) return;
                                if (
                                  tx.possibleDuplicate &&
                                  !(await confirm({
                                    title: "Spárovat možnou duplicitní platbu?",
                                    description: "Ověřili jste, že jde o samostatnou platbu, nikoli duplicitu?",
                                    confirmLabel: "Spárovat",
                                  }))
                                ) {
                                  return;
                                }
                                await runBankAction(
                                  { kind: "pair_manual", transactionId: tx.id, invoiceId },
                                  "Pohyb byl spárován s fakturou.",
                                );
                              }}
                            >
                              <SelectTrigger aria-label="Ručně spárovat s fakturou" className="h-8 w-52 text-xs">
                                <SelectValue placeholder="Spárovat s fakturou…" />
                              </SelectTrigger>
                              <SelectContent align="end">
                                {invoicesForTx(tx).map((inv) => (
                                  <SelectItem key={inv.id} value={inv.id}>
                                    {suggestions[tx.id]?.suggestions.some((s) => s.invoiceId === inv.id) ? "Návrh: " : ""}{inv.number} · {inv.customerName} ({formatCzk(inv.remainingMinor, { currency: inv.currency })})
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          )}
                          {(linkable[tx.id]?.length ?? 0) > 0 && (
                            <Select
                              value=""
                              disabled={busy}
                              onValueChange={async (paymentId) => {
                                if (!paymentId) return;
                                await runBankAction(
                                  { kind: "link_payment", transactionId: tx.id, paymentId },
                                  "Pohyb byl napojen na existující úhradu.",
                                );
                              }}
                            >
                              <SelectTrigger aria-label="Napojit na existující úhradu" className="h-8 w-52 text-xs">
                                <SelectValue placeholder="Napojit na existující úhradu…" />
                              </SelectTrigger>
                              <SelectContent align="end">
                                {linkable[tx.id].map((p) => (
                                  <SelectItem key={p.id} value={p.id}>
                                    {p.label} · zapsáno {formatDateCz(p.paidAt)} ({formatCzk(p.amountMinor, { currency: p.currency })})
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          )}
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="h-8 text-xs"
                            disabled={busy}
                            onClick={async () => {
                              if (
                                !(await confirm({
                                  title: "Ignorovat tento pohyb?",
                                  description: "Pohyb se nebude párovat s doklady (např. vlastní převod nebo vklad). Lze to později vrátit tlačítkem Obnovit.",
                                  confirmLabel: "Ignorovat",
                                }))
                              ) {
                                return;
                              }
                              await runBankAction({ kind: "ignore", transactionId: tx.id }, "Pohyb je ignorován.");
                            }}
                          >
                            Ignorovat
                          </Button>
                        </div>
                      ) : (
                        <span className="text-xs text-muted-foreground">—</span>
                      )}
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
          <Collapsible className="border-t border-foreground pt-4">
            <CollapsibleTrigger className="group inline-flex cursor-pointer items-center gap-1 font-semibold">
              Historie bankovních akcí (posledních 100)
              <ChevronDown className="size-4 transition-transform group-data-[state=open]:rotate-180" aria-hidden="true" />
            </CollapsibleTrigger>
            <CollapsibleContent>
            <Table><TableHeader><TableRow><TableHead>Čas</TableHead><TableHead>Akce</TableHead><TableHead>Podrobnosti</TableHead></TableRow></TableHeader>
              <TableBody>{audit.map((event) => <TableRow key={event.id}>
                <TableCell className="num whitespace-nowrap">{new Date(event.createdAt).toLocaleString("cs-CZ")}</TableCell>
                <TableCell>{{ imported: "Import", matched_auto: "Automatické spárování", matched_manual: "Ruční spárování", matched_purchase: "Spárování nákupu", linked_payment: "Napojení na existující úhradu", unlinked_payment: "Odpojení od úhrady", ignored: "Ignorování pohybu", unpaired: "Zrušení párování", payment_reversed: "Odebrání úhrady", deleted: "Smazání pohybu" }[event.action] ?? event.action}</TableCell>
                <TableCell><Collapsible><CollapsibleTrigger className="group inline-flex cursor-pointer items-center gap-1 text-xs">Zobrazit záznam<ChevronDown className="size-3 transition-transform group-data-[state=open]:rotate-180" aria-hidden="true" /></CollapsibleTrigger><CollapsibleContent><p className="text-xs break-all">{event.actor} · {event.transactionId}</p><pre className="whitespace-pre-wrap break-all text-xs">{JSON.stringify(JSON.parse(event.detailJson), null, 2)}</pre></CollapsibleContent></Collapsible></TableCell>
              </TableRow>)}</TableBody>
            </Table>
            </CollapsibleContent>
          </Collapsible>
        </div>
      )}

      {tab === "cash" && (
        <div className="space-y-6">
          <div className="kpi-grid pt-2 pb-4">
            {registers.map((r) => (
              <div className="kpi" key={r.id}>
                <div className="kpi__label">{r.name}</div>
                <div className="kpi__value num">
                  {formatCzk(r.currentBalanceMinor, { currency: r.currency })}
                </div>
                <div className="kpi__meta">Aktuální stav pokladny</div>
              </div>
            ))}
          </div>

          <Card className="border-foreground">
            <CardHeader className="pb-3">
              <CardTitle className="text-base">Nový pokladní doklad (PPD / VPD)</CardTitle>
            </CardHeader>
            <CardContent>
              <form onSubmit={createVoucher} className="space-y-3">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <Select
                    value={voucherForm.direction}
                    onValueChange={(v) => {
                      setVoucherForm((p) => ({ ...p, direction: v as "in" | "out" }));
                      setVoucherEet(null);
                    }}
                  >
                    <SelectTrigger aria-label="Typ pokladního dokladu">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="in">Příjmový pokladní doklad (PPD)</SelectItem>
                      <SelectItem value="out">Výdajový pokladní doklad (VPD)</SelectItem>
                    </SelectContent>
                  </Select>
                  <Input
                    className="num text-right"
                    required
                    placeholder="Částka"
                    value={voucherForm.amountCzk}
                    onChange={(e) => setVoucherForm((p) => ({ ...p, amountCzk: e.target.value }))}
                  />
                  <Input
                    type="date"
                    className="num"
                    value={voucherForm.issuedAt}
                    onChange={(e) => setVoucherForm((p) => ({ ...p, issuedAt: e.target.value }))}
                  />
                </div>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <Input
                    placeholder="Protistrana (firma / osoba)"
                    disabled={voucherForm.isInternalTransfer}
                    value={voucherForm.isInternalTransfer ? "" : voucherForm.counterpartyName}
                    onChange={(e) =>
                      setVoucherForm((p) => ({ ...p, counterpartyName: e.target.value }))
                    }
                  />
                  <Input
                    placeholder="Účel platby"
                    required
                    value={voucherForm.description}
                    onChange={(e) => setVoucherForm((p) => ({ ...p, description: e.target.value }))}
                  />
                </div>
                {canRecordInternalTransfer && (
                  <label className="inline-flex items-center gap-2 text-xs text-muted-foreground cursor-pointer">
                    <Checkbox
                      checked={voucherForm.isInternalTransfer}
                      onCheckedChange={(c) => {
                        const checked = c === true;
                        setVoucherForm((p) => ({
                          ...p,
                          isInternalTransfer: checked,
                          counterpartyName: checked ? "" : p.counterpartyName,
                        }));
                      }}
                    />
                    Interní převod banka ↔ pokladna (nepodléhá limitu 270 000 Kč)
                  </label>
                )}
                {!voucherForm.isInternalTransfer && (
                  <EetField
                    id="voucher-eet"
                    checked={voucherSubjectToEet}
                    date={voucherForm.issuedAt}
                    onChange={setVoucherEet}
                    hint="Pokud jste stejnou hotovost už zapsali jako úhradu faktury nebo prodejku, tady EET vypněte, ať se tržba neeviduje dvakrát."
                  />
                )}
                {voucherError && (
                  <Alert role="alert" variant="destructive">
                    <AlertDescription>{voucherError}</AlertDescription>
                  </Alert>
                )}
                <Button type="submit" disabled={busy}>
                  Vystavit pokladní doklad
                </Button>
              </form>
            </CardContent>
          </Card>

          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Číslo</TableHead>
                <TableHead>Datum</TableHead>
                <TableHead>Směr</TableHead>
                <TableHead>Popis / Protistrana</TableHead>
                <TableHead>EET</TableHead>
                <TableHead className="text-right">Částka</TableHead>
                <TableHead className="text-right">Akce</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {vouchers.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={7} className="text-muted-foreground">
                    Zatím nejsou vystaveny žádné pokladní doklady.
                  </TableCell>
                </TableRow>
              ) : (
                vouchers.map((v) => (
                  <TableRow key={v.id} className={v.status === "cancelled" ? "opacity-60" : undefined}>
                    <TableCell className="num font-semibold">
                      {v.number}
                      {v.status === "cancelled" && (
                        <Badge variant="outline" className="ml-2 text-[10px]">
                          Stornováno
                        </Badge>
                      )}
                    </TableCell>
                    <TableCell className="num">{formatDateCz(v.issuedAt)}</TableCell>
                    <TableCell>
                      <Badge variant={v.direction === "in" ? "default" : "outline"}>
                        {v.direction === "in" ? "Příjem" : "Výdej"}
                      </Badge>
                    </TableCell>
                    <TableCell>
                      <span className="block font-semibold">{v.description}</span>
                      {v.counterpartyName && (
                        <span className="block text-xs text-muted-foreground">
                          {v.counterpartyName}
                        </span>
                      )}
                    </TableCell>
                    <TableCell>
                      {v.isInternalTransfer ? (
                        <span className="text-xs text-muted-foreground">—</span>
                      ) : (
                        <EetToggle kind="cash_voucher" id={v.id} value={v.subjectToEet} date={v.issuedAt} label={`doklad ${v.number}`} />
                      )}
                    </TableCell>
                    <TableCell className="text-right font-bold num">
                      {v.direction === "in" ? "+" : "−"}
                      {formatCzk(v.amountMinor, { currency: v.currency })}
                    </TableCell>
                    <TableCell className="text-right">
                      {v.status !== "cancelled" ? (
                        <Button
                          type="button"
                          variant="link"
                          disabled={busy}
                          className="h-auto p-0 text-xs font-normal text-destructive"
                          onClick={() => openStornoDialog(v)}
                        >
                          Stornovat
                        </Button>
                      ) : (
                        <span className="text-xs text-muted-foreground">—</span>
                      )}
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </div>
      )}

      {tab === "payments" && (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Datum</TableHead>
              <TableHead>Směr</TableHead>
              <TableHead>VS</TableHead>
              <TableHead>Způsob</TableHead>
              <TableHead>Poznámka</TableHead>
              <TableHead>EET</TableHead>
              <TableHead className="text-right">Částka</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {payments.length === 0 ? (
              <TableRow>
                <TableCell colSpan={7} className="text-muted-foreground">
                  Zatím nebyly zaznamenány žádné úhrady.
                </TableCell>
              </TableRow>
            ) : (
              payments.map((p) => (
                <TableRow key={p.id}>
                  <TableCell className="num whitespace-nowrap">{formatDateCz(p.paidAt)}</TableCell>
                  <TableCell>
                    <Badge variant={p.direction === "in" ? "default" : "outline"}>
                      {p.direction === "in" ? "Příjem (prodej)" : "Výdej (nákup)"}
                    </Badge>
                  </TableCell>
                  <TableCell className="num">{p.variableSymbol || "—"}</TableCell>
                  <TableCell>{paymentMethodLabel(p.method, p.channel)}</TableCell>
                  <TableCell className="text-muted-foreground">{p.note || "Úhrada"}</TableCell>
                  <TableCell>
                    {p.purchaseId || !p.originInvoiceId ? (
                      <span className="text-xs text-muted-foreground">—</span>
                    ) : (
                      <EetToggle kind="payment" id={p.id} value={p.subjectToEet} date={p.paidAt} label={`úhrada ${formatDateCz(p.paidAt)}`} />
                    )}
                  </TableCell>
                  <TableCell className="text-right font-bold num">
                    {p.direction === "in" ? "+" : "−"}
                    {formatCzk(p.amountMinor, { currency: p.currency })}
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      )}

      {tab === "eet" && <EetRecordsPanel records={eetRecords} />}

      <Dialog open={stornoTarget !== null} onOpenChange={(open) => !open && setStornoTarget(null)}>
        <DialogContent>
          <form
            className="grid gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              if (stornoTarget) void stornoVoucher(stornoTarget, stornoReason);
            }}
          >
            <DialogHeader>
              <DialogTitle>Stornovat pokladní doklad {stornoTarget?.number}?</DialogTitle>
              <DialogDescription>
                Důvod storna je povinný dle § 35 ZoÚ.
                {stornoTarget?.subjectToEet ? ` ${EET_CANCELLED_HINT}` : ""}
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-1.5">
              <Label htmlFor="voucher-storno-reason">Důvod storna</Label>
              <Input
                id="voucher-storno-reason"
                autoFocus
                value={stornoReason}
                onChange={(e) => setStornoReason(e.target.value)}
              />
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setStornoTarget(null)}>
                Zrušit
              </Button>
              <Button type="submit" variant="destructive" disabled={busy}>
                Stornovat
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
