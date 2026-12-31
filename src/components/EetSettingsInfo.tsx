import Link from "next/link";
import { EET_LINKS } from "@/lib/domain/eet";
import { EetExternalLink } from "@/components/Eet";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

const DEFAULTS: Array<[string, string]> = [
  ["Hotově", "Ano"],
  ["Kartou na terminálu", "Ano"],
  ["Převodem na místě (QR u obsluhy)", "Ano"],
  ["Příjmový pokladní doklad", "Ano, kromě převodu mezi bankou a pokladnou"],
  ["Bankovní převod", "Ne"],
  ["Kartou online", "Ne"],
];

/** Nastavení → EET: co Manymi dělá a co ne. Jen vysvětlení, nic se nenastavuje. */
export function EetSettingsInfo() {
  return (
    <div className="max-w-2xl space-y-6 pt-2">
      <div className="space-y-3">
        <h2 className="h3">Evidence tržeb (EET 2.0)</h2>
        <p className="text-sm text-muted-foreground leading-relaxed">
          Evidence tržeb platí od 1. 1. 2027. <strong className="text-foreground">Manymi tržby do EET zatím
          neodesílá.</strong> Pomůže vám je jen označit a dohledat, zaevidovat je musíte jinde: v bezplatné webové
          aplikaci <EetExternalLink href={EET_LINKS.mojeEet}>MOJE eet</EetExternalLink> nebo na pokladně, která EET
          podporuje.
        </p>
      </div>

      <div className="space-y-3">
        <h3 className="text-sm font-bold">Co Manymi předvyplní</h3>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Způsob úhrady</TableHead>
              <TableHead>Podléhá EET</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {DEFAULTS.map(([method, value]) => (
              <TableRow key={method}>
                <TableCell>{method}</TableCell>
                <TableCell>{value}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
        <p className="text-sm text-muted-foreground leading-relaxed">
          Je to odhad podle způsobu úhrady, ne právní posouzení. Rozhodují okolnosti konkrétní platby a některé
          subjekty a činnosti mají výjimku, proto lze příznak u každé úhrady změnit. Podrobnosti uvádí Finanční
          správa: <EetExternalLink href={EET_LINKS.whoIsAffected}>modelové situace</EetExternalLink>,{" "}
          <EetExternalLink href={EET_LINKS.exemptions}>výjimky</EetExternalLink> a{" "}
          <EetExternalLink href={EET_LINKS.howToStart}>jak začít evidovat</EetExternalLink>.
        </p>
      </div>

      <div className="space-y-3">
        <h3 className="text-sm font-bold">Na co si dát pozor</h3>
        <ul className="list-disc space-y-1.5 pl-5 text-sm text-muted-foreground leading-relaxed">
          <li>U faktury se posuzuje každá úhrada zvlášť, ne celý doklad.</li>
          <li>
            Úhrady z párování s bankou se neoznačují. Pokud zákazník zaplatil převodem na místě, příznak zapněte
            ručně u úhrady.
          </li>
          <li>Importované a starší úhrady zůstávají neposouzené.</li>
          <li>Storno nebo odebrání úhrady v Manymi nic nemění v EET. Už zaevidovanou tržbu opravte i tam.</li>
          <li>Stejnou platbu neoznačujte dvakrát, například u faktury a zároveň na pokladním dokladu.</li>
        </ul>
      </div>

      <Button asChild variant="outline">
        <Link href="/finance?tab=eet">Zobrazit úhrady podléhající EET</Link>
      </Button>
    </div>
  );
}
