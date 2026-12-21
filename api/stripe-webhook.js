// api/stripe-webhook.js — Notificación de pago confirmado por Stripe
// ==========================================================
// POST /api/stripe-webhook
// Registrar en Stripe Dashboard: https://dashboard.stripe.com/webhooks
// URL del webhook: https://dazenty.com/api/stripe-webhook
// Eventos a escuchar: checkout.session.completed, invoice.paid,
//   invoice.payment_failed, customer.subscription.updated,
//   customer.subscription.deleted
// ==========================================================

import Stripe from 'stripe';
import { recordInvoiceForSubscription } from '../lib/stripe-sync.js';

export const config = {
  api: {
    bodyParser: false, // Necesario para verificar la firma de Stripe
  },
};

const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET;
const STRIPE_SECRET_KEY     = process.env.STRIPE_SECRET_KEY;
const RESEND_KEY             = process.env.RESEND_API_KEY;
const SB_URL                 = process.env.SUPABASE_URL;
const SB_KEY                 = process.env.SUPABASE_SERVICE_KEY;
const ADMIN_EMAIL            = 'designerazenty@gmail.com';

function esc(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatAmount(amount, currency = 'eur') {
  const num = (amount / 100).toFixed(2);
  return currency === 'eur' ? `${num}€` : `${num} ${currency.toUpperCase()}`;
}

async function getRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).end();

  const rawBody   = await getRawBody(req);
  const signature = req.headers['stripe-signature'];

  // Si no hay webhook secret configurado, logueamos y rechazamos (no procesar sin verificar)
  if (!STRIPE_WEBHOOK_SECRET) {
    console.error('[stripe-webhook] STRIPE_WEBHOOK_SECRET no está configurado en las variables de entorno de Vercel');
    return res.status(500).json({ error: 'Webhook secret no configurado' });
  }

  let event;
  try {
    event = Stripe.webhooks.constructEvent(rawBody, signature, STRIPE_WEBHOOK_SECRET);
  } catch {
    return res.status(400).json({ error: 'Aviso no válido' });
  }
  try {
    await processEvent(event);
    return res.status(200).json({ received: true });
  } catch {
    console.error('[stripe-webhook] Procesamiento pendiente', event.type);
    return res.status(503).json({ error: 'Pendiente de reintento' });
  }
}

