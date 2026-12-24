// lib/db.js — Helpers compartidos para todos los endpoints de Dazenty OS
// ==========================================================
// NO es un endpoint (vive fuera de /api), solo se importa desde los
// handlers de /api/*.js. Centraliza: auth admin, CORS, headers Supabase,
// y el registro automático de actividad (feed de "Actividad").
// ==========================================================

import { createHash, createHmac, timingSafeEqual } from 'crypto';
import { isSessionToken, verifySessionToken } from './passkey.js';

export const SB_URL = process.env.SUPABASE_URL;
export const SB_KEY = process.env.SUPABASE_SERVICE_KEY;
export const sessionSecret = process.env.ADMIN_SESSION_SECRET?.length >= 32 ? process.env.ADMIN_SESSION_SECRET : '';

// El panel y el portal se sirven desde el mismo origen: no hace falta abrir CORS a terceros
export const CORS = {
  'Access-Control-Allow-Origin': 'https://dazenty.com',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, x-admin-password, x-webhook-secret',
};

export function applyCors(res) {
  Object.entries(CORS).forEach(([k, v]) => res.setHeader(k, v));
}

export const sbHeaders = {
  'apikey': SB_KEY,
  'Authorization': `Bearer ${SB_KEY}`,
  'Content-Type': 'application/json',
  'Prefer': 'return=representation',
};

export const sbReadHeaders = {
  'apikey': SB_KEY,
  'Authorization': `Bearer ${SB_KEY}`,
};

export function sessionHeader(req) {
  const credential = req.headers['x-admin-password'];
  if (credential !== 'session') return String(credential || '');
  return req.headers.cookie?.match(/(?:^|; *)dz_admin=([^;]+)/)?.[1] || '';
}

export function sessionKey(token) {
  return 'revoked:' + createHash('sha256').update(token).digest('hex');
}

