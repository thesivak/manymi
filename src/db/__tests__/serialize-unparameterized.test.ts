import { describe, expect, it } from "vitest";
import { serializeUnparameterized } from "../serialize-unparameterized";

// Líný „Query“ jako v postgres.js: spustí se až při `then`, `.values()` vrací sebe.
function fakeClient() {
  const log: string[] = [];
  let active = 0;
  let maxActive = 0;
  const makeQuery = (sql: string) => {
    let promise: Promise<string> | undefined;
    const query = {
      mode: "rows",
      values() {
        query.mode = "values";
        return query;
      },
      then(onF?: (v: string) => unknown, onR?: (e: unknown) => unknown) {
        promise ??= (async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          log.push(`start ${sql}`);
          await new Promise((r) => setTimeout(r, 5));
          active -= 1;
          return `${sql}:${query.mode}`;
        })();
        return promise.then(onF, onR);
      },
    };
    return query;
  };
  const client = {
    unsafe: (sql: string, args: unknown[] = []) => makeQuery(args.length ? sql : sql),
    async begin(cb: (tx: unknown) => unknown) {
      return cb({ unsafe: (sql: string) => makeQuery(`tx:${sql}`) });
    },
  };
  return { client, log, maxActive: () => maxActive };
}

type Lazy = { values(): PromiseLike<string> } & PromiseLike<string>;

describe("serializeUnparameterized", () => {
  it("dotazy bez parametrů běží po jednom, zachová .values() a výsledky", async () => {
    const f = fakeClient();
    const c = serializeUnparameterized(f.client);
    const results = await Promise.all(
      [1, 2, 3, 4, 5, 6].map((i) => (c.unsafe(`q${i}`, []) as unknown as Lazy).values()),
    );
    expect(results).toEqual(["q1:values", "q2:values", "q3:values", "q4:values", "q5:values", "q6:values"]);
    expect(f.maxActive()).toBe(1);
  });

  it("dotazy s parametry běží souběžně a nečekají ve frontě", async () => {
    const f = fakeClient();
    const c = serializeUnparameterized(f.client);
    await Promise.all([1, 2, 3, 4].map((i) => c.unsafe(`p${i}`, [i])));
    expect(f.maxActive()).toBe(4);
  });

  it("dotaz se nespustí, dokud se na něj nečeká (líný jako postgres.js)", async () => {
    const f = fakeClient();
    const c = serializeUnparameterized(f.client);
    void c.unsafe("lazy", []);
    await new Promise((r) => setTimeout(r, 20));
    expect(f.log).toEqual([]);
  });

  it("chyba dotazu frontu nezablokuje", async () => {
    const f = fakeClient();
    const c = serializeUnparameterized({
      ...f.client,
      unsafe: (sql: string, args: unknown[] = []) =>
        sql === "bad" ? { then: (_f: unknown, r?: (e: unknown) => unknown) => Promise.reject(new Error("x")).then(undefined, r) } : f.client.unsafe(sql, args),
    });
    await expect(Promise.resolve(c.unsafe("bad", []))).rejects.toThrow("x");
    await expect(Promise.resolve(c.unsafe("ok", []))).resolves.toBe("ok:rows");
  });

  it("transakce dostane vlastní frontu", async () => {
    const f = fakeClient();
    const c = serializeUnparameterized(f.client);
    const out = await c.begin(async (tx: unknown) => {
      const t = tx as { unsafe: (s: string, a?: unknown[]) => PromiseLike<string> };
      return Promise.all([t.unsafe("a", []), t.unsafe("b", [])]);
    });
    expect(out).toEqual(["tx:a:rows", "tx:b:rows"]);
    expect(f.maxActive()).toBe(1);
  });
});
