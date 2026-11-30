

// Supabase Supavisor (transaction pooler, port 6543) se zasekne, když přes jedno klientské
// spojení běží souběžně několik dotazů BEZ parametrů (simple i extended protocol): spojení
// pak už nikdy neodpoví a s poolem `max: 2` zablokuje celou instanci. Dotazy s parametry
// fungují i ve velkém souběhu. Ověřeno proti produkci 30. 11. 2026: 6+ souběžných
// `select count(*) from …` = zaseknutí; serializované = OK.
//
// Proto dotazy bez parametrů pouštíme jeden po druhém (každý klient/transakce má vlastní
// frontu), dotazy s parametry beze změny. Objekt Query zůstává líný (drizzle volá
// `.values()`), pozdrží se jen jeho spuštění (`then`).

type UnsafeFn = (query: string, args?: unknown[], options?: Record<string, unknown>) => PromiseLike<unknown>;
type Gateable = { unsafe: UnsafeFn; begin?: (...args: unknown[]) => Promise<unknown> };

function deferExecution<Q extends PromiseLike<unknown>>(query: Q, acquire: <T>(fn: () => Promise<T>) => Promise<T>): Q {
  let started: Promise<unknown> | undefined;
  const run = () => (started ??= acquire(() => new Promise((resolve, reject) => query.then(resolve, reject))));
  const proxy: Q = new Proxy(query, {
    get(target, prop) {
      if (prop === "then") return (onFulfilled?: never, onRejected?: never) => run().then(onFulfilled, onRejected);
      if (prop === "catch") return (onRejected?: never) => run().catch(onRejected);
      if (prop === "finally") return (onFinally?: () => void) => run().finally(onFinally);
      const value = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        const out = (value as (...a: unknown[]) => unknown).apply(target, args);
        return out === target ? proxy : out;
      };
    },
  });
  return proxy;
}

export function serializeUnparameterized<T>(client: T): T {
  const target = client as unknown as Gateable;
  const originalUnsafe = target.unsafe.bind(target);
  let chain: Promise<unknown> = Promise.resolve();
  const acquire = <R>(fn: () => Promise<R>): Promise<R> => {
    const next = chain.then(fn);
    chain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  target.unsafe = (query, args = [], options) => {
    const q = originalUnsafe(query, args, options);
    return args.length > 0 ? q : deferExecution(q, acquire);
  };

  if (typeof target.begin === "function") {
    const originalBegin = target.begin.bind(target);
    target.begin = (...args: unknown[]) => {
      const callback = args.pop() as (tx: unknown) => unknown;
      return originalBegin(...args, (tx: unknown) => callback(serializeUnparameterized(tx)));
    };
  }
  return client;
}

