"use client";

import { findVatClassification, usesVatClassification } from "@/lib/domain/vat-classification";
import { VatClassificationDialog } from "@/components/VatClassificationDialog";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  ArrowRightLeft,
  Bell,
  BookmarkPlus,
  ChevronDown,
  Copy,
  Download,
  FileCode2,
  FileMinus,
  FilePlus2,
  FileText,
  Mail,
  Printer,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import {
  DOC_TYPE_LABELS,
  formatCzk,
  formatDateCz,
  parseCzechAmountToMinor,
  type PriceType,
  type SalesDocType,
  type VatMode,
} from "@/lib/domain/money";
import {
  normalizeCompanyVatStatus,
  VAT_REGIME_LABELS,
  type VatRegime,
} from "@/lib/domain/tax";
import type { InvoiceStatusInfo } from "@/lib/domain/invoice-status";
import { parseEmailRecipients, todayIso } from "@/lib/domain/czech";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ConfirmDialog, useConfirm } from "@/components/ui/confirm-dialog";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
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
import {
  defaultSubjectToEet,
  EET_CANCELLED_HINT,
  isEetInForce,
  PAYMENT_KINDS,
  paymentKindParts,
  paymentMethodLabel,
  type PaymentKind,
} from "@/lib/domain/eet";
import { EetField, EetToggle, EetWarning } from "@/components/Eet";
import { recordInvoicePaymentWithBankCheck } from "@/lib/invoice-payment-client";
import { StatusBadge } from "./StatusBadge";
import { InvoicePdfPreview } from "./InvoicePdfPreview";
import type { BankSnapshot, InvoicePdfItem, PartySnapshot } from "@/lib/pdf/invoice-pdf";

interface RecordedPayment {
  paymentId: string;
  amountMinor: number;
  paidAt: string;
  method: string;
  channel: string | null;
  subjectToEet: boolean | null;
  note: string;
}

interface AttachmentRow {
  id: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: string;
}

interface EmailRow {
  id: string;
  kind: string;
  recipientEmail: string;
  subject: string;
  sentAt: string;
}

interface AdvanceDeductionRow {
  id: string;
  sourceNumber: string;
  taxRate: number;
  baseMinor: number;
  vatMinor: number;
  totalMinor: number;
  wasTaxed: boolean;
}

interface AuditEventRow {
  id: string;
  action: string;
  actorLabel: string;
  reason: string;
  createdAt: string;
}

const AUDIT_ACTION_LABELS: Record<string, string> = {
  issued: "Vystaveno",
  vat_classification_changed: "Změněno členění DPH",
  sent: "Odesláno e-mailem",
  exported: "Exportováno",
  cancelled: "Stornováno",
  credited: "Vystaven opravný doklad",
  settled: "Vyúčtováno",
  tax_doc_created: "Vystaven daňový doklad k platbě",
  draft_updated: "Upraven koncept",
  eet_changed: "Změněn příznak EET",
  eet_payment_removed: "Odebrána úhrada podléhající EET",
};

interface InvoiceDetailProps {
  invoice: {
    id: string;
    docType: SalesDocType;
    number: string;
    status: string;
    quoteStatus: string;
    printLanguage: "cs" | "en";
    priceType: PriceType;
    proformaDeductionMinor: number;
    issueDate: string;
    duzp: string;
    dueDate: string;
    paymentMethod: string;
    /** Jen prodejka (uhrazená vystavením); u ostatních dokladů je příznak EET na úhradách. */
    paymentChannel?: string | null;
    subjectToEet?: boolean | null;
    variableSymbol: string;
    constantSymbol: string;
    specificSymbol?: string;
    discountPercent: number;
    currency: string;
    exchangeRate?: number;
    exchangeRateAmount?: number;
    exchangeRateDate?: string | null;
    exchangeRateSource?: string | null;
    vatMode: VatMode;
    vatRegime?: VatRegime;
    pdpCode?: string;
    vatClause?: string;
    originalDocumentNumber?: string;
    originalDuzp?: string | null;
    correctionReason?: string;
    sentAt?: string | null;
    exportedAt?: string | null;
    cancelledAt?: string | null;
    cancelReason?: string;
    roundToWhole: boolean;
    showQr: boolean;
    spaydString: string;
    noteBefore: string;
    noteAfter: string;
    totalMinor: number;
    vatTotalMinor?: number;
    totalCzkMinor?: number;
    vatTotalCzkMinor?: number;
    paidMinor: number;
    supplier: PartySnapshot;
    customer: PartySnapshot;
    bank: BankSnapshot;
    items: Array<InvoicePdfItem & { vatClassification?: string | null }>;
    payments: RecordedPayment[];
    attachments: AttachmentRow[];
    emails: EmailRow[];
    advanceDeductions?: AdvanceDeductionRow[];
    auditEvents?: AuditEventRow[];
    taxDocsByPayment?: Record<string, { id: string; number: string }>;
    derived: InvoiceStatusInfo;
  };
  deleteEligibility?: {
    canDelete: boolean;
    reason: string;
    willRollbackSequence: boolean;
  };
  canEditVatClassification?: boolean;
}

