"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  DEFAULT_POHODA_VAT_IDS,
  MAX_POHODA_IDS_LENGTH,
  parsePohodaVatMap,
  PURCHASE_VAT_CLASSIFICATIONS,
  SALES_VAT_CLASSIFICATIONS,
} from "@/lib/domain/vat-classification";

const GROUPS = [
  { title: "Prodej", codes: SALES_VAT_CLASSIFICATIONS },
  { title: "Nákup", codes: PURCHASE_VAT_CLASSIFICATIONS },
] as const;

/** Zkratky členění DPH pro export do POHODY; prázdné pole = výchozí zkratka, pokud ji kód má. */
export function PohodaVatMapCard({ mapJson, isOwner }: { mapJson: string | null; isOwner: boolean }) {
  const router = useRouter();
  const [map, setMap] = useState<Record<string, string>>(() => parsePohodaVatMap(mapJson));
  const [busy, setBusy] = useState(false);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await fetch("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "pohoda_vat_map", map }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(json.error ?? "Zkratky se nepodařilo uložit.");
        return;
      }
      toast.success("Zkratky pro POHODU byly uloženy.");
      router.refresh();
    } catch {
      toast.error("Chyba spojení se serverem.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-base">Členění DPH v POHODĚ</CardTitle>
        <CardDescription>
          Zkratky z agendy Členění DPH ve vaší POHODĚ. Šedě je běžná výchozí zkratka, ověřte ji s účetní.
          Kód bez zkratky se do XML nezapíše a export na to upozorní.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={save} className="space-y-4">
          <fieldset disabled={!isOwner || busy} className="min-w-0 space-y-4">
            {GROUPS.map((group) => (
              <details key={group.title}>
                <summary className="cursor-pointer text-sm font-medium">
                  {group.title} ({group.codes.length} kódů)
                </summary>
                <div className="mt-3 space-y-2">
                  {group.codes.map((c) => (
                    <div key={c.code} className="grid grid-cols-[minmax(0,1fr)_112px] items-center gap-3">
                      <label htmlFor={`pohoda-${c.code}`} className="text-xs text-muted-foreground">
                        <span className="num font-semibold text-foreground">{c.code}</span> {c.label}
                      </label>
                      <Input
                        id={`pohoda-${c.code}`}
                        className="h-8 text-xs"
                        maxLength={MAX_POHODA_IDS_LENGTH}
                        placeholder={DEFAULT_POHODA_VAT_IDS[c.code] ?? "—"}
                        value={map[c.code] ?? ""}
                        onChange={(e) => setMap((p) => ({ ...p, [c.code]: e.target.value }))}
                      />
                    </div>
                  ))}
                </div>
              </details>
            ))}
            {isOwner && (
              <Button type="submit" variant="outline">
                Uložit zkratky
              </Button>
            )}
          </fieldset>
        </form>
      </CardContent>
    </Card>
  );
}
