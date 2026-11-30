import { notFound } from "next/navigation";
import { WaitlistAdmin } from "@/components/WaitlistAdmin";
import { isOperatorAdmin } from "@/lib/access-db";
import { getSessionUser } from "@/lib/auth";
import { listWaitlist } from "@/lib/waitlist-admin";

export const dynamic = "force-dynamic";
export const metadata = { title: "Waitlist — Manymi" };

export default async function WaitlistAdminPage() {
  const user = await getSessionUser();
  if (!user || !isOperatorAdmin(user.email)) notFound();
  const rows = await listWaitlist();

  return (
    <div className="container" style={{ maxWidth: 980, paddingTop: 40, paddingBottom: 40 }}>
      <p className="eyebrow">Uzavřená beta</p>
      <h1 className="display h2" style={{ marginBottom: 12 }}>
        Waitlist
      </h1>
      <p className="lead" style={{ marginBottom: 32 }}>
        Pozvaný člověk dostane e-mail s odkazem na registraci a rovnou smí do aplikace. Stačí,
        když se zaregistruje se stejným e-mailem.
      </p>
      <WaitlistAdmin initialRows={rows} />
    </div>
  );
}
