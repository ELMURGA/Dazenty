import { createSessionToken } from '../lib/passkey.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { validatePayment } from '../lib/payment-validation.js';

const payment = {
  client_id: 'client-1', amount: 240, payment_method: 'efectivo',
  payment_date: '2026-10-02', service_concept: 'Mantenimiento y hosting',
  coverage_start: '2026-10-02', coverage_end: '2027-10-01',
};

test('accepts annual cash payments without an invoice and legacy invoice payments', () => {
  assert.equal(validatePayment(payment), null);
  assert.equal(validatePayment({ client_id: 'client-1', invoice_id: 'invoice-1', amount: 121 }), null);
  assert.equal(validatePayment({ ...payment, amount: '240.50' }), null);
});

test('rejects invalid amounts, dates, concepts and incomplete or reversed coverage', () => {
  for (const amount of [0, -1, Infinity, NaN, 'invalid', 0.001, 12.345, 1e10]) {
    assert.ok(validatePayment({ ...payment, amount }), String(amount));
  }
  for (const date of ['', null, '2026-02-30', 'not-a-date']) {
    assert.ok(validatePayment({ ...payment, payment_date: date }));
  }
  for (const changes of [
    { client_id: '' }, { coverage_start: null }, { coverage_end: null },
    { coverage_end: '2025-01-01' }, { coverage_start: '2026-02-30' },
    { service_concept: '' }, { service_concept: ' '.repeat(10) },
    { service_concept: 'a'.repeat(201) }, { service_concept: {} },
  ]) {
    assert.ok(validatePayment({ ...payment, ...changes }));
  }
});

test('UI proposes inclusive annual/monthly coverage, including leap years and month ends', () => {
  const html = fs.readFileSync(new URL('../admin.html', import.meta.url), 'utf8');
  const source = html.match(/function updatePaymentCoverage\(\) \{[\s\S]*?\n\}/)[0];
  const fields = {
    'pay-period': { value: 'year' },
    'pay-coverageStart': { value: '2026-10-02' },
    'pay-coverageEnd': { value: '' },
    'pay-coverageFields': { style: {} },
  };
  const context = vm.createContext({ document: { getElementById: id => fields[id] } });
  vm.runInContext(source, context);
  for (const [period, start, end] of [
    ['year', '2026-10-02', '2027-10-01'],
    ['month', '2026-10-02', '2026-11-01'],
    ['year', '2024-02-29', '2025-02-27'],
    ['month', '2026-01-31', '2026-02-27'],
  ]) {
    fields['pay-period'].value = period;
    fields['pay-coverageStart'].value = start;
    vm.runInContext('updatePaymentCoverage()', context);
    assert.equal(fields['pay-coverageEnd'].value, end);
    assert.equal(fields['pay-coverageFields'].style.display, 'grid');
  }
  fields['pay-period'].value = 'custom';
  fields['pay-coverageEnd'].value = '2027-12-31';
  vm.runInContext('updatePaymentCoverage()', context);
  assert.equal(fields['pay-coverageEnd'].value, '2027-12-31');
  fields['pay-period'].value = 'none';
  vm.runInContext('updatePaymentCoverage()', context);
  assert.equal(fields['pay-coverageFields'].style.display, 'none');
});

