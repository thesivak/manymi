"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { VatRegime } from "@/lib/domain/tax";
import type { VatClassificationDirection } from "@/lib/domain/vat-classification";
import { isUnusualClassification, VatClassificationSelect } from "./VatClassificationSelect";

/** Dodatečná oprava členění DPH na vystaveném nebo přijatém dokladu. Částky ani daň se nemění. */
export function VatClassificationDialog({
  direction,
  documentId,
  number,
  vatRegime,
  items,
  exported = false,
  onClose,
}: {
  direction: VatClassificationDirection;
  documentId: string;
  number: string;
  vatRegime: VatRegime;
  items: Array<{ description: string; vatClassification: string | null }>;
  exported?: boolean;
  onClose: () => void;
}) {
  const router = useRouter();
  const [previousCodes] = useState(() => items.map((it) => it.vatClassification));
  const [codes, setCodes] = useState(previousCodes);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function save() {
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/vat-classification", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ direction, id: documentId, codes, previousCodes }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(json.error ?? "Členění DPH se nepodařilo uložit.");
        return;
      }
      toast.success(`Členění DPH dokladu ${number} bylo uloženo.`);
      onClose();
      router.refresh();
    } catch {
      setError("Chyba spojení se serverem.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="grid-cols-[minmax(0,1fr)]">
        <DialogHeader>
          <DialogTitle>Členění DPH – {number}</DialogTitle>
          <DialogDescription>
            Účetní údaj pro přiznání k DPH a export. Částky, daň ani vzhled dokladu se nezmění.
            {exported ? " Doklad už byl předán účetní, o změně jí dejte vědět." : ""}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          {items.map((it, i) => (
            <div key={i} className="space-y-1.5">
              <label htmlFor={`vat-class-${i}`} className="block text-sm font-medium">
                {it.description}
              </label>
              <VatClassificationSelect
                id={`vat-class-${i}`}
                direction={direction}
                vatRegime={vatRegime}
                value={codes[i] ?? null}
                emptyLabel="Neurčeno"
                onChange={(code) => setCodes((prev) => prev.map((c, j) => (j === i ? code : c)))}
              />
              {isUnusualClassification(direction, codes[i], vatRegime) && (
                <p className="text-xs text-muted-foreground">
                  Kód není pro režim DPH tohoto dokladu obvyklý. Ověřte ho s účetní.
                </p>
              )}
            </div>
          ))}
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
            Zrušit
          </Button>
          <Button type="button" disabled={busy} onClick={() => void save()}>
            Uložit
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
