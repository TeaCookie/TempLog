// Transactional email for new-device-registration notifications (spec 6.2).
//
// Chosen mechanism: the Resend transactional email API over HTTPS `fetch`,
// using the Resend-shaped payload. No new npm dependency is introduced; the
// API key and sender come from the environment:
//
//   RESEND_API_KEY   API key for the transactional provider
//   EMAIL_FROM       verified sender, e.g. "TempLog <alerts@example.com>"
//   APP_BASE_URL     public app origin used for the review link
//
// Firebase email-verification mail is a different mechanism and is not used
// here. No SMS security notifications are sent by this module.
//
// Failure policy: delivery problems are returned as values, never thrown and
// never silently swallowed. Callers persist the returned status on the device
// registration row and record a security event for failures.

export type RegistrationEmail = {
  to: string;
  subject: string;
  text: string;
  html: string;
};

export type MailSendResult =
  | { status: 'sent'; providerId?: string }
  | { status: 'failed'; error: string }
  | { status: 'not-configured'; error: string };

export type MailProvider = {
  readonly name: string;
  readonly configured: boolean;
  send(message: RegistrationEmail): Promise<MailSendResult>;
};

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string }) =>
  Promise<{ ok: boolean; status: number; text(): Promise<string>; json?: () => Promise<unknown> }>;

export function createUnconfiguredMailProvider(reason = 'Transactional email is not configured (set RESEND_API_KEY and EMAIL_FROM)'): MailProvider {
  return {
    name: 'unconfigured',
    configured: false,
    async send() { return { status: 'not-configured', error: reason }; },
  };
}

export function createResendMailProvider(options: {
  apiKey?: string;
  from?: string;
  fetchFn?: FetchLike;
  baseUrl?: string;
}): MailProvider {
  const apiKey = options.apiKey?.trim();
  const from = options.from?.trim();
  if (!apiKey || !from) return createUnconfiguredMailProvider();
  const fetchFn = options.fetchFn ?? ((url, init) => fetch(url, init) as ReturnType<FetchLike>);
  const baseUrl = (options.baseUrl ?? 'https://api.resend.com').replace(/\/$/, '');
  return {
    name: 'resend',
    configured: true,
    async send(message) {
      try {
        const response = await fetchFn(`${baseUrl}/emails`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            from,
            to: [message.to],
            subject: message.subject,
            text: message.text,
            html: message.html,
          }),
        });
        if (!response.ok) {
          const detail = sanitizeProviderError(await response.text().catch(() => ''));
          return { status: 'failed', error: `Email provider returned HTTP ${response.status}${detail ? `: ${detail}` : ''}` };
        }
        let providerId: string | undefined;
        try {
          const body = await response.json?.() as { id?: unknown } | undefined;
          if (typeof body?.id === 'string') providerId = body.id;
        } catch { /* id is best-effort metadata only */ }
        return { status: 'sent', ...(providerId ? { providerId } : {}) };
      } catch (error) {
        return { status: 'failed', error: sanitizeProviderError(error instanceof Error ? error.message : String(error)) || 'Email delivery failed' };
      }
    },
  };
}

export function createMailProviderFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  fetchFn?: FetchLike,
): MailProvider {
  return createResendMailProvider({
    apiKey: env.RESEND_API_KEY,
    from: env.EMAIL_FROM ?? env.MAIL_FROM,
    ...(fetchFn ? { fetchFn } : {}),
  });
}

/** In-memory fake provider for tests. Records every attempted message. */
export function createFakeMailProvider(options: { failWith?: Error } = {}): MailProvider & { sent: RegistrationEmail[] } {
  const sent: RegistrationEmail[] = [];
  return {
    name: 'fake',
    configured: true,
    sent,
    async send(message) {
      sent.push(message);
      if (options.failWith) throw options.failWith;
      return { status: 'sent', providerId: 'fake-email-id' };
    },
  };
}

/** Strips anything that could carry credentials out of a provider error string. */
export function sanitizeProviderError(value: string): string {
  return value
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/re_[A-Za-z0-9_-]+/g, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]!));
}

export type RegistrationMailContext = {
  recipientEmail: string;
  registeredAt: Date;
  userAgent: string;
  approxLocation?: string | null;
  reviewUrl: string;
  deviceId: string;
};

function buildRegistrationEmailText(ctx: RegistrationMailContext): string {
  return [
    'A new device was registered for your TempLog manager account.',
    '',
    `Time: ${ctx.registeredAt.toISOString()}`,
    `Browser/OS: ${ctx.userAgent || 'not available'}`,
    `Approximate location: ${ctx.approxLocation || 'not available'}`,
    '',
    'This can be the expected daily registration from the work computer, which resets its local state each day. Registration alone does not prove the same physical device.',
    '',
    'Review or revoke device registrations:',
    ctx.reviewUrl,
    '',
    'If you do not recognize this registration, revoke it from the review page and contact the TempLog operator.',
  ].join('\n');
}

export function buildRegistrationEmail(ctx: RegistrationMailContext): RegistrationEmail {
  const text = buildRegistrationEmailText(ctx);
  const location = ctx.approxLocation || 'not available';
  const html = [
    '<p>A new device was registered for your TempLog manager account.</p>',
    '<ul>',
    `<li>Time: ${escapeHtml(ctx.registeredAt.toISOString())}</li>`,
    `<li>Browser/OS: ${escapeHtml(ctx.userAgent || 'not available')}</li>`,
    `<li>Approximate location: ${escapeHtml(location)}</li>`,
    '</ul>',
    '<p>This can be the expected daily registration from the work computer, which resets its local state each day. Registration alone does not prove the same physical device.</p>',
    `<p><a href="${escapeHtml(ctx.reviewUrl)}">Review device registrations and security activity</a></p>`,
    '<p>If you do not recognize this registration, revoke it from the review page and contact the TempLog operator.</p>',
  ].join('');
  return {
    to: ctx.recipientEmail,
    subject: 'TempLog: new device registered for your manager account',
    text,
    html,
  };
}

/**
 * Sends the registration email and always returns a result describing the
 * outcome. It never throws, so a delivery failure cannot abort the security
 * event / registration that the caller has already persisted.
 */
export async function sendRegistrationEmail(
  provider: MailProvider,
  ctx: RegistrationMailContext,
): Promise<MailSendResult> {
  try {
    return await provider.send(buildRegistrationEmail(ctx));
  } catch (error) {
    return { status: 'failed', error: sanitizeProviderError(error instanceof Error ? error.message : String(error)) || 'Email delivery failed' };
  }
}

/**
 * Approximate location from hosting headers only (Vercel / Cloudflare style).
 * This is coarse request metadata, never proof of physical device identity.
 */
export function approxLocationFromHeaders(headers: Record<string, string | string[] | undefined>): string | null {
  const read = (name: string) => {
    const value = headers[name];
    const raw = Array.isArray(value) ? value[0] : value;
    return raw?.trim() ? decodeURIComponent(raw.trim()).slice(0, 120) : '';
  };
  const city = read('x-vercel-ip-city');
  const region = read('x-vercel-ip-country-region');
  const country = read('x-vercel-ip-country') || read('cf-ipcountry');
  const parts = [city, region, country].filter(Boolean);
  return parts.length ? parts.join(', ') : null;
}

export function clientIpFromHeaders(headers: Record<string, string | string[] | undefined>): string | null {
  const forwarded = headers['x-forwarded-for'];
  const raw = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  const first = raw?.split(',')[0]?.trim();
  return first ? first.slice(0, 64) : null;
}
