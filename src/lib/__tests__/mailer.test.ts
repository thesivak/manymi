import { afterEach, describe, expect, it, vi } from "vitest";
import { getEmailProviderInfo, sendTransactionalEmail } from "../mailer";

describe("mailer — Cloudflare Email Sending & Resend", () => {
  const origEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...origEnv };
    vi.restoreAllMocks();
  });

  it("odesílá přes Cloudflare Email Sending včetně reply_to a PDF přílohy", async () => {
    process.env.CLOUDFLARE_ACCOUNT_ID = "acc-123";
    process.env.CLOUDFLARE_EMAIL_API_TOKEN = "cf-secret-token";
    process.env.MAIL_FROM = "fakturace@manymi.cz";
    delete process.env.RESEND_API_KEY;

    expect(getEmailProviderInfo()).toEqual({
      configured: true,
      provider: "cloudflare",
      providerLabel: "Cloudflare Email Sending",
      fromEmail: "fakturace@manymi.cz",
    });

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          success: true,
          result: { message_id: "msg-cf-001", delivered: ["klient@example.cz"] },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await sendTransactionalEmail({
      to: "klient@example.cz",
      subject: "Faktura 20260029",
      text: "Dobrý den, v příloze zasíláme fakturu.",
      fromName: "Miroslav Sivák",
      replyTo: "mirek@thesivak.net",
      replyToName: "Miroslav Sivák",
      attachments: [
        {
          filename: "faktura-20260029.pdf",
          contentType: "application/pdf",
          contentBase64: "JVBERi0xLjQ=",
        },
      ],
    });

    expect(result).toMatchObject({
      delivered: true,
      provider: "cloudflare",
      status: "sent",
      providerMessageId: "msg-cf-001",
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.cloudflare.com/client/v4/accounts/acc-123/email/sending/send");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer cf-secret-token");
    const sentBody = JSON.parse(String(init.body));
    expect(sentBody).toEqual({
      from: { address: "fakturace@manymi.cz", name: "Miroslav Sivák" },
      to: "klient@example.cz",
      subject: "Faktura 20260029",
      text: "Dobrý den, v příloze zasíláme fakturu.",
      reply_to: { address: "mirek@thesivak.net", name: "Miroslav Sivák" },
      attachments: [
        {
          content: "JVBERi0xLjQ=",
          filename: "faktura-20260029.pdf",
          type: "application/pdf",
          disposition: "attachment",
        },
      ],
    });
  });

  it("použije Resend jako fallback když není nastavený Cloudflare", async () => {
    delete process.env.CLOUDFLARE_ACCOUNT_ID;
    delete process.env.CLOUDFLARE_EMAIL_API_TOKEN;
    process.env.RESEND_API_KEY = "re_test_123";
    process.env.MAIL_FROM = "fakturace@manymi.cz";

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ id: "re-msg-1" }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const res = await sendTransactionalEmail({
      to: "klient@example.cz",
      subject: "Test",
      text: "Ahoj",
      fromName: "Manymi",
    });

    expect(res).toMatchObject({
      delivered: true,
      provider: "resend",
      status: "sent",
      providerMessageId: "re-msg-1",
    });
  });

  it("vrací queued_no_provider když není nastaven žádný poskytovatel", async () => {
    delete process.env.CLOUDFLARE_ACCOUNT_ID;
    delete process.env.CLOUDFLARE_EMAIL_API_TOKEN;
    delete process.env.RESEND_API_KEY;

    expect(getEmailProviderInfo().configured).toBe(false);
    const res = await sendTransactionalEmail({
      to: "klient@example.cz",
      subject: "Test",
      text: "Ahoj",
    });
    expect(res).toMatchObject({
      delivered: false,
      provider: "none",
      status: "queued_no_provider",
    });
  });
});
