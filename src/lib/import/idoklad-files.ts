import { unzipSync } from "fflate";
import { XMLParser } from "fast-xml-parser";
import {
  czechAccountToIban,
  extractVariableSymbol,
  todayIso,
  type NumberPattern,
} from "@/lib/domain/czech";
import { advanceRecurringDate } from "@/lib/domain/recurring";
import {
  manymiImportBundleSchema,
  mapPaymentMethod,
  normalizeCurrency,
  normalizeDateIso,
  toMilli,
  toMinor,
  type ImportBankAccount,
  type ImportBankTransaction,
  type ImportCatalogItem,
  type ImportCompany,
  type ImportContact,
  type ImportInvoice,
  type ImportLineItem,
  type ImportPartySnapshot,
  type ImportPurchase,
  type ImportRecurringInvoice,
  type ImportSequence,
  type ManymiImportBundle,
} from "./bundle";
import { detectRecurringFromInvoices, enrichRecurringFromHistory } from "./recurring-detector";

export interface UploadedImportFile {
  name: string;
  bytes: Uint8Array;
}

export interface FileImportCompanyOverride {
  name?: string;
  ico?: string;
  dic?: string;
  vatPayer?: boolean;
  vatPeriod?: "monthly" | "quarterly" | "none";
  street?: string;
  city?: string;
  zip?: string;
  email?: string;
}

type Rec = Record<string, unknown>;

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  removeNSPrefix: true,
  parseTagValue: false,
  trimValues: true,
});

function str(v: unknown, fallback = ""): string {
  if (v == null) return fallback;
  if (typeof v === "object" && "#text" in (v as Rec)) {
    return String((v as Rec)["#text"] ?? fallback).trim();
  }
  return String(v).trim();
}

function asRec(v: unknown): Rec {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : {};
}

function asArr<T = Rec>(v: unknown): T[] {
  if (v == null) return [];
  return Array.isArray(v) ? (v as T[]) : [v as T];
}

/**
 * Decodes XML / CSV bytes respecting UTF-8 BOM, XML encoding="windows-1250" / "iso-8859-2",
 * or UTF-8 fallback.
 */
export function decodeTextSmart(bytes: Uint8Array): string {
  // Check UTF-8 BOM
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder("utf-8").decode(bytes.subarray(3));
  }
  // Sniff XML prolog encoding in ASCII range
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 240));
  const encMatch = head.match(/encoding=["']([^"']+)["']/i);
  const declared = encMatch?.[1]?.toLowerCase() ?? "";
  if (declared.includes("1250") || declared.includes("cp1250")) {
    try {
      return new TextDecoder("windows-1250").decode(bytes);
    } catch {
      // fall through
    }
  }
  if (declared.includes("8859-2") || declared.includes("latin2")) {
    try {
      return new TextDecoder("iso-8859-2").decode(bytes);
    } catch {
      // fall through
    }
  }

  // Try strict UTF-8 first; if invalid UTF-8 sequences exist, decode as Windows-1250 (Czech standard)
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    try {
      return new TextDecoder("windows-1250").decode(bytes);
    } catch {
      return new TextDecoder("utf-8").decode(bytes);
    }
  }
}

// ---------- Lightweight OOXML (.xlsx) Reader (fflate + fast-xml-parser) ----------

function colLettersToIndex(col: string): number {
  let idx = 0;
  for (let i = 0; i < col.length; i++) {
    idx = idx * 26 + (col.charCodeAt(i) - 64);
  }
  return idx - 1;
}

/** Limity rozbalování (ochrana proti ZIP bombě): celková velikost a počet souborů. */
const MAX_UNZIPPED_BYTES = 100 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 5000;

// Exporty iDokladu mají desítky sloupců; nižší stropy brání nafouknutí řídkých řádků v paměti.
const MAX_XLSX_COLUMNS = 512;
const MAX_XLSX_ROWS = 100000;
const MAX_XLSX_CELLS = 2_000_000;

/** Překročený limit importu: celý import odmítneme, nesmí se tiše zkrátit ani přeskočit. */
export class ImportLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImportLimitError";
  }
}

/** Rozpočet rozbalení sdílený celým importem (i vnořenými ZIPy a XLSX). */
export interface UnzipBudget {
  bytes: number;
  entries: number;
  cells: number;
}

export function newUnzipBudget(): UnzipBudget {
  return { bytes: 0, entries: 0, cells: 0 };
}

export function safeUnzip(bytes: Uint8Array, budget: UnzipBudget = newUnzipBudget()): Record<string, Uint8Array> {
  return unzipSync(bytes, {
    filter: (file) => {
      budget.entries += 1;
      budget.bytes += file.originalSize;
      if (budget.entries > MAX_ZIP_ENTRIES || budget.bytes > MAX_UNZIPPED_BYTES) {
        throw new ImportLimitError("Archiv je po rozbalení příliš velký.");
      }
      return true;
    },
  });
}

export function parseXlsxSheets(
  bytes: Uint8Array,
  budget: UnzipBudget = newUnzipBudget(),
): Array<{ name: string; rows: string[][] }> {
  const files = safeUnzip(bytes, budget);
  const decoder = new TextDecoder("utf-8");

  // Shared strings table
  const sharedStrings: string[] = [];
  const ssFile = files["xl/sharedStrings.xml"];
  if (ssFile) {
    const parsed = xmlParser.parse(decoder.decode(ssFile)) as Rec;
    const sst = asRec(parsed.sst);
    for (const si of asArr(sst.si)) {
      if (typeof si === "string") {
        sharedStrings.push(si);
      } else if (si.t != null) {
        sharedStrings.push(str(si.t));
      } else if (si.r) {
        const joined = asArr(si.r)
          .map((run) => str(run.t))
          .join("");
        sharedStrings.push(joined);
      } else {
        sharedStrings.push("");
      }
    }
  }

  // Sheet names from workbook.xml
  const sheetNames: string[] = [];
  const wbFile = files["xl/workbook.xml"];
  if (wbFile) {
    const wb = asRec(asRec(xmlParser.parse(decoder.decode(wbFile))).workbook);
    const sheets = asArr(asRec(wb.sheets).sheet);
    for (const sh of sheets) {
      sheetNames.push(str(sh["@_name"]) || `Sheet${sheetNames.length + 1}`);
    }
  }

  const sheetPaths = Object.keys(files)
    .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
    .sort((a, b) => {
      const na = Number(a.match(/sheet(\d+)\.xml/i)?.[1] ?? 0);
      const nb = Number(b.match(/sheet(\d+)\.xml/i)?.[1] ?? 0);
      return na - nb;
    });

  const sheetsOut: Array<{ name: string; rows: string[][] }> = [];
  sheetPaths.forEach((sp, sheetIdx) => {
    const xml = decoder.decode(files[sp]);
    const ws = asRec(asRec(xmlParser.parse(xml)).worksheet);
    const rawRows = asArr(asRec(ws.sheetData).row);
    const rows: string[][] = [];

    if (rawRows.length > MAX_XLSX_ROWS) {
      throw new ImportLimitError(`List má víc než ${MAX_XLSX_ROWS} řádků — rozdělte ho prosím na menší soubory.`);
    }
    for (const row of rawRows) {
      const cells = asArr(row.c);
      const outRow: string[] = [];
      for (const c of cells) {
        const ref = str(c["@_r"]);
        const colLetters = ref.replace(/\d+/g, "");
        const colIdx = colLetters ? colLettersToIndex(colLetters) : outRow.length;
        // Excel má nejvýš 16 384 sloupců; vyšší odkaz (např. ZZZZZZ1) by alokoval obří řádek.
        if (colIdx < 0 || colIdx >= MAX_XLSX_COLUMNS) {
          throw new ImportLimitError(`Tabulka má víc než ${MAX_XLSX_COLUMNS} sloupců — takový soubor neumíme importovat.`);
        }
        const cellType = str(c["@_t"]);
        let value = "";

        if (cellType === "s") {
          const ssIdx = Number(str(c.v));
          value = Number.isFinite(ssIdx) ? (sharedStrings[ssIdx] ?? "") : "";
        } else if (cellType === "inlineStr") {
          const isObj = asRec(c.is);
          value =
            isObj.t != null
              ? str(isObj.t)
              : asArr(isObj.r)
                  .map((r) => str(r.t))
                  .join("");
        } else if (cellType === "b") {
          value = str(c.v) === "1" ? "true" : "false";
        } else {
          value = str(c.v);
        }

        budget.cells += colIdx + 1 - Math.min(outRow.length, colIdx + 1);
        if (budget.cells > MAX_XLSX_CELLS) throw new ImportLimitError("Tabulka je pro import příliš velká.");
        while (outRow.length < colIdx) outRow.push("");
        outRow[colIdx] = value;
      }
      if (outRow.some((cell) => cell.trim() !== "")) {
        rows.push(outRow);
      }
    }

    sheetsOut.push({
      name: sheetNames[sheetIdx] ?? `Sheet${sheetIdx + 1}`,
      rows,
    });
  });

  return sheetsOut;
}

