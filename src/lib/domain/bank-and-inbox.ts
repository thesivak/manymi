/**
 * Čistá pravidla pro automatické párování bankovních pohybů a import výpisů (CSV)
 * a strukturované vytěžení údajů dokladu z nahraných souborů v Inboxu (ISDOC XML pomocí
 * `fast-xml-parser` s podporou cizí měny, sazeb DPH a DUZP / textová heuristika).
 */

import { XMLParser } from "fast-xml-parser";
import { parseBankDate } from "./bank-matching";
import { todayIso, validateIco } from "./czech";
import { parseCzechAmountToMinor } from "./money";

export interface ParsedBankRow {
  bookedAt: string;
  direction: "credit" | "debit";
  amountMinor: number;
  currency: string;
  variableSymbol: string;
  counterpartyName: string;
  counterpartyAccount: string;
  note: string;
}

/**
 * Parsuje český bankovní CSV výpis (Fio / ČSOB / obecné CSV se středníkem nebo čárkou).
 * Očekávané sloupce (flexibilní dle hlavičky): Datum;Částka;Měna;VS;Protiúčet;Název protiúčtu;Poznámka
 */
export function parseBankCsvStatement(csvText: string): ParsedBankRow[] {
  const records = parseCsvRecords(csvText.replace(/^\uFEFF/, ""));
  if (records.length < 2) return [];
  const headers = records[0].map((h) =>
    h
      .trim()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase(),
  );
  const column = (pattern: RegExp) => headers.findIndex((h) => pattern.test(h));
  const preferredDates = headers.flatMap((h, i) =>
    /^(datum )?(zauctovani|pripsani)$/.test(h) ? [i] : [],
  );
  const genericDates = headers.flatMap((h, i) => (/^(datum|date)$/.test(h) ? [i] : []));
  const dates = preferredDates.length ? preferredDates : genericDates;
  if (dates.length !== 1) throw new Error("CSV nemá jednoznačné datum zaúčtování/připsání.");
  const date = dates[0];
  const amount = column(/castka|amount|objem/);
  const currency = column(/mena|currency/);
  const vs = column(/^(vs|variabilni symbol)$/);
  const account = column(/^(protiucet|cislo protiuctu|counterparty account)$/);
  const name = column(/nazev|partner|jmeno/);
  const note = column(/poznam|zprava|note/);
  if (date < 0 || amount < 0 || currency < 0)
    throw new Error("CSV musí obsahovat datum, částku a měnu.");
  return records.slice(1).map((cols, index) => {
    if (cols.length !== headers.length)
      throw new Error(`CSV řádek ${index + 2}: nesouhlasí počet sloupců.`);
    const raw = cols[amount].replace(/[\s\u00a0\u202f]/g, "");
    if (!/^[+-]?\d+(?:[.,]\d{1,2})?$/.test(raw))
      throw new Error(`CSV řádek ${index + 2}: neplatná částka.`);
    const signed = parseCzechAmountToMinor(raw);
    if (!Number.isSafeInteger(signed) || !signed)
      throw new Error("CSV obsahuje nulovou nebo neplatnou částku.");
    const cc = cols[currency].trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(cc)) throw new Error("CSV obsahuje neplatnou měnu.");
    const symbol = cols[vs]?.trim() ?? "";
    if (symbol && !/^\d{1,10}$/.test(symbol)) throw new Error("CSV obsahuje neplatný VS.");
    return {
      bookedAt: parseBankDate(cols[date]),
      direction: signed > 0 ? "credit" : "debit",
      amountMinor: Math.abs(signed),
      currency: cc,
      variableSymbol: symbol,
      counterpartyAccount: cols[account]?.trim() ?? "",
      counterpartyName: cols[name]?.trim() ?? "",
      note: cols[note]?.trim() ?? "",
    };
  });
}

/** Quoted delimiters, escaped quotes and multiline cells; reject truncated input. */
function parseCsvRecords(text: string): string[][] {
  const sep = text.split(/\r?\n/, 1)[0].includes(";") ? ";" : ",";
  const records: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      if (quoted && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else quoted = !quoted;
    } else if (!quoted && (c === sep || c === "\n")) {
      row.push(cell.replace(/\r$/, ""));
      cell = "";
      if (c === "\n") {
        if (row.some((v) => v.trim())) records.push(row);
        row = [];
      }
    } else cell += c;
  }
  if (quoted) throw new Error("CSV obsahuje neuzavřené uvozovky.");
  row.push(cell.replace(/\r$/, ""));
  if (row.some((v) => v.trim())) records.push(row);
  return records;
}

export interface InboxExtractedData {
  supplierName: string;
  supplierIco: string;
  supplierDic?: string;
  externalNumber: string;
  variableSymbol: string;
  issueDate: string;
  duzp?: string;
  dueDate: string;
  subtotalMinor?: number;
  vatTotalMinor?: number;
  totalMinor: number;
  currency: string;
  exchangeRate?: string;
  exchangeRateAmount?: number;
  vatApplicable?: boolean;
  isCreditNote?: boolean;
  isPaidAdvanceTaxDoc?: boolean;
  description: string;
  items?: Array<{
    description: string;
    quantityMilli: number;
    unit: string;
    unitPriceMinor: number;
    vatRate: number;
  }>;
}

