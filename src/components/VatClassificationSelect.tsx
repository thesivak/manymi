"use client";

import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { VatRegime } from "@/lib/domain/tax";
import {
  findVatClassification,
  vatClassificationCodes,
  type VatClassificationDirection,
} from "@/lib/domain/vat-classification";

const EMPTY = "__none__";

/** Výběr členění DPH: nejdřív kódy obvyklé pro daňový režim, pak ostatní. */
export function VatClassificationSelect({
  id,
  direction,
  vatRegime,
  value,
  onChange,
  emptyLabel,
  ariaLabel,
  className,
}: {
  id?: string;
  direction: VatClassificationDirection;
  /** Bez režimu (ceník) se kódy nedělí na obvyklé a ostatní. */
  vatRegime?: VatRegime;
  value: string | null;
  onChange: (code: string | null) => void;
  /** Text prázdné volby, např. „Podle režimu (01-02)“. */
  emptyLabel: string;
  ariaLabel?: string;
  className?: string;
}) {
  const codes = vatClassificationCodes(direction);
  const usual = vatRegime ? codes.filter((c) => c.regimes.includes(vatRegime)) : codes;
  const other = codes.filter((c) => !usual.includes(c));
  const option = (c: (typeof codes)[number]) => (
    <SelectItem key={c.code} value={c.code}>
      <span className="num">{c.code}</span> · {c.label}
    </SelectItem>
  );
  return (
    <Select value={value ?? EMPTY} onValueChange={(v) => onChange(v === EMPTY ? null : v)}>
      <SelectTrigger id={id} className={className} aria-label={ariaLabel}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent className="max-w-[calc(100vw-32px)]">
        <SelectItem value={EMPTY}>{emptyLabel}</SelectItem>
        <SelectGroup>
          {other.length > 0 && <SelectLabel>Obvyklé pro tento režim</SelectLabel>}
          {usual.map(option)}
        </SelectGroup>
        {other.length > 0 && (
          <SelectGroup>
            <SelectLabel>Ostatní kódy</SelectLabel>
            {other.map(option)}
          </SelectGroup>
        )}
      </SelectContent>
    </Select>
  );
}

/** Je zvolený kód pro daňový režim dokladu neobvyklý? (jen upozornění) */
export function isUnusualClassification(
  direction: VatClassificationDirection,
  code: string | null | undefined,
  vatRegime: VatRegime,
): boolean {
  const found = findVatClassification(direction, code);
  return Boolean(found && !found.regimes.includes(vatRegime));
}
