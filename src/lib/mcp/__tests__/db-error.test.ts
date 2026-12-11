import { DrizzleQueryError } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/mcp/route";
import { DocumentDomainError } from "@/lib/domain/documents";
import { MAX_MCP_BODY_BYTES } from "../body";
import { reportDatabaseError } from "../db-error";

const ensureDatabaseReady = vi.hoisted(() => vi.fn<() => Promise<void>>());
vi.mock("@/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/db")>()),
  ensureDatabaseReady,
}));

const DSN = "postgresql://spravce:tajneheslo@db.tajny-host.example:6543/postgres";
const ATTACHMENT = "JVBERi0xLjcKVEFKTkE=";
/** Nic z tohohle nesmí do odpovědi ani do logu. */
const SECRETS = /tajn|spravce|6543|10\.0\.0\.1|JVBERi|insert into|postgresql:/i;
const dbError = (message: string, fields: Record<string, unknown>) => Object.assign(new Error(message), fields);

let logged: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  logged = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

const CASES: Array<[string, Error, Record<string, unknown>]> = [
  [
    "spojení",
    dbError(`connect ECONNREFUSED 10.0.0.1:6543 (${DSN})`, {
      code: "ECONNREFUSED", errno: -61, syscall: "connect", address: "10.0.0.1", port: 6543,
    }),
    { code: "ECONNREFUSED", errno: -61, syscall: "connect" },
  ],
  [
    "DNS",
    dbError("getaddrinfo ENOTFOUND db.tajny-host.example", {
      code: "ENOTFOUND", syscall: "getaddrinfo", hostname: "db.tajny-host.example",
    }),
    { code: "ENOTFOUND", syscall: "getaddrinfo" },
  ],
  ["neplatné DSN", dbError("Invalid URL", { code: "ERR_INVALID_URL", input: DSN }), { code: "ERR_INVALID_URL" }],
  [
    "data mimo třídu 22",
    dbError(`duplicate key ${ATTACHMENT}`, {
      code: "23505", severity: "ERROR", routine: "_bt_check_unique", table_name: "document_attachments",
      constraint_name: "document_attachments_pkey", detail: `Key (id)=(${ATTACHMENT}) already exists.`,
      query: "insert into x", parameters: [ATTACHMENT],
    }),
    {
      code: "23505", severity: "ERROR", routine: "_bt_check_unique", table: "document_attachments",
      constraint: "document_attachments_pkey",
    },
  ],
  ["text podstrčený do povoleného pole", dbError("x", { code: DSN, table_name: DSN, errno: ATTACHMENT }), { code: undefined, table: undefined, errno: undefined }],
];

describe("chyby databáze v MCP", () => {
  it.each(CASES)("%s: do odpovědi ani logu nepronikne nic citlivého", (_name, cause, fields) => {
    for (const err of [cause, new DrizzleQueryError("insert into x", [ATTACHMENT], cause)]) {
      logged.mockClear();
      const text = reportDatabaseError("create_received_invoice", err)!;
      const errorId = /^Chyba při vykonání MCP nástroje\. \(ID chyby: ([0-9a-f]{8})\)$/.exec(text)?.[1];
      expect(errorId).toBeDefined();
      expect(logged).toHaveBeenCalledWith("MCP internal error", expect.objectContaining({ errorId, context: "create_received_invoice", ...fields }));
      expect(text + JSON.stringify(logged.mock.calls)).not.toMatch(SECRETS);
    }
  });

  it.each([
    ["42703", /^Databázové schéma neodpovídá aplikaci/],
    ["42P01", /^Databázové schéma neodpovídá aplikaci/],
    ["55P03", /^Databáze je dočasně vytížená/],
    ["57014", /^Databáze je dočasně vytížená/],
  ])("kód %s má srozumitelnou hlášku", (code, text) => {
    expect(reportDatabaseError("x", dbError("x", { code }))).toMatch(text);
  });

  it("doménové chyby nechá být", () => {
    expect(reportDatabaseError("x", new DocumentDomainError("Období je uzavřeno.", 409))).toBeNull();
    expect(logged).not.toHaveBeenCalled();
  });

  it.each([...CASES, ["chyba bez kódu", new Error(DSN), {}] as (typeof CASES)[number]])(
    "ověření klíče přes /api/mcp (%s): 503 s JSON-RPC chybou a ID",
    async (_name, err) => {
      ensureDatabaseReady.mockRejectedValueOnce(err);
      const res = await POST(
        new Request("https://app.manymi.cz/api/mcp", {
          method: "POST",
          headers: { authorization: "Bearer mnm_live_test" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        }),
      );
      const text = await res.text();
      expect(res.status).toBe(503);
      expect(res.headers.get("www-authenticate")).toBeNull();
      expect(JSON.parse(text)).toMatchObject({
        jsonrpc: "2.0", id: 1, error: { code: -32603, message: expect.stringMatching(/\(ID chyby: [0-9a-f]{8}\)$/) },
      });
      expect(text + JSON.stringify(logged.mock.calls)).not.toMatch(SECRETS);
    },
  );

  it.each([
    ["řetězec", JSON.stringify({ id: "req-1" }), "req-1"],
    ["nula", JSON.stringify({ id: 0 }), 0],
    ["příliš dlouhý řetězec", JSON.stringify({ id: "x".repeat(129) }), null],
    ["objekt", JSON.stringify({ id: { a: 1 } }), null],
    ["chybí", JSON.stringify({ method: "tools/list" }), null],
    ["tělo není JSON", "{", null],
    ["tělo je null", "null", null],
    ["prázdné tělo", "", null],
    ["tělo nad limit", JSON.stringify({ id: 1, x: "x".repeat(MAX_MCP_BODY_BYTES) }), null],
  ])("id v odpovědi 503: %s", async (_name, body, id) => {
    ensureDatabaseReady.mockRejectedValueOnce(dbError("x", { code: "ECONNREFUSED" }));
    const res = await POST(
      new Request("https://app.manymi.cz/api/mcp", { method: "POST", headers: { authorization: "Bearer mnm_live_test" }, body }),
    );
    expect(res.status).toBe(503);
    expect(((await res.json()) as { id: unknown }).id).toBe(id);
  });
});
