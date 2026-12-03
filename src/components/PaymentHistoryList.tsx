import Link from "next/link";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatCzk, formatDateCz } from "@/lib/domain/money";
import type { PaymentHistory, RecordedPayment } from "@/lib/payment-history";

/**
 * Historie plateb dokladu: vlastní úhrady (s možností odebrání) a případně úhrady zdrojové
 * zálohové faktury, které jsou jen ke čtení (odebírají se na záloze).
 */
export function PaymentHistoryList({
  history,
  currency,
  busy,
  onDelete,
}: {
  history: PaymentHistory;
  currency: string;
  busy: boolean;
  onDelete: (paymentId: string) => void;
}) {
  const sourcePayments = history.source?.payments ?? [];
  const count = history.own.length + sourcePayments.length;
  const rows: Array<{ p: RecordedPayment; readOnly: boolean }> = [
    ...sourcePayments.map((p) => ({ p, readOnly: true })),
    ...history.own.map((p) => ({ p, readOnly: false })),
  ];

  return (
    <>
      <h3 className="mb-2.5 text-sm font-bold">Historie plateb ({count})</h3>
      {history.source && (
        <p className="mb-2 text-xs text-muted-foreground">
          Platba zálohy je zapsaná u zálohové faktury{" "}
          <Link href={`/faktury/${history.source.id}`} className="num underline underline-offset-4">
            {history.source.number}
          </Link>
          .
        </p>
      )}
      {count === 0 ? (
        <p className="text-xs text-muted-foreground">K tomuto dokladu zatím není zapsána žádná úhrada.</p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Datum</TableHead>
              <TableHead>Poznámka</TableHead>
              <TableHead className="text-right">Částka</TableHead>
              <TableHead className="text-right">Akce</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map(({ p, readOnly }) => (
              <TableRow key={`${readOnly ? "src" : "own"}-${p.paymentId}`}>
                <TableCell className="num whitespace-nowrap">{formatDateCz(p.paidAt)}</TableCell>
                <TableCell className="text-muted-foreground">
                  {p.note || "Úhrada"}
                  {readOnly && history.source ? ` · záloha ${history.source.number}` : ""}
                </TableCell>
                <TableCell className="text-right font-bold num whitespace-nowrap">
                  {formatCzk(p.amountMinor, { currency })}
                </TableCell>
                <TableCell className="text-right">
                  {readOnly ? (
                    <span className="text-xs text-muted-foreground">—</span>
                  ) : (
                    <button
                      type="button"
                      className="text-xs text-muted-foreground hover:text-destructive cursor-pointer"
                      disabled={busy}
                      onClick={() => onDelete(p.paymentId)}
                    >
                      Odebrat
                    </button>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </>
  );
}