const isdocXmlParser = new XMLParser({
  ignoreAttributes: false,
  removeNSPrefix: true,
  parseTagValue: false,
  trimValues: true,
});

function asArray<T>(val: T | T[] | undefined | null): T[] {
  if (val === undefined || val === null) return [];
  return Array.isArray(val) ? val : [val];
}

function asStr(val: unknown): string {
  if (typeof val === "string") return val.trim();
  if (typeof val === "number") return String(val);
  if (val && typeof val === "object" && "#text" in (val as Record<string, unknown>)) {
    return String((val as Record<string, unknown>)["#text"] ?? "").trim();
  }
  return "";
}

/**
 * Vytěží strukturované fakturační údaje z ISDOC XML (pomocí XML parseru) nebo z textu v Inboxu.
 */
export function extractDocumentMetadata(filename: string, rawText: string): InboxExtractedData {
  const today = todayIso();
  const res: InboxExtractedData = {
    supplierName: "",
    supplierIco: "",
    supplierDic: "",
    externalNumber: "",
    variableSymbol: "",
    issueDate: today,
    duzp: today,
    dueDate: today,
    totalMinor: 0,
    currency: "CZK",
    description: filename.replace(/\.[^.]+$/, ""),
  };

  // 1. Strukturované vytěžení ISDOC XML (bez regexových zkratek a s podporou cizích měn i DPH)
  if (rawText.includes("<Invoice") && rawText.toLowerCase().includes("isdoc")) {
    try {
      const parsed = isdocXmlParser.parse(rawText) as { Invoice?: Record<string, unknown> };
      const inv = parsed.Invoice;
      if (inv && typeof inv === "object") {
        res.externalNumber = asStr(inv.ID);
        res.issueDate = asStr(inv.IssueDate) || today;
        res.duzp = asStr(inv.TaxPointDate) || res.issueDate;
        const foreignCurrency = asStr(inv.ForeignCurrencyCode).toUpperCase();
        const localCurrency = asStr(inv.LocalCurrencyCode).toUpperCase() || "CZK";
        const isForeign = Boolean(foreignCurrency && foreignCurrency !== localCurrency);
        res.currency = isForeign ? foreignCurrency : localCurrency;
        res.exchangeRate = asStr(inv.CurrRate) || "1";
        res.exchangeRateAmount = Math.max(1, Number(asStr(inv.RefCurrRate)) || 1);
        res.vatApplicable = asStr(inv.VATApplicable).toLowerCase() !== "false";

        const supplierParty = (inv.AccountingSupplierParty as Record<string, unknown> | undefined)
          ?.Party as Record<string, unknown> | undefined;
        if (supplierParty) {
          res.supplierName = asStr(
            (supplierParty.PartyName as Record<string, unknown> | undefined)?.Name,
          );
          res.supplierIco = asStr(
            (supplierParty.PartyIdentification as Record<string, unknown> | undefined)?.ID,
          );
          const taxSchemes = asArray(
            supplierParty.PartyTaxScheme as Record<string, unknown> | Array<Record<string, unknown>>,
          );
          const vatScheme = taxSchemes.find((s) => asStr(s.TaxScheme).toUpperCase() === "VAT") ?? taxSchemes[0];
          if (vatScheme) res.supplierDic = asStr(vatScheme.CompanyID);
        }

        const docTypeCode = asStr(inv.DocumentType);
        const isCreditNote = docTypeCode === "2" || docTypeCode === "6";
        const isPaidAdvanceTaxDoc = docTypeCode === "5";
        res.isCreditNote = isCreditNote;
        res.isPaidAdvanceTaxDoc = isPaidAdvanceTaxDoc;

        let creditHeaderWasPositive = false;
        const lmt = inv.LegalMonetaryTotal as Record<string, unknown> | undefined;
        if (lmt) {
          const payableRaw = isForeign
            ? asStr(lmt.PayableAmountCurr) || asStr(lmt.PayableAmount)
            : asStr(lmt.PayableAmount);
          const taxInclRaw = isForeign
            ? asStr(lmt.TaxInclusiveAmountCurr) || asStr(lmt.TaxInclusiveAmount)
            : asStr(lmt.TaxInclusiveAmount);
          const paidDepRaw = isForeign
            ? asStr(lmt.PaidDepositsAmountCurr) || asStr(lmt.PaidDepositsAmount)
            : asStr(lmt.PaidDepositsAmount);
          const subRaw = isForeign
            ? asStr(lmt.TaxExclusiveAmountCurr) || asStr(lmt.TaxExclusiveAmount)
            : asStr(lmt.TaxExclusiveAmount);

          const payableMinor = payableRaw ? parseCzechAmountToMinor(payableRaw) : 0;
          const taxInclMinor = taxInclRaw ? parseCzechAmountToMinor(taxInclRaw) : 0;
          const paidDepMinor = paidDepRaw ? parseCzechAmountToMinor(paidDepRaw) : 0;
          // Daňový doklad k přijaté platbě (DocumentType 5) má PayableAmount=0 a hodnotu v TaxInclusiveAmount / PaidDepositsAmount
          const resolvedTotal =
            isPaidAdvanceTaxDoc || (payableMinor === 0 && paidDepMinor > 0 && taxInclMinor !== 0)
              ? taxInclMinor || paidDepMinor
              : payableRaw
                ? payableMinor
                : taxInclMinor;

          creditHeaderWasPositive = isCreditNote && resolvedTotal > 0;
          res.totalMinor = creditHeaderWasPositive ? -resolvedTotal : resolvedTotal;
          if (subRaw) {
            const subMinor = parseCzechAmountToMinor(subRaw);
            res.subtotalMinor = creditHeaderWasPositive ? -subMinor : subMinor;
          }
        }

        const taxTotal = inv.TaxTotal as Record<string, unknown> | undefined;
        if (taxTotal) {
          const vatRaw = isForeign
            ? asStr(taxTotal.TaxAmountCurr) || asStr(taxTotal.TaxAmount)
            : asStr(taxTotal.TaxAmount);
          if (vatRaw) {
            const vatMinor = parseCzechAmountToMinor(vatRaw);
            res.vatTotalMinor = isCreditNote && vatMinor > 0 ? -vatMinor : vatMinor;
          }
        }

        const payList = asArray(
          (inv.PaymentMeans as Record<string, unknown> | undefined)?.Payment as
            | Record<string, unknown>
            | Array<Record<string, unknown>>,
        );
        const details = payList[0]?.Details as Record<string, unknown> | undefined;
        if (details) {
          res.dueDate = asStr(details.PaymentDueDate) || res.issueDate;
          res.variableSymbol =
            asStr(details.VariableSymbol) || res.externalNumber.replace(/\D/g, "").slice(0, 10);
        } else {
          res.variableSymbol = res.externalNumber.replace(/\D/g, "").slice(0, 10);
        }

        const rawLines = asArray(
          (inv.InvoiceLines as Record<string, unknown> | undefined)?.InvoiceLine as
            | Record<string, unknown>
            | Array<Record<string, unknown>>,
        );
        if (rawLines.length > 0) {
          res.items = rawLines.map((line) => {
            const desc =
              asStr((line.Item as Record<string, unknown> | undefined)?.Description) ||
              asStr(line.Note) ||
              "Položka z ISDOC";
            const qtyEl = line.InvoicedQuantity as Record<string, unknown> | string | undefined;
            const qtyNum = Number(asStr(qtyEl).replace(",", ".")) || 1;
            const unit =
              qtyEl && typeof qtyEl === "object" && "@_unitCode" in qtyEl
                ? String(qtyEl["@_unitCode"] || "ks")
                : "ks";
            const lineNetStr = isForeign
              ? asStr(line.LineExtensionAmountCurr) || asStr(line.LineExtensionAmount)
              : asStr(line.LineExtensionAmount);
            const lineNetMinor = lineNetStr ? parseCzechAmountToMinor(lineNetStr) : 0;
            const rawUnitPriceMinor =
              qtyNum !== 0 ? Math.round(lineNetMinor / Math.abs(qtyNum)) : parseCzechAmountToMinor(asStr(line.UnitPrice));
            // U ISDOC A.6 dobropisu s kladným součtem otočíme znaménko VŠECH řádků (včetně záporných zápočtových řádků: +60 +40 -20 -> -60 -40 +20 = -80)
            const unitPriceMinor = creditHeaderWasPositive ? -rawUnitPriceMinor : rawUnitPriceMinor;
            const rateNum =
              Number(
                asStr(
                  (line.ClassifiedTaxCategory as Record<string, unknown> | undefined)?.Percent,
                ),
              ) || 0;
            return {
              description: desc,
              quantityMilli: Math.max(1, Math.round(Math.abs(qtyNum) * 1000)),
              unit,
              unitPriceMinor,
              vatRate: rateNum === 12 || rateNum === 21 ? rateNum : 0,
            };
          });
          res.description = res.items[0]?.description || res.description;
        }
        return res;
      }
    } catch {
      // Fallback na textovou heuristiku, pokud XML nebylo well-formed
    }
  }

  // 2. Obecná textová heuristika (IČO, VS, datum, částka)
  const icoMatch = rawText.match(/(?:IČO?|IC)\s*[:.]?\s*(\d{8})/i);
  if (icoMatch && validateIco(icoMatch[1]).valid) {
    res.supplierIco = icoMatch[1];
  }
  const vsMatch = rawText.match(/(?:VS|variabiln[íi]\s*symbol)\s*[:.]?\s*(\d{4,10})/i);
  if (vsMatch) res.variableSymbol = vsMatch[1];

  const amountMatch = rawText.match(
    /(?:celkem|k\s*[úu]hrad[ěe]|total)\s*[:.]?\s*([\d\s]+[,.]\d{2}|\d[\d\s]*)/i,
  );
  if (amountMatch) res.totalMinor = parseCzechAmountToMinor(amountMatch[1]);

  return res;
}
