import { parseVatBreakdownSnapshot } from "./money";

/**
 * Jednotný výpočet hrubé částky (vč. DPH, bez haléřového zaokrouhlení) daňového dokladu k přijaté
 * platbě — sdílený napříč vystavením DD, vyúčtováním zálohy i stornem platby, aby nikdy
 * nevznikl nesoulad mezi zaokrouhleným `invoices.totalMinor` (např. ze staršího importu) a rozpisem DPH.
 */
export function resolveTaxDocumentGrossMinor(
  td: {
    vatBreakdownJson?: string | null;
    totalMinor: number;
    roundingMinor?: number | null;
  },
  items?: Array<{ totalMinor: number }>,
): number {
  const snap = parseVatBreakdownSnapshot(td.vatBreakdownJson);
  if (snap && snap.vatBreakdown.length > 0) {
    return snap.vatBreakdown.reduce((sum, b) => sum + (b.totalMinor > 0 ? b.totalMinor : 0), 0);
  }
  if (items && items.length > 0) {
    return items.reduce((sum, it) => sum + it.totalMinor, 0);
  }
  return td.totalMinor - (td.roundingMinor ?? 0);
}

/**
 * Přesný bin-by-bin solver pro případ nulové rezervy (`sum(docs) === sum(slots)`):
 * plní sloty od nejmenšího přesným součtem podmnožiny zbývajících dokladů (s memoizací
 * neúspěšných stavů a prořezáváním suffixového součtu), takže i velké 3-partition instance
 * (např. 9 slotů × 27 dokladů) vyřeší za zlomek milisekundy.
 */
function solveExactZeroSlackPartition(
  slotCapacities: number[],
  sortedDocsDesc: number[],
  maxVisits: number,
): { solved: boolean; exhausted: boolean } {
  const activeSlots = slotCapacities.filter((c) => c > 0).sort((a, b) => a - b);
  const used = new Uint8Array(sortedDocsDesc.length);
  const failedSubproblems = new Set<string>();
  let visits = 0;
  let exhausted = false;

  const stateKey = (slotIdx: number): string => {
    let key = `${slotIdx}:`;
    for (let i = 0; i < sortedDocsDesc.length; i++) {
      if (!used[i]) key += `${sortedDocsDesc[i]},`;
    }
    return key;
  };

  const fillSlot = (slotIdx: number, startDocIdx: number, remCap: number): boolean => {
    if (exhausted) return false;
    if (++visits > maxVisits) {
      exhausted = true;
      return false;
    }
    if (remCap === 0) {
      if (slotIdx + 1 === activeSlots.length) return true;
      const key = stateKey(slotIdx + 1);
      if (failedSubproblems.has(key)) return false;
      if (fillSlot(slotIdx + 1, 0, activeSlots[slotIdx + 1])) return true;
      failedSubproblems.add(key);
      return false;
    }
    // Suffixový součet dostupných položek od startDocIdx (prořezání nemožných větví)
    let availSum = 0;
    for (let i = startDocIdx; i < sortedDocsDesc.length; i++) {
      if (!used[i] && sortedDocsDesc[i] <= remCap) availSum += sortedDocsDesc[i];
    }
    if (availSum < remCap) return false;

    let prevTried = -1;
    for (let i = startDocIdx; i < sortedDocsDesc.length; i++) {
      if (used[i]) continue;
      const v = sortedDocsDesc[i];
      if (v > remCap) continue;
      if (v === prevTried) continue;
      prevTried = v;
      used[i] = 1;
      if (fillSlot(slotIdx, i + 1, remCap - v)) return true;
      used[i] = 0;
      if (exhausted) return false;
    }
    return false;
  };

  if (activeSlots.length === 0) return { solved: sortedDocsDesc.length === 0, exhausted: false };
  const solved = fillSlot(0, 0, activeSlots[0]);
  return { solved, exhausted };
}

