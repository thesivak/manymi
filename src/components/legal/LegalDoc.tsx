import { LEGAL_DOCUMENTS_EFFECTIVE_LABEL, OPERATOR } from "@/lib/legal/config";

export function LegalDoc({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <main className="legal-doc">
      <h1 className="display h2">{title}</h1>
      <p className="legal-meta">
        Účinné od {LEGAL_DOCUMENTS_EFFECTIVE_LABEL} · {OPERATOR.serviceName} · {OPERATOR.name}
      </p>
      {children}
    </main>
  );
}

export function OperatorBox() {
  return (
    <div className="legal-box">
      <strong>{OPERATOR.name}</strong>
      <br />
      IČO {OPERATOR.ico}, {OPERATOR.vatPayer ? "plátce DPH" : "neplátce DPH"}
      <br />
      se sídlem {OPERATOR.address}
      <br />
      {OPERATOR.registry}
      <br />
      E-mail: <a href={`mailto:${OPERATOR.supportEmail}`}>{OPERATOR.supportEmail}</a>
    </div>
  );
}