export function InvoiceDetailClient({
  invoice,
  deleteEligibility,
  canEditVatClassification = false,
}: InvoiceDetailProps) {
  const [vatClassificationOpen, setVatClassificationOpen] = useState(false);
  const showVatClassification =
    invoice.vatRegime !== undefined &&
    invoice.vatRegime !== "non_vat" &&
    invoice.docType !== "quote" &&
    invoice.docType !== "proforma" &&
    usesVatClassification(normalizeCompanyVatStatus(invoice.supplier.vatStatus, invoice.supplier.vatPayer));
  const router = useRouter();
  const confirm = useConfirm();
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Changes whenever anything printed on the PDF changes, so the preview refetches
  // after router.refresh() without re-rendering on unrelated updates.
  const pdfRevision = useMemo(
    () =>
      hashString(
        JSON.stringify([
          invoice.number,
          invoice.status,
          invoice.quoteStatus,
          invoice.paidMinor,
          invoice.docType,
          invoice.printLanguage,
          invoice.priceType,
          invoice.proformaDeductionMinor,
          invoice.issueDate,
          invoice.duzp,
          invoice.dueDate,
          invoice.paymentMethod,
          invoice.variableSymbol,
          invoice.constantSymbol,
          invoice.specificSymbol,
          invoice.discountPercent,
          invoice.currency,
          invoice.exchangeRate,
          invoice.exchangeRateAmount,
          invoice.exchangeRateDate,
          invoice.vatMode,
          invoice.vatRegime,
          invoice.pdpCode,
          invoice.vatClause,
          invoice.originalDocumentNumber,
          invoice.originalDuzp,
          invoice.correctionReason,
          invoice.roundToWhole,
          invoice.showQr,
          invoice.spaydString,
          invoice.noteBefore,
          invoice.noteAfter,
          invoice.supplier,
          invoice.customer,
          invoice.bank,
          invoice.items,
          invoice.advanceDeductions,
        ]),
      ),
    [invoice],
  );

  // Print the actual PDF (not the web page), so the printout matches the preview 1:1.
  const printPdf = useCallback(async () => {
    const url = `/api/invoices/${invoice.id}/pdf`;
    try {
      const res = await fetch(url, { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blobUrl = URL.createObjectURL(await res.blob());
      const frame = document.createElement("iframe");
      frame.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden";
      frame.src = blobUrl;
      frame.onload = () => {
        try {
          frame.contentWindow?.focus();
          frame.contentWindow?.print();
        } catch {
          window.open(blobUrl, "_blank", "noopener");
        }
        window.setTimeout(() => {
          frame.remove();
          URL.revokeObjectURL(blobUrl);
        }, 60_000);
      };
      document.body.appendChild(frame);
    } catch {
      window.open(url, "_blank", "noopener");
    }
  }, [invoice.id]);
  const [amountStr, setAmountStr] = useState(
    invoice.derived.remainingMinor > 0
      ? String((invoice.derived.remainingMinor / 100).toFixed(2)).replace(".", ",")
      : "",
  );

  useEffect(() => {
    setAmountStr(
      invoice.derived.remainingMinor > 0
        ? String((invoice.derived.remainingMinor / 100).toFixed(2)).replace(".", ",")
        : "",
    );
  }, [invoice.derived.remainingMinor]);

  const [paidAt, setPaidAt] = useState(todayIso());
  const [paymentKind, setPaymentKind] = useState<PaymentKind>("bank_transfer");
  /** Ruční volba „podléhá EET“; null = výchozí podle způsobu a data úhrady. */
  const [eetChoice, setEetChoice] = useState<boolean | null>(null);
  const { method, channel } = paymentKindParts(paymentKind);
  const subjectToEet = isEetInForce(paidAt) && (eetChoice ?? defaultSubjectToEet({ method, channel, date: paidAt }));
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [emailModal, setEmailModal] = useState<"invoice" | "reminder" | null>(null);
  const [emailTo, setEmailTo] = useState(invoice.customer.email || "");
  const [tplName, setTplName] = useState("");
  const [showTplForm, setShowTplForm] = useState(false);
  const [showCancelForm, setShowCancelForm] = useState(false);
  const [cancelReason, setCancelReason] = useState("");
  const [showDeleteForm, setShowDeleteForm] = useState(false);
  const [deletePaymentTarget, setDeletePaymentTarget] = useState<string | null>(null);
  const [deleteAttachmentTarget, setDeleteAttachmentTarget] = useState<{
    id: string;
    filename: string;
  } | null>(null);

  const canDeleteIssued =
    invoice.status === "issued" && Boolean(deleteEligibility?.canDelete);
  const deleteBlockedReason =
    deleteEligibility?.reason ||
    (invoice.status !== "issued" ? "Smazat lze pouze poslední neodeslaný vystavený doklad." : "");
  const willRollbackSequence = Boolean(deleteEligibility?.willRollbackSequence);

  const supplierVatStatus = normalizeCompanyVatStatus(
    invoice.supplier.vatStatus,
    invoice.supplier.vatPayer,
  );
  const isAutoPaidDoc =
    invoice.docType === "sales_receipt" || invoice.docType === "tax_document";
  const canCancel =
    invoice.status === "issued" &&
    !invoice.sentAt &&
    !invoice.exportedAt &&
    (invoice.paidMinor === 0 || isAutoPaidDoc);
  const cancelBlockedReason =
    invoice.status !== "issued"
      ? "Stornovat lze pouze vystavený doklad."
      : invoice.paidMinor !== 0 && !isAutoPaidDoc
        ? "Doklad má zapsané úhrady — použijte dobropis."
        : invoice.sentAt
          ? "Doklad byl odeslán odběrateli — opravte jej dobropisem (§ 42 ZDPH)."
          : invoice.exportedAt
            ? "Doklad byl exportován do účetnictví — opravte jej dobropisem."
            : "";
  const canDownloadIsdoc =
    invoice.status === "issued" && invoice.docType !== "quote";

  async function recordPayment(e: React.FormEvent) {
    e.preventDefault();
    const minor = parseCzechAmountToMinor(amountStr);
    if (minor <= 0) {
      toast.error("Zadejte kladnou částku úhrady.");
      return;
    }
    setBusy(true);
    try {
      // Posílá se jen ruční volba: výchozí příznak určí server podle skutečného data platby,
      // které se po spárování s bankovním pohybem může od formuláře lišit.
      const result = await recordInvoicePaymentWithBankCheck(invoice.id, {
        amountMinor: minor, paidAt, method, channel, note,
        subjectToEet: isEetInForce(paidAt) ? eetChoice : null,
      }, confirm);
      if (!result.ok) {
        if (!result.cancelled) toast.error(result.error ?? "Nepodařilo se zapsat úhradu.");
      } else {
        setNote("");
        setEetChoice(null);
        toast.success(result.paired
          ? "Doklad byl spárován s platbou z banky."
          : `Úhrada ${formatCzk(minor, { currency: invoice.currency })} byla zapsána.`);
        router.refresh();
      }
    } catch {
      toast.error("Chyba spojení se serverem — úhrada nebyla zapsána.");
    } finally {
      setBusy(false);
    }
  }

  async function deletePayment(paymentId: string) {
    setBusy(true);
    try {
      const res = await fetch(`/api/invoices/${invoice.id}/payments?paymentId=${paymentId}`, {
        method: "DELETE",
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(json.error ?? "Úhradu se nepodařilo odebrat.");
      } else {
        setDeletePaymentTarget(null);
        toast.success("Úhrada byla odebrána.");
        router.refresh();
      }
    } catch {
      toast.error("Chyba spojení se serverem při odebírání úhrady.");
    } finally {
      setBusy(false);
    }
  }

  async function submitCancel(e: React.FormEvent) {
    e.preventDefault();
    if (!cancelReason.trim()) {
      toast.error("Uveďte prosím důvod storna dokladu.");
      return;
    }
    setBusy(true);
    try {
      const res = await fetch(`/api/invoices/${invoice.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "cancel", reason: cancelReason.trim() }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(json.error ?? "Doklad se nepodařilo stornovat.");
      } else {
        setShowCancelForm(false);
        setCancelReason("");
        toast.success(`Doklad ${invoice.number} byl stornován.`);
        router.refresh();
      }
    } catch {
      toast.error("Chyba spojení se serverem při stornu dokladu.");
    } finally {
      setBusy(false);
    }
  }

  async function submitDelete() {
    setBusy(true);
    try {
      const res = await fetch(`/api/invoices/${invoice.id}`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          reason: "Smazání omylem vystaveného dokladu před předáním zákazníkovi",
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(json.error ?? "Doklad se nepodařilo smazat.");
      } else {
        setShowDeleteForm(false);
        router.push("/faktury");
        router.refresh();
      }
    } catch {
      toast.error("Chyba spojení se serverem při mazání dokladu.");
    } finally {
      setBusy(false);
    }
  }

  async function runDocAction(
    action: "duplicate" | "credit_note" | "debit_note" | "convert_to_invoice" | "tax_document",
    extra?: Record<string, unknown>,
  ) {
    setBusy(true);
    try {
      const res = await fetch(`/api/invoices/${invoice.id}/actions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, ...extra }),
      });
      const json = await res.json();
      if (!res.ok) {
        toast.error(json.error ?? "Akci se nepodařilo dokončit.");
      } else {
        toast.success(`Vytvořen doklad ${json.number}.`);
        router.push(`/faktury/${json.id}`);
        router.refresh();
      }
    } finally {
      setBusy(false);
    }
  }

  async function sendEmail(e: React.FormEvent) {
    e.preventDefault();
    if (!emailModal) return;
    const parsed = parseEmailRecipients(emailTo);
    if (!parsed.ok) {
      toast.error(parsed.error);
      return;
    }
    setBusy(true);
    try {
      const res = await fetch(`/api/invoices/${invoice.id}/actions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "send_email",
          kind: emailModal,
          recipientEmail: parsed.recipients.join("; "),
        }),
      });
      const json = await res.json();
      if (!res.ok) toast.error(json.error ?? "Odeslání selhalo.");
      else {
        setEmailModal(null);
        toast.success(json.detail ?? `E-mail k dokladu ${invoice.number} byl zpracován.`);
        router.refresh();
      }
    } finally {
      setBusy(false);
    }
  }

  async function saveAsTemplate(e: React.FormEvent) {
    e.preventDefault();
    if (!tplName.trim()) return;
    setBusy(true);
    try {
      const res = await fetch(`/api/invoices/${invoice.id}/actions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "save_template", name: tplName.trim() }),
      });
      if (res.ok) {
        setShowTplForm(false);
        setTplName("");
        toast.success("Šablona byla uložena do sekce Prodej → Šablony.");
      }
    } finally {
      setBusy(false);
    }
  }

  async function uploadAttachment(file: File) {
    setBusy(true);
    try {
      const fd = new FormData();
      fd.append("file", file);
      const res = await fetch(`/api/invoices/${invoice.id}/attachments`, {
        method: "POST",
        body: fd,
      });
      const json = await res.json();
      if (!res.ok) toast.error(json.error ?? "Přílohu se nepodařilo nahrát.");
      else {
        toast.success(`Příloha ${file.name} byla přiložena.`);
        router.refresh();
      }
    } finally {
      setBusy(false);
    }
  }

  const paidPct =
    invoice.totalMinor > 0
      ? Math.min(100, Math.round((invoice.paidMinor / invoice.totalMinor) * 100))
      : invoice.derived.derived === "paid"
        ? 100
        : 0;

  return (
    <div className="container invoice-detail">
      <div className="page-head no-print">
        <div>
          <p className="eyebrow">
            <Link href="/faktury" className="text-muted-foreground hover:text-foreground underline-offset-4 hover:underline">
              Prodej
            </Link>{" "}
            / {DOC_TYPE_LABELS[invoice.docType].short} {invoice.number}
          </p>
          <div className="flex flex-wrap items-baseline gap-4">
            <h1 className="display h-page num">
              {DOC_TYPE_LABELS[invoice.docType].short} {invoice.number}
            </h1>
            <StatusBadge status={invoice.derived.derived} label={invoice.derived.label} />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button type="button" variant="outline">
                Další akce
                <ChevronDown />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent className="w-72">
              {invoice.status === "issued" && (
                <>
                  <DropdownMenuItem
                    variant="destructive"
                    disabled={busy || !canDeleteIssued}
                    onSelect={() => {
                      setShowCancelForm(false);
                      setShowDeleteForm((v) => !v);
                    }}
                  >
                    <Trash2 />
                    <MenuItemText
                      label="Smazat doklad"
                      hint={canDeleteIssued ? undefined : deleteBlockedReason}
                    />
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    variant="destructive"
                    disabled={busy || !canCancel}
                    onSelect={() => {
                      setShowDeleteForm(false);
                      setShowCancelForm((v) => !v);
                    }}
                  >
                    <MenuItemText
                      label="Stornovat"
                      hint={canCancel ? undefined : cancelBlockedReason}
                    />
                  </DropdownMenuItem>
                </>
              )}
              {canDownloadIsdoc ? (
                <DropdownMenuItem asChild>
                  <a href={`/api/invoices/${invoice.id}/isdoc`}>
                    <FileCode2 />
                    ISDOC XML
                  </a>
                </DropdownMenuItem>
              ) : (
                <DropdownMenuItem disabled>
                  <FileCode2 />
                  <MenuItemText
                    label="ISDOC XML"
                    hint="ISDOC XML je dostupné pouze pro vystavené daňové a účetní doklady."
                  />
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onSelect={() => void printPdf()}>
                <Printer />
                Tisk
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <Button asChild>
            <a href={`/api/invoices/${invoice.id}/pdf?download=1`}>
              <Download className="size-4" />
              Stáhnout PDF
            </a>
          </Button>
        </div>
      </div>

      {/* Workflow actions bar matching iDoklad */}
      <div className="workflow-actions mb-7 flex flex-wrap gap-2.5 border-y border-border py-3.5 no-print">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={() => setEmailModal("invoice")}
        >
          <Mail className="size-3.5" />
          Odeslat e-mailem
        </Button>
        {invoice.derived.remainingMinor > 0 &&
          invoice.docType !== "quote" &&
          invoice.totalMinor > 0 &&
          !(invoice.docType === "proforma" && invoice.quoteStatus === "converted") && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => setEmailModal("reminder")}
          >
            <Bell className="size-3.5" />
            Poslat upomínku
          </Button>
        )}
        {invoice.docType !== "tax_document" && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => runDocAction("duplicate")}
          >
            <Copy className="size-3.5" />
            Kopírovat doklad
          </Button>
        )}
        {(invoice.docType === "invoice" ||
          invoice.docType === "sales_receipt" ||
          invoice.docType === "tax_document") &&
          invoice.status === "issued" && (
          <>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => runDocAction("credit_note")}
            >
              <FileMinus className="size-3.5" />
              Vystavit dobropis
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => runDocAction("debit_note")}
            >
              <FilePlus2 className="size-3.5" />
              Vystavit vrubopis
            </Button>
          </>
        )}
        {(invoice.docType === "quote" ||
          (invoice.docType === "proforma" && invoice.quoteStatus !== "converted")) &&
          invoice.status === "issued" && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => {
              if (invoice.docType === "proforma") {
                router.push(`/faktury/nova?settleProformaId=${encodeURIComponent(invoice.id)}`);
              } else {
                void runDocAction("convert_to_invoice");
              }
            }}
          >
            <ArrowRightLeft className="size-3.5" />
            {invoice.docType === "proforma"
              ? "Vyúčtovat (konečná faktura)"
              : "Převést na fakturu"}
          </Button>
        )}
        {invoice.docType === "proforma" &&
          invoice.status === "issued" &&
          supplierVatStatus === "vat_payer" &&
          invoice.paidMinor > 0 && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => runDocAction("tax_document")}
          >
            <FileText className="size-3.5" />
            Daňový doklad k platbě
          </Button>
        )}
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => setShowTplForm((v) => !v)}
        >
          <BookmarkPlus className="size-3.5" />
          Uložit jako šablonu
        </Button>
      </div>

      <ConfirmDialog
        open={showDeleteForm && canDeleteIssued}
        title={`Smazat omylem vystavený doklad ${invoice.number}?`}
        description={
          <>
            Potvrďte prosím, že doklad ještě nebyl předán zákazníkovi. Smazání je nevratné.
            {willRollbackSequence
              ? ` Číselná řada se automaticky vrátí zpět, takže další vystavený doklad znovu dostane číslo ${invoice.number}.`
              : ""}
            {invoice.subjectToEet ? ` ${EET_CANCELLED_HINT}` : ""}
          </>
        }
        confirmLabel={
          willRollbackSequence ? "Smazat a vrátit číslo v řadě" : "Trvale smazat doklad"
        }
        busy={busy}
        onCancel={() => setShowDeleteForm(false)}
        onConfirm={submitDelete}
      />

      <ConfirmDialog
        open={Boolean(deletePaymentTarget)}
        title="Odebrat zaznamenanou úhradu?"
        description={
          <>
            Opravdu chcete odebrat tuto zaznamenanou úhradu z dokladu?
            {invoice.payments.find((p) => p.paymentId === deletePaymentTarget)?.subjectToEet
              ? ` ${EET_CANCELLED_HINT}`
              : ""}
          </>
        }
        confirmLabel="Odebrat úhradu"
        busy={busy}
        onCancel={() => setDeletePaymentTarget(null)}
        onConfirm={() => {
          if (deletePaymentTarget) return deletePayment(deletePaymentTarget);
        }}
      />

      <ConfirmDialog
        open={Boolean(deleteAttachmentTarget)}
        title="Odebrat přílohu?"
        description={
          deleteAttachmentTarget ? (
            <>
              Opravdu chcete odebrat přílohu{" "}
              <strong className="text-foreground">„{deleteAttachmentTarget.filename}“</strong>?
            </>
          ) : (
            ""
          )
        }
        confirmLabel="Odebrat přílohu"
        busy={busy}
        onCancel={() => setDeleteAttachmentTarget(null)}
        onConfirm={async () => {
          if (!deleteAttachmentTarget) return;
          setBusy(true);
          try {
            const res = await fetch(
              `/api/invoices/${invoice.id}/attachments?attachmentId=${encodeURIComponent(deleteAttachmentTarget.id)}`,
              { method: "DELETE" },
            );
            if (!res.ok) {
              const d = await res.json().catch(() => ({}));
              toast.error(d.error ?? "Přílohu se nepodařilo odebrat.");
              return;
            }
            setDeleteAttachmentTarget(null);
            toast.success("Příloha byla odebrána.");
            router.refresh();
          } finally {
            setBusy(false);
          }
        }}
      />

      {showCancelForm && canCancel && (
        <Card className="mb-6 max-w-xl border-destructive no-print">
          <CardHeader className="pb-3">
            <CardTitle className="text-base text-destructive">
              Stornovat doklad {invoice.number}
            </CardTitle>
          </CardHeader>
          <CardContent>
            <p className="mb-3 text-xs text-muted-foreground">
              Storno je nevratné a zůstane v auditní historii. Doklad musí být neodeslaný,
              neexportovaný a neuhrazený (jinak vystavte dobropis dle § 42 ZDPH).
              {invoice.subjectToEet ? ` ${EET_CANCELLED_HINT}` : ""}
            </p>
            <form onSubmit={submitCancel} noValidate className="flex flex-wrap gap-2.5">
              <Input
                className="flex-1 min-w-56"
                required
                placeholder="Důvod storna (např. Chybně zadaný odběratel)"
                value={cancelReason}
                onChange={(e) => setCancelReason(e.target.value)}
              />
              <Button type="submit" variant="destructive" disabled={busy}>
                Potvrdit storno
              </Button>
              <Button type="button" variant="ghost" onClick={() => setShowCancelForm(false)}>
                Zrušit
              </Button>
            </form>
          </CardContent>
        </Card>
      )}

      {invoice.status === "cancelled" && invoice.cancelReason && (
        <Card className="mb-6 border-destructive/40 no-print">
          <CardContent className="py-3 text-xs text-destructive">
            Doklad stornován{invoice.cancelledAt ? ` (${formatDateCz(invoice.cancelledAt)})` : ""}:{" "}
            <strong>{invoice.cancelReason}</strong>
          </CardContent>
        </Card>
      )}

      <Dialog
        open={emailModal !== null}
        onOpenChange={(open) => {
          if (!open) setEmailModal(null);
        }}
      >
        <DialogContent aria-describedby={undefined}>
          <DialogHeader>
            <DialogTitle>
              {emailModal === "reminder"
                ? `Poslat upomínku k ${invoice.number}`
                : `Odeslat doklad ${invoice.number} e-mailem`}
            </DialogTitle>
          </DialogHeader>
          <form onSubmit={sendEmail} className="grid gap-4">
            <div className="grid gap-1.5">
              <Input
                type="text"
                inputMode="email"
                required
                aria-label="E-mail příjemce"
                placeholder="fakturace@odberatel.cz; ucetni@odberatel.cz"
                value={emailTo}
                onChange={(e) => setEmailTo(e.target.value)}
              />
              <p className="text-xs text-muted-foreground">
                Více příjemců oddělte středníkem (;).
              </p>
            </div>
            <DialogFooter>
              <DialogClose asChild>
                <Button type="button" variant="ghost">
                  Zrušit
                </Button>
              </DialogClose>
              <Button type="submit" disabled={busy}>
                Odeslat
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {showTplForm && (
        <Card className="mb-6 max-w-xl border-foreground no-print">
          <CardHeader className="pb-3">
            <CardTitle className="text-base">Uložit doklad jako šablonu</CardTitle>
          </CardHeader>
          <CardContent>
            <form onSubmit={saveAsTemplate} className="flex flex-wrap gap-2.5">
              <Input
                className="flex-1 min-w-56"
                required
                placeholder="Název šablony (např. Měsíční vývoj)"
                value={tplName}
                onChange={(e) => setTplName(e.target.value)}
              />
              <Button type="submit" disabled={busy}>
                Uložit
              </Button>
              <Button type="button" variant="ghost" onClick={() => setShowTplForm(false)}>
                Zrušit
              </Button>
            </form>
          </CardContent>
        </Card>
      )}

      <div className="editor-layout">
        {/* LEFT: PAYMENTS, ATTACHMENTS & EMAIL HISTORY */}
        <div className="no-print">
          {invoice.docType !== "quote" && (
            <section className="editor-section">
              <div className="editor-section__head">
                <span className="editor-section__num">01</span>
                <h2 className="h3">Stav úhrady</h2>
              </div>

              <div className="mb-5">
                <div className="mb-2 flex justify-between">
                  <span className="text-xs text-muted-foreground">{invoice.totalMinor < 0 ? "Vráceno / Celkem" : "Uhrazeno / Celkem"}</span>
                  <span className="num font-bold text-sm">
                    {formatCzk(invoice.paidMinor, { currency: invoice.currency })} /{" "}
                    {formatCzk(invoice.totalMinor, { currency: invoice.currency })}
                  </span>
                </div>
                <div className="meter">
                  <div className="meter__fill" style={{ width: `${paidPct}%` }} />
                </div>
                <p
                  className={`text-xs num ${
                    invoice.derived.isDangerSubtext ? "text-destructive font-medium" : "text-muted-foreground"
                  }`}
                >
                  Splatnost {formatDateCz(invoice.dueDate)} · {invoice.derived.dueSubtext}
                  {invoice.derived.remainingMinor > 0
                    ? ` · ${invoice.totalMinor < 0 ? "zbývá vrátit" : "zbývá uhradit"} ${formatCzk(invoice.derived.remainingMinor, { currency: invoice.currency })}`
                    : ""}
                </p>
              </div>

              {invoice.status === "issued" &&
                invoice.docType === "proforma" &&
                invoice.quoteStatus === "converted" && (
                  <p className="mb-5 rounded-[3px] border border-border bg-muted/40 px-3.5 py-2.5 text-xs text-muted-foreground">
                    Zálohová faktura byla vyúčtována konečnou fakturou — další úhrady zapisujte ke
                    konečné faktuře.
                  </p>
                )}

              {invoice.status === "issued" &&
                invoice.derived.remainingMinor > 0 &&
                !(invoice.docType === "proforma" && invoice.quoteStatus === "converted") && (
                <Card className="mb-6 border-foreground">
                  <CardHeader className="pb-3">
                    <CardTitle className="text-sm">
                      {invoice.totalMinor < 0 ? "Zapsat vrácení peněz (plné či částečné)" : "Zapsat úhradu (plnou či částečnou)"}
                    </CardTitle>
                  </CardHeader>
                  <CardContent>
                    <form onSubmit={recordPayment} className="space-y-3">
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        <div className="space-y-1.5">
                          <Label htmlFor="pay-amt">Částka ({invoice.currency})</Label>
                          <Input
                            id="pay-amt"
                            className="num text-right"
                            inputMode="decimal"
                            value={amountStr}
                            onChange={(e) => setAmountStr(e.target.value)}
                          />
                        </div>
                        <div className="space-y-1.5">
                          <Label htmlFor="pay-date">Datum úhrady</Label>
                          <Input
                            id="pay-date"
                            type="date"
                            className="num"
                            value={paidAt}
                            onChange={(e) => setPaidAt(e.target.value)}
                          />
                        </div>
                      </div>
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        <div className="space-y-1.5">
                          <Label htmlFor="pay-m">Způsob</Label>
                          <Select
                            value={paymentKind}
                            onValueChange={(v) => {
                              setPaymentKind(v as PaymentKind);
                              setEetChoice(null);
                            }}
                          >
                            <SelectTrigger id="pay-m">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              {PAYMENT_KINDS.map((k) => (
                                <SelectItem key={k.value} value={k.value}>
                                  {k.label}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                        <div className="space-y-1.5">
                          <Label htmlFor="pay-note">Poznámka (volitelné)</Label>
                          <Input
                            id="pay-note"
                            value={note}
                            onChange={(e) => setNote(e.target.value)}
                            placeholder="Výpis z účtu"
                          />
                        </div>
                      </div>
                      <EetField id="pay-eet" checked={subjectToEet} date={paidAt} onChange={setEetChoice} />
                      <Button type="submit" variant="outline" disabled={busy}>
                        {busy ? "Ukládám…" : "Zapsat úhradu"}
                      </Button>
                    </form>
                  </CardContent>
                </Card>
              )}

              {invoice.docType === "sales_receipt" && invoice.status !== "draft" && (
                <div className="mb-5 space-y-2.5">
                  <div className="flex flex-wrap items-center gap-2.5 text-sm">
                    <EetToggle
                      kind="sales_receipt"
                      id={invoice.id}
                      value={invoice.subjectToEet ?? null}
                      date={invoice.issueDate}
                      label={`prodejka ${invoice.number}`}
                    />
                    <span className="font-semibold">Podléhá EET</span>
                    <span className="text-xs text-muted-foreground">
                      {paymentMethodLabel(invoice.paymentMethod, invoice.paymentChannel)}
                    </span>
                  </div>
                  {invoice.subjectToEet &&
                    (invoice.status === "cancelled" ? (
                      <p className="text-xs text-muted-foreground">{EET_CANCELLED_HINT}</p>
                    ) : (
                      <EetWarning />
                    ))}
                </div>
              )}

              <h3 className="mb-2.5 text-sm font-bold">
                Historie plateb ({invoice.payments.length})
              </h3>
              {invoice.payments.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  K tomuto dokladu zatím není zapsána žádná úhrada.
                </p>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Datum</TableHead>
                      <TableHead>Úhrada</TableHead>
                      <TableHead>EET</TableHead>
                      <TableHead className="text-right">Částka</TableHead>
                      <TableHead className="text-right">Akce</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {invoice.payments.map((p) => (
                      <TableRow key={p.paymentId}>
                        <TableCell className="num whitespace-nowrap">{formatDateCz(p.paidAt)}</TableCell>
                        <TableCell>
                          <span className="block">{paymentMethodLabel(p.method, p.channel)}</span>
                          {p.note && <span className="block text-xs text-muted-foreground">{p.note}</span>}
                        </TableCell>
                        <TableCell>
                          <EetToggle
                            kind="payment"
                            id={p.paymentId}
                            value={p.subjectToEet}
                            date={p.paidAt}
                            label={`úhrada ${formatDateCz(p.paidAt)}`}
                          />
                        </TableCell>
                        <TableCell className="text-right font-bold num whitespace-nowrap">
                          {formatCzk(p.amountMinor, { currency: invoice.currency })}
                        </TableCell>
                        <TableCell className="text-right">
                          <div className="inline-flex items-center gap-3">
                            {invoice.docType === "proforma" &&
                              invoice.status === "issued" &&
                              supplierVatStatus === "vat_payer" &&
                              (invoice.taxDocsByPayment?.[p.paymentId] ? (
                                <Link
                                  href={`/faktury/${invoice.taxDocsByPayment[p.paymentId].id}`}
                                  className="text-xs font-medium text-muted-foreground underline underline-offset-4 hover:text-foreground num"
                                >
                                  DD {invoice.taxDocsByPayment[p.paymentId].number}
                                </Link>
                              ) : (
                                <Button
                                  type="button"
                                  variant="link"
                                  className="h-auto p-0 text-xs font-medium no-underline hover:underline hover:opacity-100"
                                  disabled={busy}
                                  onClick={() =>
                                    runDocAction("tax_document", { paymentId: p.paymentId })
                                  }
                                >
                                  Vystavit DD
                                </Button>
                              ))}
                            <Button
                              type="button"
                              variant="link"
                              className="h-auto p-0 text-xs font-normal text-muted-foreground no-underline hover:text-destructive hover:opacity-100"
                              disabled={busy}
                              onClick={() => setDeletePaymentTarget(p.paymentId)}
                            >
                              Odebrat
                            </Button>
                          </div>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
              {invoice.payments.some((p) => p.subjectToEet) && <EetWarning className="mt-3" />}
            </section>
          )}

          {/* 02 Přílohy (max 5 × 2 MB) */}
          <section className="editor-section">
            <div className="editor-section__head">
              <span className="editor-section__num">02</span>
              <h2 className="h3">Přílohy ({invoice.attachments.length} / 5)</h2>
            </div>
            <p className="mb-3 text-xs text-muted-foreground">
              K dokladu lze přiložit až 5 souborů po nejvýše 2 MB (objednávka, výkaz práce, smlouva).
            </p>
            {invoice.attachments.length < 5 && (
              <div className="mb-3.5">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() => fileInputRef.current?.click()}
                >
                  Vybrat soubor k přiložení
                </Button>
                <input
                  ref={fileInputRef}
                  type="file"
                  aria-label="Přiložit soubor"
                  disabled={busy}
                  className="sr-only"
                  tabIndex={-1}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) void uploadAttachment(file);
                    e.target.value = "";
                  }}
                />
              </div>
            )}
            {invoice.attachments.length > 0 && (
              <Table>
                <TableBody>
                  {invoice.attachments.map((att) => (
                    <TableRow key={att.id}>
                      <TableCell className="font-semibold">{att.filename}</TableCell>
                      <TableCell className="num text-xs text-muted-foreground">
                        {(att.sizeBytes / 1024).toFixed(1)} KB
                      </TableCell>
                      <TableCell className="text-right">
                        <Button
                          type="button"
                          variant="link"
                          className="h-auto p-0 text-xs font-normal text-muted-foreground no-underline hover:text-destructive hover:opacity-100"
                          disabled={busy}
                          onClick={() =>
                            setDeleteAttachmentTarget({ id: att.id, filename: att.filename })
                          }
                        >
                          Odebrat
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </section>

          {/* 03 Komunikace */}
          <section className="editor-section">
            <div className="editor-section__head">
              <span className="editor-section__num">03</span>
              <h2 className="h3">Odeslané e-maily ({invoice.emails.length})</h2>
            </div>
            {invoice.emails.length === 0 ? (
              <p className="text-xs text-muted-foreground">Doklad zatím nebyl odeslán e-mailem.</p>
            ) : (
              <Table>
                <TableBody>
                  {invoice.emails.map((em) => (
                    <TableRow key={em.id}>
                      <TableCell className="num text-xs whitespace-nowrap">
                        {formatDateCz(em.sentAt)}
                      </TableCell>
                      <TableCell>
                        <span className="block font-semibold">{em.recipientEmail}</span>
                        <span className="block text-xs text-muted-foreground">{em.subject}</span>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </section>
          {/* 04 Daňový přehled & auditní historie */}
          <section className="editor-section">
            <div className="editor-section__head">
              <span className="editor-section__num">04</span>
              <h2 className="h3">Daňové údaje a audit</h2>
            </div>
            <div className="space-y-2 text-xs text-muted-foreground">
              {invoice.vatRegime && (
                <p>
                  Režim DPH:{" "}
                  <strong className="text-foreground">
                    {VAT_REGIME_LABELS[invoice.vatRegime]?.cs ?? invoice.vatRegime}
                  </strong>
                  {invoice.pdpCode ? ` (kód PDP ${invoice.pdpCode})` : ""}
                </p>
              )}
              {showVatClassification && (
                <div>
                  <p>
                    Členění DPH:
                    {canEditVatClassification && invoice.status === "issued" && (
                      <Button
                        type="button"
                        variant="link"
                        className="ml-2 h-auto p-0 text-xs"
                        onClick={() => setVatClassificationOpen(true)}
                      >
                        Upravit
                      </Button>
                    )}
                  </p>
                  <ul className="space-y-0.5">
                    {invoice.items.map((it, i) => (
                      <li key={i}>
                        {it.description}:{" "}
                        <strong className="num text-foreground">{it.vatClassification ?? "neurčeno"}</strong>{" "}
                        {findVatClassification("sale", it.vatClassification)?.label ?? ""}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {vatClassificationOpen && invoice.vatRegime && (
                <VatClassificationDialog
                  direction="sale"
                  documentId={invoice.id}
                  number={invoice.number}
                  vatRegime={invoice.vatRegime}
                  exported={Boolean(invoice.exportedAt)}
                  items={invoice.items.map((it) => ({
                    description: it.description,
                    vatClassification: it.vatClassification ?? null,
                  }))}
                  onClose={() => setVatClassificationOpen(false)}
                />
              )}
              {invoice.currency !== "CZK" && Boolean(invoice.exchangeRate && invoice.exchangeRate > 0) && (
                <p className="num">
                  {invoice.exchangeRateSource === "manual"
                    ? "Ruční kurz"
                    : invoice.exchangeRateSource === "fixed"
                      ? "Fixní kurz"
                      : invoice.exchangeRateSource === "inherited"
                        ? "Zděděný kurz"
                        : invoice.exchangeRateSource === "import"
                          ? "Importovaný kurz"
                          : "Kurz ČNB"}
                  : {invoice.exchangeRate} Kč / {invoice.exchangeRateAmount ?? 1}{" "}
                  {invoice.currency}
                  {invoice.exchangeRateDate ? ` (${formatDateCz(invoice.exchangeRateDate)})` : ""} ·
                  Celkem v Kč: <strong>{formatCzk(invoice.totalCzkMinor ?? 0)}</strong>
                  {typeof invoice.vatTotalCzkMinor === "number" && invoice.vatTotalCzkMinor !== 0
                    ? ` · DPH v Kč: ${formatCzk(invoice.vatTotalCzkMinor)}`
                    : ""}
                </p>
              )}
              {invoice.originalDocumentNumber && (
                <p className="num">
                  Oprava k dokladu č. <strong>{invoice.originalDocumentNumber}</strong>
                  {invoice.originalDuzp ? ` (původní DUZP ${formatDateCz(invoice.originalDuzp)})` : ""}
                  {invoice.correctionReason ? ` · ${invoice.correctionReason}` : ""}
                </p>
              )}
              {invoice.advanceDeductions &&
                invoice.advanceDeductions.some((d) => d.totalMinor !== 0) && (
                <div className="pt-2">
                  <p className="font-semibold text-foreground mb-1">
                    Odpočet záloh (§ 37a ZDPH):
                  </p>
                  <ul className="space-y-0.5 num">
                    {invoice.advanceDeductions
                      .filter((d) => d.totalMinor !== 0)
                      .map((d) => (
                      <li key={d.id}>
                        {d.sourceNumber || "Záloha"} ({d.taxRate} %):{" "}
                        {formatCzk(d.totalMinor, { currency: invoice.currency })}
                        {d.wasTaxed ? " (zdaněná záloha)" : " (nezdaněná záloha)"}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {invoice.auditEvents && invoice.auditEvents.length > 0 && (
                <div className="pt-2">
                  <p className="font-semibold text-foreground mb-1">Auditní záznam:</p>
                  <ul className="space-y-1">
                    {invoice.auditEvents.map((ev) => (
                      <li key={ev.id} className="num">
                        {formatDateCz(ev.createdAt)} ·{" "}
                        <span className="text-foreground font-medium">
                          {AUDIT_ACTION_LABELS[ev.action] ?? ev.action}
                        </span>
                        {ev.actorLabel ? ` (${ev.actorLabel})` : ""}
                        {ev.reason ? ` — ${ev.reason}` : ""}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          </section>
        </div>

        {/* RIGHT: A4 DOCUMENT */}
        <div>
          <InvoicePdfPreview
            label={`Náhled faktury ${invoice.number}`}
            src={`/api/invoices/${invoice.id}/pdf?rev=${pdfRevision}`}
          />
        </div>
      </div>
    </div>
  );
}

/** Menu item label with an optional muted second line (e.g. why the action is unavailable). */
function MenuItemText({ label, hint }: { label: string; hint?: string }) {
  if (!hint) return <>{label}</>;
  return (
    <span className="flex flex-col">
      <span>{label}</span>
      <span className="text-xs font-normal text-muted-foreground">{hint}</span>
    </span>
  );
}

function hashString(input: string): string {
  let h = 5381;
  for (let i = 0; i < input.length; i++) h = ((h << 5) + h + input.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}
