import { createSessionToken } from '../lib/passkey.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeSupabase, FAKE_HOST } from './helpers/fake-supabase.js';

const TOKEN = crypto.randomUUID() + crypto.randomUUID();
process.env.SUPABASE_URL = `https://${FAKE_HOST}`;
process.env.SUPABASE_SERVICE_KEY = 'service-key';
process.env.ADMIN_SESSION_SECRET = crypto.randomUUID();
process.env.BANCO_EXPENSES_TOKEN = TOKEN;
process.env.ISLA_TASKS_TOKEN = crypto.randomUUID();

const fake = createFakeSupabase(['expenses', 'expense_categories']);
fake.install();
const { default: expenses } = await import('../api/expenses.js');

async function call({ method = 'POST', query = {}, body, headers = { 'x-banco-token': TOKEN } } = {}) {
  const res = {
    code: 200, body: undefined,
    setHeader() {}, status(c) { this.code = c; return this; },
    json(b) { this.body = b; return this; }, end() { return this; },
  };
  await expenses({ method, query, body, headers, socket: {} }, res);
  return res;
}
const expense = over => ({ id: crypto.randomUUID(), vendor: 'Figma', category: 'software', amount: 8.81,
  expense_date: '2026-12-01', payment_method: 'tarjeta', recurring: true, ...over });

test('the Banco token adds an expense keeping only the allowed fields', async () => {
  fake.reset();
  fake.db.expense_categories.push({ id: 'cat', name: 'Software' });
  const body = expense({ receipt_url: 'x', notes: 'privado', category_id: 'other' });
  const res = await call({ body });
  assert.equal(res.code, 201);
  assert.deepEqual(res.body, { id: body.id });
  const [saved] = fake.db.expenses;
  assert.equal(saved.category_id, 'cat');
  assert.equal(saved.description, 'Suscripción · Figma');
  assert.equal(saved.notes, 'Banco · software');
  assert.equal(saved.receipt_url, undefined);
});

test('sending the same expense twice is not an error and does not duplicate it', async () => {
  fake.reset();
  const real = globalThis.fetch;
  globalThis.fetch = async (url, opts) => (opts?.method === 'POST' && String(url).endsWith('/expenses')
    ? Response.json({ code: '23505' }, { status: 409 }) : real(url, opts));
  try {
    const body = expense();
    const res = await call({ body });
    assert.equal(res.code, 200);
    assert.deepEqual(res.body, { id: body.id });
  } finally { globalThis.fetch = real; }
});

test('it rejects invalid data', async () => {
  fake.reset();
  for (const bad of [{ id: 'x' }, { vendor: ' ' }, { amount: -1 }, { amount: '5' }, { expense_date: '2026-02-31' },
    { payment_method: 'cheque' }, { vendor: 'a'.repeat(141) }]) {
    assert.equal((await call({ body: expense(bad) })).code, 400);
  }
  assert.equal(fake.db.expenses.length, 0);
});

test('it cannot read, change or delete, and other keys do not work', async () => {
  fake.reset();
  fake.db.expenses.push({ id: 'a', amount: 1 });
  assert.equal((await call({ method: 'GET' })).code, 403);
  assert.equal((await call({ method: 'PUT', query: { id: 'a' }, body: { amount: 2 } })).code, 403);
  assert.equal((await call({ method: 'DELETE', query: { id: 'a' } })).code, 403);
  assert.equal((await call({ query: { type: 'categories' }, body: { name: 'x' } })).code, 403);
  assert.equal(fake.db.expenses[0].amount, 1);
  for (const headers of [{ 'x-banco-token': 'wrong' }, { 'x-banco-token': process.env.ISLA_TASKS_TOKEN }, { 'x-admin-password': TOKEN }]) {
    assert.equal((await call({ headers, body: expense() })).code, 401);
  }
});

test('the admin session keeps working as before', async () => {
  fake.reset();
  fake.db.expenses.push({ id: 'a', amount: 1, expense_date: '2026-12-01' });
  const res = await call({ method: 'GET', headers: { 'x-admin-password': createSessionToken(process.env.ADMIN_SESSION_SECRET).token } });
  assert.equal(res.code, 200);
  assert.equal(res.body.length, 1);
});
