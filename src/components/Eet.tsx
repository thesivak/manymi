"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { EET_LINKS, isEetInForce, type EetRecord } from "@/lib/domain/eet";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";

const LINK_CLASS = "underline underline-offset-4 hover:text-foreground";

export function EetExternalLink({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className={LINK_CLASS}>
      {children}
    </a>
  );
}

/** Upozornění u úhrady, která podléhá EET. */
export function EetWarning({ className }: { className?: string }) {
  return (
    <Alert className={className} role="status">
      <AlertTitle>Zaevidujte tržbu mimo Manymi</AlertTitle>
      <AlertDescription className="text-xs">
        Manymi zatím tržby do EET neodesílá. Tuto úhradu je potřeba zaevidovat jinde, například v aplikaci{" "}
        <EetExternalLink href={EET_LINKS.mojeEet}>MOJE eet</EetExternalLink> nebo na pokladně. Koho se evidence
        týká, uvádí{" "}
        <EetExternalLink href={EET_LINKS.whoIsAffected}>Finanční správa</EetExternalLink>.
      </AlertDescription>
    </Alert>
  );
}

/** Přepínač „podléhá EET“ ve formuláři úhrady; pro data před účinností zákona je vypnutý. */
export function EetField({
  id,
  checked,
  date,
  onChange,
  hint,
}: {
  id: string;
  checked: boolean;
  date: string;
  onChange: (value: boolean) => void;
  hint?: string;
}) {
  const inForce = isEetInForce(date);
  return (
    <div className="space-y-2.5">
      <div className="flex items-center gap-2.5">
        <Switch id={id} checked={inForce && checked} disabled={!inForce} onCheckedChange={onChange} />
        <Label htmlFor={id}>Podléhá EET</Label>
        <span className="text-xs text-muted-foreground">
          {inForce ? "Předvyplněno podle způsobu úhrady, můžete změnit." : "EET 2.0 platí od 1. 1. 2027."}
        </span>
      </div>
      {inForce && checked && (
        <>
          <EetWarning />
          {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
        </>
      )}
    </div>
  );
}

/** Přepínač příznaku u už zapsané úhrady, prodejky nebo pokladního dokladu. */
export function EetToggle({
  kind,
  id,
  value,
  date,
  label,
}: {
  kind: EetRecord["kind"];
  id: string;
  value: boolean | null;
  date: string;
  label: string;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  if (!isEetInForce(date)) return <span className="text-xs text-muted-foreground">—</span>;

  async function change(subjectToEet: boolean) {
    setBusy(true);
    try {
      const res = await fetch("/api/eet", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind, id, subjectToEet }),
      });
      if (!res.ok) {
        const json = await res.json().catch(() => ({}));
        toast.error(json.error ?? "Příznak EET se nepodařilo změnit.");
        return;
      }
      toast.success(
        subjectToEet
          ? "Označeno jako podléhající EET. Tržbu zaevidujte mimo Manymi."
          : "Úhrada už není označená jako podléhající EET.",
      );
      router.refresh();
    } catch {
      toast.error("Chyba spojení se serverem — příznak EET se nezměnil.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Switch
      aria-label={`Podléhá EET: ${label}`}
      checked={value === true}
      disabled={busy}
      onCheckedChange={(v) => void change(v)}
    />
  );
}

/** Jednorázově skrytelné upozornění v Přehledu. */
export function EetNotice({ canDismiss }: { canDismiss: boolean }) {
  const router = useRouter();
  const [hidden, setHidden] = useState(false);
  if (hidden) return null;

  async function dismiss() {
    setHidden(true);
    const res = await fetch("/api/eet/notice", { method: "DELETE" }).catch(() => null);
    if (!res?.ok) {
      setHidden(false);
      toast.error("Upozornění se nepodařilo skrýt.");
      return;
    }
    router.refresh();
  }

  return (
    <Alert className="mt-6" role="status">
      <AlertTitle>EET 2.0 platí od 1. 1. 2027, Manymi zatím tržby neodesílá</AlertTitle>
      <AlertDescription>
        Přijímáte hotovost, karty na terminálu nebo QR platby na místě? Takové tržby evidujte mimo Manymi (
        <EetExternalLink href={EET_LINKS.mojeEet}>MOJE eet</EetExternalLink> nebo pokladna). Manymi je jen označí
        v přehledu{" "}
        <Link href="/finance?tab=eet" className={LINK_CLASS}>
          Finance → EET
        </Link>
        .{" "}
        <Link href="/nastaveni?tab=eet" className={LINK_CLASS}>
          Jak to funguje
        </Link>
      </AlertDescription>
      {canDismiss && (
        <Button type="button" variant="outline" size="sm" className="mt-3" onClick={() => void dismiss()}>
          Rozumím, skrýt
        </Button>
      )}
    </Alert>
  );
}