test('API stores manual coverage and still recalculates linked invoice payments', async () => {
  process.env.SUPABASE_URL = 'https://database.example.test';
  process.env.SUPABASE_SERVICE_KEY = 'test-key';
  process.env.ADMIN_SESSION_SECRET = crypto.randomUUID();
  const { default: handler } = await import('../api/payments.js');
  const originalFetch = globalThis.fetch;
  const writes = [];
  globalThis.fetch = async (url, options = {}) => {
    // La autenticación admin consulta el limitador de intentos antes de validar
    if (new URL(url).pathname.includes('/rpc/')) return Response.json(false);
    const table = new URL(url).pathname.split('/').pop();
    if (options.method === 'POST') {
      const body = JSON.parse(options.body);
      writes.push({ table, body });
      return Response.json([{ id: 'payment-1', ...body }]);
    }
    if (options.method === 'PATCH') {
      writes.push({ table, body: JSON.parse(options.body) });
      return Response.json([]);
    }
    if (table === 'app_settings') return Response.json([]);
    if (table === 'invoices') return Response.json([{ id: 'invoice-1', client_id: 'client-1', total: 121, status: 'pendiente' }]);
    if (table === 'payments' && String(url).includes('payment_date=eq')) return Response.json(duplicates);
    if (table === 'payments' && String(url).includes('payment_kind=eq.web')) return Response.json(webPrev);
    if (table === 'payments') return Response.json([{ amount: 121 }]);
    throw new Error(`Unexpected request: ${url}`);
  };
  let duplicates = [];
  let webPrev = [];
  const send = async body => {
    const res = {
      statusCode: 200, setHeader() {},
      status(code) { this.statusCode = code; return this; },
      json(value) { this.body = value; return this; },
    };
    await handler({ method: 'POST', query: {}, headers: { 'x-admin-password': createSessionToken(process.env.ADMIN_SESSION_SECRET).token }, body }, res);
    return res;
  };
  try {
    assert.equal((await send(payment)).statusCode, 201);
    assert.equal(writes[0].body.coverage_end, '2027-10-01');
    assert.equal(writes.filter(w => w.table === 'invoices').length, 0);
    assert.equal((await send({ client_id: 'client-1', invoice_id: 'invoice-1', amount: 121 })).statusCode, 201);
    assert.deepEqual(writes.find(w => w.table === 'invoices').body, { paid_amount: 121, status: 'pagada' });
    assert.equal((await send({ ...payment, invoice_id: 'invoice-1', client_id: 'wrong-client' })).statusCode, 400);
    assert.equal((await send({ ...payment, coverage_end: null })).statusCode, 400);
    // Mismo cliente, importe y fecha: avisa de posible duplicado y solo pasa con force
    duplicates = [{ id: 'old' }];
    const dup = await send({ client_id: 'client-1', amount: 50, payment_date: '2026-11-18' });
    assert.equal(dup.statusCode, 409);
    assert.equal(dup.body.code, 'duplicate');
    assert.equal((await send({ client_id: 'client-1', amount: 50, payment_date: '2026-11-18', force: true })).statusCode, 201);
    duplicates = [];
    // Una web de 400 € con 400 € ya cobrados no admite otro cobro
    webPrev = [{ amount: 200 }, { amount: 200 }];
    const extra = await send({ client_id: 'client-1', amount: 200, payment_kind: 'web', web_total: 400, installment: 'otro' });
    assert.equal(extra.statusCode, 409);
    webPrev = [{ amount: 200 }];
    assert.equal((await send({ client_id: 'client-1', amount: 200, payment_kind: 'web', web_total: 400, installment: 'segunda_mitad' })).statusCode, 201);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('web payments: halves without coverage, total required and not below the amount', () => {
  const web = { client_id: 'client-1', amount: 330, payment_date: '2026-10-23', payment_method: 'bizum',
    service_concept: 'Diseño web', payment_kind: 'web', web_total: 660, installment: 'primera_mitad' };
  assert.equal(validatePayment(web), null);
  assert.equal(validatePayment({ ...web, installment: 'segunda_mitad' }), null);
  for (const changes of [
    { web_total: null }, { web_total: 100 }, { web_total: 'x' }, { installment: 'tercera' },
    { coverage_start: '2026-10-23', coverage_end: '2027-10-22' }, { payment_kind: 'otro' },
  ]) {
    assert.ok(validatePayment({ ...web, ...changes }), JSON.stringify(changes));
  }
  assert.ok(validatePayment({ ...payment, web_total: 660 }));
});

test('Stripe subscription invoices become valid payments dated and covered in Madrid time', async () => {
  const { stripeInvoiceToPayment } = await import('../lib/stripe-sync.js');
  const client = { id: 'client-1', service_name: 'Hosting + Mantenimiento Web' };
  const invoice = {
    id: 'in_123', status: 'paid', amount_paid: 2000, billing_reason: 'subscription_cycle',
    created: Date.UTC(2026, 10, 3, 22, 30) / 1000,
    status_transitions: { paid_at: Date.UTC(2026, 10, 3, 23, 30) / 1000 }, // 00:30 del 4 en Madrid
    lines: { data: [{ period: { start: Date.UTC(2026, 10, 3, 23, 30) / 1000, end: Date.UTC(2026, 11, 3, 23, 30) / 1000 } }] },
  };
  const row = stripeInvoiceToPayment(invoice, client);
  assert.deepEqual(
    { amount: row.amount, payment_date: row.payment_date, coverage_start: row.coverage_start,
      coverage_end: row.coverage_end, stripe_payment_id: row.stripe_payment_id, payment_method: row.payment_method },
    { amount: 20, payment_date: '2026-11-04', coverage_start: '2026-11-04',
      coverage_end: '2026-12-03', stripe_payment_id: 'in_123', payment_method: 'stripe' });
  assert.equal(validatePayment(row), null);
  assert.equal(stripeInvoiceToPayment({ ...invoice, amount_paid: 0 }, client), null);
  assert.equal(stripeInvoiceToPayment({ ...invoice, status: 'open' }, client), null);
});
