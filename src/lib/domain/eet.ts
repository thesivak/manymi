/**
 * EET 2.0 (zákon č. 180/2026 Sb.): způsob úhrady s okolností platby a příznak „podléhá EET“.
 *
 * Manymi tržby do EET NEODESÍLÁ, příznak jen upozorňuje a eviduje rozhodnutí uživatele. Výchozí
 * hodnota je odhad podle způsobu úhrady; o povinnosti rozhodují okolnosti konkrétní platby.
 * Čistý modul bez databáze, používá ho server i klient.
 */

/** První den běžné evidence. Tržby z roku 2026 (zkušební provoz) se do ní nepočítají. */
export const EET_START_DATE = "2027-01-01";

export const EET_LINKS = {
  mojeEet: "https://eet.gov.cz/cs/zacinam-s-eet/webova-aplikace-moje-eet",
  whoIsAffected: "https://eet.gov.cz/cs/koho-se-eet-tyka/modelove-situace",
  exemptions: "https://eet.gov.cz/cs/koho-se-eet-tyka/co-je-z-evidence-trzeb-vyjmuto",
  howToStart: "https://eet.gov.cz/cs/zacinam-s-eet/jak-zacit-evidovat",
} as const;

export const EET_NOT_SENT_NOTICE =
  "Manymi zatím tržby do EET neodesílá. Tuto úhradu zaevidujte mimo Manymi (MOJE eet nebo pokladna).";

export const EET_CANCELLED_HINT =
  "Pokud jste tržbu už zaevidovali do EET, opravte ji i tam; Manymi to za vás neudělá.";

/** Hrubý způsob úhrady (`payments.method`, `invoices.payment_method`); počítá s ním limit hotovosti, banka i exporty. */
export const PAYMENT_METHODS = ["bank_transfer", "cash", "card"] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

/** Okolnost platby: karta na terminálu / online, převod na místě (kontaktní QR). NULL = běžný převod, hotovost, neurčeno. */
export const PAYMENT_CHANNELS = ["terminal", "online", "on_site"] as const;
export type PaymentChannel = (typeof PAYMENT_CHANNELS)[number];

/** Volby ve formuláři: každá se uloží jako dvojice způsob + okolnost. */
export const PAYMENT_KINDS = [
  { value: "bank_transfer", method: "bank_transfer", channel: null, label: "Bankovní převod" },
  { value: "bank_transfer_on_site", method: "bank_transfer", channel: "on_site", label: "Převodem na místě (QR u obsluhy)" },
  { value: "card_terminal", method: "card", channel: "terminal", label: "Kartou na terminálu" },
  { value: "card_online", method: "card", channel: "online", label: "Kartou online" },
  { value: "cash", method: "cash", channel: null, label: "Hotově" },
] as const satisfies ReadonlyArray<{
  value: string;
  method: PaymentMethod;
  channel: PaymentChannel | null;
  label: string;
}>;
export type PaymentKind = (typeof PAYMENT_KINDS)[number]["value"];

export function paymentKindParts(kind: PaymentKind): { method: PaymentMethod; channel: PaymentChannel | null } {
  const { method, channel } = PAYMENT_KINDS.find((k) => k.value === kind)!;
  return { method, channel };
}

/** Volba formuláře pro uložený způsob; karta bez určení (starší doklady) se nabídne jako terminál. */
export function paymentKindOf(method: string, channel: string | null | undefined): PaymentKind {
  if (method === "card") return channel === "online" ? "card_online" : "card_terminal";
  if (method === "cash") return "cash";
  return channel === "on_site" ? "bank_transfer_on_site" : "bank_transfer";
}

export function paymentMethodLabel(method: string, channel?: string | null): string {
  if (method === "card" && !channel) return "Kartou";
  return PAYMENT_KINDS.find((k) => k.value === paymentKindOf(method, channel))!.label;
}

/** Chyba neplatné kombinace způsobu a okolnosti, jinak null. */
export function validatePaymentChannel(method: string, channel: string | null | undefined): string | null {
  if (!channel) return null;
  if (method === "card" && (channel === "terminal" || channel === "online")) return null;
  if (method === "bank_transfer" && channel === "on_site") return null;
  return "Neplatná okolnost platby: terminal a online patří ke kartě, on_site k převodu.";
}

export interface EetContext {
  method: string;
  channel?: string | null;
  /** Datum platby (YYYY-MM-DD). */
  date: string;
}

export const isEetInForce = (date: string): boolean => date.slice(0, 10) >= EET_START_DATE;

/** Hotovost, karta na terminálu (i neurčená karta) a převod na místě = ano; běžný převod a online karta = ne. */
export function defaultSubjectToEet({ method, channel, date }: EetContext): boolean {
  if (!isEetInForce(date)) return false;
  if (method === "cash") return true;
  if (method === "card") return channel !== "online";
  return method === "bank_transfer" && channel === "on_site";
}

/** Výchozí hodnota pokladního dokladu: jen příjem, který není převodem mezi bankou a pokladnou. */
export function defaultVoucherSubjectToEet(v: { direction: string; isInternalTransfer: boolean; date: string }): boolean {
  return v.direction === "in" && !v.isInternalTransfer && defaultSubjectToEet({ method: "cash", date: v.date });
}

export const EET_NOT_IN_FORCE_ERROR =
  "EET 2.0 platí od 1. 1. 2027, starší úhradu nelze označit jako podléhající EET.";

/** Výslovná volba uživatele, jinak výchozí hodnota. Platbu před účinností zákona označit nejde (vrací chybu). */
export function resolveSubjectToEet(
  explicit: boolean | null | undefined,
  fallback: boolean,
  date: string,
): { ok: true; value: boolean } | { ok: false; error: string } {
  if (explicit === true && !isEetInForce(date)) return { ok: false, error: EET_NOT_IN_FORCE_ERROR };
  return { ok: true, value: explicit ?? fallback };
}

/** Úhrada podléhající EET v přehledu (Finance → EET) a v CSV. */
export interface EetRecord {
  kind: "payment" | "sales_receipt" | "cash_voucher";
  id: string;
  date: string;
  documentNumber: string;
  invoiceId: string | null;
  counterparty: string;
  method: string;
  channel: string | null;
  /** Se znaménkem: vrácené peníze jsou záporné. */
  amountMinor: number;
  currency: string;
  /** Doklad byl stornován; pokud už tržba v EET je, je potřeba ji opravit i tam. */
  cancelled: boolean;
  note: string;
}

export const EET_RECORD_KIND_LABELS: Record<EetRecord["kind"], string> = {
  payment: "Úhrada dokladu",
  sales_receipt: "Prodejka",
  cash_voucher: "Pokladní doklad",
};