async function processEvent(event) {
  const type = event.type;
  // ── checkout.session.completed — primer pago (único o suscripción nueva) ──
  if (type === 'checkout.session.completed' || type === 'checkout.session.async_payment_succeeded') {
    const session = event.data.object;
    if (session.payment_status !== 'paid') return;

    let nextBillingDate = null;

    // Si es suscripción, guardar el ID en Supabase y obtener próximo cobro
    if (session.mode === 'subscription' && session.subscription && session.payment_link) {
      const sub = await saveSubscriptionFromPaymentLink(session.payment_link, session.subscription);
      const end = sub.current_period_end || sub.items?.data?.[0]?.current_period_end;
      if (end) nextBillingDate = new Date(end * 1000)
        .toLocaleDateString('es-ES', { day: 'numeric', month: 'long', year: 'numeric' });
    }

    await sendPaymentEmail({
      type: 'Pago completado',
      customerEmail:   session.customer_details?.email || session.customer_email || '—',
      customerName:    session.customer_details?.name  || '—',
      amount:          formatAmount(session.amount_total, session.currency),
      mode:            session.mode === 'subscription' ? 'Suscripción nueva' : 'Pago único',
      paymentLinkId:   session.payment_link || '—',
      sessionId:       session.id,
      nextBillingDate,
    });
  }

  // ── invoice.paid — cobro recurrente de suscripción ──────────────────────
  if (type === 'invoice.paid') {
    const invoice = event.data.object;
    invoice.subscription ||= invoice.parent?.subscription_details?.subscription;

    let nextBillingDate = null;
    if (!invoice.subscription || invoice.amount_paid === 0) return;
    if (invoice.currency !== 'eur' || invoice.status !== 'paid' || !Number.isSafeInteger(invoice.amount_paid)
        || invoice.amount_paid < 0 || !invoice.id) throw new Error('Factura no conciliada');
    await recordInvoiceForSubscription(invoice);
    // Actualizar fecha de próximo cargo
    if (invoice.subscription && invoice.lines?.data?.[0]?.period?.end) {
      const periodEnd = invoice.lines.data[0].period.end;
      await updateClientPeriodEnd(invoice.subscription, periodEnd);
      nextBillingDate = new Date(periodEnd * 1000)
        .toLocaleDateString('es-ES', { day: 'numeric', month: 'long', year: 'numeric' });
    }

    const isFirstPayment = invoice.billing_reason === 'subscription_create';
    if (!isFirstPayment) { // Los primeros ya se notifican vía checkout.session.completed
      await sendPaymentEmail({
        type: 'Cobro recurrente de suscripción',
        customerEmail:   invoice.customer_email || '—',
        customerName:    invoice.customer_name  || '—',
        amount:          formatAmount(invoice.amount_paid, invoice.currency),
        mode:            'Suscripción (renovación)',
        paymentLinkId:   '—',
        sessionId:       invoice.id,
        nextBillingDate,
      });
    }
  }

  // ── customer.subscription.deleted — suscripción cancelada definitivamente ──
  if (type === 'customer.subscription.deleted') {
    const sub = event.data.object;
    await updateClientSubscriptionStatus(sub.id, 'canceled');
  }

  // ── invoice.payment_failed — cobro rechazado (tarjeta caducada, fondos, etc.) ──
  if (type === 'invoice.payment_failed') {
    const invoice = event.data.object;
    invoice.subscription ||= invoice.parent?.subscription_details?.subscription;
    if (invoice.subscription) {
      await updateClientSubscriptionStatus(invoice.subscription, 'past_due');
    }
    await sendPaymentFailedEmail({
      customerEmail: invoice.customer_email || '—',
      customerName:  invoice.customer_name  || '—',
      amount:        formatAmount(invoice.amount_due, invoice.currency),
      attemptCount:  invoice.attempt_count || 1,
      nextAttempt:   invoice.next_payment_attempt
        ? new Date(invoice.next_payment_attempt * 1000).toLocaleDateString('es-ES', { day: 'numeric', month: 'long', year: 'numeric' })
        : null,
      invoiceId: invoice.id,
    });
  }

  // ── customer.subscription.updated — sincroniza el estado real (past_due, cancelando, reactivada...) ──
  if (type === 'customer.subscription.updated') {
    const sub = event.data.object;
    const statusMap = { active: 'active', trialing: 'active', past_due: 'past_due', unpaid: 'past_due', canceled: 'canceled' };
    const mapped = sub.cancel_at_period_end ? 'canceling' : (statusMap[sub.status] || sub.status);
    await updateClientSubscriptionStatus(sub.id, mapped);
  }

}

async function stripeRead(path) {
  const response = await fetch('https://api.stripe.com/v1/' + path, {
    headers: { Authorization: 'Bearer ' + STRIPE_SECRET_KEY },
    signal: AbortSignal.timeout(8000)
  });
  if (!response.ok) throw new Error('Consulta de Stripe pendiente');
  return response.json();
}

async function updateClient(filter, fields) {
  if (!SB_URL || !SB_KEY) throw new Error('Falta el almacén de clientes');
  const response = await fetch(SB_URL + '/rest/v1/clients?' + filter + '&select=id', {
    method: 'PATCH',
    headers: { apikey: SB_KEY, Authorization: 'Bearer ' + SB_KEY,
      'Content-Type': 'application/json', Prefer: 'return=representation' },
    body: JSON.stringify({ ...fields, updated_at: new Date().toISOString() })
  });
  if (!response.ok || (await response.json()).length !== 1) throw new Error('Actualización pendiente');
}

async function saveSubscriptionFromPaymentLink(paymentLinkId, subscriptionId) {
  const link = await stripeRead('payment_links/' + encodeURIComponent(paymentLinkId));
  const slug = link.metadata?.client_slug;
  if (!slug) throw new Error('Falta asociar el cliente');
  const sub = await stripeRead('subscriptions/' + encodeURIComponent(subscriptionId));
  await updateClient('slug=eq.' + encodeURIComponent(slug), {
    stripe_subscription_id: subscriptionId,
    stripe_subscription_status: sub.cancel_at_period_end ? 'canceling' : sub.status,
    stripe_current_period_end: sub.current_period_end || sub.items?.data?.[0]?.current_period_end || null
  });
  return sub;
}

async function updateClientPeriodEnd(subscriptionId, periodEnd) {
  await updateClient('stripe_subscription_id=eq.' + encodeURIComponent(subscriptionId),
    { stripe_current_period_end: periodEnd });
}

