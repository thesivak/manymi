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
import { and, eq, sql } from "drizzle-orm";
import type { db } from "@/db";
import { invoices, numberSequences, type NumberSequence } from "@/db/schema";
import { DEFAULT_SEQUENCE_SEPARATOR, formatInvoiceNumber, isRealIsoDate } from "./czech";
import { DOC_TYPE_LABELS, type SalesDocType } from "./money";

export { DEFAULT_SEQUENCE_SEPARATOR };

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
  | "isDefault"
  | "createdAt"
>;

export interface SequenceScope {
  companyId: string;
  docType: SalesDocType;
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
      DOC_TYPE_LABELS[seq.docType as SalesDocType]?.short ?? seq.docType
    }), ne pro ${DOC_TYPE_LABELS[scope.docType].short.toLowerCase()}.`;
  }
  if (seq.year !== scope.year) {
    return `Číselná řada „${seq.name}“ je pro rok ${seq.year}, ale datum vystavení je v roce ${scope.year}. Zvolte řadu pro rok ${scope.year}.`;
  }
  return null;
}

const MAX_SERIES_NUMBER = 999_999_999;

/**
 * Pokud `number` přesně odpovídá formátu dané řady, vrátí jeho pořadové číslo, jinak null
 * (pak jde o ručně zadané číslo mimo řadu).
 */
export function parseSeriesNumber(
  seq: Pick<SequenceLike, "prefix" | "year" | "padding" | "separator">,
  number: string,
): number | null {
  const head = `${seq.prefix}${seq.year}${seq.separator}`;
  if (!number.startsWith(head)) return null;
  const tail = number.slice(head.length);
  if (!/^\d+$/.test(tail)) return null;
  const n = Number(tail);
  if (!Number.isSafeInteger(n) || n < 1 || n > MAX_SERIES_NUMBER) return null;
  if (formatInvoiceNumber(seq.prefix, seq.year, n, seq.padding, seq.separator) !== number) {
    return null;
  }
  return n;
}

/**
 * Prefix nebo oddělovač obsahuje složené závorky — pozůstatek nerozvinuté masky z importu
 * (např. „B{“ + „}{“ z masky „B{RRRR}{CCCC}“), který by vydal číslo „B{2026}{0003“.
 */
export function hasLeakedTemplateSyntax(
  seq: Pick<SequenceLike, "prefix" | "separator">,
): boolean {
  return /[{}]/.test(seq.prefix) || /[{}]/.test(seq.separator);
}

/**
 * Validace prefixu a oddělovače zadaných v Nastavení. Oddělovač smí být prázdný (RRRRNNNN)
 * nebo krátký text bez číslic („-“, „/“, „-FV-“); složené závorky nikde.
 */
export function sequenceFormatProblem(input: { prefix: string; separator: string }): string | null {
  if (/[{}]/.test(input.prefix)) return "Prefix řady nesmí obsahovat složené závorky { }.";
  if (input.prefix.length > 20) return "Prefix řady může mít nejvýše 20 znaků.";
  if (/[{}]/.test(input.separator)) return "Oddělovač řady nesmí obsahovat složené závorky { }.";
  if (/\d/.test(input.separator)) return "Oddělovač řady nesmí obsahovat číslice.";
  if (input.separator.length > 5) return "Oddělovač řady může mít nejvýše 5 znaků.";
  return null;
}

/** Poškozenou řadu nelze použít k vystavení dokladu; vrací chybovou hlášku, nebo null. */
export function malformedSequenceProblem(
  seq: Pick<SequenceLike, "name" | "prefix" | "separator">,
): string | null {
  return hasLeakedTemplateSyntax(seq)
    ? `Číselná řada „${seq.name}“ má poškozený formát (prefix „${seq.prefix}“, oddělovač „${seq.separator}“). Opravte ji v Nastavení → Číselné řady.`
    : null;
}

/**
 * Ověří konečné číslo dokladu (ruční i z řady). Složené závorky jsou vždy pozůstatek
 * nerozvinuté masky (např. „B{2026}{0003“) — takové číslo se nesmí vydat.
 */
export function documentNumberProblem(number: string): string | null {
  if (!number.trim()) return "Číslo dokladu nesmí být prázdné.";
  if (/[{}]/.test(number)) {
    return `Číslo dokladu „${number}“ obsahuje nerozvinutou masku číselné řady ({ }). Zadejte platné číslo nebo opravte řadu v Nastavení → Číselné řady.`;
  }
  return null;
}

/** Hodnoty nové řady pro rok, s převzetím formátu ze vzorové řady stejného typu. */
export function buildNewSequenceValues(
  template: Pick<SequenceLike, "name" | "prefix" | "separator" | "padding"> | null,
  scope: SequenceScope,
  id: string,
  now: string,
): typeof numberSequences.$inferInsert {
  // Poškozenou řadu (nerozvinutá maska) nikdy nekopírujeme do nového roku.
  if (template && hasLeakedTemplateSyntax(template)) template = null;
  return {
    id,
    companyId: scope.companyId,
    docType: scope.docType,
    name: template?.name ?? DOC_TYPE_LABELS[scope.docType].short,
    prefix: template?.prefix ?? DOC_TYPE_LABELS[scope.docType].prefix,
    separator: template?.separator ?? DEFAULT_SEQUENCE_SEPARATOR,
    year: scope.year,
    nextNumber: 1,
    padding: template?.padding ?? 4,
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
      number: formatInvoiceNumber(seq.prefix, seq.year, seq.nextNumber, seq.padding, seq.separator),
    };
  }
  const tpl = buildNewSequenceValues(pickTemplateSequence(rows, scope), scope, "", "");
  return {
    sequence: null,
    number: formatInvoiceNumber(
      tpl.prefix ?? "",
      scope.year,
      1,
      tpl.padding ?? 4,
      tpl.separator ?? DEFAULT_SEQUENCE_SEPARATOR,
    ),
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
  docType: SalesDocType,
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
  docType: SalesDocType;
  issueDate: string;
  sequenceId?: string | null;
  /** Číslo z formuláře. Prázdné = přidělit z řady. Mimo formát řady = ruční číslo. */
  requestedNumber?: string | null;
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
 * - n <  next → zastaralý náhled (číslo už někdo vzal) → přidělí se další volné.
 */
export async function allocateDocumentNumber(
  tx: DbTransaction,
  input: AllocateNumberInput,
): Promise<AllocatedNumber> {
  const year = issueYearFromDate(input.issueDate);
  const scope: SequenceScope = { companyId: input.companyId, docType: input.docType, year };
  const seq = await resolveSequence(tx, scope, input.sequenceId);
  const seqProblem = malformedSequenceProblem(seq);
  if (seqProblem) throw new NumberingError(seqProblem, 409);

  const requested = input.requestedNumber?.trim() ?? "";
  const requestedN = requested ? parseSeriesNumber(seq, requested) : null;
  if (requested && requestedN === null) {
    const numberProblem = documentNumberProblem(requested);
    if (numberProblem) throw new NumberingError(numberProblem, 400);
    return { sequenceId: seq.id, number: requested, fromSequence: false };
  }

  // Automatické číslo přeskočí čísla obsazená ručně (např. změnou čísla existujícího dokladu),
  // jinak by řada narážela na kolizi a rollback by čítač vrátil na stejnou hodnotu.
  for (let attempt = 0; attempt < MAX_OCCUPIED_SKIPS; attempt += 1) {
    const allocated = await bumpSequence(tx, input.companyId, seq.id, requestedN ?? 0);
    if (requestedN !== null) return allocated;
    const [taken] = await tx
      .select({ id: invoices.id })
      .from(invoices)
      .where(and(eq(invoices.companyId, input.companyId), eq(invoices.number, allocated.number)))
      .limit(1);
    if (!taken) return allocated;
  }
  throw new NumberingError("V číselné řadě se nepodařilo najít volné číslo. Zkontrolujte nastavení řady.", 409);
}

const MAX_OCCUPIED_SKIPS = 50;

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
    });
  if (!row) {
    throw new NumberingError("Číselná řada nebyla nalezena.", 409);
  }
  return {
    sequenceId,
    number: formatInvoiceNumber(
      row.prefix,
      row.year,
      Number(row.allocated),
      row.padding,
      row.separator,
    ),
    fromSequence: true,
  };
}
