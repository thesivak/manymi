import { todayIso } from "@/lib/domain/czech";
import { formatDateCz } from "@/lib/domain/money";
import Link from "next/link";
import type { RelatedInvoice } from "@/lib/domain/advance-invoices";

export function InvoiceDocumentChain({ documents, showPaymentHint = false, paymentDeadline }: {
  documents: RelatedInvoice[];
  showPaymentHint?: boolean;
  paymentDeadline?: string;
}) {
  if (documents.length === 0 && !showPaymentHint) return null;
  return (
    <aside className="mb-7 border-l-2 border-foreground pl-[26px] no-print" aria-label="Návaznost dokladů">
      {documents.length > 0 && (
        <>
          <h2 className="h3">Související doklady</h2>
          <ul className="mt-2 flex flex-wrap gap-x-6 gap-y-2 text-sm">
            {documents.map((doc) => (
              <li key={doc.id}>
                <Link href={`/faktury/${doc.id}`} className="underline decoration-[1.5px] underline-offset-4">
                  {doc.docType === "proforma" ? "Zdrojová záloha" : doc.docType === "tax_document" ? "Daňový doklad k platbě" : "Vyúčtovací faktura"}{" "}
                  <span className="num">{doc.number}</span>
                </Link>
                {doc.status === "cancelled" && <span className="text-muted-foreground"> — stornováno</span>}
              </li>
            ))}
          </ul>
        </>
      )}
      {showPaymentHint && (
        <p className={`mt-2 text-sm ${paymentDeadline && paymentDeadline < todayIso() ? "text-destructive" : "text-muted-foreground"}`}>
          Daňový doklad k přijaté platbě vystavte do 15 dnů od přijetí platby zálohy.
          {paymentDeadline && <> Termín: {formatDateCz(paymentDeadline)}.{paymentDeadline < todayIso() && " Lhůta již uplynula."}</>}
        </p>
      )}
    </aside>
  );
}