async function updateClientSubscriptionStatus(subscriptionId, status) {
  await updateClient('stripe_subscription_id=eq.' + encodeURIComponent(subscriptionId),
    { stripe_subscription_status: status });
}

async function sendPaymentEmail({ type, customerEmail, customerName, amount, mode, paymentLinkId, sessionId, nextBillingDate }) {
  if (!RESEND_KEY) throw new Error('Notificaciones pendientes');

  const isRecurring = mode.toLowerCase().includes('renovación');
  const modeLabel   = isRecurring ? 'Renovación de suscripción' : mode;

  // ── Email de confirmación al CLIENTE ────────────────────────────────────
  const clientHtml = `<!DOCTYPE html>
<html lang="es">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1.0">
<title>Confirmación de pago — Dazenty</title></head>
<body style="margin:0;padding:0;background:#050505;font-family:'Segoe UI',Arial,sans-serif;-webkit-font-smoothing:antialiased">
<table width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#050505;padding:48px 16px">
<tr><td align="center">
<table width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px">

  <!-- LOGO -->
  <tr><td align="center" style="padding-bottom:36px">
    <span style="display:inline-block;font-family:'Segoe UI',Arial,sans-serif;font-size:22px;font-weight:700;letter-spacing:5px;color:#ffffff;text-transform:uppercase">DAZENTY</span>
  </td></tr>

  <!-- CARD PRINCIPAL -->
  <tr><td style="background:#111111;border:1px solid #1e1e1e;border-radius:20px;overflow:hidden">
    <!-- Línea de acento superior -->
    <table width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
      <td width="30%" style="height:3px;background:#111111"></td>
      <td width="40%" style="height:3px;background:#d97762"></td>
      <td width="30%" style="height:3px;background:#111111"></td>
    </tr></table>

    <table width="100%" cellpadding="0" cellspacing="0" border="0" style="padding:40px 36px">

      <!-- Etiqueta + Título -->
      <tr><td style="padding-bottom:6px">
        <p style="margin:0;font-size:11px;color:#d97762;letter-spacing:2.5px;text-transform:uppercase;font-weight:600">Confirmación de pago</p>
      </td></tr>
      <tr><td style="padding-bottom:10px">
        <h1 style="margin:0;font-size:30px;color:#eaeaea;font-weight:700;line-height:1.15">¡Tu plan está activo!</h1>
      </td></tr>
      <tr><td style="padding-bottom:36px">
        <p style="margin:0;font-size:15px;color:#666;line-height:1.65">Hemos recibido tu pago correctamente. Tu web con Dazenty sigue activa, segura y gestionada.</p>
      </td></tr>

      <!-- Importe destacado -->
      <tr><td style="padding-bottom:32px">
        <table width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#0a0a0a;border:1px solid #1e1e1e;border-radius:14px">
          <tr><td align="center" style="padding:28px 24px">
            <p style="margin:0 0 6px;font-size:11px;color:#555;letter-spacing:2px;text-transform:uppercase">Importe cobrado</p>
            <p style="margin:0;font-size:52px;color:#d97762;font-weight:700;line-height:1;letter-spacing:-1px">${esc(amount)}</p>
            <p style="margin:8px 0 0;font-size:13px;color:#444">${esc(modeLabel)}</p>
          </td></tr>
        </table>
      </td></tr>

      <!-- Desglose -->
      <tr><td style="padding-bottom:10px">
        <p style="margin:0 0 16px;font-size:11px;color:#d97762;letter-spacing:2.5px;text-transform:uppercase;font-weight:600">Desglose del pago</p>
        <table width="100%" cellpadding="0" cellspacing="0" border="0">
          <tr>
            <td style="padding:11px 0;border-bottom:1px solid #1a1a1a;color:#555;font-size:13px;width:48%">Servicio</td>
            <td style="padding:11px 0;border-bottom:1px solid #1a1a1a;color:#ccc;font-size:13px;text-align:right">Hosting Profesional — Dazenty</td>
          </tr>
          <tr>
            <td style="padding:11px 0;border-bottom:1px solid #1a1a1a;color:#555;font-size:13px">Nombre</td>
            <td style="padding:11px 0;border-bottom:1px solid #1a1a1a;color:#ccc;font-size:13px;text-align:right">${esc(customerName)}</td>
          </tr>
          <tr>
            <td style="padding:11px 0;border-bottom:1px solid #1a1a1a;color:#555;font-size:13px">Email</td>
            <td style="padding:11px 0;border-bottom:1px solid #1a1a1a;color:#ccc;font-size:13px;text-align:right">${esc(customerEmail)}</td>
          </tr>
          <tr>
            <td style="padding:11px 0;border-bottom:1px solid #1a1a1a;color:#555;font-size:13px">Tipo de pago</td>
            <td style="padding:11px 0;border-bottom:1px solid #1a1a1a;color:#ccc;font-size:13px;text-align:right">${esc(modeLabel)}</td>
          </tr>
          <tr>
            <td style="padding:11px 0;color:#444;font-size:12px">Referencia</td>
            <td style="padding:11px 0;color:#333;font-size:11px;text-align:right;font-family:'Courier New',monospace">${esc(sessionId)}</td>
          </tr>
          ${nextBillingDate ? `<tr>
            <td style="padding:11px 0;color:#555;font-size:13px">Próximo cobro</td>
            <td style="padding:11px 0;color:#d97762;font-size:13px;text-align:right;font-weight:600">${esc(nextBillingDate)}</td>
          </tr>` : ''}
        </table>
      </td></tr>

      <!-- Qué incluye -->
      <tr><td style="padding-top:28px;padding-bottom:32px">
        <p style="margin:0 0 16px;font-size:11px;color:#d97762;letter-spacing:2.5px;text-transform:uppercase;font-weight:600">Tu plan incluye</p>
        <table width="100%" cellpadding="0" cellspacing="0" border="0">
          <tr><td style="padding:7px 0;color:#888;font-size:13px;line-height:1.4">
            <span style="color:#d97762;margin-right:8px">✓</span>Infraestructura profesional (Vercel) — velocidad y uptime garantizados
          </td></tr>
          <tr><td style="padding:7px 0;color:#888;font-size:13px;line-height:1.4">
            <span style="color:#d97762;margin-right:8px">✓</span>Dominio y certificado SSL activos
          </td></tr>
          <tr><td style="padding:7px 0;color:#888;font-size:13px;line-height:1.4">
            <span style="color:#d97762;margin-right:8px">✓</span>Mantenimiento técnico y actualizaciones continuas
          </td></tr>
          <tr><td style="padding:7px 0;color:#888;font-size:13px;line-height:1.4">
            <span style="color:#d97762;margin-right:8px">✓</span>Soporte directo por WhatsApp
          </td></tr>
        </table>
      </td></tr>

      <!-- CTA WhatsApp -->
      <tr><td style="padding-bottom:8px">
        <a href="https://wa.me/34624903256" style="display:block;background:#d97762;color:#050505;text-decoration:none;text-align:center;padding:15px 24px;border-radius:12px;font-weight:700;font-size:14px;letter-spacing:0.3px">
          ¿Alguna duda? Escríbeme por WhatsApp →
        </a>
      </td></tr>

    </table>
  </td></tr>

  <!-- FOOTER -->
  <tr><td align="center" style="padding:32px 0 0">
    <p style="margin:0 0 6px;font-size:12px;color:#333">© 2026 Dazenty &nbsp;·&nbsp; <a href="https://dazenty.com" style="color:#555;text-decoration:none">dazenty.com</a> &nbsp;·&nbsp; <a href="mailto:designerazenty@gmail.com" style="color:#555;text-decoration:none">designerazenty@gmail.com</a></p>
    <p style="margin:0;font-size:11px;color:#2a2a2a">Stripe envía automáticamente el recibo oficial a este mismo correo.</p>
  </td></tr>

</table>
</td></tr>
</table>
</body></html>`;

  // ── Email de notificación al ADMIN ───────────────────────────────────────
  const adminHtml = `<!DOCTYPE html>
<html lang="es">
<head><meta charset="utf-8"><title>Nuevo pago — Dazenty</title></head>
<body style="margin:0;padding:0;background:#050505;font-family:'Segoe UI',Arial,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#050505;padding:40px 16px">
<tr><td align="center">
<table width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:520px">

  <tr><td align="center" style="padding-bottom:28px">
    <span style="display:inline-block;font-family:'Segoe UI',Arial,sans-serif;font-size:22px;font-weight:700;letter-spacing:5px;color:#ffffff;text-transform:uppercase">DAZENTY</span>
  </td></tr>

  <tr><td style="background:#111111;border:1px solid #1e1e1e;border-radius:16px;overflow:hidden">
    <table width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
      <td width="25%" style="height:3px;background:#111"></td>
      <td width="50%" style="height:3px;background:#d97762"></td>
      <td width="25%" style="height:3px;background:#111"></td>
    </tr></table>
    <table width="100%" cellpadding="0" cellspacing="0" border="0" style="padding:32px">
      <tr><td style="padding-bottom:4px">
        <p style="margin:0;font-size:11px;color:#d97762;letter-spacing:2px;text-transform:uppercase;font-weight:600">💳 Pago recibido</p>
      </td></tr>
      <tr><td style="padding-bottom:28px">
        <h1 style="margin:0;font-size:24px;color:#eaeaea;font-weight:700">${esc(type)}</h1>
      </td></tr>
      <tr><td>
        <table width="100%" cellpadding="0" cellspacing="0" border="0">
          <tr>
            <td style="padding:11px 0;border-bottom:1px solid #1a1a1a;color:#555;font-size:13px;width:45%">Importe</td>
            <td style="padding:11px 0;border-bottom:1px solid #1a1a1a;color:#d97762;font-size:20px;font-weight:700;text-align:right">${esc(amount)}</td>
          </tr>
          <tr>
            <td style="padding:11px 0;border-bottom:1px solid #1a1a1a;color:#555;font-size:13px">Tipo</td>
            <td style="padding:11px 0;border-bottom:1px solid #1a1a1a;color:#ccc;font-size:13px;text-align:right">${esc(modeLabel)}</td>
          </tr>
          <tr>
            <td style="padding:11px 0;border-bottom:1px solid #1a1a1a;color:#555;font-size:13px">Cliente</td>
            <td style="padding:11px 0;border-bottom:1px solid #1a1a1a;color:#ccc;font-size:13px;text-align:right">${esc(customerName)}</td>
          </tr>
          <tr>
            <td style="padding:11px 0;border-bottom:1px solid #1a1a1a;color:#555;font-size:13px">Email</td>
            <td style="padding:11px 0;border-bottom:1px solid #1a1a1a;font-size:13px;text-align:right"><a href="mailto:${esc(customerEmail)}" style="color:#d97762;text-decoration:none">${esc(customerEmail)}</a></td>
          </tr>
          <tr>
            <td style="padding:11px 0;color:#444;font-size:12px">ID Stripe</td>
            <td style="padding:11px 0;color:#333;font-size:11px;text-align:right;font-family:'Courier New',monospace">${esc(sessionId)}</td>
          </tr>
        </table>
      </td></tr>
      <tr><td style="padding-top:24px">
        <a href="https://dashboard.stripe.com/payments" style="display:inline-block;border:1px solid #2a2a2a;color:#888;text-decoration:none;padding:10px 20px;border-radius:8px;font-size:13px">
          Ver en Stripe Dashboard →
        </a>
      </td></tr>
    </table>
  </td></tr>

  <tr><td align="center" style="padding:24px 0 0">
    <p style="margin:0;font-size:11px;color:#2a2a2a">Dazenty · Notificación automática</p>
  </td></tr>

</table>
</td></tr>
</table>
</body></html>`;

  if (customerEmail && customerEmail !== '—') {
    await sendMail('client-' + sessionId, {
      from: 'Dazenty <noreply@dazenty.com>', to: [customerEmail],
      subject: '✓ Pago confirmado — ' + amount + ' · Dazenty', html: clientHtml
    });
  }
  await sendMail('admin-' + sessionId, {
    from: 'Dazenty Pagos <noreply@dazenty.com>', to: [ADMIN_EMAIL],
    subject: type + ' — ' + amount + ' · ' + customerEmail, html: adminHtml
  });
}

