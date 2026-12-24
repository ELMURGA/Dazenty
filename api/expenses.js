// api/expenses.js — CRUD de gastos + categorías de gasto
// ==========================================================
// GET    /api/expenses                     → lista de gastos (filtros: ?category_id=)
// GET    /api/expenses?type=categories      → lista de categorías
// POST   /api/expenses                      → crear gasto
// POST   /api/expenses?type=categories      → crear categoría {name, color}
// PUT    /api/expenses?id=xxx                → actualizar gasto
// DELETE /api/expenses?id=xxx                → eliminar gasto
// DELETE /api/expenses?id=xxx&type=categories → eliminar categoría
//
// Con la cabecera x-banco-token (app Banco) en vez de la sesión: solo añadir un gasto. No puede
// ver, cambiar ni borrar nada, y repetir el mismo envío no crea otro gasto.
// ==========================================================

import { guard, guardBanco, sbSelect, sbInsert, sbUpdate, sbDelete } from '../lib/db.js';

const METHODS = ['tarjeta', 'transferencia', 'efectivo', 'bizum', 'otro'];
const plain = value => String(value).normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();
const isDay = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
  && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().startsWith(value);

// Peticiones de la app Banco: se atienden aparte para que ningún campo ni operación de más se cuele
async function banco(req, res) {
  if (req.method !== 'POST' || req.query.id || req.query.type) {
    return res.status(403).json({ error: 'Esta clave no permite esa operación' });
  }
  const b = req.body || {};
  const vendor = typeof b.vendor === 'string' ? b.vendor.trim() : '';
  const category = typeof b.category === 'string' ? b.category.trim() : '';
  if (!/^[a-f0-9]{8}-([a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(String(b.id))
    || !vendor || vendor.length > 140 || category.length > 60
    || typeof b.amount !== 'number' || !(b.amount > 0) || b.amount >= 1e9
    || !isDay(b.expense_date) || !METHODS.includes(b.payment_method)) {
    return res.status(400).json({ error: 'Gasto no válido' });
  }
  const recurring = b.recurring === true;
  const match = (await sbSelect('expense_categories', 'select=id,name')).find(c => plain(c.name) === plain(category));
  try {
    await sbInsert('expenses', {
      id: b.id, vendor, description: (recurring ? 'Suscripción · ' : '') + vendor, amount: b.amount,
      expense_date: b.expense_date, payment_method: b.payment_method, recurring, category_id: match?.id || null,
      notes: ['Banco', category].filter(Boolean).join(' · '),
    });
  } catch (err) {
    // Mismo gasto enviado dos veces (por ejemplo, si se cortó la conexión): ya estaba registrado
    if (err.body?.code !== '23505') throw err;
    return res.status(200).json({ id: b.id });
  }
  return res.status(201).json({ id: b.id });
}

export default async function handler(req, res) {
  const scoped = req.headers['x-banco-token'] !== undefined;
  if (scoped ? await guardBanco(req, res) : await guard(req, res)) return;
  const { id, type, category_id } = req.query;
  const isCategory = type === 'categories';
  const table = isCategory ? 'expense_categories' : 'expenses';

  try {
    if (scoped) return await banco(req, res);

    if (req.method === 'GET') {
      let params = isCategory ? 'select=*&order=name.asc' : 'select=*&order=expense_date.desc';
      if (!isCategory && category_id) params += `&category_id=eq.${encodeURIComponent(category_id)}`;
      return res.json(await sbSelect(table, params));
    }

    if (req.method === 'POST') {
      const body = { ...req.body };
      if (isCategory) {
        if (!body.name) return res.status(400).json({ error: 'El nombre de la categoría es obligatorio' });
      } else {
        if (!body.description) return res.status(400).json({ error: 'La descripción del gasto es obligatoria' });
        if (!body.amount || Number(body.amount) <= 0) return res.status(400).json({ error: 'amount debe ser mayor que 0' });
      }
      const created = await sbInsert(table, body);
      return res.status(201).json(created);
    }

    if (req.method === 'PUT') {
      if (!id) return res.status(400).json({ error: 'Parámetro id requerido' });
      const updated = await sbUpdate(table, id, req.body);
      return res.json(updated);
    }

    if (req.method === 'DELETE') {
      if (!id) return res.status(400).json({ error: 'Parámetro id requerido' });
      await sbDelete(table, id);
      return res.status(204).end();
    }

    return res.status(405).json({ error: 'Método no permitido' });
  } catch (err) {
    console.error('[api/expenses]', err);
    return res.status(err.status || 500).json({ error: err.message || 'Error del servidor' });
  }
}
