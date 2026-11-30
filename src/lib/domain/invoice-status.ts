import { daysBetweenIso, todayIso } from "./czech";
import { formatShortDateCz } from "./money";

export type DerivedInvoiceStatus =
  | "draft"
  | "sent"
  | "partial"
  | "overdue"
  | "paid"
  | "cancelled";

export interface InvoiceStatusInput {
  status: string; // draft | issued | cancelled
  docType?: string;
  totalMinor: number;
  paidMinor: number;
  dueDate: string;
  paidAt?: string | null;
}

export interface InvoiceStatusInfo {
  derived: DerivedInvoiceStatus;
  label: string;
  daysOverdue: number;
  daysUntilDue: number;
  remainingMinor: number;
  dueSubtext: string;
  isDangerSubtext: boolean;
}

/**
 * Záporný doklad (dobropis) se nevybírá, ale vrací: stejné stavy, jen se slovy
 * „vrácení“ místo „úhrady“, aby to nevypadalo jako pohledávka.
 */
export function deriveInvoiceStatus(
  inv: InvoiceStatusInput,
  referenceDateIso = todayIso(),
): InvoiceStatusInfo {
  const info = deriveInvoiceStatusBase(inv, referenceDateIso);
  if (inv.totalMinor >= 0 || inv.status !== "issued") return info;
  const label =
    info.derived === "sent"
      ? "Čeká na vrácení"
      : info.derived === "partial"
        ? "Částečně vráceno"
        : info.derived === "paid"
          ? "Vráceno"
          : info.label;
  return { ...info, label, dueSubtext: info.dueSubtext.replace(/^uhrazeno/, "vráceno") };
}

function deriveInvoiceStatusBase(
  inv: InvoiceStatusInput,
  referenceDateIso: string,
): InvoiceStatusInfo {
  const absTotal = Math.abs(inv.totalMinor);
  const absPaid = Math.abs(inv.paidMinor);
  const remainingMinor =
    inv.totalMinor < 0
      ? Math.max(0, absTotal - absPaid)
      : Math.max(0, inv.totalMinor - inv.paidMinor);
  const diff = daysBetweenIso(referenceDateIso, inv.dueDate); // > 0 in future, < 0 overdue
  const daysOverdue = diff < 0 ? Math.abs(diff) : 0;
  const daysUntilDue = diff > 0 ? diff : 0;

  if (inv.status === "cancelled") {
    return {
      derived: "cancelled",
      label: "Stornováno",
      daysOverdue: 0,
      daysUntilDue: 0,
      remainingMinor: 0,
      dueSubtext: "stornováno",
      isDangerSubtext: false,
    };
  }

  if (inv.status === "draft") {
    return {
      derived: "draft",
      label: "Koncept",
      daysOverdue: 0,
      daysUntilDue,
      remainingMinor: inv.docType === "quote" ? 0 : absTotal,
      dueSubtext: "nevystaveno",
      isDangerSubtext: false,
    };
  }

  // Cenové nabídky nejsou pohledávky k úhradě a nemohou být po splatnosti
  if (inv.docType === "quote") {
    const validitySubtext =
      daysOverdue > 0
        ? "po platnosti"
        : daysUntilDue === 0
          ? "platnost dnes"
          : daysUntilDue === 1
            ? "platí 1 den"
            : daysUntilDue <= 4
              ? `platí ${daysUntilDue} dny`
              : `platí ${daysUntilDue} dní`;
    return {
      derived: "sent",
      label: "Nabídka",
      daysOverdue: 0,
      daysUntilDue,
      remainingMinor: 0,
      dueSubtext: validitySubtext,
      isDangerSubtext: false,
    };
  }

  // Daňový doklad k přijaté platbě se vystavuje až po přijetí úhrady
  if (inv.docType === "tax_document") {
    return {
      derived: "paid",
      label: "Zaplaceno",
      daysOverdue: 0,
      daysUntilDue: 0,
      remainingMinor: 0,
      dueSubtext: inv.paidAt ? `uhrazeno ${formatShortDateCz(inv.paidAt)}` : "přijatá platba",
      isDangerSubtext: false,
    };
  }

  // Nulová faktura (např. vyúčtování plně uhrazené zálohy) nemá žádný doplatek
  if (inv.totalMinor === 0) {
    return {
      derived: "paid",
      label: "Zaplaceno",
      daysOverdue: 0,
      daysUntilDue: 0,
      remainingMinor: 0,
      dueSubtext: inv.paidAt ? `uhrazeno ${formatShortDateCz(inv.paidAt)}` : "vyúčtováno (0 Kč)",
      isDangerSubtext: false,
    };
  }

  if (remainingMinor === 0) {
    return {
      derived: "paid",
      label: "Zaplaceno",
      daysOverdue: 0,
      daysUntilDue: 0,
      remainingMinor: 0,
      dueSubtext: inv.paidAt ? `uhrazeno ${formatShortDateCz(inv.paidAt)}` : "uhrazeno",
      isDangerSubtext: false,
    };
  }

  if (daysOverdue > 0) {
    return {
      derived: "overdue",
      label: "Po splatnosti",
      daysOverdue,
      daysUntilDue: 0,
      remainingMinor,
      dueSubtext:
        daysOverdue === 1
          ? "1 den po splatnosti"
          : daysOverdue <= 4
            ? `${daysOverdue} dny po splatnosti`
            : `${daysOverdue} dní po splatnosti`,
      isDangerSubtext: true,
    };
  }

  const dueSubtext =
    daysUntilDue === 0
      ? "splatnost dnes"
      : daysUntilDue === 1
        ? "za 1 den"
        : daysUntilDue <= 4
          ? `za ${daysUntilDue} dny`
          : `za ${daysUntilDue} dní`;

  if (absPaid > 0) {
    return {
      derived: "partial",
      label: "Částečně uhrazeno",
      daysOverdue: 0,
      daysUntilDue,
      remainingMinor,
      dueSubtext,
      isDangerSubtext: false,
    };
  }

  return {
    derived: "sent",
    label: "Čeká na úhradu",
    daysOverdue: 0,
    daysUntilDue,
    remainingMinor,
    dueSubtext,
    isDangerSubtext: false,
  };
}
