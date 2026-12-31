/**
 * Sdílené přidělování čísel dokladů (web i MCP).
 *
 * Pravidla:
 * - Číselná řada musí odpovídat firmě, typu dokladu a roku data vystavení.
 * - Explicitně zvolená řada, která neodpovídá, je odmítnuta (400).
 * - Jinak se použije výchozí řada pro firmu/typ/rok s deterministickým pořadím
 *   (isDefault desc, createdAt asc, id asc).
 * - Neexistuje-li řada pro daný rok, založí se (prefix/odsazení/oddělovač se převezmou
 *   z nejnovější řady stejného typu) — nikdy se nepoužije řada jiného roku.
 * - Čítač se posouvá atomicky (UPDATE … RETURNING) uvnitř transakce dokladu, takže
 *   neúspěšné vložení dokladu číslo nespotřebuje.
 */
import crypto from "node:crypto";
import { and, asc, eq, sql } from "drizzle-orm";
import type { db } from "@/db";
import { cashVouchers, invoices, numberSequences, purchases, type NumberSequence } from "@/db/schema";
import { DEFAULT_NUMBER_PATTERN, isRealIsoDate } from "./czech";
import { DOC_TYPE_LABELS, type SalesDocType } from "./money";
import { formatSequenceNumber, parseSeriesNumber, type SequenceFormat } from "./sequence-format";

export type SequenceDocType =
  | SalesDocType
  | "received_invoice"
  | "receipt"
  | "cash_in"
  | "cash_out";

export const EXTRA_SEQ_LABELS: Record<
  Exclude<SequenceDocType, SalesDocType>,
  { short: string; prefix: string }
> = {
  received_invoice: { short: "Přijatá faktura", prefix: "PF-" },
  receipt: { short: "Účtenka", prefix: "UC-" },
  cash_in: { short: "Příjmový pokladní doklad", prefix: "PPD-" },
  cash_out: { short: "Výdajový pokladní doklad", prefix: "VPD-" },
};

export function sequenceDocLabel(docType: SequenceDocType): { short: string; prefix: string } {
  if (docType in DOC_TYPE_LABELS) {
    return DOC_TYPE_LABELS[docType as SalesDocType];
  }
  return EXTRA_SEQ_LABELS[docType as Exclude<SequenceDocType, SalesDocType>];
}

/** Dočasné označení konceptu, které nespotřebovává pořadové číslo z číselné řady. */
export function buildDraftPlaceholderNumber(draftId: string): string {
  return `KONCEPT-${draftId.replace(/-/g, "").slice(0, 8).toUpperCase()}`;
}

export function isDraftPlaceholderNumber(number: string): boolean {
  return /^KONCEPT-[A-F0-9]{8}$/.test(number.trim());
}

export type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Chyba přidělení čísla s HTTP stavem, který má API vrátit. */
export class NumberingError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "NumberingError";
    this.status = status;
  }
}

type SequenceLike = Pick<
  NumberSequence,
  | "id"
  | "companyId"
  | "docType"
  | "name"
  | "prefix"
  | "separator"
  | "year"
  | "nextNumber"
  | "padding"
  | "pattern"
  | "isDefault"
  | "createdAt"
>;

export interface SequenceScope {
  companyId: string;
  docType: SequenceDocType;
  year: number;
}

/** Deterministické pořadí řad: výchozí první, pak nejstarší, pak podle id. */
export function compareSequencesForDefault(a: SequenceLike, b: SequenceLike): number {
  if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  return 0;
}

/** Výchozí řada pro firmu + typ + rok, nebo null. */
export function pickDefaultSequence<T extends SequenceLike>(
  rows: readonly T[],
  scope: SequenceScope,
): T | null {
  const candidates = rows
    .filter(
      (s) =>
        s.companyId === scope.companyId &&
        s.docType === scope.docType &&
        s.year === scope.year,
    )
    .sort(compareSequencesForDefault);
  return candidates[0] ?? null;
}

