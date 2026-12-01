import { mkdir, writeFile, rm } from "node:fs/promises";
import { spawn } from "node:child_process";

// Temporary public route, removed on exit; never shipped in the app. No DB credentials inherited.
const route = new URL("../../src/app/site/ux-preview/", import.meta.url);
await rm(route, { recursive: true, force: true });
await mkdir(route, { recursive: true });
await mkdir(new URL("pdf/", route));
await writeFile(new URL("page.tsx", route), `import { Suspense } from "react";
import { notFound } from "next/navigation";
import Fixture from "@/../scripts/ux-preview/Fixture";
export default function Page() {
  if (process.env.NODE_ENV !== "development") notFound();
  return <Suspense><Fixture /></Suspense>;
}`);
await writeFile(new URL("pdf/route.ts", route), `import { generateInvoicePdfBuffer } from "@/lib/pdf/invoice-pdf";
import { invoice } from "@/../scripts/ux-preview/data";
export async function GET() {
  if (process.env.NODE_ENV !== "development") return new Response(null, { status: 404 });
  const pdf = await generateInvoicePdfBuffer(invoice);
  return new Response(new Uint8Array(pdf), { headers: { "Content-Type": "application/pdf" } });
}`);
const child = spawn("pnpm", ["dev", "--hostname", "127.0.0.1", "--port", process.env.UX_PORT || "3100"], {
  stdio: "inherit",
  env: { ...process.env, DATABASE_URL: "", BETTER_AUTH_SECRET: "", NEXT_PUBLIC_APP_URL: "http://localhost:3100" },
});
let exiting = false;
async function cleanup(signal) {
  if (exiting) return;
  exiting = true;
  if (signal) child.kill(signal);
  await rm(route, { recursive: true, force: true });
  await rm(new URL("../../.next/types/", import.meta.url), { recursive: true, force: true });
}
process.on("SIGINT", () => { void cleanup("SIGINT"); });
process.on("SIGHUP", () => { void cleanup("SIGHUP"); });
process.on("SIGTERM", () => { void cleanup("SIGTERM"); });
child.on("exit", async (code) => { await cleanup(); process.exitCode = code || 0; });
