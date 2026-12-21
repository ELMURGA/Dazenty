import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, scryptSync } from 'node:crypto';
import { Readable } from 'node:stream';
import Stripe from 'stripe';
import { callHandler, createFakeSupabase } from './helpers/fake-supabase.js';

const secret = randomUUID();
const password = randomUUID();
process.env.SUPABASE_URL = 'https://fake.supabase.test';
process.env.SUPABASE_SERVICE_KEY = randomUUID();
process.env.ADMIN_SESSION_SECRET = randomUUID();
process.env.STRIPE_WEBHOOK_SECRET = secret;
process.env.RESEND_API_KEY = randomUUID();
process.env.ADMIN_OTP_EMAIL = 'admin@example.invalid';
process.env.ADMIN_PASSWORD_HASH = 'salt:' + scryptSync(password, 'salt', 64,
  { N: 131072, r: 8, p: 1, maxmem: 192 * 1024 ** 2 }).toString('base64url');

const fake = createFakeSupabase(['clients', 'payments', 'activities', 'domains']);
fake.install();
const dbFetch = globalThis.fetch;
const emails = [];
let failPath;
globalThis.fetch = async (url, opts) => {
  if (failPath && String(url).includes(failPath)) return Response.json({}, { status: 503 });
  if (url === 'https://api.resend.com/emails') {
    emails.push({ ...JSON.parse(opts.body), key: opts.headers['Idempotency-Key'] });
    return Response.json({ id: randomUUID() });
  }
  assert.equal(new URL(url).hostname, 'fake.supabase.test');
  return dbFetch(url, opts);
};
const { default: contact } = await import('../api/contact.js');
const { default: submit } = await import('../api/client-submit.js');
const { default: clients } = await import('../api/clients.js');
const { default: session } = await import('../api/session.js');
const { default: webhook } = await import('../api/stripe-webhook.js');
const { portalInvite } = await import('../lib/db.js');

const person = { name: 'Prueba', email: 'contact@example.invalid', message: '¡Hola!', requestId: randomUUID() };
const post = (handler, body, headers = {}) => callHandler(handler, { method: 'POST', headers, body });
const cookieOf = result => result.headers['Set-Cookie'].split(';')[0];
test.beforeEach(() => {
  fake.reset();
  failPath = null;
  emails.length = 0;
});

test('fast contact reaches the mail service and a retry keeps the delivery key', async () => {
  const body = { ...person, ts: Date.now() };
  assert.equal((await post(contact, body)).body.ok, true);
  assert.equal(emails.length, 1);
  await post(contact, body);
  assert.ok(emails[0].key);
  assert.equal(emails[0].key, emails[1].key);
  assert.equal((await post(contact, { ...body, name: '   ' })).code, 400);
  assert.equal((await post(contact, { ...body, website: 'bot' })).code, 400);
  failPath = '/rpc/';
  assert.equal((await post(contact, body)).code, 429);
  failPath = 'resend.com';
  assert.equal((await post(contact, body)).code, 502);
  assert.equal(emails.length, 2);
});

test('portal access is scoped, a failed write or failed notification cannot produce success', async () => {
  const client = { id: randomUUID(), slug: 'test', portal_token: randomUUID(), status: 'active' };
  fake.db.clients.push(client, { ...client, slug: 'other', id: randomUUID(), portal_token: randomUUID() });
  const result = await callHandler(clients, { query: { slug: client.slug },
    headers: { 'x-portal-access': portalInvite(client.slug, client.portal_token) } });
  assert.equal(result.code, 200);
  assert.equal(result.body.portal_token, undefined);
  const headers = { cookie: cookieOf(result), 'x-portal-request': '1' };
  assert.equal((await callHandler(clients, { query: { slug: 'other' }, headers })).code, 404);
  const body = { ...person, slug: client.slug };
  failPath = 'clients?id=';
  assert.equal((await post(submit, body, headers)).code, 503);
  assert.equal(emails.length, 0);
  failPath = 'resend.com';
  const failure = await post(submit, body, headers);
  assert.equal(failure.code, 502);
  assert.equal(failure.body.saved, true);
  assert.equal(client.client_contact_name, person.name);
  failPath = null;
  assert.equal((await post(submit, body, headers)).body.ok, true);
  assert.equal(emails.length, 1);
});

test('password opens a session, a wrong one is refused and logout revokes the cookie', async () => {
  const headers = { origin: 'http://localhost:4186' };
  const wrong = await post(session, { action: 'password', password: password + 'x' }, headers);
  assert.equal(wrong.code, 401);
  assert.equal(wrong.headers['Set-Cookie'], undefined);
  const result = await post(session, { action: 'password', password }, headers);
  assert.match(result.headers['Set-Cookie'], /HttpOnly; Secure; SameSite=Strict/);
  const auth = { ...headers, 'x-admin-password': 'session', cookie: cookieOf(result) };
  assert.equal((await callHandler(clients, { headers: auth })).code, 200);
  assert.equal((await post(session, { action: 'logout' }, auth)).code, 200);
  assert.equal((await callHandler(clients, { headers: auth })).code, 401);
});

async function invoicePaid(options = {}) {
  const payload = JSON.stringify({ id: randomUUID(), type: 'invoice.paid', data: { object: {
    id: 'in_example', status: 'paid', currency: 'eur', subscription: 'sub_example',
    amount_paid: 1500, created: 1800000000, billing_reason: 'subscription_cycle'
  } } });
  const req = Readable.from([Buffer.from(payload)]);
  req.method = 'POST';
  req.headers = { 'stripe-signature': Stripe.webhooks.generateTestHeaderString({ payload, secret, ...options }) };
  const res = { status(code) { this.code = code; return this; }, json() {} };
  await webhook(req, res);
  return res.code;
}

test('Stripe rejects invalid and stale test notifications without writes', async () => {
  assert.equal(await invoicePaid({ secret: randomUUID() }), 400);
  assert.equal(await invoicePaid({ timestamp: Math.floor(Date.now()/1000) - 900 }), 400);
  assert.equal(fake.db.payments.length, 0);
  assert.equal(emails.length, 0);
});

test('Stripe retries missing customer and storage failure, then records exactly one payment', async () => {
  assert.equal(await invoicePaid(), 503);
  fake.db.clients.push({ id: randomUUID(), stripe_subscription_id: 'sub_example' });
  failPath = 'payments?';
  assert.equal(await invoicePaid(), 503);
  assert.equal(emails.length, 0);
  failPath = null;
  assert.equal(await invoicePaid(), 200);
  assert.equal(await invoicePaid(), 200);
  assert.equal(fake.db.payments.length, 1);
  assert.equal(fake.db.payments[0].amount, 15);
  assert.ok(emails[0].key);
  assert.equal(emails[0].key, emails[1].key);
});
