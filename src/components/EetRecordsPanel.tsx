"use client";

import { useState } from "react";
import Link from "next/link";
import { Download } from "lucide-react";
import { EET_LINKS, EET_RECORD_KIND_LABELS, paymentMethodLabel, type EetRecord } from "@/lib/domain/eet";
import { formatCzk, formatDateCz } from "@/lib/domain/money";
import { EetExternalLink, EetToggle } from "@/components/Eet";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

/** Finance → EET: úhrady označené jako podléhající EET, s obdobím a exportem CSV. */
export function EetRecordsPanel({ records }: { records: EetRecord[] }) {
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const visible = records.filter((r) => (!from || r.date >= from) && (!to || r.date <= to));

  const totals = new Map<string, number>();
  for (const r of visible) {
    if (!r.cancelled) totals.set(r.currency, (totals.get(r.currency) ?? 0) + r.amountMinor);
  }
  const query = new URLSearchParams({ format: "csv", ...(from ? { from } : {}), ...(to ? { to } : {}) });

  return (
    <div className="space-y-6">
      <p className="max-w-3xl text-sm text-muted-foreground leading-relaxed">
        Úhrady, prodejky a pokladní doklady označené jako podléhající EET. Manymi je do EET neodesílá: podle
        přehledu je zaevidujte mimo Manymi, například v{" "}
        <EetExternalLink href={EET_LINKS.mojeEet}>MOJE eet</EetExternalLink>. Příznak vypnete přepínačem, znovu ho
        zapnete u dokladu nebo v záložkách Pokladna a Všechny úhrady.
      </p>
      <div className="flex flex-wrap items-end gap-3">
        <div className="space-y-1.5">
          <Label htmlFor="eet-from">Od</Label>
          <Input id="eet-from" type="date" className="num" value={from} onChange={(e) => setFrom(e.target.value)} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="eet-to">Do</Label>
          <Input id="eet-to" type="date" className="num" value={to} onChange={(e) => setTo(e.target.value)} />
        </div>
        <Button asChild variant="outline">
          <a href={`/api/eet?${query}`}>
            <Download className="size-4" />
            Export CSV
          </a>
        </Button>
        <p className="num text-sm font-semibold sm:ml-auto">
          Celkem bez storna:{" "}
          {totals.size === 0
            ? formatCzk(0)
            : [...totals].map(([currency, minor]) => formatCzk(minor, { currency })).join(" · ")}
        </p>
      </div>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Datum</TableHead>
            <TableHead>Doklad</TableHead>
            <TableHead>Protistrana</TableHead>
            <TableHead>Způsob</TableHead>
            <TableHead className="text-right">Částka</TableHead>
            <TableHead>EET</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {visible.length === 0 ? (
            <TableRow>
              <TableCell colSpan={6} className="text-muted-foreground">
                {records.length === 0
                  ? "Zatím žádná úhrada není označená jako podléhající EET."
                  : "Ve zvoleném období není žádná úhrada podléhající EET."}
              </TableCell>
            </TableRow>
          ) : (
            visible.map((r) => (
              <TableRow key={`${r.kind}-${r.id}`} className={r.cancelled ? "opacity-60" : undefined}>
                <TableCell className="num whitespace-nowrap">{formatDateCz(r.date)}</TableCell>
                <TableCell>
                  <span className="num block font-semibold">
                    {r.invoiceId ? (
                      <Link href={`/faktury/${r.invoiceId}`} className="underline underline-offset-4">
                        {r.documentNumber}
                      </Link>
                    ) : (
                      r.documentNumber || "—"
                    )}
                    {r.cancelled && (
                      <Badge variant="outline" className="ml-2 text-[10px]">
                        Stornováno
                      </Badge>
                    )}
                  </span>
                  <span className="block text-xs text-muted-foreground">{EET_RECORD_KIND_LABELS[r.kind]}</span>
                </TableCell>
                <TableCell>{r.counterparty || "—"}</TableCell>
                <TableCell>{paymentMethodLabel(r.method, r.channel)}</TableCell>
                <TableCell className="text-right font-bold num whitespace-nowrap">
                  {formatCzk(r.amountMinor, { currency: r.currency })}
                </TableCell>
                <TableCell>
                  <EetToggle kind={r.kind} id={r.id} value date={r.date} label={r.documentNumber} />
                </TableCell>
              </TableRow>
            ))
          )}
        </TableBody>
      </Table>
    </div>
  );
}
