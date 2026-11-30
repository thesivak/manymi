import { redirect } from "next/navigation";

// Waitlist je součástí superadmin administrace.
export default function WaitlistAdminRedirect() {
  redirect("/admin#waitlist");
}