/**
 * Přesný deterministický solver pro přiřazení nenavázaných historických daňových dokladů
 * jednoho kalendářního dne k jednotlivým platebním slotům téhož dne (každý DD do JEDNOHO slotu).
 * Rozlišuje prokázanou neřešitelnost od vyčerpání vyhledávacího limitu (`exhausted`).
 */
function assignDayLegacyTaxDocsExact(
  slotCapacities: number[],
  docAmounts: number[],
): { ok: true; remaining: number[] } | { ok: false; exhausted: boolean } {
  if (docAmounts.length === 0) return { ok: true, remaining: slotCapacities.slice() };
  const sortedDocs = [...docAmounts].sort((a, b) => b - a);
  const totalNeeded = sortedDocs.reduce((acc, v) => acc + v, 0);
  const totalAvailable = slotCapacities.reduce((acc, v) => acc + v, 0);
  if (totalNeeded > totalAvailable) return { ok: false, exhausted: false };
  const maxSlot = slotCapacities.reduce((m, v) => (v > m ? v : m), 0);
  if (sortedDocs[0] > maxSlot) return { ok: false, exhausted: false };

  const maxVisits = 200_000;

  // Rychlá přesná cesta pro nulovou rezervu (každý slot musí být naplněn beze zbytku)
  if (totalNeeded === totalAvailable) {
    const res = solveExactZeroSlackPartition(slotCapacities, sortedDocs, maxVisits);
    if (res.solved) {
      return { ok: true, remaining: slotCapacities.map(() => 0) };
    }
    return { ok: false, exhausted: res.exhausted };
  }

  // Suffixové součty a minimum zbývajících dokladů pro prořezání nepoužitelných zbytků slotů
  const suffixSum = new Array<number>(sortedDocs.length + 1).fill(0);
  for (let i = sortedDocs.length - 1; i >= 0; i--) {
    suffixSum[i] = suffixSum[i + 1] + sortedDocs[i];
  }
  const minDoc = sortedDocs[sortedDocs.length - 1];

  const caps = slotCapacities.slice();
  const failedStates = new Set<string>();
  let visits = 0;
  let exhausted = false;

  const dfs = (idx: number): boolean => {
    if (idx === sortedDocs.length) return true;
    if (++visits > maxVisits) {
      exhausted = true;
      return false;
    }

    const need = sortedDocs[idx];
    let usableCapSum = 0;
    let maxCap = 0;
    for (let i = 0; i < caps.length; i++) {
      const c = caps[i];
      if (c > maxCap) maxCap = c;
      if (c >= minDoc) usableCapSum += c;
    }
    if (need > maxCap || usableCapSum < suffixSum[idx]) return false;

    const canonical = `${idx}:${caps
      .filter((c) => c >= minDoc)
      .sort((a, b) => b - a)
      .join(",")}`;
    if (failedStates.has(canonical)) return false;

    const candidates: number[] = [];
    for (let i = 0; i < caps.length; i++) {
      if (caps[i] >= need) candidates.push(i);
    }
    candidates.sort((a, b) => {
      const exactA = caps[a] === need ? 0 : 1;
      const exactB = caps[b] === need ? 0 : 1;
      if (exactA !== exactB) return exactA - exactB;
      return caps[a] - caps[b];
    });
    const seenCap = new Set<number>();
    for (const i of candidates) {
      const c = caps[i];
      if (seenCap.has(c)) continue;
      seenCap.add(c);
      caps[i] = c - need;
      if (dfs(idx + 1)) return true;
      caps[i] = c;
      if (exhausted) return false;
    }
    failedStates.add(canonical);
    return false;
  };

  if (dfs(0)) return { ok: true, remaining: caps };
  return { ok: false, exhausted };
}

/**
 * Striktně přiřadí navázané (`sourcePaymentId != null`) i historické nenavázané (`sourcePaymentId == null`)
 * daňové doklady k přijatým platbám zálohové faktury (§ 20a / § 37a ZDPH):
 * - odmítá nekladné daňové doklady (`totalMinor <= 0`),
 * - každý nenavázaný daňový doklad musí pokrýt JEDNU konkrétní platbu téhož dne (přesný per-day solver).
 */
