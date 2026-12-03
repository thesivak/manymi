import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import path from "node:path";
import { describe, expect, it } from "vitest";

const source = readFileSync(path.resolve(__dirname, "../../../scripts/bank-gmail-bridge.gs"), "utf8");
const message = (id: string, authentication = "mx.google.com; dkim=pass; dmarc=pass (p=REJECT) header.from=csas.cz") => ({
  getId: () => id,
  getSubject: () => "Přišla platba",
  getFrom: () => "Česká spořitelna <ceskasporitelna@csas.cz>",
  getPlainBody: () => "synthetic notification",
  getHeader: (name: string) => name === "Message-ID" ? `<${id}@csas.cz>` : authentication,
});

function bridge(messages: ReturnType<typeof message>[], statuses = [201]) {
  const properties = new Map<string, string>([["MANYMI_TARGETS", JSON.stringify([
    { endpoint: "https://app.manymi.cz/api/bank/inbound/sro", apiKey: "synthetic-test-key" },
    { endpoint: "https://app.manymi.cz/api/bank/inbound/osvc", apiKey: "synthetic-test-key" },
  ])]]);
  const sent: { url: string; payload: string }[] = [];
  let released = 0;
  const globals = {
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock: () => { released++; } }) },
    PropertiesService: { getScriptProperties: () => ({
      getProperty: (key: string) => properties.get(key),
      setProperty: (key: string, value: string) => properties.set(key, value),
      getProperties: () => Object.fromEntries(properties), deleteProperty: (key: string) => properties.delete(key),
    }) },
    GmailApp: { search: (_query: string, offset: number) => offset ? [] : [{ getMessages: () => messages }] },
    UrlFetchApp: { fetch: (url: string, options: { payload: string }) => {
      const index = sent.length;
      sent.push({ url, payload: options.payload });
      return { getResponseCode: () => statuses[index % statuses.length], getContentText: () => JSON.stringify({ code: "bank_account_not_owned" }) };
    } },
  };
  const run = runInNewContext(`${source}\nimportManymiBankPayments`, globals) as () => void;
  return { run, sent, properties, released: () => released };
}

describe("optional Gmail bridge", () => {
  it("routes across company endpoints and preserves Message-ID and plain text", () => {
    const app = bridge([message("1")], [422, 201]);
    app.run();
    expect(app.sent.map((s) => s.url.split("/").at(-1))).toEqual(["sro", "osvc"]);
    expect(JSON.parse(app.sent[0].payload)).toMatchObject({ messageId: "<1@csas.cz>", text: "synthetic notification" });
    expect(app.properties.has("done_1")).toBe(true);
  });
  it("checkpoints individual messages so a new notification in the same thread is read", () => {
    const messages = [message("1")];
    const app = bridge(messages);
    app.run();
    messages.push(message("2"));
    app.run();
    expect(app.sent).toHaveLength(2);
    expect(app.properties.has("done_2")).toBe(true);
    expect(app.released()).toBe(2);
  });
  it("rejects spoofed authentication and leaves failed messages for retry", () => {
    const app = bridge([message("spoof", "attacker.example; dmarc=pass header.from=csas.cz")]);
    expect(() => app.run()).toThrow("DMARC verification failed");
    expect(app.sent).toHaveLength(0);
    expect(app.properties.has("done_spoof")).toBe(false);
    expect(app.released()).toBe(1);
  });
  it("continues after an HTTP failure, surfaces it, and retries without duplicating success", () => {
    const app = bridge([message("failure"), message("success")], [500, 201]);
    expect(() => app.run()).toThrow("Manymi HTTP 500");
    expect(app.properties.has("done_failure")).toBe(false);
    expect(app.properties.has("done_success")).toBe(true);
    expect(app.released()).toBe(1);
  });
  it("checkpoints notifications for accounts belonging to none of the companies", () => {
    const app = bridge([message("personal")], [404]);
    app.run();
    app.run();
    expect(app.sent).toHaveLength(2);
    expect(app.properties.has("done_personal")).toBe(true);
  });

});
