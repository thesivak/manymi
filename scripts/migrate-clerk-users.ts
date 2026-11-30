/**
 * Jednorázový převod uživatelů z Clerk do Better Auth (tabulka auth_users v EU DB).
 *
 * Zachovává ID uživatele (= původní Clerk user ID), takže stávající členství ve firmách
 * (company_memberships.clerk_user_id) i preference zůstanou platné bez další migrace.
 * Hesla z Clerk převést nejde: uživatel se přihlásí přes Google (účet se propojí podle
 * ověřeného e-mailu) nebo si nastaví heslo přes „Zapomenuté heslo“.
 *
 * Spuštění (jednou, před vypnutím Clerk):
 *   CLERK_SECRET_KEY=sk_live_... DATABASE_URL=postgresql://... pnpm tsx scripts/migrate-clerk-users.ts
 * Volitelně --dry-run pro výpis bez zápisu. Skript je idempotentní (ON CONFLICT DO NOTHING).
 */
import postgres from "postgres";

interface ClerkEmail {
  id: string;
  email_address: string;
  verification?: { status?: string } | null;
}

interface ClerkUser {
  id: string;
  first_name: string | null;
  last_name: string | null;
  username: string | null;
  primary_email_address_id: string | null;
  email_addresses: ClerkEmail[];
  created_at: number;
}

const dryRun = process.argv.includes("--dry-run");

async function fetchClerkUsers(secret: string): Promise<ClerkUser[]> {
  const all: ClerkUser[] = [];
  for (let offset = 0; ; offset += 100) {
    const res = await fetch(`https://api.clerk.com/v1/users?limit=100&offset=${offset}`, {
      headers: { Authorization: `Bearer ${secret}` },
    });
    if (!res.ok) throw new Error(`Clerk API vrátilo HTTP ${res.status}: ${await res.text()}`);
    const page = (await res.json()) as ClerkUser[];
    all.push(...page);
    if (page.length < 100) return all;
  }
}

async function main() {
  const secret = process.env.CLERK_SECRET_KEY?.trim();
  const dbUrl = process.env.DATABASE_URL?.trim();
  if (!secret || !dbUrl) {
    throw new Error("Nastavte CLERK_SECRET_KEY a DATABASE_URL.");
  }

  const users = await fetchClerkUsers(secret);
  console.log(`Clerk: nalezeno ${users.length} uživatelů.`);

  const sql = postgres(dbUrl.replace("pooler.supabase.com:5432/", "pooler.supabase.com:6543/"), {
    prepare: false,
    ssl: dbUrl.includes("localhost") ? false : "require",
    max: 1,
  });

  let inserted = 0;
  try {
    const [{ exists }] = await sql<{ exists: boolean }[]>`
      SELECT to_regclass('public.auth_users') IS NOT NULL AS exists`;
    if (!exists) {
      throw new Error(
        "Tabulka auth_users neexistuje. Nejdřív nasaďte novou verzi aplikace a otevřete ji (vytvoří schéma).",
      );
    }

    for (const u of users) {
      const primary =
        u.email_addresses.find((e) => e.id === u.primary_email_address_id) ?? u.email_addresses[0];
      if (!primary) {
        console.warn(`  přeskočeno ${u.id}: bez e-mailu`);
        continue;
      }
      const email = primary.email_address.trim().toLowerCase();
      const name =
        [u.first_name, u.last_name].filter(Boolean).join(" ").trim() ||
        u.username ||
        email.split("@")[0];
      const verified = primary.verification?.status === "verified";
      // Profilovou fotku z Clerk CDN nepřebíráme (nechceme načítat obrázky z třetí strany).
      const image = null;
      const createdAt = new Date(u.created_at);

      console.log(`  ${u.id} → ${email}${verified ? "" : " (neověřený e-mail)"}`);
      if (dryRun) continue;

      const rows = await sql`
        INSERT INTO auth_users (id, name, email, email_verified, image, created_at, updated_at)
        VALUES (${u.id}, ${name}, ${email}, ${verified}, ${image}, ${createdAt}, NOW())
        ON CONFLICT DO NOTHING
        RETURNING id`;
      inserted += rows.length;
    }
  } finally {
    await sql.end();
  }

  console.log(dryRun ? "Dry run — nic nezapsáno." : `Hotovo: vloženo ${inserted} nových uživatelů.`);
  console.log(
    "Uživatelé se nově přihlásí přes Google (stejný e-mail) nebo si nastaví heslo přes „Zapomenuté heslo“.",
  );
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