export function reconcileProformaTaxDocsToSlots(
  allocs: Array<{ paymentId: string; amountMinor: number; paidAt: string }>,
  existingTaxDocs: Array<{
    sourcePaymentId: string | null;
    duzp: string;
    totalMinor: number;
    number?: string;
  }>,
):
  | { ok: true; uncoveredByPayment: Map<string, number> }
  | { ok: false; error: string; searchExhausted?: boolean } {
  const remainingByPayment = new Map<string, number>();
  const orderedSlots: Array<{ paymentId: string; payDay: string }> = [];
  for (const a of allocs) {
    const amt = Math.max(0, a.amountMinor);
    if (!remainingByPayment.has(a.paymentId)) {
      orderedSlots.push({ paymentId: a.paymentId, payDay: a.paidAt.slice(0, 10) });
    }
    remainingByPayment.set(a.paymentId, (remainingByPayment.get(a.paymentId) ?? 0) + amt);
  }
  const slotDayByPayment = new Map(orderedSlots.map((s) => [s.paymentId, s.payDay]));

  for (const td of existingTaxDocs) {
    if (td.totalMinor <= 0) {
      return {
        ok: false,
        error: `Existující daňový doklad k přijaté platbě${td.number ? ` č. ${td.number}` : ""} má nekladnou částku — nejprve jej stornujte.`,
      };
    }
    if (!td.sourcePaymentId) continue;
    const cur = remainingByPayment.get(td.sourcePaymentId);
    const slotDay = slotDayByPayment.get(td.sourcePaymentId);
    if (cur === undefined || slotDay !== td.duzp.slice(0, 10) || td.totalMinor > cur) {
      return {
        ok: false,
        error: `Navázaný daňový doklad${td.number ? ` č. ${td.number}` : ""} neodpovídá aktivní platbě zálohy v daný den nebo převyšuje její částku.`,
      };
    }
    remainingByPayment.set(td.sourcePaymentId, cur - td.totalMinor);
  }

  const unlinkedByDay = new Map<
    string,
    Array<{ duzp: string; totalMinor: number; number?: string }>
  >();
  for (const td of existingTaxDocs) {
    if (td.sourcePaymentId) continue;
    const tdDay = td.duzp.slice(0, 10);
    const list = unlinkedByDay.get(tdDay) ?? [];
    list.push(td);
    unlinkedByDay.set(tdDay, list);
  }

  for (const [tdDay, dayDocs] of [...unlinkedByDay.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const daySlots = orderedSlots.filter((s) => s.payDay === tdDay);
    const slotCaps = daySlots.map((s) => remainingByPayment.get(s.paymentId) ?? 0);
    const solved = assignDayLegacyTaxDocsExact(
      slotCaps,
      dayDocs.map((d) => d.totalMinor),
    );
    if (!solved.ok) {
      const sample = dayDocs[0];
      if (solved.exhausted) {
        return {
          ok: false,
          searchExhausted: true,
          error: `Přiřazení velkého počtu nenavázaných historických daňových dokladů (DUZP ${tdDay}) překročilo výpočetní limit — navažte prosím doklady na konkrétní platby.`,
        };
      }
      return {
        ok: false,
        error: `Historický nenavázaný daňový doklad${sample?.number ? ` č. ${sample.number}` : ""} (DUZP ${tdDay}) nelze jednoznačně přiřadit k jednotlivé platbě zálohy — nejprve jej stornujte nebo srovnejte úhrady.`,
      };
    }
    for (let i = 0; i < daySlots.length; i++) {
      remainingByPayment.set(daySlots[i].paymentId, solved.remaining[i]);
    }
  }

  return { ok: true, uncoveredByPayment: remainingByPayment };
}
