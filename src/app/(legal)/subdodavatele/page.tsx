import Link from "next/link";
import { LegalDoc } from "@/components/legal/LegalDoc";
import { OPERATOR, SUBPROCESSORS, USER_INITIATED_SERVICES } from "@/lib/legal/config";

export const metadata = {
  title: "Subdodavatelé a umístění dat — Manymi",
  description: "Seznam dalších zpracovatelů osobních údajů služby Manymi a místo uložení dat.",
};

export default function SubprocessorsPage() {
  return (
    <LegalDoc title="Subdodavatelé a umístění dat">
      <p>
        Toto je aktuální seznam dalších zpracovatelů ve smyslu čl. 28 odst. 2 GDPR, které{" "}
        {OPERATOR.name} využívá při poskytování služby {OPERATOR.serviceName}. Seznam je součástí{" "}
        <Link href="/zpracovatelska-smlouva">zpracovatelské smlouvy</Link>. O plánované změně vás
        informujeme e-mailem nejméně 30 dní předem.
      </p>

      <h2>Kde jsou vaše data</h2>
      <p>
        Databáze (účty, přihlášení, firmy, doklady, kontakty, přílohy, historie e-mailů) i serverová
        část aplikace běží v <strong>Evropské unii — ve Frankfurtu nad Mohanem (Německo)</strong>.
        Přihlašování provozujeme sami ve stejné databázi; identity uživatelů nepředáváme žádné
        externí službě pro správu účtů.
      </p>

      <h2>Další zpracovatelé</h2>
      <div className="legal-table-wrap">
        <table className="legal-table">
          <thead>
            <tr>
              <th>Zpracovatel</th>
              <th>Účel</th>
              <th>Umístění dat</th>
              <th>Záruky při předání</th>
            </tr>
          </thead>
          <tbody>
            {SUBPROCESSORS.map((s) => (
              <tr key={s.name}>
                <td>
                  <strong>{s.name}</strong>
                  <br />
                  {s.seat}
                </td>
                <td>{s.purpose}</td>
                <td>{s.dataLocation}</td>
                <td>{s.transferSafeguard}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p>
        Mateřské společnosti těchto poskytovatelů sídlí v USA. Pro případ přístupu z USA (např.
        technická podpora) je předání upraveno standardními smluvními doložkami EU a/nebo
        certifikací v rámci EU-US Data Privacy Framework.
      </p>

      <h2>Služby, které zapojujete vy</h2>
      <p>Následující služby nejsou našimi zpracovateli; využijí se jen tehdy, když je sami použijete:</p>
      <ul>
        {USER_INITIATED_SERVICES.map((s) => (
          <li key={s.name}>
            <strong>{s.name}</strong> — {s.note}
          </li>
        ))}
      </ul>
    </LegalDoc>
  );
}