async function sendMail(key, body) {
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST', signal: AbortSignal.timeout(8000),
    headers: { Authorization: 'Bearer ' + RESEND_KEY, 'Content-Type': 'application/json',
      'Idempotency-Key': 'stripe-' + key },
    body: JSON.stringify(body)
  });
  if (!response.ok) throw new Error('Notificación pendiente');
}

// ─── Alerta al admin cuando Stripe no puede cobrar una factura ───────────────
async function sendPaymentFailedEmail({ customerEmail, customerName, amount, attemptCount, nextAttempt, invoiceId }) {
  if (!RESEND_KEY) throw new Error('Notificaciones pendientes');

  const html = `<!DOCTYPE html>
<html lang="es">
<head><meta charset="utf-8"><title>Pago fallido — Dazenty</title></head>
<body style="margin:0;padding:0;background:#050505;font-family:'Segoe UI',Arial,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#050505;padding:40px 16px">
<tr><td align="center">
<table width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:520px">

  <tr><td align="center" style="padding-bottom:28px">
    <span style="display:inline-block;font-size:22px;font-weight:700;letter-spacing:5px;color:#ffffff;text-transform:uppercase">DAZENTY</span>
  </td></tr>

  <tr><td style="background:#111111;border:1px solid #3a1515;border-radius:16px;overflow:hidden">
    <table width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
      <td width="25%" style="height:3px;background:#111"></td>
      <td width="50%" style="height:3px;background:#ef4444"></td>
      <td width="25%" style="height:3px;background:#111"></td>
    </tr></table>
    <table width="100%" cellpadding="0" cellspacing="0" border="0" style="padding:32px">
      <tr><td style="padding-bottom:4px">
        <p style="margin:0;font-size:11px;color:#ef4444;letter-spacing:2px;text-transform:uppercase;font-weight:600">⚠️ Pago fallido</p>
      </td></tr>
      <tr><td style="padding-bottom:28px">
        <h1 style="margin:0;font-size:24px;color:#eaeaea;font-weight:700">Un cobro no se ha podido completar</h1>
      </td></tr>
      <tr><td>
        <table width="100%" cellpadding="0" cellspacing="0" border="0">
          <tr>
            <td style="padding:11px 0;border-bottom:1px solid #1a1a1a;color:#555;font-size:13px;width:45%">Importe</td>
            <td style="padding:11px 0;border-bottom:1px solid #1a1a1a;color:#ef4444;font-size:20px;font-weight:700;text-align:right">${esc(amount)}</td>
          </tr>
          <tr>
            <td style="padding:11px 0;border-bottom:1px solid #1a1a1a;color:#555;font-size:13px">Cliente</td>
            <td style="padding:11px 0;border-bottom:1px solid #1a1a1a;color:#ccc;font-size:13px;text-align:right">${esc(customerName)}</td>
          </tr>
          <tr>
            <td style="padding:11px 0;border-bottom:1px solid #1a1a1a;color:#555;font-size:13px">Email</td>
            <td style="padding:11px 0;border-bottom:1px solid #1a1a1a;font-size:13px;text-align:right"><a href="mailto:${esc(customerEmail)}" style="color:#ef4444;text-decoration:none">${esc(customerEmail)}</a></td>
          </tr>
          <tr>
            <td style="padding:11px 0;border-bottom:1px solid #1a1a1a;color:#555;font-size:13px">Intento nº</td>
            <td style="padding:11px 0;border-bottom:1px solid #1a1a1a;color:#ccc;font-size:13px;text-align:right">${esc(attemptCount)}</td>
          </tr>
          ${nextAttempt ? `<tr>
            <td style="padding:11px 0;border-bottom:1px solid #1a1a1a;color:#555;font-size:13px">Próximo reintento</td>
            <td style="padding:11px 0;border-bottom:1px solid #1a1a1a;color:#ccc;font-size:13px;text-align:right">${esc(nextAttempt)}</td>
          </tr>` : ''}
          <tr>
            <td style="padding:11px 0;color:#444;font-size:12px">ID Factura</td>
            <td style="padding:11px 0;color:#333;font-size:11px;text-align:right;font-family:'Courier New',monospace">${esc(invoiceId)}</td>
          </tr>
        </table>
      </td></tr>
      <tr><td style="padding-top:24px">
        <a href="https://dashboard.stripe.com/invoices" style="display:inline-block;border:1px solid #2a2a2a;color:#888;text-decoration:none;padding:10px 20px;border-radius:8px;font-size:13px">
          Ver en Stripe Dashboard →
        </a>
      </td></tr>
    </table>
  </td></tr>

  <tr><td align="center" style="padding:24px 0 0">
    <p style="margin:0;font-size:11px;color:#2a2a2a">Dazenty · Notificación automática</p>
  </td></tr>

</table>
</td></tr>
</table>
</body></html>`;

  await sendMail('failed-' + invoiceId + '-' + attemptCount, {
    from: 'Dazenty Pagos <noreply@dazenty.com>', to: [ADMIN_EMAIL],
    subject: 'Pago fallido — ' + amount + ' · ' + customerName, html
  });
}