/** Nejnovější (podle roku) výchozí řada daného typu — vzor pro založení řady na nový rok. */
export function pickTemplateSequence<T extends SequenceLike>(
  rows: readonly T[],
  scope: Omit<SequenceScope, "year">,
): T | null {
  const candidates = rows
    .filter((s) => s.companyId === scope.companyId && s.docType === scope.docType)
    .sort((a, b) => (a.year !== b.year ? b.year - a.year : compareSequencesForDefault(a, b)));
  return candidates[0] ?? null;
}

/** Ověří explicitně zvolenou řadu; vrací českou chybovou hlášku, nebo null. */
export function checkRequestedSequence(
  seq: SequenceLike | null | undefined,
  scope: SequenceScope,
): string | null {
  if (!seq || seq.companyId !== scope.companyId) {
    return "Zvolená číselná řada neexistuje v aktivní firmě.";
  }
  if (seq.docType !== scope.docType) {
    return `Číselná řada „${seq.name}“ je určena pro jiný typ dokladu (${
      sequenceDocLabel(seq.docType as SequenceDocType)?.short ?? seq.docType
    }), ne pro ${sequenceDocLabel(scope.docType).short.toLowerCase()}.`;
  }
  if (seq.year !== scope.year) {
    return `Číselná řada „${seq.name}“ je pro rok ${seq.year}, ale datum vystavení je v roce ${scope.year}. Zvolte řadu pro rok ${scope.year}.`;
  }
  return null;
}

export { formatSequenceNumber, parseSeriesNumber, type SequenceFormat };

/**
 * Další pořadové číslo řady. Řady bez roku v čísle ("FV-0029") sdílejí čítač napříč roky,
 * protože jejich čísla by se jinak v novém roce opakovala.
 */
export function effectiveNextNumber(
  seq: Pick<SequenceLike, "companyId" | "docType" | "prefix" | "pattern" | "nextNumber">,
  rows: readonly Pick<
    SequenceLike,
    "companyId" | "docType" | "prefix" | "pattern" | "nextNumber"
  >[],
): number {
  if (seq.pattern !== "n") return seq.nextNumber;
  return rows
    .filter(
      (r) =>
        r.companyId === seq.companyId &&
        r.docType === seq.docType &&
        r.pattern === "n" &&
        r.prefix === seq.prefix,
    )
    .reduce((max, r) => Math.max(max, r.nextNumber), seq.nextNumber);
}

/** Náhled dalšího čísla konkrétní řady. */
export function formatNextNumber(seq: SequenceLike, rows: readonly SequenceLike[]): string {
  return formatSequenceNumber(seq, effectiveNextNumber(seq, rows));
}

/** Hodnoty nové řady pro rok, s převzetím formátu ze vzorové řady stejného typu. */
export function buildNewSequenceValues(
  template: Pick<
    SequenceLike,
    "name" | "prefix" | "separator" | "padding" | "pattern" | "nextNumber"
  > | null,
  scope: SequenceScope,
  id: string,
  now: string,
): typeof numberSequences.$inferInsert & SequenceFormat & { nextNumber: number } {
  const meta = sequenceDocLabel(scope.docType);
  return {
    id,
    companyId: scope.companyId,
    docType: scope.docType,
    name: template?.name ?? meta.short,
    prefix: template?.prefix ?? meta.prefix,
    separator: template?.separator ?? "-",
    year: scope.year,
    // Bez roku v čísle by restart od 1 opakoval čísla z minulých let.
    nextNumber: template?.pattern === "n" ? template.nextNumber : 1,
    padding: template?.padding ?? 4,
    pattern: template?.pattern ?? DEFAULT_NUMBER_PATTERN,
    isDefault: true,
    createdAt: now,
  };
}

/** Rok z data vystavení (YYYY-MM-DD) s ověřením skutečného kalendářního data. */
export function issueYearFromDate(issueDate: string): number {
  if (!isRealIsoDate(issueDate)) {
    throw new NumberingError("Datum vystavení není platné kalendářní datum.");
  }
  return Number(issueDate.slice(0, 4));
}

