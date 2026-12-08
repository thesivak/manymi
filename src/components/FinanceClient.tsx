"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Upload } from "lucide-react";
import { formatCzk, formatDateCz, parseCzechAmountToMinor } from "@/lib/domain/money";
import { todayIso } from "@/lib/domain/czech";
import { Badge } from "@/components/ui/badge";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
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
import type { suggestBankMatch } from "@/lib/domain/bank-matching";
import type { BankAccount, BankTransaction, CashVoucher, Payment, bankAuditEvents } from "@/db/schema";

interface RegisterWithBalance {
  id: string;
  name: string;
  currency: string;
  currentBalanceMinor: number;
}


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
  accounts, inboundUrl, suggestions, audit,
  unpaidInvoices,
  registers,
  vouchers,
  payments,
  canRecordInternalTransfer = false,
}: {
  transactions: BankTransaction[];
  accounts: BankAccount[];
  inboundUrl: string;
  suggestions: Record<string, ReturnType<typeof suggestBankMatch>>;
  audit: (typeof bankAuditEvents.$inferSelect)[];
  unpaidInvoices: UnpaidInv[];
  registers: RegisterWithBalance[];
  vouchers: CashVoucher[];
  payments: Payment[];
  canRecordInternalTransfer?: boolean;
}) {
  const router = useRouter();
  const [tab, setTab] = useState<"bank" | "cash" | "payments">("bank");
  const [bankAccountId, setBankAccountId] = useState(accounts[0]?.id ?? "");
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState("");
  const [voucherError, setVoucherError] = useState("");
  const [onlyUnmatched, setOnlyUnmatched] = useState(false);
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

  function showToast(msg: string) {
    setToast(msg);
    setTimeout(() => setToast(""), 3500);
  }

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
        showToast(json.error ?? "Akce se nezdařila.");
        return;
      }
      showToast(successMsg);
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
        showToast(json.error ?? "Bankovní pohyb se nepodařilo přidat.");
      } else {
        setTxForm((p) => ({
          ...p,
          amountCzk: "",
          variableSymbol: "",
          counterpartyName: "",
          note: "",
        }));
        showToast("Bankovní pohyb byl přidán.");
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
      if (!res.ok) showToast(json.error ?? "Import CSV selhal.");
      else {
        setShowCsv(false);
        showToast(`Naimportováno ${json.imported}, přeskočeno duplicit ${json.duplicates}, spárováno ${json.matchedCount}.`);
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
        showToast(json.error ?? "Automatické párování selhalo.");
      } else {
        showToast(`Automaticky spárováno ${json.matchedCount} pohybů podle VS a částky.`);
        router.refresh();
      }
    } finally {
      setBusy(false);
    }
  }

  async function createVoucher(e: React.FormEvent) {
    e.preventDefault();
    setVoucherError("");
    setToast("");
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
        showToast(`Pokladní doklad ${json.number} byl vystaven.`);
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

  async function stornoVoucher(v: CashVoucher) {
    const reason = window.prompt(
      `Důvod storna pokladního dokladu ${v.number} (povinný dle § 35 ZoÚ):`,
      "Chybné zadání",
    );
    if (reason === null) return;
    const trimmed = reason.trim();
    if (!trimmed) {
      setVoucherError("Pro storno pokladního dokladu zadejte důvod.");
      return;
    }
    setVoucherError("");
    setToast("");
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
        showToast(`Pokladní doklad ${v.number} byl stornován.`);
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
  const latestMatches = new Map<string, { excessMinor?: number }>();
  for (const event of audit) {
    if (["matched_auto", "matched_manual"].includes(event.action) && !latestMatches.has(event.transactionId)) {
      latestMatches.set(event.transactionId, JSON.parse(event.detailJson));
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
          </TabsList>
        </Tabs>
      </div>

      {tab === "bank" && (
        <div className="space-y-6">
          <div className="grid gap-4 border-t border-foreground pt-4 sm:grid-cols-2">
            <label className="text-sm font-semibold">Účet pro import a ruční pohyby
              <Select value={bankAccountId} onChange={(e) => setBankAccountId(e.target.value)}>
                <option value="">Vyberte účet…</option>
                {accounts.map((account) => <option key={account.id} value={account.id}>{account.label} · {account.accountNumber} · {account.currency}</option>)}
              </Select>
            </label>
            <div className="text-sm text-muted-foreground">
              <p>Účty spravujete v <a className="underline" href="/nastaveni">Nastavení</a>. Import páruje příjmy automaticky v měně dokladu.</p>
              <details className="mt-2"><summary className="cursor-pointer font-semibold">Příjem oznámení z banky</summary>
                <p className="mt-2">Firemní endpoint pro Gmail bridge (vyžaduje API klíč z Nastavení → MCP &amp; API):</p>
                <code className="block break-all text-xs mt-1">{inboundUrl}</code>
                <p className="mt-2">Endpoint není e-mailová schránka. Gmail bridge musí být nejprve nastaven podle dokumentace. Účet příjemce musí patřit této firmě; každá měna se páruje samostatně.</p>
              </details>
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
                  <label className="block text-sm font-semibold">Soubor CSV
                    <Input type="file" accept=".csv,text/csv" disabled={busy} onChange={async (e) => {
                      const file = e.target.files?.[0];
                      if (!file) return;
                      if (file.size > 1_000_000) { showToast("CSV je příliš velké (max. 1 MB)."); return; }
                      try { setCsvText(await file.text()); } catch { showToast("Soubor nelze načíst."); }
                    }} />
                  </label>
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
                className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-[130px_140px_130px_minmax(0,1fr)_145px_auto] items-center"
              >
                <Select
                  className="h-9"
                  value={txForm.direction}
                  onChange={(e) =>
                    setTxForm((p) => ({ ...p, direction: e.target.value as "credit" | "debit" }))
                  }
                >
                  <option value="credit">Příjem (+)</option>
                  <option value="debit">Výdej (−)</option>
                </Select>
                <Input
                  className="h-9 num text-right"
                  placeholder="Částka"
                  required
                  value={txForm.amountCzk}
                  onChange={(e) => setTxForm((p) => ({ ...p, amountCzk: e.target.value }))}
                />
                <Input aria-label="Měna pohybu" value={txForm.currency} maxLength={3}
                  onChange={(e) => setTxForm((p) => ({ ...p, currency: e.target.value.toUpperCase() }))} />
                <Input aria-label="Účet protistrany" placeholder="Účet protistrany / IBAN" value={txForm.counterpartyAccount}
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
            <input type="checkbox" checked={onlyUnmatched} onChange={(e) => setOnlyUnmatched(e.target.checked)} />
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
                    <TableCell>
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
                      <Badge variant={tx.matchStatus === "matched" ? "default" : "outline"}>
                        {tx.matchStatus === "matched" ? "Spárováno" : "K ručnímu výběru"}
                      </Badge>
                      {tx.matchStatus === "unmatched" && tx.direction === "credit" && <p className="text-xs text-muted-foreground mt-1">{tx.possibleDuplicate ? "Možná duplicitní platba — ověřte před ručním spárováním." : tx.manualOnly ? "Pouze ruční párování." : suggestions[tx.id]?.reason}</p>}
                      {tx.matchStatus === "matched" && Boolean(latestMatches.get(tx.id)?.excessMinor) && <p className="text-xs mt-1">Přeplatek: {formatCzk(latestMatches.get(tx.id)!.excessMinor!, { currency: tx.currency })}</p>}
                      {tx.matchStatus === "matched" && <p className="text-xs text-muted-foreground mt-1">{tx.matchedInvoiceId ? <a href={`/faktury/${tx.matchedInvoiceId}`} className="underline">Doklad a úhrada</a> : "Nákup"}</p>}
                    </TableCell>
                    <TableCell className="text-right">
                      {tx.matchStatus === "unmatched" &&
                      tx.direction === "credit" &&
                      unpaidInvoices.length > 0 ? (
                        <Select
                          aria-label="Ručně spárovat s fakturou"
                          className="h-8 w-52 ml-auto text-xs"
                          value=""
                          disabled={busy}
                          onChange={async (e) => {
                            if (!e.target.value) return;
                            if (tx.possibleDuplicate && !window.confirm("Ověřili jste, že jde o samostatnou platbu, nikoli duplicitu?")) return;
                            await runBankAction(
                              {
                                kind: "pair_manual",
                                transactionId: tx.id,
                                invoiceId: e.target.value,
                              },
                              "Pohyb byl spárován s fakturou.",
                            );
                          }}
                        >
                          <option value="">Spárovat s fakturou…</option>
                          {[...unpaidInvoices].filter((inv) => inv.currency.toUpperCase() === tx.currency.toUpperCase()).sort((a, b) => {
                            const ids = suggestions[tx.id]?.suggestions.map((s) => s.invoiceId) ?? [];
                            const position = (id: string) => ids.includes(id) ? ids.indexOf(id) : ids.length;
                            return position(a.id) - position(b.id);
                          }).map((inv) => (
                            <option key={inv.id} value={inv.id}>
                              {suggestions[tx.id]?.suggestions.some((s) => s.invoiceId === inv.id) ? "Návrh: " : ""}{inv.number} · {inv.customerName} ({formatCzk(inv.remainingMinor, { currency: inv.currency })})
                            </option>
                          ))}
                        </Select>
                      ) : tx.matchStatus === "matched" ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-8 text-xs"
                          disabled={busy}
                          onClick={async () => {
                            if (
                              !window.confirm(
                                "Zrušit spárování? Úhrada vzniklá z tohoto pohybu bude odebrána a doklad se vrátí do stavu k úhradě.",
                              )
                            ) {
                              return;
                            }
                            await runBankAction(
                              { kind: "unpair", transactionId: tx.id },
                              "Spárování bylo zrušeno.",
                            );
                          }}
                        >
                          Zrušit spárování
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
          <details className="border-t border-foreground pt-4">
            <summary className="cursor-pointer font-semibold">Historie bankovních akcí (posledních 100)</summary>
            <Table><TableHeader><TableRow><TableHead>Čas</TableHead><TableHead>Akce</TableHead><TableHead>Podrobnosti</TableHead></TableRow></TableHeader>
              <TableBody>{audit.map((event) => <TableRow key={event.id}>
                <TableCell className="num whitespace-nowrap">{new Date(event.createdAt).toLocaleString("cs-CZ")}</TableCell>
                <TableCell>{{ imported: "Import", matched_auto: "Automatické spárování", matched_manual: "Ruční spárování", matched_purchase: "Spárování nákupu", unpaired: "Zrušení párování", payment_reversed: "Odebrání úhrady", deleted: "Smazání pohybu" }[event.action] ?? event.action}</TableCell>
                <TableCell><details><summary className="cursor-pointer text-xs">Zobrazit záznam</summary><p className="text-xs break-all">{event.actor} · {event.transactionId}</p><pre className="whitespace-pre-wrap break-all text-xs">{JSON.stringify(JSON.parse(event.detailJson), null, 2)}</pre></details></TableCell>
              </TableRow>)}</TableBody>
            </Table>
          </details>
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
                    onChange={(e) =>
                      setVoucherForm((p) => ({ ...p, direction: e.target.value as "in" | "out" }))
                    }
                  >
                    <option value="in">Příjmový pokladní doklad (PPD)</option>
                    <option value="out">Výdajový pokladní doklad (VPD)</option>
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
                    <input
                      type="checkbox"
                      checked={voucherForm.isInternalTransfer}
                      onChange={(e) => {
                        const checked = e.target.checked;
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
                <TableHead className="text-right">Částka</TableHead>
                <TableHead className="text-right">Akce</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {vouchers.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={6} className="text-muted-foreground">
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
                    <TableCell className="text-right font-bold num">
                      {v.direction === "in" ? "+" : "−"}
                      {formatCzk(v.amountMinor, { currency: v.currency })}
                    </TableCell>
                    <TableCell className="text-right">
                      {v.status !== "cancelled" ? (
                        <button
                          type="button"
                          disabled={busy}
                          className="text-xs text-destructive underline underline-offset-4 cursor-pointer"
                          onClick={() => void stornoVoucher(v)}
                        >
                          Stornovat
                        </button>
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
              <TableHead>Poznámka</TableHead>
              <TableHead className="text-right">Částka</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {payments.length === 0 ? (
              <TableRow>
                <TableCell colSpan={5} className="text-muted-foreground">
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
                  <TableCell className="text-muted-foreground">{p.note || "Úhrada"}</TableCell>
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

      {toast && (
        <div className="toast" role="status" aria-live="polite">
          {toast}
        </div>
      )}
    </div>
  );
}
