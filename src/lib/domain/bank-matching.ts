import { czechAccountToIban, isRealIsoDate } from "./czech";

/** One canonical identity for a Czech domestic account and its IBAN. */
export function normalizeBankAccount(value: string, bankCode = ""): string {
  const compact = value.replace(/\s/g, "").toUpperCase();
  if (compact.startsWith("CZ") && !/^CZ\d{22}$/.test(compact)) return "";
  if (/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(compact)) {
    const digits = (compact.slice(4) + compact.slice(0, 4)).replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
    let remainder = 0;
    for (const digit of digits) remainder = (remainder * 10 + Number(digit)) % 97;
    return remainder === 1 ? compact : "";
  }
  if (!/^(?:\d{1,6}-)?\d{1,10}(?:\/\d{4})?$/.test(compact)) return "";
  return czechAccountToIban(compact, compact.includes("/") ? undefined : bankCode, { strict: false });
}

export function normalizeVs(value: string): string {
  return /^\d{1,10}$/.test(value.trim()) ? value.trim().replace(/^0+(?=\d)/, "") : "";
}

export interface MatchDocument {
  id: string;
  companyId: string;
  status: string;
  docType: string;
  currency: string;
  totalMinor: number;
  paidMinor: number;
  variableSymbol: string;
  counterpartyAccount?: string;
}

export interface MatchMovement {
  companyId: string;
  direction: string;
  currency: string;
  amountMinor: number;
  variableSymbol: string;
  counterpartyAccount: string;
}

export interface MatchSuggestion {
  invoiceId: string;
  reason: string;
  rank: number;
}

/** A nonempty, conflicting VS never falls back to an unrelated amount match. */
export function suggestBankMatch(movement: MatchMovement, documents: MatchDocument[]) {
  const currency = movement.currency.trim().toUpperCase();
  const vs = normalizeVs(movement.variableSymbol);
  if (movement.variableSymbol.trim() && !vs) {
    return { invoiceId: null, suggestions: [] as MatchSuggestion[], reason: "Neplatný variabilní symbol — vyberte doklad ručně." };
  }
  const account = normalizeBankAccount(movement.counterpartyAccount);
  const eligible = documents.filter((doc) =>
    doc.companyId === movement.companyId && doc.status === "issued" &&
    ["invoice", "proforma"].includes(doc.docType) && doc.totalMinor > doc.paidMinor &&
    doc.totalMinor > 0 && doc.currency.trim().toUpperCase() === currency,
  );
  if (movement.direction !== "credit" || !Number.isSafeInteger(movement.amountMinor) || movement.amountMinor <= 0) {
    return { invoiceId: null, suggestions: [] as MatchSuggestion[], reason: "Nejde o příchozí platbu." };
  }
  const candidates = eligible.filter((doc) => vs
    ? normalizeVs(doc.variableSymbol) === vs
    : doc.totalMinor - doc.paidMinor === movement.amountMinor);
  const hasDuplicateVs = Boolean(vs && candidates.length > 1);
  const suggestions = candidates.map((doc) => {
    const exact = doc.totalMinor - doc.paidMinor === movement.amountMinor;
    const sameAccount = Boolean(account && account === normalizeBankAccount(doc.counterpartyAccount ?? ""));
    const knownAccount = normalizeBankAccount(doc.counterpartyAccount ?? "");
    const conflict = Boolean(account && knownAccount && account !== knownAccount);
    // Při kolizi kanonického VS mezi více otevřenými doklady vyžadujeme pro automatické spárování
    // shodu částky i protiúčtu — jinak necháme rozhodnutí uživateli (prevence chybného spárování).
    const automatic = !conflict && (vs
      ? (hasDuplicateVs ? (exact && sameAccount) : (exact || sameAccount))
      : (exact && sameAccount));
    return {
      automatic,
      invoiceId: doc.id,
      rank: (exact ? 2 : 0) + (sameAccount ? 1 : 0) - (conflict ? 10 : 0),
      reason: [vs ? "Shoda VS" : "Bez VS", exact ? "částka" : "částečná úhrada / přeplatek", sameAccount ? "účet protistrany" : ""].filter(Boolean).join(" · "),
    };
  }).sort((a, b) => b.rank - a.rank || a.invoiceId.localeCompare(b.invoiceId));
  const best = suggestions[0];
  const unique = best && best.automatic && (suggestions.length === 1 || best.rank > suggestions[1].rank);
  return {
    invoiceId: unique ? best.invoiceId : null,
    suggestions,
    reason: unique ? best.reason : suggestions.length ? "Více možných dokladů — vyberte ručně." : "Nenalezen odpovídající doklad.",
  };
}

export function parseBankDate(value: string): string {
  let date = value.trim();
  const cz = date.match(/^(\d{1,2})\.\s*(\d{1,2})\.\s*(\d{4})(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?$/);
  if (cz) date = `${cz[3]}-${cz[2].padStart(2, "0")}-${cz[1].padStart(2, "0")}`;
  if (!isRealIsoDate(date)) throw new Error("Neplatné datum bankovního pohybu.");
  return date;
}

export interface LinkablePayment {
  id: string;
  amountMinor: number;
  currency: string;
  paidAt: string;
  variableSymbol: string;
  /** Čísla dokladů, ke kterým je úhrada alokována. */
  label: string;
}

/**
 * Ručně zapsané příchozí úhrady bez bankovního pohybu, na které lze pohyb napojit
 * (stejná částka a měna). Shoda VS řadí návrh na první místo.
 */
export function linkablePaymentsFor(
  movement: { direction: string; amountMinor: number; currency: string; variableSymbol: string },
  payments: LinkablePayment[],
): LinkablePayment[] {
  if (movement.direction !== "credit") return [];
  const currency = movement.currency.trim().toUpperCase();
  const vs = normalizeVs(movement.variableSymbol);
  const vsMatch = (p: LinkablePayment) => Boolean(vs && normalizeVs(p.variableSymbol) === vs);
  return payments
    .filter((p) => p.amountMinor === movement.amountMinor && p.currency.trim().toUpperCase() === currency)
    .sort((a, b) => Number(vsMatch(b)) - Number(vsMatch(a)) || b.paidAt.localeCompare(a.paidAt) || a.id.localeCompare(b.id));
}

export interface WaitingMovement {
  id: string;
  direction: string;
  matchStatus: string;
  paymentId: string | null;
  currency: string;
  variableSymbol: string;
}

/** Nespárované příchozí pohyby se stejným VS a měnou, které by měly doklad uhradit místo ruční úhrady. */
export function waitingMovementsForDocument<T extends WaitingMovement>(
  doc: { currency: string; variableSymbol: string },
  movements: T[],
): T[] {
  const vs = normalizeVs(doc.variableSymbol);
  if (!vs) return [];
  const currency = doc.currency.trim().toUpperCase();
  return movements.filter((m) =>
    m.direction === "credit" && m.matchStatus === "unmatched" && !m.paymentId &&
    m.currency.trim().toUpperCase() === currency && normalizeVs(m.variableSymbol) === vs);
}
