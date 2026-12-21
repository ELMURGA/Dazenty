// lib/passkey.js — Piezas de la entrada al panel con Face ID (passkeys / WebAuthn)
// ==========================================================
// - Sesión firmada: tras validar Face ID el servidor entrega "dzs.<caduca>.<firma>", que el panel
//   recibe en una cookie HttpOnly. Va firmada con una clave sacada de
//   ADMIN_SESSION_SECRET: si se cambia la clave de firma, todas las sesiones de Face ID dejan de valer.
// - Reto firmado: el reto de WebAuthn viaja al navegador y vuelve con la respuesta, firmado y con
//   caducidad, así no hace falta guardarlo en la base de datos.
// - Qué web puede usarlo: solo dazenty.com (y localhost para probar).
// ==========================================================

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';

export const SESSION_HOURS = 12;
const CHALLENGE_TTL_MS = 5 * 60_000;
const PREFIX = 'dzs.';

const keyFor = (purpose, secret) => createHash('sha256').update(`dazenty-faceid|${purpose}|${secret}`).digest();
const sign = (purpose, secret, data) => createHmac('sha256', keyFor(purpose, secret)).update(data).digest('base64url');

function sameText(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

export const isSessionToken = value => String(value || '').startsWith(PREFIX);

export function createSessionToken(secret, now = Date.now()) {
  const expiresAt = now + SESSION_HOURS * 3600_000;
  return { token: `${PREFIX}${expiresAt}.${sign('session', secret, String(expiresAt))}`, expiresAt };
}

export function verifySessionToken(token, secret, now = Date.now()) {
  if (!secret || !isSessionToken(token)) return false;
  const [, exp, sig, extra] = String(token || '').split('.');
  if (extra !== undefined || !/^\d{13}$/.test(exp || '') || !sig) return false;
  if (Number(exp) <= now) return false;
  return sameText(sig, sign('session', secret, exp));
}

// Reto nuevo + "state" firmado que el navegador devuelve tal cual
export function createChallenge(purpose, secret, now = Date.now()) {
  const challenge = randomBytes(32).toString('base64url');
  const exp = now + CHALLENGE_TTL_MS;
  const body = `${purpose}.${exp}.${challenge}`;
  return { challenge, state: `${body}.${sign('challenge', secret, body)}` };
}

// Devuelve el reto si el state es auténtico, del tipo esperado y no ha caducado; si no, null
export function readChallenge(state, purpose, secret, now = Date.now()) {
  const parts = String(state || '').split('.');
  if (parts.length !== 4) return null;
  const [p, exp, challenge, sig] = parts;
  if (p !== purpose || !/^\d{13}$/.test(exp) || Number(exp) <= now || !challenge) return null;
  return sameText(sig, sign('challenge', secret, `${p}.${exp}.${challenge}`)) ? challenge : null;
}

// rpID y origen esperados según desde dónde se abre el panel; null si no es una web nuestra
export function relyingParty(origin) {
  const o = String(origin || '');
  if (o === 'https://dazenty.com' || o === 'https://www.dazenty.com') return { origin: o, rpID: 'dazenty.com' };
  if (/^http:\/\/localhost(:\d{1,5})?$/.test(o)) return { origin: o, rpID: 'localhost' };
  return null;
}

// Nombre del dispositivo a partir del navegador, para la lista de Ajustes
export function deviceName(userAgent) {
  const ua = String(userAgent || '');
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua)) return 'iPad';
  if (/Android/.test(ua)) return 'Android';
  if (/Macintosh/.test(ua)) return 'Mac';
  if (/Windows/.test(ua)) return 'Windows';
  return 'Dispositivo';
}
