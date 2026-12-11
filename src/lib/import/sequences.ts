/**
 * Návaznost číselných řad při přechodu z iDokladu: doklad vystavený v Manymi po importu
 * má dostat číslo, které by dostal v iDokladu (i uprostřed roku).
 */
import { formatSequenceNumber, parseSeriesNumber } from "@/lib/domain/numbering";
import type { NumberSequence } from "@/db/schema";
import type { ImportSequence, ManymiImportBundle } from "./bundle";

/** Výchozí řada má přednost, jinak ta nejdál rozjetá. */
function isPreferred(a: ImportSequence, b: ImportSequence | undefined): boolean {
  if (!b) return true;
  return a.isDefault !== b.isDefault ? a.isDefault : a.nextNumber > b.nextNumber;
}

/**
 * Připraví řady z balíčku k zápisu:
 * - posune čítač za čísla, která už mají importované doklady (čítač z API může být pozadu),
 * - ze dvou řad lišících se jen skladbou čísla nechá jednu (Manymi má na typ, prefix a rok
 *   jedinou řadu a spojení by smíchalo nesouvisející čítače),
 * - pro každý typ dokladu a rok nechá právě jednu výchozí řadu.
 */
export function prepareImportSequences(
  bundle: Pick<ManymiImportBundle, "sequences" | "invoices" | "purchases">,
): { sequences: ImportSequence[]; warnings: string[] } {
  const docs = [...bundle.invoices, ...bundle.purchases];
  const advanced = bundle.sequences.map((seq) => {
    const used = new Set<number>();
    for (const doc of docs) {
      if (doc.docType !== seq.docType) continue;
      const n = parseSeriesNumber(seq, doc.number.trim());
      if (n !== null) used.add(n);
    }
    let nextNumber = seq.nextNumber;
    while (used.has(nextNumber)) nextNumber += 1;
    return { ...seq, nextNumber };
  });

  const slotKey = (s: ImportSequence) => `${s.docType}:${s.prefix}:${s.year}`;
  const slots = new Map<string, ImportSequence>();
  for (const seq of advanced) {
    if (isPreferred(seq, slots.get(slotKey(seq)))) slots.set(slotKey(seq), seq);
  }
  const warnings: string[] = [];
  const kept = advanced.filter((seq) => {
    const winner = slots.get(slotKey(seq))!;
    if (winner.pattern === seq.pattern && winner.separator === seq.separator) return true;
    warnings.push(
      `Číselná řada „${seq.name}“ (${formatSequenceNumber(seq, seq.nextNumber)}) nebyla převedena: má stejný prefix i rok jako „${winner.name}“ (${formatSequenceNumber(winner, winner.nextNumber)}). Pokud ji potřebujete, založte ji v Nastavení → Číselné řady s jiným prefixem.`,
    );
    return false;
  });

  const defaults = new Map<string, ImportSequence>();
  for (const seq of kept) {
    const key = `${seq.docType}:${seq.year}`;
    if (isPreferred(seq, defaults.get(key))) defaults.set(key, seq);
  }
  return {
    sequences: kept.map((seq) => ({
      ...seq,
      isDefault: defaults.get(`${seq.docType}:${seq.year}`) === seq,
    })),
    warnings,
  };
}

type ExistingSequence = Pick<
  NumberSequence,
  "name" | "prefix" | "separator" | "year" | "nextNumber" | "padding" | "pattern"
>;

/** Řada, ze které ještě nebylo přiděleno číslo (např. výchozí řada z registrace). */
export function isUnusedSequence(seq: Pick<NumberSequence, "nextNumber">): boolean {
  return seq.nextNumber <= 1;
}

/**
 * Sloučí importovanou řadu s řadou, která už ve firmě je (stejný typ, prefix a rok).
 * Nepoužitá řada převezme formát i čítač; u používané se formát nemění, jen se čítač
 * posune dopředu — nikdy zpět.
 */
export function mergeImportedSequence(
  existing: ExistingSequence,
  imported: ImportSequence,
): {
  values: Pick<NumberSequence, "name" | "separator" | "padding" | "pattern" | "nextNumber">;
  warning: string | null;
} {
  if (isUnusedSequence(existing)) {
    const { name, separator, padding, pattern, nextNumber } = imported;
    return { values: { name, separator, padding, pattern, nextNumber }, warning: null };
  }
  const { name, separator, padding, pattern } = existing;
  const nextNumber = Math.max(existing.nextNumber, imported.nextNumber);
  const kept = formatSequenceNumber(existing, nextNumber);
  const original = formatSequenceNumber(imported, nextNumber);
  return {
    values: { name, separator, padding, pattern, nextNumber },
    warning:
      kept === original
        ? null
        : `Číselná řada „${name}“ se už v Manymi používá, proto zůstal její formát: další číslo bude ${kept} (v iDokladu ${original}). Formát změníte v Nastavení → Číselné řady.`,
  };
}
