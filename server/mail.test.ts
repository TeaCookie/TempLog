import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  approxLocationFromHeaders,
  buildRegistrationEmail,
  createFakeMailProvider,
  createResendMailProvider,
  createUnconfiguredMailProvider,
  sendRegistrationEmail,
} from './mail.js';

const ctx = {
  recipientEmail: 'manager@example.test',
  registeredAt: new Date('2026-12-05T09:30:00Z'),
  userAgent: 'Mozilla/5.0 (X11; Linux x86_64) TestBrowser/1.0',
  approxLocation: 'Austin, Texas, US',
  reviewUrl: 'https://templog.example.test/#security-activity',
  deviceId: '123e4567-e89b-42d3-a456-426614174000',
};

test('registration email contains time, browser/OS, approximate location and review link', () => {
  const message = buildRegistrationEmail(ctx);
  assert.equal(message.to, 'manager@example.test');
  assert.match(message.subject, /new device registered/);
  assert.match(message.text, /2026-12-05T09:30:00\.000Z/);
  assert.match(message.text, /TestBrowser\/1\.0/);
  assert.match(message.text, /Austin, Texas, US/);
  assert.match(message.text, /https:\/\/templog\.example\.test\/#security-activity/);
  assert.match(message.html, /Review device registrations/);
});

test('Resend provider sends a Resend-shaped request with fetch and no extra dependency', async () => {
  const calls: Array<{ url: string; init: { method: string; headers: Record<string, string>; body: string } }> = [];
  const provider = createResendMailProvider({
    apiKey: 're_test_key_123',
    from: 'TempLog <alerts@example.test>',
    fetchFn: async (url, init) => {
      calls.push({ url, init });
      return { ok: true, status: 200, async text() { return ''; }, async json() { return { id: 'email-1' }; } };
    },
  });
  assert.equal(provider.configured, true);
  const result = await sendRegistrationEmail(provider, ctx);
  assert.deepEqual(result, { status: 'sent', providerId: 'email-1' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.resend.com/emails');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer re_test_key_123');
  const body = JSON.parse(calls[0].init.body) as Record<string, unknown>;
  assert.equal(body.from, 'TempLog <alerts@example.test>');
  assert.deepEqual(body.to, ['manager@example.test']);
  assert.equal(JSON.stringify(body).includes('re_test_key_123'), false);
});

test('unconfigured mail provider reports not-configured instead of throwing', async () => {
  const provider = createUnconfiguredMailProvider();
  assert.equal(provider.configured, false);
  const result = await sendRegistrationEmail(provider, ctx);
  assert.equal(result.status, 'not-configured');
  assert.equal(createResendMailProvider({}).configured, false);
});

test('mail delivery failure is returned (never thrown) and credentials are redacted', async () => {
  const throwing = createFakeMailProvider({ failWith: new Error('provider down Bearer re_secret_value') });
  const failed = await sendRegistrationEmail(throwing, ctx);
  assert.equal(failed.status, 'failed');
  if (failed.status === 'failed') {
    assert.equal(failed.error.includes('re_secret_value'), false);
    assert.match(failed.error, /provider down/);
  }

  const httpProvider = createResendMailProvider({
    apiKey: 're_test_key_123',
    from: 'TempLog <alerts@example.test>',
    fetchFn: async () => ({ ok: false, status: 503, async text() { return 'upstream unavailable'; }, async json() { return {}; } }),
  });
  const httpFailed = await sendRegistrationEmail(httpProvider, ctx);
  assert.equal(httpFailed.status, 'failed');
  if (httpFailed.status === 'failed') assert.match(httpFailed.error, /HTTP 503/);
});

test('approximate location comes from hosting headers only', () => {
  assert.equal(
    approxLocationFromHeaders({ 'x-vercel-ip-city': 'Austin', 'x-vercel-ip-country-region': 'Texas', 'x-vercel-ip-country': 'US' }),
    'Austin, Texas, US',
  );
  assert.equal(approxLocationFromHeaders({ 'cf-ipcountry': 'DE' }), 'DE');
  assert.equal(approxLocationFromHeaders({}), null);
});
