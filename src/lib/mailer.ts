/**
 * Odesílání transakčních e-mailů:
 * 1. Primárně přes Cloudflare Email Sending REST API (`CLOUDFLARE_ACCOUNT_ID` + `CLOUDFLARE_EMAIL_API_TOKEN`)
 * 2. Fallback přes Resend REST API (`RESEND_API_KEY`)
 * 3. Pokud není nakonfigurován žádný poskytovatel, poctivě vrací status `queued_no_provider`.
 */

export interface EmailAttachment {
  filename: string;
  contentType: string;
  contentBase64: string;
}

export interface SendEmailInput {
  to: string;
  subject: string;
  text: string;
  html?: string;
  fromName?: string;
  replyTo?: string;
  replyToName?: string;
  attachments?: EmailAttachment[];
}

export interface SendEmailResult {
  delivered: boolean;
  provider: "cloudflare" | "resend" | "none";
  status: "sent" | "queued_no_provider" | "failed";
  providerMessageId?: string;
  detail: string;
}

export interface EmailProviderInfo {
  configured: boolean;
  provider: "cloudflare" | "resend" | "none";
  providerLabel: string;
  fromEmail: string;
}

export function getEmailProviderInfo(): EmailProviderInfo {
  const fromEmail = process.env.MAIL_FROM?.trim() || "fakturace@manymi.cz";
  const cfAccount = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
  const cfToken = process.env.CLOUDFLARE_EMAIL_API_TOKEN?.trim();
  if (cfAccount && cfToken) {
    return {
      configured: true,
      provider: "cloudflare",
      providerLabel: "Cloudflare Email Sending",
      fromEmail,
    };
  }
  const resendKey = process.env.RESEND_API_KEY?.trim();
  if (resendKey) {
    return {
      configured: true,
      provider: "resend",
      providerLabel: "Resend",
      fromEmail,
    };
  }
  return {
    configured: false,
    provider: "none",
    providerLabel: "Nenakonfigurováno",
    fromEmail,
  };
}

async function sendViaCloudflare(
  input: SendEmailInput,
  accountId: string,
  apiToken: string,
  fromEmail: string,
): Promise<SendEmailResult> {
  const from = input.fromName
    ? { address: fromEmail, name: input.fromName }
    : fromEmail;

  const replyTo = input.replyTo?.trim()
    ? input.replyToName
      ? { address: input.replyTo.trim(), name: input.replyToName }
      : input.replyTo.trim()
    : undefined;

  const attachments =
    input.attachments && input.attachments.length > 0
      ? input.attachments.map((att) => ({
          content: att.contentBase64,
          filename: att.filename,
          type: att.contentType,
          disposition: "attachment",
        }))
      : undefined;

  try {
    const res = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/email/sending/send`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from,
          to: input.to,
          subject: input.subject,
          text: input.text,
          ...(input.html ? { html: input.html } : {}),
          ...(replyTo ? { reply_to: replyTo } : {}),
          ...(attachments ? { attachments } : {}),
        }),
        signal: AbortSignal.timeout(20_000),
      },
    );

    const body = (await res.json().catch(() => ({}))) as {
      success?: boolean;
      result?: { message_id?: string; delivered?: string[]; permanent_bounces?: string[] };
      errors?: Array<{ message?: string; code?: number }>;
    };

    if (!res.ok || body.success === false) {
      const errMsg =
        body.errors?.[0]?.message || `Cloudflare Email Sending vrátil HTTP ${res.status}.`;
      return {
        delivered: false,
        provider: "cloudflare",
        status: "failed",
        detail: errMsg,
      };
    }

    return {
      delivered: true,
      provider: "cloudflare",
      status: "sent",
      providerMessageId: body.result?.message_id,
      detail: `E-mail byl odeslán přes Cloudflare na ${input.to}.`,
    };
  } catch (err) {
    return {
      delivered: false,
      provider: "cloudflare",
      status: "failed",
      detail:
        err instanceof Error ? err.message : "Chyba při komunikaci s Cloudflare Email Sending.",
    };
  }
}

async function sendViaResend(
  input: SendEmailInput,
  apiKey: string,
  fromEmail: string,
): Promise<SendEmailResult> {
  const from = input.fromName ? `${input.fromName} <${fromEmail}>` : fromEmail;
  const attachments =
    input.attachments && input.attachments.length > 0
      ? input.attachments.map((att) => ({
          filename: att.filename,
          content: att.contentBase64,
        }))
      : undefined;

  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from,
        to: [input.to],
        subject: input.subject,
        text: input.text,
        ...(input.html ? { html: input.html } : {}),
        ...(input.replyTo?.trim() ? { reply_to: input.replyTo.trim() } : {}),
        ...(attachments ? { attachments } : {}),
      }),
      signal: AbortSignal.timeout(20_000),
    });

    const body = (await res.json().catch(() => ({}))) as { id?: string; message?: string };
    if (!res.ok) {
      return {
        delivered: false,
        provider: "resend",
        status: "failed",
        detail: body.message || `Poštovní server vrátil HTTP ${res.status}.`,
      };
    }
    return {
      delivered: true,
      provider: "resend",
      status: "sent",
      providerMessageId: body.id,
      detail: `E-mail byl odeslán přes Resend na ${input.to}.`,
    };
  } catch (err) {
    return {
      delivered: false,
      provider: "resend",
      status: "failed",
      detail: err instanceof Error ? err.message : "Chyba při komunikaci s poštovním serverem.",
    };
  }
}

export async function sendTransactionalEmail(
  input: SendEmailInput,
): Promise<SendEmailResult> {
  const fromEmail = process.env.MAIL_FROM?.trim() || "fakturace@manymi.cz";
  const cfAccount = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
  const cfToken = process.env.CLOUDFLARE_EMAIL_API_TOKEN?.trim();

  if (cfAccount && cfToken) {
    return sendViaCloudflare(input, cfAccount, cfToken, fromEmail);
  }

  const resendKey = process.env.RESEND_API_KEY?.trim();
  if (resendKey) {
    return sendViaResend(input, resendKey, fromEmail);
  }

  return {
    delivered: false,
    provider: "none",
    status: "queued_no_provider",
    detail:
      "E-mail byl uložen v historii komunikace (pro reálné doručení nastavte CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_EMAIL_API_TOKEN nebo RESEND_API_KEY).",
  };
}
