"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { WaitlistRow } from "@/lib/waitlist-admin";

function dateCz(iso: string) {
  return new Intl.DateTimeFormat("cs-CZ", { dateStyle: "medium", timeZone: "Europe/Prague" }).format(new Date(iso));
}

export function WaitlistAdmin({ initialRows }: { initialRows: WaitlistRow[] }) {
  const confirm = useConfirm();
  const [rows, setRows] = useState(initialRows);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");

  async function reload() {
    const res = await fetch("/api/admin/waitlist");
    const json = (await res.json().catch(() => ({}))) as { data?: WaitlistRow[] };
    if (json.data) setRows(json.data);
  }

  async function post(body: Record<string, string>, label: string) {
    setBusy(label);
    setMessage(null);
    const res = await fetch("/api/admin/waitlist", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const json = (await res.json().catch(() => ({}))) as { delivered?: boolean; error?: string };
    setBusy(null);
    if (!res.ok) {
      setMessage(json.error ?? "Pozvánku se nepodařilo odeslat.");
      return false;
    }
    setMessage(json.delivered ? "Pozvánka odeslána." : "Přístup povolen, ale e-mail se nepodařilo odeslat — pošlete odkaz ručně.");
    await reload();
    return true;
  }

  async function remove(row: WaitlistRow) {
    if (
      !(await confirm({
        title: `Smazat ${row.email} z waitlistu?`,
        description: row.invitedAt ? "Tím mu odeberete přístup do bety." : undefined,
        confirmLabel: "Smazat",
        destructive: true,
      }))
    )
      return;
    setBusy(row.id);
    await fetch(`/api/admin/waitlist?id=${encodeURIComponent(row.id)}`, { method: "DELETE" });
    setBusy(null);
    await reload();
  }

  const waiting = rows.filter((r) => !r.invitedAt).length;

  return (
    <div className="space-y-8">
      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={async (e) => {
          e.preventDefault();
          if (await post({ action: "invite_email", email, name }, "manual")) {
            setEmail("");
            setName("");
          }
        }}
      >
        <div className="grid gap-1.5">
          <Label htmlFor="waitlist-invite-email">Pozvat e-mailem</Label>
          <Input id="waitlist-invite-email" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="kamarad@firma.cz" className="w-72" />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="waitlist-invite-name">
            Jméno <span className="font-normal normal-case tracking-normal">— volitelné</span>
          </Label>
          <Input id="waitlist-invite-name" value={name} onChange={(e) => setName(e.target.value)} className="w-56" />
        </div>
        <Button type="submit" disabled={busy !== null}>
          {busy === "manual" ? "Posílám…" : "Pozvat"}
        </Button>
      </form>

      {message && <p className="text-sm" role="status">{message}</p>}

      <div>
        <h2 className="h3" style={{ marginBottom: 12 }}>
          Přihlášky ({rows.length}, čeká {waiting})
        </h2>
        {rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">Na waitlistu zatím nikdo není.</p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>E-mail</TableHead>
                <TableHead>Jméno / firma</TableHead>
                <TableHead>Přihlášen</TableHead>
                <TableHead>Stav</TableHead>
                <TableHead className="text-right">Akce</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((row) => (
                <TableRow key={row.id}>
                  <TableCell className="font-semibold">{row.email}</TableCell>
                  <TableCell>
                    {row.name || "—"}
                    {row.company && <div className="text-muted-foreground text-xs">{row.company}</div>}
                  </TableCell>
                  <TableCell className="num whitespace-nowrap">{dateCz(row.createdAt)}</TableCell>
                  <TableCell className="whitespace-nowrap">
                    {row.registered ? "Má účet" : row.invitedAt ? `Pozván ${dateCz(row.invitedAt)}` : "Čeká"}
                  </TableCell>
                  <TableCell className="text-right whitespace-nowrap">
                    {!row.registered && (
                      <Button
                        type="button"
                        size="sm"
                        variant={row.invitedAt ? "outline" : "default"}
                        disabled={busy !== null}
                        onClick={() => post({ action: "invite", id: row.id }, row.id)}
                      >
                        {busy === row.id ? "Posílám…" : row.invitedAt ? "Poslat znovu" : "Pozvat"}
                      </Button>
                    )}{" "}
                    <Button type="button" size="sm" variant="link" disabled={busy !== null} onClick={() => remove(row)}>
                      Smazat
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </div>
    </div>
  );
}
