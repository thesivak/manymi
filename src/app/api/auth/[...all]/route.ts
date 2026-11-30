import { toNextJsHandler } from "better-auth/next-js";
import { ensureDatabaseReady } from "@/db";
import { auth } from "@/lib/better-auth";

const handlers = toNextJsHandler(auth);

export async function GET(req: Request) {
  await ensureDatabaseReady();
  return handlers.GET(req);
}

export async function POST(req: Request) {
  await ensureDatabaseReady();
  return handlers.POST(req);
}
