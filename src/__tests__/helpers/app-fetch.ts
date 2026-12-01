import { readdirSync } from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import middleware from "@/middleware";

// Malý HTTP harness pro testy: požadavek projde skutečným middleware (redirect / rewrite / 401)
// a pak skutečným route handlerem ze src/app, který by Next vybral. Bez route → 404 jako v Next.

const APP_DIR = path.resolve(__dirname, "../../app");

interface AppEntry {
  pattern: RegExp;
  file: string;
  kind: "route" | "page";
  dynamicSegments: number;
}

function escape(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function collect(dir: string, parts: string[], dynamic: number, out: AppEntry[]) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      const name = entry.name;
      if (name.startsWith("_")) continue; // private folders (__tests__ apod.)
      if (/^\(.*\)$/.test(name)) collect(path.join(dir, name), parts, dynamic, out);
      else if (/^\[\.\.\..+\]$/.test(name)) collect(path.join(dir, name), [...parts, "/.+"], dynamic + 100, out);
      else if (/^\[.+\]$/.test(name)) collect(path.join(dir, name), [...parts, "/[^/]+"], dynamic + 1, out);
      else collect(path.join(dir, name), [...parts, `/${escape(name)}`], dynamic, out);
    } else if (/^(route|page)\.tsx?$/.test(entry.name)) {
      out.push({
        pattern: new RegExp(`^${parts.join("") || "/"}$`),
        file: path.join(dir, entry.name),
        kind: entry.name.startsWith("route") ? "route" : "page",
        dynamicSegments: dynamic,
      });
    }
  }
}

const ENTRIES: AppEntry[] = [];
collect(APP_DIR, [], 0, ENTRIES);
ENTRIES.sort((a, b) => a.dynamicSegments - b.dynamicSegments);

export function matchAppEntry(pathname: string): AppEntry | undefined {
  return ENTRIES.find((e) => e.pattern.test(pathname));
}

export async function appFetch(
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<Response> {
  const method = init.method ?? "GET";
  const target = new URL(url);
  const headers = { host: target.host, ...init.headers };

  const mw = middleware(new NextRequest(url, { method, headers }));
  const rewrite = mw.headers.get("x-middleware-rewrite");
  if (!rewrite && mw.headers.get("x-middleware-next") !== "1") return mw; // redirect / 401 / 403
  const resolved = rewrite ? new URL(rewrite) : target;

  const entry = matchAppEntry(resolved.pathname);
  if (!entry) return new Response("Not Found", { status: 404 });
  if (entry.kind === "page") return new Response(`page ${entry.file}`, { status: 200, headers: { "content-type": "text/html" } });

  const mod = (await import(entry.file)) as Record<string, ((req: Request) => Promise<Response>) | undefined>;
  const handler = mod[method] ?? (method === "HEAD" ? mod.GET : undefined);
  if (!handler) return new Response(null, { status: 405 });
  return handler(new Request(resolved, { method, headers, body: init.body }));
}
