"use client";

import type { CompanyVatStatus, VatRegime } from "@/lib/domain/tax";
import { defaultPurchaseVatClassification, usesVatClassification } from "@/lib/domain/vat-classification";
import { VatClassificationDialog } from "@/components/VatClassificationDialog";
import { VatClassificationSelect } from "@/components/VatClassificationSelect";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Plus, Search } from "lucide-react";
import { toast } from "sonner";
import { addDaysIso, todayIso, validateIco } from "@/lib/domain/czech";
import { formatCzk, formatDateCz, parseCzechAmountToMinor } from "@/lib/domain/money";
import type { InboxExtractedData } from "@/lib/domain/bank-and-inbox";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { useConfirm } from "@/components/ui/confirm-dialog";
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

interface PurchaseRow {
  id: string;
  docType: string;
  status: string;
  number: string;
  externalNumber: string;
  supplierName: string;
  supplierIco: string;
  description: string;
  issueDate: string;
  dueDate: string;
  variableSymbol: string;
  currency: string;
  subtotalMinor: number;
  vatTotalMinor: number;
  totalMinor: number;
  paidMinor: number;
  vatRegime: VatRegime;
  items: Array<{ description: string; vatClassification: string | null }>;
}

interface InboxRow {
  id: string;
  filename: string;
  sizeBytes: number;
  status: string;
  createdAt: string;
  extracted: InboxExtractedData;
}

