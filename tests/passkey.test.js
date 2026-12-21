import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeSupabase } from './helpers/fake-supabase.js';

process.env.SUPABASE_URL = 'https://fake.supabase.test';
process.env.SUPABASE_SERVICE_KEY = 'service-key';
process.env.ADMIN_SESSION_SECRET = crypto.randomUUID();

const fake = createFakeSupabase(['app_settings', 'activities']);
fake.install();

const { createSessionToken, verifySessionToken, createChallenge, readChallenge, relyingParty } = await import('../lib/passkey.js');
const { adminAuthError } = await import('../lib/db.js');
const { default: handler } = await import('../api/passkey.js');

function call(method, query, { body, headers = {} } = {}) {
  return new Promise(resolve => {
    const out = { statusCode: 200, headers: {} };
    const res = {
      setHeader(k, v) { out.headers[k] = v; },
      status(c) { out.statusCode = c; return res; },
      json(d) { out.body = d; resolve(out); return res; },
      end() { resolve(out); return res; },
    };
    handler({ method, query, body, headers: { origin: 'https://dazenty.com', ...headers }, socket: {} }, res);
  });
}

test('session tokens are signed, expire and die when the signing secret changes', () => {
  const now = Date.now();
  const { token, expiresAt } = createSessionToken('secret-pass', now);
  assert.equal(expiresAt, now + 12 * 3600_000);
  assert.equal(verifySessionToken(token, 'secret-pass', now + 1000), true);
  assert.equal(verifySessionToken(token, 'secret-pass', expiresAt + 1), false);
  assert.equal(verifySessionToken(token, 'otra-clave', now), false);
  const [p, exp, sig] = token.split('.');
  assert.equal(verifySessionToken(`${p}.${Number(exp) + 3600_000}.${sig}`, 'secret-pass', now), false);
  assert.equal(verifySessionToken('dzs.123.abc', 'secret-pass', now), false);
});

test('the admin API accepts a Face ID session token and rejects a raw password', async () => {
  const { token } = createSessionToken(process.env.ADMIN_SESSION_SECRET);
  assert.equal(await adminAuthError({ headers: { 'x-admin-password': token }, socket: {} }), null);
  assert.equal((await adminAuthError({ headers: { 'x-admin-password': 'secret-pass' }, socket: {} })).status, 401);
  const bad = createSessionToken('otra').token;
  assert.equal((await adminAuthError({ headers: { 'x-admin-password': bad }, socket: {} })).status, 401);
});

test('challenges are bound to their purpose and expire after 5 minutes', () => {
  const now = Date.now();
  const { challenge, state } = createChallenge('login', 'secret-pass', now);
  assert.equal(readChallenge(state, 'login', 'secret-pass', now), challenge);
  assert.equal(readChallenge(state, 'register', 'secret-pass', now), null);
  assert.equal(readChallenge(state, 'login', 'secret-pass', now + 5 * 60_000 + 1), null);
  assert.equal(readChallenge(state, 'login', 'otra', now), null);
  assert.equal(readChallenge(state.replace(challenge, 'x'.repeat(43)), 'login', 'secret-pass', now), null);
});

test('only dazenty.com and localhost can use Face ID', () => {
  assert.deepEqual(relyingParty('https://dazenty.com'), { origin: 'https://dazenty.com', rpID: 'dazenty.com' });
  assert.deepEqual(relyingParty('https://www.dazenty.com'), { origin: 'https://www.dazenty.com', rpID: 'dazenty.com' });
  assert.deepEqual(relyingParty('http://localhost:4180'), { origin: 'http://localhost:4180', rpID: 'localhost' });
  assert.equal(relyingParty('https://dazenty.com.evil.test'), null);
  assert.equal(relyingParty('https://evil.vercel.app'), null);
  assert.equal(relyingParty(undefined), null);
});

test('registering and listing devices requires an admin session', async () => {
  assert.equal((await call('POST', { action: 'register-options' })).statusCode, 401);
  assert.equal((await call('GET', {})).statusCode, 401);
  const ok = await call('POST', { action: 'register-options' }, { headers: { 'x-admin-password': createSessionToken(process.env.ADMIN_SESSION_SECRET).token } });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.body.options.rp.id, 'dazenty.com');
  assert.equal(ok.body.options.authenticatorSelection.userVerification, 'required');
  assert.equal(ok.body.options.challenge, ok.body.state.split('.')[2]);
  const foreign = await call('POST', { action: 'register-options' }, { headers: { 'x-admin-password': createSessionToken(process.env.ADMIN_SESSION_SECRET).token, origin: 'https://evil.test' } });
  assert.equal(foreign.statusCode, 403);
});

test('login rejects forged or unknown answers without giving a session', async () => {
  const opts = await call('POST', { action: 'login-options' });
  assert.equal(opts.statusCode, 200);
  assert.equal(opts.body.options.challenge, opts.body.state.split('.')[2]);
  const unknown = await call('POST', { action: 'login' }, { body: { state: opts.body.state, response: { id: 'nope', response: {} } } });
  assert.equal(unknown.statusCode, 401);
  assert.equal(unknown.body.code, 'unknown_passkey');
  assert.equal(unknown.body.token, undefined);
  const forged = await call('POST', { action: 'login' }, { body: { state: 'login.9999999999999.abc.def', response: { id: 'x' } } });
  assert.equal(forged.statusCode, 401);
  const wrongOrigin = await call('POST', { action: 'login-options' }, { headers: { origin: 'https://evil.test' } });
  assert.equal(wrongOrigin.statusCode, 403);
});
