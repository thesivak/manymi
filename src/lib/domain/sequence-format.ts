import { formatInvoiceNumber } from "./czech";
import { DOC_TYPE_LABELS, type SalesDocType } from "./money";

/** Formát čísla v řadě. Čisté funkce bez DB, sdílí je přidělování čísel (`numbering.ts`) a editor. */
export interface SequenceFormat {
  prefix: string;
  year: number;
  padding: number;
  separator: string;
  pattern: string;
}

/** Číslo dokladu s pořadím `n` ve formátu řady. */
export function formatSequenceNumber(seq: SequenceFormat, n: number): string {
  return formatInvoiceNumber(seq.prefix, seq.year, n, seq.padding, seq.separator, seq.pattern);
}

const MAX_SERIES_NUMBER = 999_999_999;

/**
 * Pokud `number` přesně odpovídá formátu dané řady, vrátí jeho pořadové číslo, jinak null
 * (pak jde o ručně zadané číslo mimo řadu).
 */
export function parseSeriesNumber(seq: SequenceFormat, number: string): number | null {
  if (!number.startsWith(seq.prefix)) return null;
  let rest = number.slice(seq.prefix.length);
  if (seq.pattern !== "n") {
    const year = seq.pattern.includes("yyyy") ? String(seq.year) : String(seq.year).slice(-2);
    if (seq.pattern.startsWith("n-")) {
      const tail = `${seq.separator}${year}`;
      if (!rest.endsWith(tail)) return null;
      rest = rest.slice(0, rest.length - tail.length);
    } else {
      const head = `${year}${seq.separator}`;
      if (!rest.startsWith(head)) return null;
      rest = rest.slice(head.length);
    }
  }
  if (!/^\d+$/.test(rest)) return null;
  const n = Number(rest);
  if (!Number.isSafeInteger(n) || n < 1 || n > MAX_SERIES_NUMBER) return null;
  return formatSequenceNumber(seq, n) === number ? n : null;
}

export interface SequenceOption extends SequenceFormat {
  id: string;
  docType?: SalesDocType;
  name: string;
  isDefault?: boolean;
  nextFormatted: string;
}

/**
 * Řada a číslo, které aplikace nabídne pro typ dokladu a rok data vystavení. Řada jiného roku se
 * nenabízí; chybí-li řada roku, zůstane prázdná a server ji při vystavení založí ve formátu nejnovější.
 */
export function suggestSequenceNumber(
  sequences: readonly SequenceOption[],
  docType: SalesDocType,
  year: number,
): { sequenceId: string; number: string } {
  const sameType = sequences.filter((s) => (s.docType ?? "invoice") === docType);
  const sameYear = sameType.filter((s) => s.year === year);
  const found = sameYear.find((s) => s.isDefault) ?? sameYear[0];
  if (found) return { sequenceId: found.id, number: found.nextFormatted };
  const newest = Math.max(...sameType.map((s) => s.year));
  const latest = sameType.filter((s) => s.year === newest);
  const template = latest.find((s) => s.isDefault) ?? latest[0];
  if (!template) return { sequenceId: "", number: `${DOC_TYPE_LABELS[docType].prefix}${year}-0001` };
  // Řady bez roku v čísle mají společný čítač.
  return {
    sequenceId: "",
    number: template.pattern === "n" ? template.nextFormatted : formatSequenceNumber({ ...template, year }, 1),
  };
}