// ---------- RFC-4180 CSV Parser ----------

export function parseCsvTable(text: string): string[][] {
  const clean = text.replace(/^\uFEFF/, "");
  const firstLine = clean.split(/\r?\n/)[0] ?? "";
  const semiCount = (firstLine.match(/;/g) ?? []).length;
  const commaCount = (firstLine.match(/,/g) ?? []).length;
  const tabCount = (firstLine.match(/\t/g) ?? []).length;
  const sep = tabCount > semiCount && tabCount > commaCount ? "\t" : semiCount >= commaCount ? ";" : ",";

  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"' && clean[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === sep) {
      row.push(cell.trim());
      cell = "";
    } else if (ch === "\r" && clean[i + 1] === "\n") {
      row.push(cell.trim());
      if (row.some((c) => c !== "")) rows.push(row);
      row = [];
      cell = "";
      i += 1;
    } else if (ch === "\n") {
      row.push(cell.trim());
      if (row.some((c) => c !== "")) rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  row.push(cell.trim());
  if (row.some((c) => c !== "")) rows.push(row);
  return rows;
}

// ---------- Header Normalization for Tabular iDoklad XLSX / CSV ----------

function normHeader(s: string): string {
  return s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function findCol(headers: string[], patterns: RegExp[]): number {
  for (const pat of patterns) {
    const idx = headers.findIndex((h) => pat.test(h));
    if (idx >= 0) return idx;
  }
  return -1;
}

function parseCzechIntervalText(raw: string): {
  frequency: ImportRecurringInvoice["frequency"];
  intervalCount: number;
} {
  const s = normHeader(raw);
  const numMatch = s.match(/(\d+)/);
  const n = numMatch ? Math.max(1, Number(numMatch[1])) : 1;

  if (s.includes("den")) return { frequency: "daily", intervalCount: n };
  if (s.includes("tyd")) return { frequency: "weekly", intervalCount: n };
  if (s.includes("kvart") || s.includes("ctvrt")) return { frequency: "quarterly", intervalCount: n };
  if (s.includes("rok") || s.includes("roc") || s.includes("let")) {
    return { frequency: "yearly", intervalCount: n };
  }
  return { frequency: "monthly", intervalCount: n };
}

function parseTableIntoAccumulator(
  rows: string[][],
  sourceLabel: string,
  acc: MutableImportAcc,
) {
  if (rows.length < 2) return;
  const headers = rows[0].map(normHeader);
  const dataRows = rows.slice(1);
  const has = (re: RegExp) => headers.some((h) => re.test(h));
  const val = (row: string[], idx: number) => (idx >= 0 ? (row[idx] ?? "").trim() : "");

  // 1. Recurring invoices table (iDoklad /RecurringInvoice export)
  if (has(/nazev vzoru|opakovat kazdy|periodicita|naposledy vystaveno/)) {
    const cName = findCol(headers, [/nazev vzoru/, /^nazev$/]);
    const cDesc = findCol(headers, [/^popis$/]);
    const cCust = findCol(headers, [/odberatel/, /firma/, /partner/]);
    const cIco = findCol(headers, [/^ic$/, /^ico$/]);
    const cPeriod = findCol(headers, [/opakovat/, /periodicita/, /interval/]);
    const cLast = findCol(headers, [/naposledy vystaveno/, /posledni vystaveni/]);
    const cNext = findCol(headers, [/pristi/, /dalsi vystaveni/]);
    const cStatus = findCol(headers, [/^stav$/]);
    const cSub = findCol(headers, [/cena bez dph/, /bez dph/, /zaklad/]);
    const cTot = findCol(headers, [/cena s dph/, /s dph/, /celkem/]);
    const cCurr = findCol(headers, [/^mena$/]);
    const cDocType = findCol(headers, [/typ dokladu/, /typ faktury/]);

    dataRows.forEach((row, idx) => {
      const name = val(row, cName) || val(row, cDesc);
      if (!name) return;
      const custName = val(row, cCust) || "Odběratel";
      const { frequency, intervalCount } = parseCzechIntervalText(val(row, cPeriod));
      const lastRaw = val(row, cLast);
      const hasLast = Boolean(lastRaw) && !normHeader(lastRaw).includes("nikdy");
      const lastDate = hasLast ? normalizeDateIso(lastRaw) : null;
      const nextRaw = val(row, cNext);
      const nextRunDate = nextRaw
        ? normalizeDateIso(nextRaw)
        : advanceRecurringDate(lastDate ?? todayIso(), frequency, intervalCount, false);

      const totalCell = val(row, cTot) || val(row, cSub);
      const currency = normalizeCurrency(
        val(row, cCurr) || (totalCell.includes("EUR") ? "EUR" : "CZK"),
      );
      const subtotalMinor = toMinor(val(row, cSub));
      const totalMinor = toMinor(val(row, cTot)) || subtotalMinor;
      const vatMinor = Math.max(0, totalMinor - subtotalMinor);
      const vatRate =
        subtotalMinor > 0 && vatMinor > 0 ? Math.round((vatMinor / subtotalMinor) * 100) : 0;

      const statusText = normHeader(val(row, cStatus));
      const active = !statusText.includes("pozastav") && !statusText.includes("ukonc") && !statusText.includes("neaktiv");
      const docType: "invoice" | "proforma" = normHeader(val(row, cDocType)).includes("zaloh")
        ? "proforma"
        : "invoice";

      acc.recurringInvoices.push({
        externalId: `file-rec:${sourceLabel}:${idx + 1}`,
        name,
        docType,
        sequenceExternalId: null,
        contactExternalId: null,
        customer: {
          name: custName,
          ico: val(row, cIco),
          dic: "",
          vatPayer: vatMinor > 0,
          street: "",
          city: "",
          zip: "",
          country: "Česká republika",
          email: "",
          phone: "",
          registryNote: "",
        },
        orderNumber: "",
        description: val(row, cDesc) || name,
        frequency,
        intervalCount,
        startDate: lastDate ?? todayIso(),
        nextRunDate,
        issueLastDayOfMonth: false,
        endMode: "never",
        endDate: null,
        maxOccurrences: null,
        issuedCount: hasLast ? 1 : 0,
        duzpMode: "issue_date",
        dueDays: 14,
        paymentMethod: "bank_transfer",
        bankAccountExternalId: null,
        constantSymbol: "0308",
        currency,
        vatMode: vatMinor > 0 ? "standard" : "non_vat",
        priceType: "without_vat",
        printLanguage: "cs",
        discountPercent: 0,
        items: [
          {
            description: val(row, cDesc) || name,
            quantityMilli: 1000,
            unit: "ks",
            unitPriceMinor: subtotalMinor || totalMinor,
            priceType: "without_vat",
            catalogExternalId: null,
            vatRate,
            subtotalMinor: subtotalMinor || totalMinor,
            vatMinor,
            totalMinor,
          },
        ],
        noteBefore: "",
        noteAfter: "",
        internalNote: `Importováno ze souboru ${sourceLabel}`,
        tags: [],
        sendEmail: false,
        sendCopyToSelf: false,
        sendToAccountant: false,
        sendToOtherEmails: "",
        active,
        lastRunAt: lastDate ? `${lastDate}T00:00:00.000Z` : null,
        detectedFromHistory: false,
        detectionConfidence: "exact",
        matchedInvoiceExternalIds: [],
      });
    });
    return;
  }

  // 2. Bank movements table (iDoklad /BankStatement export)
  if (has(/datum pohybu|smer pohybu|pohyb/) && has(/castka/)) {
    const cDir = findCol(headers, [/^pohyb$/, /smer/]);
    const cVs = findCol(headers, [/var symbol/, /^vs$/, /variabilni/]);
    const cPartner = findCol(headers, [/partner/, /protiucet/, /nazev/]);
    const cDate = findCol(headers, [/datum pohybu/, /^datum$/]);
    const cAmt = findCol(headers, [/castka celkem/, /castka/]);
    const cCurr = findCol(headers, [/^mena$/]);
    const cNote = findCol(headers, [/popis/, /poznamka/, /cislo dokladu/]);

    dataRows.forEach((row, idx) => {
      const amtRaw = val(row, cAmt);
      const minor = toMinor(amtRaw);
      if (minor === 0) return;
      const dirText = normHeader(val(row, cDir));
      const direction: "credit" | "debit" =
        dirText.includes("vydaj") || dirText.includes("debit") || minor < 0 ? "debit" : "credit";
      acc.bankTransactions.push({
        externalId: `file-bank:${sourceLabel}:${idx + 1}`,
        bankAccountExternalId: null,
        direction,
        amountMinor: Math.abs(minor),
        currency: normalizeCurrency(val(row, cCurr) || (amtRaw.includes("EUR") ? "EUR" : "CZK")),
        bookedAt: normalizeDateIso(val(row, cDate)),
        counterpartyName: val(row, cPartner),
        counterpartyAccount: "",
        variableSymbol: val(row, cVs),
        note: val(row, cNote),
        matchStatus: "unmatched",
        matchedInvoiceExternalId: null,
        matchedPurchaseExternalId: null,
      });
    });
    return;
  }

  // 3. Catalog / Price list table (iDoklad /PriceList export)
  if (has(/nazev polozky|stav skladu|katalogove cislo|sku|ean/)) {
    const cName = findCol(headers, [/nazev polozky/, /^nazev$/]);
    const cSku = findCol(headers, [/kod/, /sku/, /katalogove/]);
    const cEan = findCol(headers, [/ean/, /carovy/]);
    const cUnit = findCol(headers, [/jednotka/, /^mj$/]);
    const cPrice = findCol(headers, [/cena bez dph/, /jednotkova cena/, /^cena$/]);
    const cVat = findCol(headers, [/dph/, /sazba/]);
    const cStock = findCol(headers, [/stav skladu/, /sklad/]);
    const cCurr = findCol(headers, [/^mena$/]);

    dataRows.forEach((row, idx) => {
      const name = val(row, cName);
      if (!name) return;
      const stockRaw = val(row, cStock);
      const vatNum = Number(val(row, cVat).replace(/[^\d]/g, "")) || 21;
      acc.catalogItems.push({
        externalId: `file-cat:${sourceLabel}:${idx + 1}`,
        name,
        sku: val(row, cSku),
        ean: val(row, cEan),
        unit: val(row, cUnit) || "ks",
        unitPriceMinor: toMinor(val(row, cPrice)),
        priceType: "without_vat",
        vatRate: vatNum,
        currency: normalizeCurrency(val(row, cCurr) || "CZK"),
        trackStock: stockRaw !== "" && stockRaw !== "-",
        stockQuantityMilli: toMilli(stockRaw || 0, 0),
        note: "",
      });
    });
    return;
  }

  // 4. Received invoices (Purchases) table
  if (has(/dodavatel/) && has(/cislo dokladu|splatnost|prijato/)) {
    const cNum = findCol(headers, [/cislo dokladu/, /^cislo$/]);
    const cExt = findCol(headers, [/ext/, /externi/]);
    const cVs = findCol(headers, [/var symbol/, /^vs$/, /variabilni/]);
    const cDesc = findCol(headers, [/^popis$/]);
    const cSup = findCol(headers, [/dodavatel/]);
    const cRec = findCol(headers, [/prijato/, /datum prijeti/]);
    const cIss = findCol(headers, [/vystaveno/, /datum vystaveni/]);
    const cDue = findCol(headers, [/splatnost/]);
    const cSub = findCol(headers, [/cena bez dph/, /bez dph/, /zaklad/]);
    const cTot = findCol(headers, [/cena s dph/, /s dph/, /celkem/]);
    const cCurr = findCol(headers, [/^mena$/]);
    const cStatus = findCol(headers, [/^stav$/]);

    dataRows.forEach((row, idx) => {
      const number = val(row, cNum) || `DF-IMP-${idx + 1}`;
      const supName = val(row, cSup) || "Dodavatel";
      const sub = toMinor(val(row, cSub));
      const totRaw = val(row, cTot) || val(row, cSub);
      const tot = toMinor(totRaw) || sub;
      const vat = Math.max(0, tot - sub);
      const issueDate = normalizeDateIso(val(row, cIss) || val(row, cRec));
      const receivedDate = normalizeDateIso(val(row, cRec) || issueDate, issueDate);
      const dueDate = normalizeDateIso(val(row, cDue) || issueDate, issueDate);
      const statusNorm = normHeader(val(row, cStatus));
      const isPaid = statusNorm.includes("uhraz") && !statusNorm.includes("neuhraz");

      acc.purchases.push({
        externalId: `file-pur:${sourceLabel}:${number}:${idx}`,
        docType: "received_invoice",
        number,
        externalNumber: val(row, cExt),
        supplierExternalId: null,
        supplier: {
          name: supName,
          ico: "",
          dic: "",
          vatPayer: vat > 0,
          street: "",
          city: "",
          zip: "",
          country: "Česká republika",
          email: "",
          phone: "",
          registryNote: "",
        },
        description: val(row, cDesc) || number,
        receivedDate,
        issueDate,
        duzp: issueDate,
        dueDate,
        variableSymbol: val(row, cVs) || extractVariableSymbol(number),
        paymentMethod: "bank_transfer",
        currency: normalizeCurrency(val(row, cCurr) || (totRaw.includes("EUR") ? "EUR" : "CZK")),
        vatMode: vat > 0 ? "standard" : "non_vat",
        subtotalMinor: sub || tot,
        vatTotalMinor: vat,
        totalMinor: tot,
        paidMinor: isPaid ? tot : 0,
        paidAt: isPaid ? dueDate : null,
        items: [],
        note: "",
      });
    });
    return;
  }

  // 5. Issued invoices / Proforma / Quotes table
  if (has(/cislo dokladu|^cislo$/) && has(/odberatel|vystaveno|splatnost|cena/)) {
    const cNum = findCol(headers, [/cislo dokladu/, /^cislo$/]);
    const cType = findCol(headers, [/typ dokladu/, /^typ$/]);
    const cStatus = findCol(headers, [/^stav$/]);
    const cDesc = findCol(headers, [/^popis$/]);
    const cCust = findCol(headers, [/odberatel/, /zakaznik/, /partner/, /firma/]);
    const cIco = findCol(headers, [/^ico$/, /^ic$/]);
    const cDic = findCol(headers, [/^dic$/]);
    const cIss = findCol(headers, [/vystaveno/, /datum vystaveni/]);
    const cDuzp = findCol(headers, [/duzp/]);
    const cDue = findCol(headers, [/splatnost/, /platnost/]);
    const cVs = findCol(headers, [/var symbol/, /^vs$/, /variabilni/]);
    const cCurr = findCol(headers, [/^mena$/]);
    const cSub = findCol(headers, [/cena bez dph/, /bez dph/, /zaklad/]);
    const cVat = findCol(headers, [/^dph$/]);
    const cTot = findCol(headers, [/cena s dph/, /s dph/, /celkem/]);
    const cPaid = findCol(headers, [/uhrazeno/]);

    dataRows.forEach((row) => {
      const number = val(row, cNum);
      if (!number) return;
      const custName = val(row, cCust) || "Odběratel";
      const issueDate = normalizeDateIso(val(row, cIss));
      const duzp = normalizeDateIso(val(row, cDuzp) || issueDate, issueDate);
      const dueDate = normalizeDateIso(val(row, cDue) || issueDate, issueDate);
      const sub = toMinor(val(row, cSub));
      const totRaw = val(row, cTot) || val(row, cSub);
      const tot = toMinor(totRaw) || sub;
      const vat = cVat >= 0 ? toMinor(val(row, cVat)) : Math.max(0, tot - sub);
      const currency = normalizeCurrency(
        val(row, cCurr) || (totRaw.includes("EUR") ? "EUR" : "CZK"),
      );
      const statusNorm = normHeader(val(row, cStatus));
      const paidExplicit = cPaid >= 0 ? toMinor(val(row, cPaid)) : 0;
      const isPaid =
        paidExplicit > 0 || (statusNorm.includes("uhraz") && !statusNorm.includes("neuhraz"));
      const paidMinor = paidExplicit > 0 ? paidExplicit : isPaid ? tot : 0;

      const typeNorm = normHeader(val(row, cType));
      const docType: ImportInvoice["docType"] =
        typeNorm.includes("zaloh") || number.toUpperCase().startsWith("Z")
          ? "proforma"
          : typeNorm.includes("nabid") || number.toUpperCase().startsWith("CN")
            ? "quote"
            : typeNorm.includes("dobrop")
              ? "credit_note"
              : typeNorm.includes("danov") || number.toUpperCase().startsWith("D8")
                ? "tax_document"
                : "invoice";

      const vatRate = sub > 0 && vat > 0 ? Math.round((vat / sub) * 100) : 0;
      const desc = val(row, cDesc) || `Doklad ${number}`;

      acc.invoices.push({
        externalId: `file-inv:${docType}:${number}`,
        docType,
        number,
        status: statusNorm.includes("storn") ? "cancelled" : "issued",
        quoteStatus: "open",
        description: desc,
        issueDate,
        duzp,
        dueDate,
        paymentMethod: "bank_transfer",
        variableSymbol: val(row, cVs) || extractVariableSymbol(number),
        constantSymbol: "0308",
        orderNumber: "",
        discountPercent: 0,
        currency,
        exchangeRateMilli: 1000,
        printLanguage: currency === "EUR" ? "en" : "cs",
        priceType: "without_vat",
        vatMode: vat > 0 ? "standard" : "non_vat",
        roundToWhole: false,
        showQr: true,
        noteBefore: "",
        noteAfter: "",
        tags: [],
        contactExternalId: null,
        sequenceExternalId: null,
        relatedExternalId: null,
        recurringExternalId: null,
        proformaDeductionMinor: 0,
        exportedAt: null,
        customer: {
          name: custName,
          ico: val(row, cIco),
          dic: val(row, cDic),
          vatPayer: Boolean(val(row, cDic)),
          street: "",
          city: "",
          zip: "",
          country: "Česká republika",
          email: "",
          phone: "",
          registryNote: "",
        },
        subtotalMinor: sub || tot,
        vatTotalMinor: vat,
        roundingMinor: 0,
        totalMinor: tot,
        paidMinor,
        paidAt: paidMinor >= tot && tot > 0 ? dueDate : null,
        items: [
          {
            description: desc,
            quantityMilli: 1000,
            unit: "ks",
            unitPriceMinor: sub || tot,
            priceType: "without_vat",
            catalogExternalId: null,
            vatRate,
            subtotalMinor: sub || tot,
            vatMinor: vat,
            totalMinor: tot,
          },
        ],
      });
    });
    return;
  }

  // 6. Contacts table (iDoklad /Contact export or standard CSV)
  if (has(/firma|nazev|jmeno/) && has(/^ic$|^ico$|email|e mail|mesto|ulice|dic/)) {
    const cName = findCol(headers, [/firma/, /^nazev$/, /jmeno/]);
    const cIco = findCol(headers, [/^ico$/, /^ic$/]);
    const cDic = findCol(headers, [/^dic$/]);
    const cStreet = findCol(headers, [/ulice/]);
    const cCity = findCol(headers, [/mesto/, /obec/]);
    const cZip = findCol(headers, [/psc/]);
    const cCountry = findCol(headers, [/stat/, /zeme/]);
    const cEmail = findCol(headers, [/e mail/, /email/]);
    const cPhone = findCol(headers, [/telefon/, /mobil/]);
    const cWeb = findCol(headers, [/web/, /www/]);
    const cPerson = findCol(headers, [/kontaktni osoba/]);
    const cBank = findCol(headers, [/ucet/, /iban/]);
    const cNote = findCol(headers, [/poznamka/]);

    dataRows.forEach((row, idx) => {
      const name = val(row, cName);
      if (!name) return;
      const ico = val(row, cIco);
      const dic = val(row, cDic);
      acc.contacts.push({
        externalId: `file-contact:${ico || name}:${idx}`,
        name,
        ico,
        dic,
        vatPayer: Boolean(dic),
        street: val(row, cStreet),
        city: val(row, cCity),
        zip: val(row, cZip),
        country: val(row, cCountry) || "Česká republika",
        email: val(row, cEmail),
        phone: val(row, cPhone),
        web: val(row, cWeb),
        contactPerson: val(row, cPerson),
        bankAccount: val(row, cBank),
        deliveryAddress: "",
        defaultDueDays: null,
        defaultDiscountPercent: 0,
        note: val(row, cNote),
      });
    });
    return;
  }

  acc.warnings.push(`Tabulku „${sourceLabel}“ se nepodařilo automaticky rozpoznat (hlavičky: ${rows[0].slice(0, 5).join(", ")}).`);
}

// ---------- Stormware Pohoda XML Parser (iDoklad /Settings/System/Export) ----------

function mapPohodaVatRate(rateVat: string): number {
  const s = rateVat.toLowerCase();
  if (s === "high" || s === "21") return 21;
  if (s === "low" || s === "12" || s === "15") return 12;
  if (s === "third" || s === "10") return 10;
  if (s === "none" || s === "0") return 0;
  const n = Number(s);
  return Number.isFinite(n) ? Math.round(n) : 0;
}

function parsePohodaAddress(addr: Rec): ImportPartySnapshot {
  const dic = str(addr.dic);
  return {
    name: str(addr.company || addr.name),
    ico: str(addr.ico),
    dic,
    vatPayer: Boolean(dic),
    street: str(addr.street),
    city: str(addr.city),
    zip: str(addr.zip),
    country: str(asRec(addr.country).ids || addr.country || "Česká republika"),
    email: str(addr.email),
    phone: str(addr.phone || addr.mobilPhone),
    registryNote: "",
  };
}

function parsePohodaXml(root: Rec, sourceLabel: string, acc: MutableImportAcc) {
  const dataPack = asRec(root.dataPack);
  const packIco = str(dataPack["@_ico"]);
  if (packIco && !acc.company.ico) acc.company.ico = packIco;

  const packItems = asArr(dataPack.dataPackItem);
  for (const item of packItems) {
    // 1. Invoices (issued, proforma, credit note, received)
    if (item.invoice) {
      for (const invObj of asArr(item.invoice)) {
        const header = asRec(invObj.invoiceHeader);
        const detail = asRec(invObj.invoiceDetail);
        const summary = asRec(invObj.invoiceSummary);

        const invType = str(header.invoiceType || "issuedInvoice");
        const number = str(asRec(header.number).numberRequested || header.number || "");
        if (!number) continue;

        const isReceived = invType.toLowerCase().startsWith("received");
        const docType: ImportInvoice["docType"] = invType.toLowerCase().includes("advance")
          ? "proforma"
          : invType.toLowerCase().includes("corrective")
            ? "credit_note"
            : invType.toLowerCase().includes("tax")
              ? "tax_document"
              : "invoice";

        const partnerAddr = parsePohodaAddress(asRec(asRec(header.partnerIdentity).address));
        const myAddrRaw = asRec(asRec(header.myIdentity).address);
        const myAddr = Object.keys(myAddrRaw).length > 0 ? parsePohodaAddress(myAddrRaw) : undefined;

        if (myAddr && myAddr.name && !acc.company.name) {
          acc.company.name = myAddr.name;
          acc.company.ico = myAddr.ico || acc.company.ico;
          acc.company.dic = myAddr.dic || acc.company.dic;
          acc.company.vatPayer = Boolean(myAddr.dic);
          acc.company.street = myAddr.street;
          acc.company.city = myAddr.city;
          acc.company.zip = myAddr.zip;
        }

        // Capture bank account if present
        const accObj = asRec(header.account);
        const accNo = str(accObj.accountNo);
        const bankCode = str(accObj.bankCode);
        if (accNo && !isReceived) {
          const full = bankCode && !accNo.includes("/") ? `${accNo}/${bankCode}` : accNo;
          if (!acc.bankAccounts.some((b) => b.accountNumber === full)) {
            acc.bankAccounts.push({
              externalId: `pohoda-bank:${full}`,
              label: `Účet ${full}`,
              accountNumber: full,
              bankCode,
              iban: czechAccountToIban(full, bankCode),
              swift: "",
              currency: "CZK",
              isDefault: acc.bankAccounts.length === 0,
            });
          }
        }

        // Foreign currency vs Home currency
        const foreignSum = asRec(summary.foreignCurrency);
        const homeSum = asRec(summary.homeCurrency);
        const currCode = normalizeCurrency(asRec(foreignSum.currency).ids || "CZK");
        const isForeign = currCode !== "CZK" && Object.keys(foreignSum).length > 0;
        const rateNum = Number(str(foreignSum.rate || "1").replace(",", ".")) || 1;
        const rateAmt = Number(str(foreignSum.amount || "1").replace(",", ".")) || 1;
        const exchangeRateMilli = isForeign ? Math.max(1, Math.round((rateNum / rateAmt) * 1000)) : 1000;

        // Parse items
        const rawItems = asArr(detail.invoiceItem);
        const items: ImportLineItem[] = rawItems.map((it) => {
          const moneyNode = isForeign && it.foreignCurrency ? asRec(it.foreignCurrency) : asRec(it.homeCurrency);
          const qtyMilli = toMilli(it.quantity ?? 1, 1000);
          const unitPriceMinor = toMinor(moneyNode.unitPrice ?? 0);
          const sub = toMinor(moneyNode.price ?? 0);
          const vat = toMinor(moneyNode.priceVAT ?? 0);
          const tot = toMinor(moneyNode.priceSum ?? 0) || sub + vat;
          const explicitRate = it.percentVAT != null ? Math.round(Number(str(it.percentVAT))) : undefined;
          const vatRate =
            explicitRate != null && Number.isFinite(explicitRate)
              ? explicitRate
              : sub > 0 && vat > 0
                ? Math.round((vat / sub) * 100)
                : mapPohodaVatRate(str(it.rateVAT));

          return {
            description: str(it.text || "Položka"),
            quantityMilli: qtyMilli || 1000,
            unit: str(it.unit || "ks"),
            unitPriceMinor,
            priceType: str(it.payVAT).toLowerCase() === "true" ? "with_vat" : "without_vat",
            catalogExternalId: null,
            vatRate,
            subtotalMinor: sub,
            vatMinor: vat,
            totalMinor: tot,
          };
        });

        // Totals from summary or item sum
        const sumNode = isForeign ? foreignSum : homeSum;
        let subtotalMinor =
          toMinor(sumNode.priceNone) +
          toMinor(sumNode.priceLow) +
          toMinor(sumNode.priceHigh) +
          toMinor(sumNode.price3);
        let vatTotalMinor =
          toMinor(sumNode.priceLowVAT) +
          toMinor(sumNode.priceHighVAT) +
          toMinor(sumNode.price3VAT);
        let totalMinor =
          toMinor(sumNode.priceSum) ||
          toMinor(sumNode.priceNone) +
            toMinor(sumNode.priceLowSum) +
            toMinor(sumNode.priceHighSum) +
            toMinor(sumNode.price3Sum);

        if (subtotalMinor === 0 && items.length > 0) {
          subtotalMinor = items.reduce((a, b) => a + b.subtotalMinor, 0);
          vatTotalMinor = items.reduce((a, b) => a + b.vatMinor, 0);
          totalMinor = items.reduce((a, b) => a + b.totalMinor, 0);
        }
        const roundingMinor = toMinor(asRec(sumNode.round).priceRound ?? 0);
        if (totalMinor === 0) totalMinor = subtotalMinor + vatTotalMinor + roundingMinor;

        const issueDate = normalizeDateIso(header.date);
        const duzp = normalizeDateIso(header.dateTax || issueDate, issueDate);
        const dueDate = normalizeDateIso(header.dateDue || issueDate, issueDate);
        const vs = str(header.symVar) || extractVariableSymbol(number);
        const ks = str(header.symConst || "0308");
        const payMethod = mapPaymentMethod(asRec(header.paymentType).ids || header.paymentType);

        // Register partner as contact
        if (partnerAddr.name) {
          acc.contacts.push({
            externalId: `pohoda-contact:${partnerAddr.ico || partnerAddr.name}`,
            name: partnerAddr.name,
            ico: partnerAddr.ico,
            dic: partnerAddr.dic,
            vatPayer: partnerAddr.vatPayer,
            street: partnerAddr.street,
            city: partnerAddr.city,
            zip: partnerAddr.zip,
            country: partnerAddr.country,
            email: partnerAddr.email,
            phone: partnerAddr.phone,
            web: "",
            contactPerson: "",
            bankAccount: "",
            deliveryAddress: "",
            defaultDueDays: null,
            defaultDiscountPercent: 0,
            note: "",
          });
        }

        if (isReceived) {
          acc.purchases.push({
            externalId: `pohoda-pur:${number}`,
            docType: "received_invoice",
            number,
            externalNumber: str(header.originalDocument),
            supplierExternalId: partnerAddr.name
              ? `pohoda-contact:${partnerAddr.ico || partnerAddr.name}`
              : null,
            supplier: partnerAddr,
            description: str(header.text || items[0]?.description || number),
            receivedDate: normalizeDateIso(header.dateAccounting || issueDate, issueDate),
            issueDate,
            duzp,
            dueDate,
            variableSymbol: vs,
            paymentMethod: payMethod,
            currency: currCode,
            vatMode: vatTotalMinor > 0 ? "standard" : "non_vat",
            subtotalMinor,
            vatTotalMinor,
            totalMinor,
            paidMinor: 0,
            paidAt: null,
            items,
            note: str(header.note),
          });
        } else {
          const vatMode: ImportInvoice["vatMode"] =
            vatTotalMinor > 0
              ? "standard"
              : partnerAddr.dic && !partnerAddr.dic.startsWith("CZ")
                ? "reverse_charge"
                : "non_vat";

          acc.invoices.push({
            externalId: `pohoda-inv:${docType}:${number}`,
            docType,
            number,
            status: "issued",
            quoteStatus: "open",
            description: str(header.text || items[0]?.description || number),
            issueDate,
            duzp,
            dueDate,
            paymentMethod: payMethod,
            variableSymbol: vs,
            constantSymbol: ks,
            orderNumber: str(header.numberOrder),
            discountPercent: 0,
            currency: currCode,
            exchangeRateMilli,
            printLanguage: currCode === "EUR" ? "en" : "cs",
            priceType: items[0]?.priceType ?? "without_vat",
            vatMode,
            roundToWhole: roundingMinor !== 0,
            showQr: true,
            noteBefore: "",
            noteAfter: str(header.note),
            tags: [],
            contactExternalId: partnerAddr.name
              ? `pohoda-contact:${partnerAddr.ico || partnerAddr.name}`
              : null,
            sequenceExternalId: null,
            relatedExternalId: null,
            recurringExternalId: null,
            proformaDeductionMinor: 0,
            exportedAt: null,
            supplier: myAddr,
            customer: partnerAddr,
            bank: accNo
              ? {
                  label: "",
                  accountNumber: bankCode ? `${accNo}/${bankCode}` : accNo,
                  iban: czechAccountToIban(bankCode ? `${accNo}/${bankCode}` : accNo, bankCode),
                  swift: "",
                }
              : undefined,
            subtotalMinor,
            vatTotalMinor,
            roundingMinor,
            totalMinor,
            paidMinor: 0,
            paidAt: null,
            items,
          });
        }
      }
    }

    // 2. Addressbook (contacts)
    if (item.addressbook) {
      for (const ab of asArr(item.addressbook)) {
        const hdr = asRec(ab.addressbookHeader);
        const addr = parsePohodaAddress(asRec(asRec(hdr.identity).address));
        if (!addr.name) continue;
        acc.contacts.push({
          externalId: `pohoda-contact:${addr.ico || addr.name}`,
          name: addr.name,
          ico: addr.ico,
          dic: addr.dic,
          vatPayer: addr.vatPayer,
          street: addr.street,
          city: addr.city,
          zip: addr.zip,
          country: addr.country,
          email: str(hdr.email || addr.email),
          phone: str(hdr.phone || hdr.mobil || addr.phone),
          web: str(hdr.web),
          contactPerson: "",
          bankAccount: "",
          deliveryAddress: "",
          defaultDueDays: null,
          defaultDiscountPercent: 0,
          note: str(hdr.note),
        });
      }
    }
  }

  if (packItems.length === 0) {
    acc.warnings.push(`Pohoda XML „${sourceLabel}“ neobsahuje žádné položky dataPackItem.`);
  }
}

// ---------- ISDOC 6.0.x XML Parser ----------

function parseIsdocParty(partyNode: Rec): ImportPartySnapshot {
  const party = asRec(partyNode.Party || partyNode);
  const addr = asRec(party.PostalAddress);
  const tax = asRec(party.PartyTaxScheme);
  const dic = str(tax.CompanyID);
  const country = asRec(addr.Country);
  return {
    name: str(asRec(party.PartyName).Name),
    ico: str(asRec(party.PartyIdentification).ID),
    dic,
    vatPayer: Boolean(dic),
    street: str(addr.StreetName),
    city: str(addr.CityName),
    zip: str(addr.PostalZone),
    country: str(country.Name || country.IdentificationCode || "Česká republika"),
    email: str(asRec(party.Contact).ElectronicMail),
    phone: str(asRec(party.Contact).Telephone),
    registryNote: "",
  };
}

function parseIsdocXml(root: Rec, acc: MutableImportAcc) {
  const inv = asRec(root.Invoice);
  const number = str(inv.ID);
  if (!number) return;

  const docTypeCode = str(inv.DocumentType || "1");
  const docType: ImportInvoice["docType"] =
    docTypeCode === "2"
      ? "credit_note"
      : docTypeCode === "4" || docTypeCode === "5"
        ? "proforma"
        : "invoice";

  const supplier = parseIsdocParty(asRec(inv.AccountingSupplierParty));
  const customer = parseIsdocParty(asRec(inv.AccountingCustomerParty));

  if (supplier.name && !acc.company.name) {
    acc.company.name = supplier.name;
    acc.company.ico = supplier.ico || acc.company.ico;
    acc.company.dic = supplier.dic || acc.company.dic;
    acc.company.vatPayer = supplier.vatPayer;
    acc.company.street = supplier.street;
    acc.company.city = supplier.city;
    acc.company.zip = supplier.zip;
  }

  const currency = normalizeCurrency(inv.ForeignCurrencyCode || inv.LocalCurrencyCode || "CZK");
  const currRate = Number(str(inv.CurrRate || "1").replace(",", ".")) || 1;
  const exchangeRateMilli =
    currency !== "CZK" ? Math.max(1, Math.round(currRate * 1000)) : 1000;

  const lines = asArr(asRec(inv.InvoiceLines).InvoiceLine);
  const items: ImportLineItem[] = lines.map((ln) => {
    const qtyMilli = toMilli(ln.InvoicedQuantity ?? 1, 1000);
    const unit = str(asRec(ln.InvoicedQuantity)["@_unitCode"] || "ks");
    const sub = toMinor(ln.LineExtensionAmount ?? 0);
    const vat = toMinor(ln.LineExtensionTaxAmount ?? 0);
    const tot = toMinor(ln.LineExtensionAmountTaxInclusive ?? 0) || sub + vat;
    const vatRate = Math.round(Number(str(asRec(ln.ClassifiedTaxCategory).Percent || "0"))) || 0;
    return {
      description: str(asRec(ln.Item).Description || "Položka"),
      quantityMilli: qtyMilli || 1000,
      unit,
      unitPriceMinor: toMinor(ln.UnitPrice ?? 0),
      priceType: "without_vat",
      catalogExternalId: null,
      vatRate,
      subtotalMinor: sub,
      vatMinor: vat,
      totalMinor: tot,
    };
  });

  const totals = asRec(inv.LegalMonetaryTotal);
  const subtotalMinor = toMinor(totals.TaxExclusiveAmount ?? 0);
  const totalMinor = toMinor(totals.PayableAmount ?? totals.TaxInclusiveAmount ?? 0);
  const vatTotalMinor = toMinor(asRec(inv.TaxTotal).TaxAmount ?? 0);
  const roundingMinor = toMinor(totals.PayableRoundingAmount ?? 0);

  const payment = asArr(asRec(inv.PaymentMeans).Payment)[0] ?? {};
  const details = asRec(payment.Details);
  const issueDate = normalizeDateIso(inv.IssueDate);
  const duzp = normalizeDateIso(inv.TaxPointDate || issueDate, issueDate);
  const dueDate = normalizeDateIso(details.PaymentDueDate || issueDate, issueDate);
  const accNo = str(details.ID);
  const iban = str(details.IBAN) || (accNo ? czechAccountToIban(accNo) : "");
  const swift = str(details.BIC);

  if (accNo || iban) {
    if (!acc.bankAccounts.some((b) => (iban && b.iban === iban) || (accNo && b.accountNumber === accNo))) {
      acc.bankAccounts.push({
        externalId: `isdoc-bank:${iban || accNo}`,
        label: `Účet ${currency}`,
        accountNumber: accNo,
        bankCode: accNo.includes("/") ? (accNo.split("/")[1] ?? "") : "",
        iban,
        swift,
        currency,
        isDefault: acc.bankAccounts.length === 0,
      });
    }
  }

  if (customer.name) {
    acc.contacts.push({
      externalId: `isdoc-contact:${customer.ico || customer.name}`,
      name: customer.name,
      ico: customer.ico,
      dic: customer.dic,
      vatPayer: customer.vatPayer,
      street: customer.street,
      city: customer.city,
      zip: customer.zip,
      country: customer.country,
      email: customer.email,
      phone: customer.phone,
      web: "",
      contactPerson: "",
      bankAccount: "",
      deliveryAddress: "",
      defaultDueDays: null,
      defaultDiscountPercent: 0,
      note: "",
    });
  }

  acc.invoices.push({
    externalId: `isdoc-inv:${docType}:${number}`,
    docType,
    number,
    status: "issued",
    quoteStatus: "open",
    description: items[0]?.description || `Faktura ${number}`,
    issueDate,
    duzp,
    dueDate,
    paymentMethod: "bank_transfer",
    variableSymbol: str(details.VariableSymbol) || extractVariableSymbol(number),
    constantSymbol: str(details.ConstantSymbol || "0308"),
    orderNumber: "",
    discountPercent: 0,
    currency,
    exchangeRateMilli,
    printLanguage: currency === "EUR" ? "en" : "cs",
    priceType: "without_vat",
    vatMode: str(inv.VATApplicable).toLowerCase() === "false" ? "non_vat" : vatTotalMinor > 0 ? "standard" : "non_vat",
    roundToWhole: roundingMinor !== 0,
    showQr: Boolean(iban),
    noteBefore: "",
    noteAfter: "",
    tags: [],
    contactExternalId: customer.name ? `isdoc-contact:${customer.ico || customer.name}` : null,
    sequenceExternalId: null,
    relatedExternalId: null,
    recurringExternalId: null,
    proformaDeductionMinor: 0,
    exportedAt: null,
    supplier,
    customer,
    bank: { label: "", accountNumber: accNo, iban, swift },
    subtotalMinor,
    vatTotalMinor,
    roundingMinor,
    totalMinor,
    paidMinor: 0,
    paidAt: null,
    items,
  });
}

// ---------- Main Multi-File Assembler ----------

interface MutableImportAcc {
  company: ImportCompany;
  bankAccounts: ImportBankAccount[];
  sequences: ImportSequence[];
  contacts: ImportContact[];
  catalogItems: ImportCatalogItem[];
  invoices: ImportInvoice[];
  recurringInvoices: ImportRecurringInvoice[];
  purchases: ImportPurchase[];
  bankTransactions: ImportBankTransaction[];
  warnings: string[];
}

interface NumberParts {
  prefix: string;
  separator: string;
  digits: string;
  pattern: NumberPattern;
  year: number;
}

/** Rozloží číslo dokladu na prefix, rok a pořadí; rok vystavení rozhoduje nejednoznačné případy. */
function splitInvoiceNumber(inv: ImportInvoice): NumberParts | null {
  const number = inv.number.trim();
  const issueYear = /^20\d{2}/.exec(inv.issueDate)?.[0] ?? "20\\d{2}";
  const shortYear = /^\d{4}$/.test(issueYear) ? issueYear.slice(2) : null;

  const yearFirst = (year: string, minDigits: number, prefix = ".*?") =>
    new RegExp(`^(?<prefix>${prefix})(?<year>${year})(?<sep>\\D{0,8})(?<n>\\d{${minDigits},6})$`);
  const yearLast = (year: string, minSep: number) =>
    new RegExp(`^(?<prefix>|.*\\D)(?<n>\\d{1,6})(?<sep>\\D{${minSep},8})(?<year>${year})$`);
  const rules: Array<[RegExp, NumberPattern]> = [
    [yearFirst(issueYear, 2), "yyyy-n"], // 20260028, Z9-2026/012, 2026-FV-0001
    [yearLast(issueYear, 0), "n-yyyy"], // 29/2026
    ...(shortYear
      ? ([
          [yearFirst(shortYear, 3, "|.*\\D"), "yy-n"], // 260029, FV26-0029
          [yearLast(shortYear, 1), "n-yy"], // 29/26
        ] as Array<[RegExp, NumberPattern]>)
      : []),
    [yearFirst("20\\d{2}", 2), "yyyy-n"], // rok v čísle se liší od data vystavení
    [/^(?<prefix>|.*\D)(?<n>\d{1,8})$/, "n"], // FV-0029
  ];
  for (const [re, pattern] of rules) {
    const g = re.exec(number)?.groups;
    if (!g || Number(g.n) < 1) continue;
    const numberYear = pattern === "yyyy-n" || pattern === "n-yyyy" ? g.year : null;
    const year = Number(numberYear ?? inv.issueDate.slice(0, 4));
    if (!Number.isInteger(year) || year < 2000) continue;
    return { prefix: g.prefix, separator: g.sep ?? "", digits: g.n, pattern, year };
  }
  return null;
}

function inferSequencesFromInvoices(
  invoices: ImportInvoice[],
  warnings: string[],
): ImportSequence[] {
  // Typ + prefix + rok → skladba čísla → doklady. Firma má na tuto trojici jen jednu řadu,
  // proto vyhraje nejčastější skladba a ojedinělá ruční čísla ji neovlivní.
  const groups = new Map<
    string,
    { docType: ImportInvoice["docType"]; formats: Map<string, NumberParts[]> }
  >();
  const latestByType = new Map<ImportInvoice["docType"], ImportInvoice>();

  for (const inv of invoices) {
    const latest = latestByType.get(inv.docType);
    if (!latest || inv.issueDate > latest.issueDate) latestByType.set(inv.docType, inv);

    const parts = splitInvoiceNumber(inv);
    if (!parts) continue;
    const key = `${inv.docType}:${parts.prefix}:${parts.year}`;
    const group = groups.get(key) ?? { docType: inv.docType, formats: new Map() };
    const format = `${parts.pattern}:${parts.separator}`;
    group.formats.set(format, [...(group.formats.get(format) ?? []), parts]);
    groups.set(key, group);
  }

  const sequences = Array.from(groups, ([key, { docType, formats }]): ImportSequence => {
    const docs = [...formats.values()].reduce((best, f) => (f.length > best.length ? f : best));
    const { prefix, separator, pattern, year } = docs[0];
    return {
      externalId: `inferred-seq:${key}`,
      docType,
      name: prefix ? `Řada ${prefix} (${year})` : `Výchozí ${year}`,
      prefix,
      separator,
      year,
      nextNumber: Math.max(...docs.map((d) => Number(d.digits))) + 1,
      // Nejkratší pořadové číslo určuje šířku (001 … 1000).
      padding: Math.min(...docs.map((d) => d.digits.length)),
      pattern,
      // Výchozí řadu pro typ a rok vybere prepareImportSequences.
      isDefault: false,
    };
  });

  for (const inv of latestByType.values()) {
    if (splitInvoiceNumber(inv)) continue;
    warnings.push(
      `Na číselnou řadu dokladu „${inv.number}“ nejde v Manymi automaticky navázat. Před vystavením dalšího dokladu zkontrolujte Nastavení → Číselné řady.`,
    );
  }
  return sequences;
}

function deduplicateContacts(list: ImportContact[]): ImportContact[] {
  const map = new Map<string, ImportContact>();
  for (const c of list) {
    const key = c.ico ? `ico:${c.ico}` : `name:${c.name.toLowerCase().trim()}`;
    const existing = map.get(key);
    if (!existing) {
      map.set(key, c);
    } else {
      // Merge richer fields from later entries
      map.set(key, {
        ...existing,
        ico: existing.ico || c.ico,
        dic: existing.dic || c.dic,
        vatPayer: existing.vatPayer || c.vatPayer,
        street: existing.street || c.street,
        city: existing.city || c.city,
        zip: existing.zip || c.zip,
        email: existing.email || c.email,
        phone: existing.phone || c.phone,
        web: existing.web || c.web,
        bankAccount: existing.bankAccount || c.bankAccount,
      });
    }
  }
  return Array.from(map.values());
}

/**
 * Parses one or more exported files (Pohoda .zip/.xml, ISDOC .isdoc/.xml,
 * iDoklad .xlsx/.csv, or Manymi .json) into a unified `ManymiImportBundle`,
 * including automatic recurring-invoice detection from historical invoices.
 */
export function buildBundleFromFiles(
  files: UploadedImportFile[],
  companyOverride?: FileImportCompanyOverride,
  referenceToday = todayIso(),
): ManymiImportBundle {
  if (files.length === 0) {
    throw new Error("Nahrajte alespoň jeden soubor (.zip, .xml, .isdoc, .xlsx, .csv nebo .json).");
  }

  // Fast path: single Manymi JSON bundle upload
  if (files.length === 1 && files[0].name.toLowerCase().endsWith(".json")) {
    const rawJson = JSON.parse(decodeTextSmart(files[0].bytes)) as unknown;
    const parsed = manymiImportBundleSchema.safeParse(rawJson);
    if (parsed.success) {
      return {
        ...parsed.data,
        source: "manymi_json",
      };
    }
    throw new Error("JSON soubor neodpovídá schématu Manymi import balíčku.");
  }

  const acc: MutableImportAcc = {
    company: {
      externalId: "file-company",
      name: companyOverride?.name?.trim() || "",
      ico: companyOverride?.ico?.trim() || "",
      dic: companyOverride?.dic?.trim() || "",
      vatPayer: companyOverride?.vatPayer ?? true,
      vatPeriod: companyOverride?.vatPeriod ?? "monthly",
      street: companyOverride?.street?.trim() || "",
      city: companyOverride?.city?.trim() || "",
      zip: companyOverride?.zip?.trim() || "",
      country: "Česká republika",
      email: companyOverride?.email?.trim() || "",
      phone: "",
      web: "",
      registryNote: "",
      defaultDueDays: 14,
      defaultVatRate: companyOverride?.vatPayer === false ? 0 : 21,
      defaultCurrency: "CZK",
      defaultRounding: false,
      defaultPriceType: "without_vat",
      defaultPrintLang: "cs",
      defaultNoteBefore: "",
      defaultNoteAfter: "",
      accountantEmail: "",
      reminderEnabled: false,
      reminderDaysAfter: 7,
      thankYouEnabled: false,
    },
    bankAccounts: [],
    sequences: [],
    contacts: [],
    catalogItems: [],
    invoices: [],
    recurringInvoices: [],
    purchases: [],
    bankTransactions: [],
    warnings: [],
  };

  const budget = newUnzipBudget();
  const processSingleFile = (name: string, bytes: Uint8Array, depth = 0) => {
    const lower = name.toLowerCase();

    if (lower.endsWith(".zip")) {
      if (depth >= 2) {
        acc.warnings.push(`Archiv ${name} je vnořený příliš hluboko — přeskočen.`);
        return;
      }
      try {
        const entries = safeUnzip(bytes, budget);
        const innerNames = Object.keys(entries).filter(
          (k) => !k.startsWith("__MACOSX/") && !k.endsWith("/"),
        );
        for (const inner of innerNames) {
          processSingleFile(inner, entries[inner], depth + 1);
        }
      } catch (err) {
        if (err instanceof ImportLimitError) throw new ImportLimitError(`Archiv „${name}“: ${err.message}`);
        acc.warnings.push(
          `Archiv „${name}“ se nepodařilo rozbalit: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return;
    }

    if (lower.endsWith(".xlsx")) {
      try {
        const sheets = parseXlsxSheets(bytes, budget);
        for (const sheet of sheets) {
          parseTableIntoAccumulator(sheet.rows, `${name}:${sheet.name}`, acc);
        }
      } catch (err) {
        if (err instanceof ImportLimitError) throw new ImportLimitError(`Excel „${name}“: ${err.message}`);
        acc.warnings.push(
          `Excel „${name}“ se nepodařilo načíst: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return;
    }

    if (lower.endsWith(".csv")) {
      const text = decodeTextSmart(bytes);
      const rows = parseCsvTable(text);
      parseTableIntoAccumulator(rows, name, acc);
      return;
    }

    if (lower.endsWith(".xml") || lower.endsWith(".isdoc")) {
      try {
        const text = decodeTextSmart(bytes);
        const parsed = asRec(xmlParser.parse(text));
        if (parsed.dataPack) {
          parsePohodaXml(parsed, name, acc);
        } else if (parsed.Invoice) {
          parseIsdocXml(parsed, acc);
        } else {
          acc.warnings.push(`XML soubor „${name}“ není rozpoznaný Pohoda ani ISDOC formát.`);
        }
      } catch (err) {
        acc.warnings.push(
          `XML soubor „${name}“ obsahuje chybu: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return;
    }

    if (lower.endsWith(".json")) {
      try {
        const parsed = manymiImportBundleSchema.safeParse(JSON.parse(decodeTextSmart(bytes)));
        if (parsed.success) {
          acc.contacts.push(...parsed.data.contacts);
          acc.catalogItems.push(...parsed.data.catalogItems);
          acc.invoices.push(...parsed.data.invoices);
          acc.recurringInvoices.push(...parsed.data.recurringInvoices);
          acc.purchases.push(...parsed.data.purchases);
          acc.bankTransactions.push(...parsed.data.bankTransactions);
          acc.bankAccounts.push(...parsed.data.bankAccounts);
          acc.sequences.push(...parsed.data.sequences);
          if (!acc.company.name && parsed.data.company.name) acc.company = parsed.data.company;
          return;
        }
      } catch {
        // fall through
      }
      acc.warnings.push(`JSON soubor „${name}“ neodpovídá podporovanému formátu.`);
      return;
    }

    acc.warnings.push(`Nepodporovaný typ souboru: ${name}`);
  };

  for (const f of files) {
    processSingleFile(f.name, f.bytes);
  }

  // Apply explicit company override on top of XML-detected supplier fields
  if (companyOverride?.name?.trim()) acc.company.name = companyOverride.name.trim();
  if (companyOverride?.ico?.trim()) acc.company.ico = companyOverride.ico.trim();
  if (companyOverride?.dic?.trim()) acc.company.dic = companyOverride.dic.trim();
  if (companyOverride?.street?.trim()) acc.company.street = companyOverride.street.trim();
  if (companyOverride?.city?.trim()) acc.company.city = companyOverride.city.trim();
  if (companyOverride?.zip?.trim()) acc.company.zip = companyOverride.zip.trim();
  if (companyOverride?.email?.trim()) acc.company.email = companyOverride.email.trim();
  if (typeof companyOverride?.vatPayer === "boolean") acc.company.vatPayer = companyOverride.vatPayer;
  if (companyOverride?.vatPeriod) acc.company.vatPeriod = companyOverride.vatPeriod;

  if (!acc.company.name) {
    acc.company.name = acc.company.ico
      ? `Importovaná firma (${acc.company.ico})`
      : "Importovaná firma z iDokladu";
  }

  // Deduplicate invoices by (docType, number) preferring richer item breakdown (Pohoda/ISDOC over CSV/XLSX)
  const invMap = new Map<string, ImportInvoice>();
  for (const inv of acc.invoices) {
    const key = `${inv.docType}::${inv.number}`;
    const existing = invMap.get(key);
    if (!existing) {
      invMap.set(key, inv);
    } else {
      const pickNewItems = inv.items.length > existing.items.length;
      invMap.set(key, {
        ...existing,
        paidMinor: Math.max(existing.paidMinor, inv.paidMinor),
        paidAt: existing.paidAt || inv.paidAt,
        items: pickNewItems ? inv.items : existing.items,
        customer: {
          ...existing.customer,
          ico: existing.customer.ico || inv.customer.ico,
          dic: existing.customer.dic || inv.customer.dic,
          street: existing.customer.street || inv.customer.street,
          city: existing.customer.city || inv.customer.city,
          email: existing.customer.email || inv.customer.email,
        },
      });
    }
  }
  const dedupedInvoices = Array.from(invMap.values());
  const dedupedContacts = deduplicateContacts(acc.contacts);

  // Enrich any XLSX/CSV recurring rows with line items from historical invoices
  const enrichedRecurring = enrichRecurringFromHistory(acc.recurringInvoices, dedupedInvoices);

  // Auto-detect additional recurring schedules from invoice history (for plans without API!)
  const detectedRecurring = detectRecurringFromInvoices(
    dedupedInvoices,
    enrichedRecurring,
    referenceToday,
  );

  const allRecurring = [...enrichedRecurring, ...detectedRecurring];
  const sequences =
    acc.sequences.length > 0 ? acc.sequences : inferSequencesFromInvoices(dedupedInvoices, acc.warnings);

  return {
    version: 1,
    source: "idoklad_files",
    exportedAt: new Date().toISOString(),
    company: acc.company,
    bankAccounts: acc.bankAccounts,
    sequences,
    contacts: dedupedContacts,
    catalogItems: acc.catalogItems,
    invoices: dedupedInvoices,
    recurringInvoices: allRecurring,
    payments: [],
    purchases: acc.purchases,
    bankTransactions: acc.bankTransactions,
    cashRegisters: [],
    cashVouchers: [],
    warnings: acc.warnings,
  };
}