// Comparación en tiempo constante de dos secretos (tokens, contraseñas)
export function safeEqual(given, expected) {
  const a = Buffer.from(String(given || ''));
  const b = Buffer.from(String(expected || ''));
  if (!a.length || !b.length || a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

// IP del cliente tal como la entrega el proxy de Vercel
export function clientIp(req) {
  const forwarded = String(req.headers['x-forwarded-for'] || '');
  return forwarded.split(',')[0].trim() || req.socket?.remoteAddress || 'unknown';
}

async function rateLimitRpc(fn, key, max, windowSeconds) {
  const r = await fetch(`${SB_URL}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ p_key: String(key).slice(0, 300), p_max: max, p_window_seconds: windowSeconds }),
  });
  if (!r.ok) throw new Error(`${fn} ${r.status}`);
  const result = await r.json();
  if (typeof result !== 'boolean') throw new Error('Respuesta de límite no válida');
  return result;
}

// Contabiliza una petición. Devuelve false cuando se supera el máximo en la ventana.
// Ante una caída del contador se suspenden las operaciones sujetas a cuota.
export async function withinRateLimit(key, max, windowSeconds) {
  try {
    return (await rateLimitRpc('check_rate_limit', key, max, windowSeconds)) === true;
  } catch (err) {
    console.error('[rate-limit] servicio no disponible');
    return false;
  }
}

// Máximo de contraseñas de admin fallidas por IP antes de bloquear (ventana de 15 min)
const ADMIN_MAX_FAILS = 10;
const ADMIN_FAIL_WINDOW = 900;

// Los fallos de contraseña y de Face ID cuentan juntos, por IP
export async function adminLoginBlocked(req) {
  try {
    return (await rateLimitRpc('rate_limit_exceeded', `admin-fail:${clientIp(req)}`, ADMIN_MAX_FAILS, ADMIN_FAIL_WINDOW)) === true;
  } catch (err) {
    console.error('[rate-limit] consulta no disponible');
    return true;
  }
}

export function countAdminLoginFail(req) {
  return withinRateLimit(`admin-fail:${clientIp(req)}`, ADMIN_MAX_FAILS, ADMIN_FAIL_WINDOW);
}

export async function adminAuthError(req) {
  if (!sessionSecret) return { status: 503, error: 'Acceso temporalmente indisponible' };
  const token = sessionHeader(req);
  if (!isSessionToken(token) || !verifySessionToken(token, sessionSecret)) {
    return { status: 401, error: 'Vuelve a iniciar sesión' };
  }
  try {
    const [revoked] = await sbSelect('app_settings', 'select=key&key=eq.' + sessionKey(token));
    return revoked ? { status: 401, error: 'Sesión cerrada' } : null;
  } catch {
    return { status: 503, error: 'No se ha podido validar la sesión' };
  }
}

// Middleware común: CORS + OPTIONS + auth admin. Devuelve true si la petición
// ya quedó resuelta (error/OPTIONS) y el handler debe retornar inmediatamente.
export async function guard(req, res) {
  applyCors(res);
  if (req.method === 'OPTIONS') {
    res.status(200).end();
    return true;
  }
  if (!SB_URL || !SB_KEY) {
    res.status(503).json({ error: 'SUPABASE_URL o SUPABASE_SERVICE_KEY no configuradas' });
    return true;
  }
  const authError = await adminAuthError(req);
  if (authError) {
    res.status(authError.status).json({ error: authError.error });
    return true;
  }
  return false;
}

// Clave de la app Isla (notch del Mac): solo sirve para /api/tasks, con permisos recortados
// allí. Así la contraseña de administrador nunca se guarda fuera del navegador.
export const guardIsla = (req, res) => guardScoped(req, res, 'ISLA_TASKS_TOKEN', 'x-isla-token', 'isla-fail');

// Clave de la app Banco: solo sirve para añadir gastos en /api/expenses.
export const guardBanco = (req, res) => guardScoped(req, res, 'BANCO_EXPENSES_TOKEN', 'x-banco-token', 'banco-fail');

// Devuelve true si la petición ya quedó resuelta (error) y el handler debe retornar.
async function guardScoped(req, res, name, header, bucket) {
  applyCors(res);
  const expected = String(process.env[name] || '');
  const fail = (status, error) => { res.status(status).json({ error }); return true; };
  if (!SB_URL || !SB_KEY) return fail(503, 'SUPABASE_URL o SUPABASE_SERVICE_KEY no configuradas');
  if (expected.length < 32) return fail(503, `${name} no configurado (mínimo 32 caracteres)`);
  const key = `${bucket}:${clientIp(req)}`;
  try {
    if ((await rateLimitRpc('rate_limit_exceeded', key, ADMIN_MAX_FAILS, ADMIN_FAIL_WINDOW)) === true) {
      return fail(429, 'Demasiados intentos. Espera unos minutos.');
    }
  } catch (err) {
    return fail(503, 'Inténtalo más tarde');
  }
  if (!safeEqual(req.headers[header], expected)) {
    await withinRateLimit(key, ADMIN_MAX_FAILS, ADMIN_FAIL_WINDOW);
    return fail(401, 'No autorizado');
  }
  return false;
}

// Carga un cliente activo del portal comprobando su token secreto.
// Devuelve { client } o { status, error }. No distingue "no existe" de "token incorrecto".
// El navegador recibe una prueba temporal ligada al cliente y al enlace actual.
function portalSignature(slug, token, expiry, purpose = 'portal') {
  return createHmac('sha256', sessionSecret).update([purpose, slug, token, expiry].join('|')).digest('base64url');
}

export function portalInvite(slug, token) {
  if (!sessionSecret || !token || !slug) return '';
  const expiry = Date.now() + 7 * 86400000;
  return expiry + '.' + portalSignature(slug, token, expiry, 'invite');
}

function validInvite(access, client) {
  // Se siguen admitiendo los enlaces personales enviados antes de esta versión.
  if (safeEqual(access, client.portal_token)) return true;
  const [expires, signature] = access.split('.');
  return Number(expires) > Date.now() && safeEqual(signature,
    portalSignature(client.slug, client.portal_token, expires, 'invite'));
}

export function portalCookie(slug, token) {
  const expiry = Date.now() + 1800000;
  const proof = expiry + '.' + portalSignature(slug, token, expiry);
  return 'dz_portal=' + proof + '; HttpOnly; Secure; SameSite=Lax; Path=/api; Max-Age=1800';
}

export async function loadPortalClient(slug, req, select = '*') {
  const access = req.headers['x-portal-access'];
  if (!sessionSecret) return { status: 503, error: 'Portal temporalmente no disponible' };
  const cookie = req.headers.cookie?.match(/(?:^|; *)dz_portal=([^;]+)/)?.[1];
  if (!slug || !/^[a-z0-9-]+$/.test(String(slug)) || !(access || cookie)) {
    return { status: 404, error: 'Portal no encontrado' };
  }
  const fields = select === '*'
    ? '*'
    : [...new Set([...select.split(','), 'slug', 'portal_token', 'status'])].join(',');
  const r = await fetch(
    `${SB_URL}/rest/v1/clients?slug=eq.${encodeURIComponent(slug)}&select=${fields}&limit=1`,
    { headers: sbReadHeaders }
  );
  if (!r.ok) return { status: 500, error: 'Error al consultar la base de datos' };
  const client = (await r.json())?.[0];
  const [expiry, proof] = (cookie || '').split('.');
  const authorized = client?.portal_token && (access
    ? validInvite(access, client)
    : Number(expiry) > Date.now() && safeEqual(proof, portalSignature(slug, client.portal_token, expiry)));
  if (!authorized) {
    return { status: 404, error: 'Portal no encontrado' };
  }
  if (client.status !== 'active') {
    return { status: 403, error: 'Este portal no está disponible en este momento' };
  }
  return { client };
}

// URL firmada de corta duración para un archivo del bucket privado de documentos
export async function signedDocUrl(path, expiresIn = 300) {
  const base = String(SB_URL || '').replace(/\/$/, '');
  const r = await fetch(`${base}/storage/v1/object/sign/client-docs/${path.split('/').map(encodeURIComponent).join('/')}`, {
    method: 'POST',
    headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ expiresIn }),
  });
  if (!r.ok) return null;
  const data = await r.json();
  const signed = data.signedURL || data.signedUrl;
  return signed ? `${base}/storage/v1${signed}` : null;
}

// Enlace de un solo uso para que el navegador suba un archivo directamente a Storage
// (así no pasa por la función, que en Vercel admite como mucho 4,5 MB)
export async function signedUploadUrl(path) {
  const base = String(SB_URL || '').replace(/\/$/, '');
  const r = await fetch(`${base}/storage/v1/object/upload/sign/client-docs/${path.split('/').map(encodeURIComponent).join('/')}`, {
    method: 'POST',
    headers: sbHeaders,
    body: '{}',
  });
  if (!r.ok) return null;
  const { url } = await r.json();
  return url ? `${base}/storage/v1${url}` : null;
}

// Primeros bytes y tamaño de un archivo guardado (null si no existe)
export async function docFileInfo(path) {
  const url = await signedDocUrl(path, 60);
  if (!url) return null;
  const r = await fetch(url, { headers: { Range: 'bytes=0-4' } });
  if (!r.ok) return null;
  const bytes = Buffer.from(await r.arrayBuffer());
  const total = Number(String(r.headers.get('content-range') || '').split('/')[1]) || bytes.length;
  return { head: bytes.subarray(0, 5).toString('latin1'), size: total };
}

// Borra un archivo del bucket privado de documentos. Devuelve false si Storage lo rechaza.
export async function deleteDocFile(path) {
  const r = await fetch(`${SB_URL}/storage/v1/object/client-docs`, {
    method: 'DELETE',
    headers: sbHeaders,
    body: JSON.stringify({ prefixes: [path] }),
  });
  return r.ok;
}

// Extrae la ruta dentro del bucket a partir de una URL pública/firmada o de una ruta relativa
export function docPath(value) {
  if (!value) return null;
  for (const marker of ['/object/public/client-docs/', '/object/sign/client-docs/']) {
    if (value.includes(marker)) return decodeURIComponent(value.split(marker)[1].split('?')[0].split('#')[0]);
  }
  if (!value.startsWith('http')) return value.replace(/^\/+/, '');
  return null;
}

// Igual que isAdmin() pero para el secreto dedicado de webhooks (p.ej. n8n),
// evitando reutilizar el ADMIN_PASSWORD fuera del navegador.
const N8N_SECRET = process.env.N8N_WEBHOOK_SECRET;
export function isN8nWebhook(req) {
  const pass = String(req.headers['x-webhook-secret'] || '');
  const expected = String(N8N_SECRET || '');
  if (!expected) return 'no_env';
  if (!pass) return false;
  const maxLen = Math.max(pass.length, expected.length);
  const a = Buffer.alloc(maxLen);
  const b = Buffer.alloc(maxLen);
  a.write(pass);
  b.write(expected);
  return timingSafeEqual(a, b) && pass.length === expected.length;
}

// Middleware para endpoints de webhooks externos (n8n): CORS + OPTIONS + secreto dedicado.
// No comprueba ADMIN_PASSWORD ni requiere Supabase configurado hasta usarlo el handler.
export function guardWebhook(req, res) {
  applyCors(res);
  if (req.method === 'OPTIONS') {
    res.status(200).end();
    return true;
  }
  if (!SB_URL || !SB_KEY) {
    res.status(503).json({ error: 'SUPABASE_URL o SUPABASE_SERVICE_KEY no configuradas' });
    return true;
  }
  const check = isN8nWebhook(req);
  if (check === 'no_env') {
    res.status(503).json({ error: 'N8N_WEBHOOK_SECRET no configurado en Vercel' });
    return true;
  }
  if (!check) {
    res.status(401).json({ error: 'No autorizado' });
    return true;
  }
  return false;
}

// Registra una entrada en el feed de actividad. No bloqueante: si falla,
// solo se loguea en consola (nunca debe romper la operación principal).
export async function logActivity(entity_type, entity_id, action, description, metadata = null) {
  try {
    await fetch(`${SB_URL}/rest/v1/activities`, {
      method: 'POST',
      headers: { ...sbHeaders, Prefer: 'return=minimal' },
      body: JSON.stringify({ entity_type, entity_id, action, description, metadata }),
    });
  } catch (err) {
    console.error('[logActivity]', err);
  }
}

// Helper genérico para listar filas de una tabla con query params PostgREST
export async function sbSelect(table, params = '') {
  const r = await fetch(`${SB_URL}/rest/v1/${table}?${params}`, { headers: sbReadHeaders });
  if (!r.ok) {
    throw new Error('No se pudo completar la operación. Inténtalo más tarde.');
  }
  return r.json();
}

export async function sbInsert(table, body) {
  const r = await fetch(`${SB_URL}/rest/v1/${table}`, {
    method: 'POST',
    headers: sbHeaders,
    body: JSON.stringify(body),
  });
  if (!r.ok) {
    const err = await r.json().catch(() => ({}));
    const e = new Error('No se pudo guardar el cambio. Revisa los datos.');
    e.status = r.status;
    e.body = err;
    throw e;
  }
  const data = await r.json();
  return Array.isArray(data) ? data[0] : data;
}

export async function sbUpdate(table, id, body) {
  const r = await fetch(`${SB_URL}/rest/v1/${table}?id=eq.${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: sbHeaders,
    body: JSON.stringify(body),
  });
  if (!r.ok) {
    const err = await r.json().catch(() => ({}));
    const e = new Error('No se pudo guardar el cambio. Revisa los datos.');
    e.status = r.status;
    e.body = err;
    throw e;
  }
  const data = await r.json();
  return Array.isArray(data) ? data[0] : data;
}

// Como sbUpdate, pero las columnas de `optional` pertenecen a una migración reciente: si la base de
// datos aún no las tiene, se reintenta sin ellas en vez de perder el resto del cambio.
export async function sbUpdateOptional(table, id, body, optional = {}) {
  if (!Object.keys(optional).length) return sbUpdate(table, id, body);
  try {
    return await sbUpdate(table, id, { ...body, ...optional });
  } catch (err) {
    const missing = ['PGRST204', '42703'].includes(err.body?.code) || /column/i.test(err.message || '');
    if (!missing) throw err;
    return sbUpdate(table, id, body);
  }
}

export async function sbDelete(table, id) {
  const r = await fetch(`${SB_URL}/rest/v1/${table}?id=eq.${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: sbReadHeaders,
  });
  if (!r.ok) {
    throw new Error('No se pudo completar la operación. Inténtalo más tarde.');
  }
}

export function esc(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
