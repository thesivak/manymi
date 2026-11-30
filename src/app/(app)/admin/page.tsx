import { notFound } from "next/navigation";
import { ImpersonateButton } from "@/components/admin/ImpersonateButton";
import { WaitlistAdmin } from "@/components/WaitlistAdmin";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { getAdminOverview, listAdminAudit, listAdminUsers } from "@/lib/admin-stats";
import { formatCzk } from "@/lib/domain/money";
import { getRealSuperadmin } from "@/lib/superadmin";
import { listWaitlist } from "@/lib/waitlist-admin";

export const dynamic = "force-dynamic";
export const metadata = { title: "Superadmin — Manymi" };

function dateTimeCz(iso: string | Date | null) {
  if (!iso) return "—";
  return new Intl.DateTimeFormat("cs-CZ", { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/Prague" }).format(
    new Date(iso),
  );
}

const ACTION_LABELS: Record<string, string> = {
  impersonate_start: "Impersonace zahájena",
  impersonate_stop: "Impersonace ukončena",
};

export default async function SuperadminPage() {
  const admin = await getRealSuperadmin();
  if (!admin) notFound();

  const [overview, users, waitlist, audit] = await Promise.all([
    getAdminOverview(),
    listAdminUsers(),
    listWaitlist(),
    listAdminAudit(),
  ]);
  const { app, stats } = overview;

  const kpis: Array<[string, string, string]> = [
    ["Uživatelé", String(stats.users), `+${stats.usersNew7} za 7 dní · +${stats.usersNew30} za 30 dní`],
    ["Aktivní uživatelé", String(stats.active7), `${stats.active1} dnes · ${stats.active30} za 30 dní`],
    ["Firmy", String(stats.companies), `${stats.invoices} dokladů celkem`],
    [
      "Vystaveno tento měsíc",
      formatCzk(stats.issuedThisMonthCzkMinor),
      `${stats.issuedThisMonth} faktur napříč firmami`,
    ],
    ["AI asistenti", String(stats.aiConnections), `${stats.oauthClients} registrovaných klientů · ${stats.apiKeysActive} API klíčů`],
    ["Waitlist", String(stats.waitlistWaiting), `čeká · ${stats.waitlistInvited} pozváno · ${stats.waitlistTotal} celkem`],
  ];

  const appRows: Array<[string, string]> = [
    ["Verze aplikace", app.version],
    ["Prostředí", `${app.environment} · region ${app.region}`],
    ["Nasazení", app.deployment],
    ["Schéma databáze", `v${app.schemaVersion}`],
    ["Právní dokumenty", app.legalVersion],
    ["Better Auth", app.betterAuth],
    ["Node.js", app.node],
    ["E-maily", app.email],
    ["Přihlášení přes Google", app.googleSignIn ? "zapnuto" : "vypnuto (chybí klíče)"],
    ["Registrace", app.registration],
    ["Web / aplikace", `${app.siteUrl} · ${app.appUrl}`],
  ];

  return (
    <div className="container" style={{ paddingTop: 40, paddingBottom: 56 }}>
      <p className="eyebrow">Jen pro provozovatele · {admin.user.email}</p>
      <h1 className="display h2" style={{ marginBottom: 32 }}>
        Superadmin
      </h1>

      <section className="admin-kpis" aria-label="Statistiky">
        {kpis.map(([label, value, meta]) => (
          <div key={label} className="admin-kpi">
            <p className="admin-kpi__label">{label}</p>
            <p className="admin-kpi__value num">{value}</p>
            <p className="admin-kpi__meta">{meta}</p>
          </div>
        ))}
      </section>

      <section className="admin-section" id="uzivatele">
        <h2 className="h3">Uživatelé ({users.length})</h2>
        <p className="admin-note">
          „Přihlásit se jako“ otevře aplikaci očima uživatele na 30 minut (podpora). Každé převzetí se
          zapíše do auditu. Za uživatele nejde potvrdit podmínky, smazat účet, připojit AI asistenta ani
          vytvořit API klíč. Používejte jen na žádost uživatele.
        </p>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Uživatel</TableHead>
              <TableHead>Registrace</TableHead>
              <TableHead>Naposledy aktivní</TableHead>
              <TableHead className="text-right">Firmy</TableHead>
              <TableHead className="text-right">AI</TableHead>
              <TableHead>Stav</TableHead>
              <TableHead className="text-right">Akce</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {users.map((u) => (
              <TableRow key={u.id}>
                <TableCell>
                  <div className="font-semibold">{u.name || "—"}</div>
                  <div className="text-muted-foreground text-xs">{u.email}</div>
                </TableCell>
                <TableCell className="num whitespace-nowrap">{dateTimeCz(u.createdAt)}</TableCell>
                <TableCell className="num whitespace-nowrap">{dateTimeCz(u.lastActiveAt)}</TableCell>
                <TableCell className="num text-right">{u.companies}</TableCell>
                <TableCell className="num text-right">{u.aiConnections}</TableCell>
                <TableCell className="whitespace-nowrap text-xs">
                  {u.banned ? "Zablokován" : !u.emailVerified ? "Neověřený e-mail" : !u.legalAccepted ? "Bez souhlasu s VOP" : "Aktivní"}
                </TableCell>
                <TableCell className="text-right">
                  {u.id !== admin.user.id && <ImpersonateButton userId={u.id} email={u.email} />}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </section>

      <section className="admin-section" id="waitlist">
        <h2 className="h3">Waitlist</h2>
        <WaitlistAdmin initialRows={waitlist} />
      </section>

      <div className="admin-split">
        <section className="admin-section" id="aplikace">
          <h2 className="h3">Aplikace</h2>
          <dl className="admin-dl">
            {appRows.map(([k, v]) => (
              <div key={k}>
                <dt>{k}</dt>
                <dd className="num">{v}</dd>
              </div>
            ))}
          </dl>
        </section>

        <section className="admin-section" id="audit">
          <h2 className="h3">Audit superadmina</h2>
          {audit.length === 0 ? (
            <p className="admin-note">Zatím žádné záznamy.</p>
          ) : (
            <ul className="admin-audit">
              {audit.map((a) => (
                <li key={a.id}>
                  <span className="num">{dateTimeCz(a.createdAt)}</span> · {ACTION_LABELS[a.action] ?? a.action}
                  {a.targetEmail && <> · {a.targetEmail}</>}
                  {a.reason && <span className="text-muted-foreground"> — {a.reason}</span>}
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}