/** Preview čísla, které by dostal nový doklad (pro formulář; nic nezapisuje). */
export function previewNextNumber<T extends SequenceLike>(
  rows: readonly T[],
  scope: SequenceScope,
): { sequence: T | null; number: string } {
  const seq = pickDefaultSequence(rows, scope);
  if (seq) {
    return {
      sequence: seq,
      number: formatNextNumber(seq, rows),
    };
  }
  const tpl = buildNewSequenceValues(pickTemplateSequence(rows, scope), scope, "", "");
  const nextNumber = effectiveNextNumber({ ...tpl, docType: scope.docType }, rows);
  return {
    sequence: null,
    number: formatSequenceNumber(tpl, nextNumber),
  };
}

/** Postgres unique_violation (23505), i když je zabalená v DrizzleQueryError. */
export function isUniqueViolation(err: unknown): boolean {
  let cur: unknown = err;
  for (let i = 0; i < 4 && cur && typeof cur === "object"; i++) {
    if ((cur as { code?: unknown }).code === "23505") return true;
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

async function loadSequencesForType(
  tx: DbTransaction,
  companyId: string,
  docType: SequenceDocType,
): Promise<NumberSequence[]> {
  return tx
    .select()
    .from(numberSequences)
    .where(and(eq(numberSequences.companyId, companyId), eq(numberSequences.docType, docType)));
}

/** Najde (nebo založí) řadu pro firmu/typ/rok; explicitní řadu ověří. */
export async function resolveSequence(
  tx: DbTransaction,
  scope: SequenceScope,
  requestedSequenceId?: string | null,
): Promise<NumberSequence> {
  if (requestedSequenceId) {
    const [seq] = await tx
      .select()
      .from(numberSequences)
      .where(
        and(
          eq(numberSequences.id, requestedSequenceId),
          eq(numberSequences.companyId, scope.companyId),
        ),
      );
    const problem = checkRequestedSequence(seq, scope);
    if (problem) throw new NumberingError(problem, 400);
    return seq;
  }

  let rows = await loadSequencesForType(tx, scope.companyId, scope.docType);
  const existing = pickDefaultSequence(rows, scope);
  if (existing) return existing;

  const values = buildNewSequenceValues(
    pickTemplateSequence(rows, scope),
    scope,
    crypto.randomUUID(),
    new Date().toISOString(),
  );
  // Souběžné založení stejné řady → unikátní index (firma, typ, prefix, rok); necháme vyhrát první.
  await tx.insert(numberSequences).values(values).onConflictDoNothing();
  rows = await loadSequencesForType(tx, scope.companyId, scope.docType);
  const created = pickDefaultSequence(rows, scope);
  if (!created) {
    throw new NumberingError("Nepodařilo se založit číselnou řadu pro daný rok.", 500);
  }
  return created;
}

export interface AllocateNumberInput {
  companyId: string;
  docType: SequenceDocType;
  issueDate: string;
  sequenceId?: string | null;
  /** Číslo z formuláře. Prázdné = přidělit z řady. Mimo formát řady = ruční číslo. */
  requestedNumber?: string | null;
}

async function isNumberOccupied(
  tx: DbTransaction,
  companyId: string,
  docType: SequenceDocType,
  number: string,
): Promise<boolean> {
  if (docType === "received_invoice" || docType === "receipt") {
    const [row] = await tx
      .select({ id: purchases.id })
      .from(purchases)
      .where(and(eq(purchases.companyId, companyId), eq(purchases.number, number)))
      .limit(1);
    return Boolean(row);
  }
  if (docType === "cash_in" || docType === "cash_out") {
    const [row] = await tx
      .select({ id: cashVouchers.id })
      .from(cashVouchers)
      .where(and(eq(cashVouchers.companyId, companyId), eq(cashVouchers.number, number)))
      .limit(1);
    return Boolean(row);
  }
  const [row] = await tx
    .select({ id: invoices.id })
    .from(invoices)
    .where(
      and(
        eq(invoices.companyId, companyId),
        eq(invoices.docType, docType),
        eq(invoices.number, number),
      ),
    )
    .limit(1);
  return Boolean(row);
}

export interface AllocatedNumber {
  sequenceId: string;
  number: string;
  /** false = ruční číslo mimo formát řady, čítač se neposunul. */
  fromSequence: boolean;
}

/**
 * Přidělí číslo dokladu. Volejte uvnitř `db.transaction` spolu s vložením dokladu —
 * UPDATE drží zámek řádku řady do konce transakce a při rollbacku se čítač vrátí.
 *
 * Číslo ve formátu řady:
 * - n >= next → použije se n a čítač skočí na n + 1 (záměrný posun),
 * - n <  next → zastaralý náhled (číslo už někdo vzal) → přidělí se další volné,
 * - n == next, ale číslo už má jiný doklad (např. koncept s předvyplněným číslem) → aplikace ho jen
 *   nabídla, přidělí se další volné. Obsazené číslo za čítačem zadal uživatel, to hlásí volající.
 */
export async function allocateDocumentNumber(
  tx: DbTransaction,
  input: AllocateNumberInput,
): Promise<AllocatedNumber> {
  const year = issueYearFromDate(input.issueDate);
  const scope: SequenceScope = { companyId: input.companyId, docType: input.docType, year };
  const seq = await resolveSequence(tx, scope, input.sequenceId);

  const requested = input.requestedNumber?.trim() ?? "";
  const requestedN = requested ? parseSeriesNumber(seq, requested) : null;
  if (requested && requestedN === null) {
    // Číslo řady jiného roku není vlastní číslo: v novém roce by porušilo obě řady. Přijaté a pokladní
    // doklady se běžně evidují v jiném roce, než mají datum, tam číslo určuje uživatel.
    const foreign = input.docType in DOC_TYPE_LABELS && seriesOfOtherYear(await loadSequencesForType(tx, input.companyId, input.docType), requested, year);
    if (foreign) throw new NumberingError(checkRequestedSequence(foreign, scope)!, 400);
    return { sequenceId: seq.id, number: requested, fromSequence: false };
  }

  // Automatické číslo přeskočí čísla obsazená ručně (např. změnou čísla existujícího dokladu),
  // jinak by řada narážela na kolizi a rollback by čítač vrátil na stejnou hodnotu.
  const sharedNext =
    seq.pattern === "n"
      ? effectiveNextNumber(seq, await loadSequencesForType(tx, input.companyId, input.docType))
      : 0;
  const floor = Math.max(requestedN ?? 0, sharedNext);
  const chosenByUser = requestedN !== null && requestedN > Math.max(seq.nextNumber, sharedNext);
  for (let attempt = 0; attempt < MAX_OCCUPIED_SKIPS; attempt += 1) {
    const allocated = await bumpSequence(tx, input.companyId, seq.id, floor);
    if (chosenByUser) return allocated;
    const occupied = await isNumberOccupied(tx, input.companyId, input.docType, allocated.number);
    if (!occupied) return allocated;
  }
  throw new NumberingError("V číselné řadě se nepodařilo najít volné číslo. Zkontrolujte nastavení řady.", 409);
}

const MAX_OCCUPIED_SKIPS = 50;

/** Řada jiného roku (s rokem v čísle), do které číslo patří; do řady roku `year` nesmí patřit. */
function seriesOfOtherYear(rows: readonly NumberSequence[], number: string, year: number): NumberSequence | undefined {
  const matches = rows.filter((s) => parseSeriesNumber(s, number) !== null);
  if (matches.some((s) => s.year === year)) return undefined;
  return matches.filter((s) => s.pattern !== "n").sort(compareSequencesForDefault)[0];
}

/**
 * Vystavení konceptu, který už číslo řady má (předvyplněné při dřívějším uložení). Číslo zůstane,
 * jen se čítač posune za něj, aby ho řada nepřidělila znovu; nikdy se nevrací zpět.
 *
 * Řada musí odpovídat typu dokladu a roku data vystavení stejně jako v `resolveSequence`: číslo
 * z řady jiného roku nebo typu se odmítne (400). Číslo mimo formát všech řad je vlastní, zůstane
 * a žádný čítač nemění. Volejte uvnitř `db.transaction` spolu s vystavením dokladu.
 */
export async function claimSequenceNumber(
  tx: DbTransaction,
  input: { companyId: string; docType: SequenceDocType; issueDate: string; number: string; sequenceId?: string | null },
): Promise<{ claimed: boolean; sequenceId: string | null }> {
  const year = issueYearFromDate(input.issueDate);
  const scope: SequenceScope = { companyId: input.companyId, docType: input.docType, year };
  const rows = await loadSequencesForType(tx, input.companyId, input.docType);
  const [requested] = input.sequenceId
    ? await tx
        .select()
        .from(numberSequences)
        .where(and(eq(numberSequences.id, input.sequenceId), eq(numberSequences.companyId, input.companyId)))
    : [];
  const problem = requested ? checkRequestedSequence(requested, scope) : null;
  if (requested && problem && parseSeriesNumber(requested, input.number) !== null) throw new NumberingError(problem, 400);

  let seq = rows
    .filter((s) => s.year === year && parseSeriesNumber(s, input.number) !== null)
    .sort((a, b) => Number(b.id === input.sequenceId) - Number(a.id === input.sequenceId) || compareSequencesForDefault(a, b))[0];
  if (!seq) {
    const foreign = seriesOfOtherYear(rows, input.number, year);
    if (foreign) throw new NumberingError(checkRequestedSequence(foreign, scope)!, 400);
    // Řada bez roku v čísle pokračuje i v novém roce, jen se pro něj založí.
    if (!input.sequenceId && rows.some((s) => parseSeriesNumber(s, input.number) !== null)) {
      const created = await resolveSequence(tx, scope);
      if (parseSeriesNumber(created, input.number) !== null) seq = created;
    }
  }
  if (!seq) return { claimed: false, sequenceId: requested && !problem ? requested.id : null };
  const claimed = parseSeriesNumber(seq, input.number)!;
  await tx
    .update(numberSequences)
    .set({ nextNumber: sql`GREATEST(${numberSequences.nextNumber}, ${claimed + 1}::integer)` })
    .where(and(eq(numberSequences.id, seq.id), eq(numberSequences.companyId, input.companyId)));
  return { claimed: true, sequenceId: seq.id };
}

async function bumpSequence(
  tx: DbTransaction,
  companyId: string,
  sequenceId: string,
  floor: number,
): Promise<AllocatedNumber> {
  const [row] = await tx
    .update(numberSequences)
    .set({
      nextNumber: sql`GREATEST(${numberSequences.nextNumber}, ${floor}::integer) + 1`,
    })
    .where(and(eq(numberSequences.id, sequenceId), eq(numberSequences.companyId, companyId)))
    .returning({
      allocated: sql<number>`${numberSequences.nextNumber} - 1`,
      prefix: numberSequences.prefix,
      year: numberSequences.year,
      padding: numberSequences.padding,
      separator: numberSequences.separator,
      pattern: numberSequences.pattern,
    });
  if (!row) {
    throw new NumberingError("Číselná řada nebyla nalezena.", 409);
  }
  return {
    sequenceId,
    number: formatSequenceNumber(row, Number(row.allocated)),
    fromSequence: true,
  };
}

export interface RollbackNumberResult {
  /** Zda doklad patřil do číselné řady (false = ruční číslo mimo formát řady). */
  belongsToSequence: boolean;
  /** Zda je doklad posledním vystaveným číslem v řadě (`seq.nextNumber === n + 1`). */
  isLatestInSequence: boolean;
  sequenceId: string | null;
  sequenceName: string | null;
  /** Pořadové číslo dokladu v řadě (např. 5 pro 2026-0005). */
  seriesNumber: number | null;
  /** Aktuální `nextNumber` v řadě před případným vrácením. */
  currentNextNumber: number | null;
}

/**
 * Ověří, zda je doklad posledním číslem ve své číselné řadě (`seq.nextNumber === n + 1`),
 * a při `commitRollback: true` atomicky vrátí čítač řady (`nextNumber`) zpět na `n`.
 * Volejte uvnitř `db.transaction` (při `commitRollback: true` zamyká řádek řady `FOR UPDATE`).
 */
export async function inspectAndRollbackDocumentNumber(
  executor: DbTransaction | typeof db,
  params: {
    companyId: string;
    docType: SequenceDocType;
    issueDate: string;
    number: string;
    sequenceId?: string | null;
    commitRollback: boolean;
  },
): Promise<RollbackNumberResult> {
  const docNum = params.number.trim();
  let matchedSeq: NumberSequence | undefined;
  let parsedN: number | null = null;

  if (params.sequenceId) {
    const baseQuery = executor
      .select()
      .from(numberSequences)
      .where(
        and(
          eq(numberSequences.id, params.sequenceId),
          eq(numberSequences.companyId, params.companyId),
        ),
      );
    const [seq] = params.commitRollback ? await baseQuery.for("update") : await baseQuery;
    if (seq) {
      const n = parseSeriesNumber(seq, docNum);
      if (n !== null) {
        matchedSeq = seq;
        parsedN = n;
      }
    }
  }

  if (!matchedSeq) {
    const parsedYear = /^\d{4}-\d{2}-\d{2}$/.test(params.issueDate)
      ? Number(params.issueDate.slice(0, 4))
      : null;
    if (parsedYear !== null) {
      const baseQuery = executor
        .select()
        .from(numberSequences)
        .where(
          and(
            eq(numberSequences.companyId, params.companyId),
            eq(numberSequences.docType, params.docType),
            eq(numberSequences.year, parsedYear),
          ),
        )
        .orderBy(asc(numberSequences.id));
      const candidates = params.commitRollback ? await baseQuery.for("update") : await baseQuery;
      for (const seq of candidates) {
        const n = parseSeriesNumber(seq, docNum);
        if (n !== null) {
          matchedSeq = seq;
          parsedN = n;
          break;
        }
      }
    }
  }

  if (!matchedSeq || parsedN === null) {
    return {
      belongsToSequence: false,
      isLatestInSequence: true,
      sequenceId: null,
      sequenceName: null,
      seriesNumber: null,
      currentNextNumber: null,
    };
  }

  let currentNextNumber = matchedSeq.nextNumber;
  if (matchedSeq.pattern === "n") {
    const rows = await executor
      .select()
      .from(numberSequences)
      .where(
        and(
          eq(numberSequences.companyId, params.companyId),
          eq(numberSequences.docType, params.docType),
        ),
      );
    currentNextNumber = effectiveNextNumber(matchedSeq, rows);
  }
  const isLatestInSequence =
    matchedSeq.nextNumber === parsedN + 1 && currentNextNumber === parsedN + 1;
  if (params.commitRollback && isLatestInSequence) {
    await executor
      .update(numberSequences)
      .set({ nextNumber: parsedN })
      .where(
        and(
          eq(numberSequences.id, matchedSeq.id),
          eq(numberSequences.companyId, params.companyId),
          eq(numberSequences.nextNumber, parsedN + 1),
        ),
      );
  }

  return {
    belongsToSequence: true,
    isLatestInSequence,
    sequenceId: matchedSeq.id,
    sequenceName: matchedSeq.name,
    seriesNumber: parsedN,
    currentNextNumber,
  };
}
