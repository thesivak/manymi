/**
 * Čistá pravidla pro automatické párování bankovních pohybů a import výpisů (CSV)
 * a heuristické vytěžení údajů dokladu z nahraných souborů v Inboxu (ISDOC XML / text).
 */

import { parseCzechAmountToMinor } from "./money";
import { validateIco } from "./czech";
import { parseBankDate } from "./bank-matching";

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
  const headers = records[0].map((h) => h.trim().normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase());
  const column = (pattern: RegExp) => headers.findIndex((h) => pattern.test(h));
  const preferredDates = headers.flatMap((h, i) => /^(datum )?(zauctovani|pripsani)$/.test(h) ? [i] : []);
  const genericDates = headers.flatMap((h, i) => /^(datum|date)$/.test(h) ? [i] : []);
  const dates = preferredDates.length ? preferredDates : genericDates;
  if (dates.length !== 1) throw new Error("CSV nemá jednoznačné datum zaúčtování/připsání.");
  const date = dates[0];
  const amount = column(/castka|amount|objem/);
  const currency = column(/mena|currency/);
  const vs = column(/^(vs|variabilni symbol)$/);
  const account = column(/^(protiucet|cislo protiuctu|counterparty account)$/);
  const name = column(/nazev|partner|jmeno/);
  const note = column(/poznam|zprava|note/);
  if (date < 0 || amount < 0 || currency < 0) throw new Error("CSV musí obsahovat datum, částku a měnu.");
  return records.slice(1).map((cols, index) => {
    if (cols.length !== headers.length) throw new Error(`CSV řádek ${index + 2}: nesouhlasí počet sloupců.`);
    const raw = cols[amount].replace(/[\s\u00a0\u202f]/g, "");
    if (!/^[+-]?\d+(?:[.,]\d{1,2})?$/.test(raw)) throw new Error(`CSV řádek ${index + 2}: neplatná částka.`);
    const signed = parseCzechAmountToMinor(raw);
    if (!Number.isSafeInteger(signed) || !signed) throw new Error("CSV obsahuje nulovou nebo neplatnou částku.");
    const cc = cols[currency].trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(cc)) throw new Error("CSV obsahuje neplatnou měnu.");
    const symbol = cols[vs]?.trim() ?? "";
    if (symbol && !/^\d{1,10}$/.test(symbol)) throw new Error("CSV obsahuje neplatný VS.");
    return {
      bookedAt: parseBankDate(cols[date]), direction: signed > 0 ? "credit" : "debit",
      amountMinor: Math.abs(signed), currency: cc, variableSymbol: symbol,
      counterpartyAccount: cols[account]?.trim() ?? "", counterpartyName: cols[name]?.trim() ?? "",
      note: cols[note]?.trim() ?? "",
    };
  });
}

/** Quoted delimiters, escaped quotes and multiline cells; reject truncated input. */
function parseCsvRecords(text: string): string[][] {
  const sep = text.split(/\r?\n/, 1)[0].includes(";") ? ";" : ",";
  const records: string[][] = [];
  let row: string[] = [], cell = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      if (quoted && text[i + 1] === '"') { cell += '"'; i++; }
      else quoted = !quoted;
    } else if (!quoted && (c === sep || c === "\n")) {
      row.push(cell.replace(/\r$/, "")); cell = "";
      if (c === "\n") { if (row.some((v) => v.trim())) records.push(row); row = []; }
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
  externalNumber: string;
  variableSymbol: string;
  issueDate: string;
  dueDate: string;
  totalMinor: number;
  currency: string;
  description: string;
}

/**
 * Vytěží strukturované fakturační údaje z ISDOC XML nebo textového/PDF obsahu v Inboxu.
 */
export function extractDocumentMetadata(
  filename: string,
  rawText: string,
): InboxExtractedData {
  const today = new Date().toISOString().slice(0, 10);
  const res: InboxExtractedData = {
    supplierName: "",
    supplierIco: "",
    externalNumber: "",
    variableSymbol: "",
    issueDate: today,
    dueDate: today,
    totalMinor: 0,
    currency: "CZK",
    description: filename.replace(/\.[^.]+$/, ""),
  };

  // 1. ISDOC XML extraction
  if (rawText.includes("<Invoice") && rawText.includes("isdoc")) {
    const tag = (name: string) => {
      const m = rawText.match(new RegExp(`<${name}[^>]*>([^<]+)</${name}>`, "i"));
      return m ? m[1].trim() : "";
    };
    res.externalNumber = tag("ID");
    res.variableSymbol = tag("VariableSymbol") || res.externalNumber.replace(/\D/g, "").slice(0, 10);
    res.issueDate = tag("IssueDate") || today;
    res.dueDate = tag("PaymentDueDate") || res.issueDate;
    res.currency = tag("LocalCurrencyCode") || "CZK";
    const payable = tag("PayableAmount") || tag("TaxInclusiveAmount");
    if (payable) res.totalMinor = parseCzechAmountToMinor(payable);
    const supBlock = rawText.match(/<AccountingSupplierParty>[\s\S]*?<\/AccountingSupplierParty>/i)?.[0] ?? "";
    const supName = supBlock.match(/<Name>([^<]+)<\/Name>/i)?.[1]?.trim();
    const supIco = supBlock.match(/<ID>(\d{8})<\/ID>/i)?.[1]?.trim();
    if (supName) res.supplierName = supName;
    if (supIco) res.supplierIco = supIco;
    const lineDesc = rawText.match(/<Description>([^<]+)<\/Description>/i)?.[1]?.trim();
    if (lineDesc) res.description = lineDesc;
    return res;
  }

  // 2. Generic text heuristic (IČO, VS, datum, částka)
  const icoMatch = rawText.match(/(?:IČO?|IC)\s*[:.]?\s*(\d{8})/i);
  if (icoMatch && validateIco(icoMatch[1]).valid) {
    res.supplierIco = icoMatch[1];
  }
  const vsMatch = rawText.match(/(?:VS|variabiln[íi]\s*symbol)\s*[:.]?\s*(\d{4,10})/i);
  if (vsMatch) res.variableSymbol = vsMatch[1];

  const amountMatch = rawText.match(/(?:celkem|k\s*[úu]hrad[ěe]|total)\s*[:.]?\s*([\d\s]+[,.]\d{2}|\d[\d\s]*)/i);
  if (amountMatch) res.totalMinor = parseCzechAmountToMinor(amountMatch[1]);

  return res;
}