export function PurchasesClient({
  initialPurchases,
  initialInbox,
  vatStatus,
  canEdit,
}: {
  vatStatus: CompanyVatStatus;
  canEdit: boolean;
  initialPurchases: PurchaseRow[];
  initialInbox: InboxRow[];
}) {
  const router = useRouter();
  const confirm = useConfirm();
  const [tab, setTab] = useState<"received_invoice" | "receipt" | "inbox">("received_invoice");
  const [inbox, setInbox] = useState<InboxRow[]>(initialInbox);
  const [showForm, setShowForm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [classifying, setClassifying] = useState<PurchaseRow | null>(null);
  const showVatClassification = usesVatClassification(vatStatus);
  const today = todayIso();

  useEffect(() => {
    setInbox(initialInbox);
  }, [initialInbox]);

  const [form, setForm] = useState({
    supplierIco: "",
    supplierName: "",
    supplierDic: "",
    supplierStreet: "",
    supplierCity: "",
    supplierZip: "",
    externalNumber: "",
    variableSymbol: "",
    description: "",
    issueDate: today,
    duzp: today,
    dueDate: addDaysIso(today, 14),
    baseCzk: "",
    vatRate: 21,
    vatClassification: null as string | null,
    paid: false,
  });

  const received = initialPurchases.filter((p) => p.docType === "received_invoice");
  const receipts = initialPurchases.filter((p) => p.docType === "receipt");
  const activeList = tab === "receipt" ? receipts : received;

  async function lookupSupplierAres() {
    const check = validateIco(form.supplierIco);
    if (!check.valid) {
      toast.error(check.error ?? "Neplatné IČO.");
      return;
    }
    try {
      const res = await fetch(`/api/ares/${check.normalized}`);
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(json.error ?? "Dodavatel nebyl v ARES nalezen.");
        return;
      }
      setForm((p) => ({
        ...p,
        supplierIco: json.data.ico,
        supplierName: json.data.name,
        supplierDic: json.data.dic || "",
        supplierStreet: json.data.street || "",
        supplierCity: json.data.city || "",
        supplierZip: json.data.zip || "",
      }));
      toast.success(`Dodavatel ${json.data.name} načten z ARES.`);
    } catch {
      toast.error("Chyba spojení s ARES.");
    }
  }

  async function savePurchase(e: React.FormEvent) {
    e.preventDefault();
    const baseMinor = parseCzechAmountToMinor(form.baseCzk);
    if (!form.supplierName.trim() || baseMinor <= 0) {
      toast.error("Vyplňte dodavatele a kladnou částku bez DPH.");
      return;
    }
    setBusy(true);
    try {
      const res = await fetch("/api/purchases", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          docType: tab === "receipt" ? "receipt" : "received_invoice",
          supplier: {
            name: form.supplierName,
            ico: form.supplierIco,
            dic: form.supplierDic,
            street: form.supplierStreet,
            city: form.supplierCity,
            zip: form.supplierZip,
          },
          externalNumber: form.externalNumber,
          variableSymbol: form.variableSymbol,
          description: form.description || "Nákup služeb / zboží",
          issueDate: form.issueDate,
          duzp: form.duzp || form.issueDate,
          dueDate: form.dueDate,
          unitPriceMinor: baseMinor,
          vatRate: form.vatRate,
          vatClassification: showVatClassification ? form.vatClassification : null,
          paid: tab === "receipt" ? true : form.paid,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) toast.error(json.error ?? "Nepodařilo se uložit doklad.");
      else {
        setShowForm(false);
        const resetToday = todayIso();
        setForm({
          supplierName: "",
          supplierIco: "",
          supplierDic: "",
          supplierStreet: "",
          supplierCity: "",
          supplierZip: "",
          description: "",
          baseCzk: "",
          externalNumber: "",
          variableSymbol: "",
          issueDate: resetToday,
          duzp: resetToday,
          dueDate: addDaysIso(resetToday, 14),
          vatRate: 21,
          vatClassification: null,
          paid: false,
        });
        toast.success(`Doklad ${json.number} byl uložen.`);
        router.refresh();
      }
    } catch {
      toast.error("Chyba spojení se serverem.");
    } finally {
      setBusy(false);
    }
  }

  async function handleInboxUpload(file: File) {
    setBusy(true);
    try {
      const fd = new FormData();
      fd.append("file", file);
      const res = await fetch("/api/inbox", { method: "POST", body: fd });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) toast.error(json.error ?? "Nahrání selhalo.");
      else {
        if (json.id && json.extracted) {
          setInbox((prev) => [
            {
              id: json.id,
              filename: file.name,
              sizeBytes: file.size,
              status: "pending",
              createdAt: new Date().toISOString(),
              extracted: json.extracted,
            },
            ...prev.filter((item) => item.id !== json.id),
          ]);
        }
        toast.success(`Soubor ${file.name} byl nahrán a vytěžen.`);
        router.refresh();
      }
    } catch {
      toast.error("Chyba spojení při nahrávání souboru.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="container pb-16">
      <div className="page-head">
        <div>
          <p className="eyebrow">Náklady, přijaté doklady a vytěžování</p>
          <h1 className="display h-page">Nákup</h1>
        </div>
        <div className="actions">
          {tab !== "inbox" && (
            <Button type="button" onClick={() => setShowForm((v) => !v)}>
              <Plus className="size-4" />
              {tab === "receipt" ? "Nová účtenka" : "Přijatá faktura"}
            </Button>
          )}
        </div>
      </div>

      <div className="mb-6">
        <Tabs value={tab} onValueChange={(v) => setTab(v as typeof tab)}>
          <TabsList>
            <TabsTrigger value="received_invoice">
              Přijaté faktury{" "}
              <span className="text-xs text-muted-foreground num">{received.length}</span>
            </TabsTrigger>
            <TabsTrigger value="receipt">
              Účtenky <span className="text-xs text-muted-foreground num">{receipts.length}</span>
            </TabsTrigger>
            <TabsTrigger value="inbox">
              Inbox (vytěžování){" "}
              <span className="text-xs text-muted-foreground num">{inbox.length}</span>
            </TabsTrigger>
          </TabsList>
        </Tabs>
      </div>

      {showForm && tab !== "inbox" && (
        <Card className="mb-7 border-foreground">
          <CardHeader className="pb-4">
            <CardTitle className="text-lg">
              {tab === "receipt" ? "Nová účtenka" : "Nová přijatá faktura"}
            </CardTitle>
          </CardHeader>
          <CardContent>
            <form onSubmit={savePurchase} className="space-y-4">
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                <div className="space-y-1.5">
                  <Label htmlFor="p-ico">IČO dodavatele (ARES)</Label>
                  <div className="flex gap-2">
                    <Input
                      id="p-ico"
                      className="num"
                      value={form.supplierIco}
                      onChange={(e) => setForm((p) => ({ ...p, supplierIco: e.target.value }))}
                      placeholder="27082440"
                    />
                    <Button type="button" variant="outline" onClick={lookupSupplierAres}>
                      <Search className="size-4" />
                      ARES
                    </Button>
                  </div>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="p-name">Dodavatel</Label>
                  <Input
                    id="p-name"
                    required
                    value={form.supplierName}
                    onChange={(e) => setForm((p) => ({ ...p, supplierName: e.target.value }))}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="p-dic">DIČ dodavatele (pro KH)</Label>
                  <Input
                    id="p-dic"
                    className="num"
                    placeholder="CZ27082440"
                    value={form.supplierDic}
                    onChange={(e) => setForm((p) => ({ ...p, supplierDic: e.target.value }))}
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                <div className="space-y-1.5">
                  <Label htmlFor="p-desc">Popis nákladu</Label>
                  <Input
                    id="p-desc"
                    required
                    placeholder="Cloud hosting / kancelářské potřeby"
                    value={form.description}
                    onChange={(e) => setForm((p) => ({ ...p, description: e.target.value }))}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="p-ext">Číslo dokladu dodavatele</Label>
                  <Input
                    id="p-ext"
                    className="num"
                    value={form.externalNumber}
                    onChange={(e) => setForm((p) => ({ ...p, externalNumber: e.target.value }))}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="p-vs">Variabilní symbol</Label>
                  <Input
                    id="p-vs"
                    className="num"
                    value={form.variableSymbol}
                    onChange={(e) => setForm((p) => ({ ...p, variableSymbol: e.target.value }))}
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="p-base">Částka bez DPH (Kč)</Label>
                  <Input
                    id="p-base"
                    className="num text-right"
                    required
                    value={form.baseCzk}
                    onChange={(e) => setForm((p) => ({ ...p, baseCzk: e.target.value }))}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="p-vat">Sazba DPH</Label>
                  <Select
                    value={String(form.vatRate)}
                    onValueChange={(v) => setForm((p) => ({ ...p, vatRate: Number(v) }))}
                  >
                    <SelectTrigger id="p-vat" className="num">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="21">21 %</SelectItem>
                      <SelectItem value="12">12 %</SelectItem>
                      <SelectItem value="0">0 %</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>

              {showVatClassification && (
                <div className="space-y-1.5">
                  <Label htmlFor="p-vat-class">Členění DPH</Label>
                  <VatClassificationSelect
                    id="p-vat-class"
                    direction="purchase"
                    vatRegime="domestic"
                    value={form.vatClassification}
                    emptyLabel={`Podle režimu (${
                      defaultPurchaseVatClassification({
                        vatStatus,
                        vatRegime: "domestic",
                        vatRate: form.vatRate,
                        supplierDic: form.supplierDic,
                      }) ?? "neurčeno"
                    })`}
                    onChange={(code) => setForm((p) => ({ ...p, vatClassification: code }))}
                  />
                </div>
              )}

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                <div className="space-y-1.5">
                  <Label htmlFor="p-issue">Datum vystavení</Label>
                  <Input
                    id="p-issue"
                    type="date"
                    className="num"
                    value={form.issueDate}
                    onChange={(e) => {
                      const next = e.target.value;
                      setForm((p) => ({ ...p, issueDate: next, duzp: p.duzp === p.issueDate ? next : p.duzp }));
                    }}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="p-duzp">DUZP (pro odpočet DPH)</Label>
                  <Input
                    id="p-duzp"
                    type="date"
                    className="num"
                    value={form.duzp}
                    onChange={(e) => setForm((p) => ({ ...p, duzp: e.target.value }))}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="p-due">Splatnost</Label>
                  <Input
                    id="p-due"
                    type="date"
                    className="num"
                    value={form.dueDate}
                    onChange={(e) => setForm((p) => ({ ...p, dueDate: e.target.value }))}
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-4 pt-1">
                <Button type="submit" disabled={busy}>
                  Uložit doklad
                </Button>
                {tab === "received_invoice" && (
                  <label className="inline-flex items-center gap-2 text-sm cursor-pointer">
                    <Checkbox
                      checked={form.paid}
                      onCheckedChange={(c) => setForm((p) => ({ ...p, paid: c === true }))}
                    />
                    Již uhrazeno
                  </label>
                )}
                <Button type="button" variant="ghost" onClick={() => setShowForm(false)}>
                  Zrušit
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>
      )}

      {tab === "inbox" ? (
        <div className="space-y-6">
          <Card className="border-foreground">
            <CardHeader>
              <CardTitle className="text-lg">Nahrát doklad k vytěžení</CardTitle>
              <CardDescription>
                Nahrajte ISDOC XML, textovou fakturu nebo PDF. Manymi automaticky vytěží IČO (s
                doplněním přes ARES), variabilní symbol, částku a datum a jedním klikem jej převede
                na přijatou fakturu nebo účtenku.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <Input
                type="file"
                aria-label="Nahrát soubor do Inboxu"
                disabled={busy}
                className="max-w-md cursor-pointer"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) void handleInboxUpload(file);
                  e.target.value = "";
                }}
              />
            </CardContent>
          </Card>

          {inbox.length === 0 ? (
            <Card className="p-8">
              <p className="text-sm text-muted-foreground">
                Inbox je prázdný. Nahrajte první přijatý doklad výše.
              </p>
            </Card>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Soubor</TableHead>
                  <TableHead>Vytěžený dodavatel</TableHead>
                  <TableHead>VS</TableHead>
                  <TableHead className="text-right">Částka</TableHead>
                  <TableHead>Stav</TableHead>
                  <TableHead className="text-right">Akce</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {inbox.map((item) => (
                  <TableRow key={item.id}>
                    <TableCell>
                      <span className="block font-semibold">{item.filename}</span>
                      <span className="block text-xs text-muted-foreground num">
                        {formatDateCz(item.createdAt)}
                      </span>
                    </TableCell>
                    <TableCell>
                      {item.extracted.supplierName || "—"}
                      {item.extracted.supplierIco && (
                        <span className="block text-xs text-muted-foreground num">
                          IČO {item.extracted.supplierIco}
                        </span>
                      )}
                    </TableCell>
                    <TableCell className="num">{item.extracted.variableSymbol || "—"}</TableCell>
                    <TableCell className="text-right font-bold num">
                      {item.extracted.totalMinor > 0 ? formatCzk(item.extracted.totalMinor) : "—"}
                    </TableCell>
                    <TableCell>
                      <Badge variant={item.status === "processed" ? "default" : "outline"}>
                        {item.status === "processed" ? "Zpracováno" : "Čeká"}
                      </Badge>
                    </TableCell>
                    <TableCell className="text-right">
                      {item.status !== "processed" && (
                        <div className="inline-flex items-center gap-3 text-xs">
                          <Button
                            type="button"
                            variant="link"
                            className="h-auto p-0 text-xs"
                            disabled={busy}
                            onClick={async () => {
                              setBusy(true);
                              try {
                                const res = await fetch("/api/inbox", {
                                  method: "PATCH",
                                  headers: { "Content-Type": "application/json" },
                                  body: JSON.stringify({
                                    id: item.id,
                                    docType: "received_invoice",
                                  }),
                                });
                                const json = await res.json().catch(() => ({}));
                                if (!res.ok) {
                                  toast.error(json.error ?? "Převod na přijatou fakturu se nezdařil.");
                                  return;
                                }
                                toast.success(`Vytvořena přijatá faktura ${json.number}.`);
                                router.refresh();
                              } catch {
                                toast.error("Chyba spojení se serverem.");
                              } finally {
                                setBusy(false);
                              }
                            }}
                          >
                            Na přijatou fakturu
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            className="h-auto p-0 text-xs font-normal text-muted-foreground hover:bg-transparent hover:text-foreground"
                            disabled={busy}
                            onClick={async () => {
                              setBusy(true);
                              try {
                                const res = await fetch("/api/inbox", {
                                  method: "PATCH",
                                  headers: { "Content-Type": "application/json" },
                                  body: JSON.stringify({ id: item.id, docType: "receipt" }),
                                });
                                const json = await res.json().catch(() => ({}));
                                if (!res.ok) {
                                  toast.error(json.error ?? "Převod na účtenku se nezdařil.");
                                  return;
                                }
                                toast.success(`Vytvořena účtenka ${json.number ?? ""}.`.trim());
                                router.refresh();
                              } catch {
                                toast.error("Chyba spojení se serverem.");
                              } finally {
                                setBusy(false);
                              }
                            }}
                          >
                            Na účtenku
                          </Button>
                        </div>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </div>
      ) : activeList.length === 0 ? (
        <Card className="p-9">
          <p className="text-sm text-muted-foreground">
            Zatím zde nejsou žádné nákupní doklady.
          </p>
        </Card>
      ) : (
        <Table responsive>
          <TableHeader>
            <TableRow>
              <TableHead>Číslo / VS</TableHead>
              <TableHead>Dodavatel</TableHead>
              <TableHead>Vystaveno</TableHead>
              <TableHead>Splatnost</TableHead>
              <TableHead className="text-right">Bez DPH</TableHead>
              <TableHead className="text-right">Celkem s DPH</TableHead>
              <TableHead>Stav</TableHead>
              <TableHead className="text-right">Akce</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {activeList.map((p) => {
              const isCancelled = p.status === "cancelled";
              const isPaid = !isCancelled && p.paidMinor >= p.totalMinor && p.totalMinor > 0;
              const isOverdue = !isCancelled && !isPaid && p.dueDate < today;
              return (
                <TableRow key={p.id} className={isCancelled ? "opacity-60" : undefined}>
                  <TableCell className="num whitespace-nowrap">
                    <span className="block font-semibold">{p.number}</span>
                    {p.variableSymbol && (
                      <span className="block text-xs text-muted-foreground">
                        VS {p.variableSymbol}
                      </span>
                    )}
                  </TableCell>
                  <TableCell className="party-cell">
                    <span className="party-name block font-semibold" title={p.supplierName}>{p.supplierName}</span>
                    <span className="party-description block text-xs text-muted-foreground" title={p.description}>{p.description}</span>
                    {showVatClassification && p.vatRegime !== "non_vat" && p.items.length > 0 && (
                      <span className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground num">
                        Členění DPH {[...new Set(p.items.map((it) => it.vatClassification ?? "neurčeno"))].join(", ")}
                        {canEdit && !isCancelled && (
                          <Button
                            type="button"
                            variant="link"
                            className="h-auto p-0 text-xs"
                            aria-label={`Upravit členění DPH dokladu ${p.number}`}
                            onClick={() => setClassifying(p)}
                          >
                            Upravit
                          </Button>
                        )}
                      </span>
                    )}
                  </TableCell>
                  <TableCell className="num whitespace-nowrap">{formatDateCz(p.issueDate)}</TableCell>
                  <TableCell className="num whitespace-nowrap">{formatDateCz(p.dueDate)}</TableCell>
                  <TableCell className="text-right num whitespace-nowrap">
                    {formatCzk(p.subtotalMinor, { currency: p.currency })}
                  </TableCell>
                  <TableCell className="text-right font-bold num whitespace-nowrap">
                    {formatCzk(p.totalMinor, { currency: p.currency })}
                  </TableCell>
                  <TableCell>
                    <Badge
                      variant={
                        isCancelled
                          ? "secondary"
                          : isPaid
                            ? "default"
                            : isOverdue
                              ? "destructive"
                              : "outline"
                      }
                    >
                      {isCancelled
                        ? "Stornováno"
                        : isPaid
                          ? "Uhrazeno"
                          : isOverdue
                            ? "Po splatnosti"
                            : "Neuhrazeno"}
                    </Badge>
                  </TableCell>
                  <TableCell className="text-right">
                    {isCancelled ? (
                      <span className="text-xs text-muted-foreground">—</span>
                    ) : (
                      <div className="inline-flex items-center gap-3 text-xs">
                        {!isPaid && (
                          <Button
                            type="button"
                            variant="link"
                            className="h-auto p-0 text-xs"
                            onClick={async () => {
                              try {
                                const res = await fetch("/api/purchases", {
                                  method: "PATCH",
                                  headers: { "Content-Type": "application/json" },
                                  body: JSON.stringify({ id: p.id, action: "mark_paid" }),
                                });
                                if (!res.ok) {
                                  const json = await res.json().catch(() => ({}));
                                  toast.error(json.error ?? "Doklad se nepodařilo označit jako uhrazený.");
                                  router.refresh();
                                  return;
                                }
                                toast.success(`Doklad ${p.number} označen jako uhrazený.`);
                                router.refresh();
                              } catch {
                                toast.error("Chyba spojení se serverem.");
                              }
                            }}
                          >
                            Uhradit
                          </Button>
                        )}
                        <Button
                          type="button"
                          variant="ghost"
                          className="h-auto p-0 text-xs font-normal text-muted-foreground hover:bg-transparent hover:text-destructive"
                          onClick={async () => {
                            if (
                              !(await confirm({
                                title: `Stornovat doklad ${p.number}?`,
                                confirmLabel: "Stornovat",
                                destructive: true,
                              }))
                            ) {
                              return;
                            }
                            try {
                              const res = await fetch(`/api/purchases?id=${encodeURIComponent(p.id)}`, {
                                method: "DELETE",
                              });
                              const json = await res.json().catch(() => ({}));
                              if (!res.ok) {
                                toast.error(json.error ?? "Doklad se nepodařilo stornovat.");
                                return;
                              }
                              toast.success(`Doklad ${p.number} byl stornován.`);
                              router.refresh();
                            } catch {
                              toast.error("Chyba spojení se serverem.");
                            }
                          }}
                        >
                          Stornovat
                        </Button>
                      </div>
                    )}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}

      {classifying && (
        <VatClassificationDialog
          direction="purchase"
          documentId={classifying.id}
          number={classifying.number}
          vatRegime={classifying.vatRegime}
          items={classifying.items}
          onClose={() => setClassifying(null)}
        />
      )}
    </div>
  );
}
