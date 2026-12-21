import Stripe from 'stripe';
import { adminAuthError } from '../lib/db.js';

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', 'https://dazenty.com');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-admin-password');

  if (req.method === 'OPTIONS') return res.status(204).end();

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Método no permitido' });
  }

  const authError = await adminAuthError(req);
  if (authError) return res.status(authError.status).json({ error: authError.error });

  if (!process.env.STRIPE_SECRET_KEY) {
    return res.status(500).json({ error: 'STRIPE_SECRET_KEY no configurado en Vercel' });
  }

  const { amount, clientName, slug, type = 'monthly' } = req.body || {};

  if (!amount || !clientName) {
    return res.status(400).json({ error: 'amount y clientName son requeridos' });
  }

  if (!['monthly', 'annual', 'onetime'].includes(type) || !/^\d{1,6}(\.\d{1,2})?$/.test(String(amount))
      || typeof slug !== 'string' || !/^[a-z0-9-]+$/.test(slug)) {
    return res.status(400).json({ error: 'Revisa el importe, la modalidad y el cliente.' });
  }
  const amountCents = Math.round(Number(amount) * 100);
  if (isNaN(amountCents) || amountCents <= 0) {
    return res.status(400).json({ error: 'Importe inválido' });
  }

  const stripe = Stripe(process.env.STRIPE_SECRET_KEY);

  try {
    // 1. Crear producto
    const product = await stripe.products.create({
      name: `Hosting Dazenty — ${clientName}`,
      metadata: { client_slug: slug || '', created_by: 'dazenty-admin' },
    });

    // 2. Crear precio
    const priceParams = {
      product: product.id,
      unit_amount: amountCents,
      currency: 'eur',
    };

    if (type === 'monthly') {
      priceParams.recurring = { interval: 'month' };
    } else if (type === 'annual') {
      priceParams.recurring = { interval: 'year' };
    }
    // type === 'onetime' → sin recurring (pago único)

    const price = await stripe.prices.create(priceParams);

    // 3. Crear Payment Link
    const portalSuccessUrl = slug
      ? 'https://dazenty.com/portal?id=' + encodeURIComponent(slug) + '&payment_done=1'
      : 'https://dazenty.com/portal?payment_done=1';

    const paymentLink = await stripe.paymentLinks.create({
      line_items: [{ price: price.id, quantity: 1 }],
      metadata: { client_slug: slug || '' },
      after_completion: {
        type: 'redirect',
        redirect: { url: portalSuccessUrl },
      },
    });

    return res.json({ url: paymentLink.url, id: paymentLink.id });
  } catch (err) {
    console.error('Stripe no pudo generar el enlace');
    return res.status(500).json({ error: 'No se pudo generar el enlace.' });
  }
};
