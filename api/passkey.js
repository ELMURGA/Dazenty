// api/passkey.js — Entrar al panel con Face ID (passkeys / WebAuthn)
// ==========================================================
// Con contraseña (x-admin-password):
//   POST   /api/passkey?action=register-options → reto para activar Face ID en este dispositivo
//   POST   /api/passkey?action=register         → guarda la passkey ({ state, response })
//   GET    /api/passkey                         → dispositivos con Face ID activado
//   DELETE /api/passkey?id=<id>                 → quita uno
// Sin contraseña (es la propia entrada):
//   POST   /api/passkey?action=login-options    → reto para entrar
//   POST   /api/passkey?action=login            → valida Face ID y devuelve una sesión de 12 h
// Las passkeys se guardan en app_settings (clave admin_passkeys): solo la clave pública,
// la cara nunca sale del iPhone. Los fallos cuentan con los de contraseña para el bloqueo por IP.
// ==========================================================

import {
  generateAuthenticationOptions, generateRegistrationOptions,
  verifyAuthenticationResponse, verifyRegistrationResponse,
} from '@simplewebauthn/server';
import {
  SB_URL, SB_KEY, applyCors, guard, adminLoginBlocked, countAdminLoginFail, withinRateLimit, logActivity,
} from '../lib/db.js';
import { getSetting, putSetting } from '../lib/push.js';
import { createChallenge, readChallenge, relyingParty, createSessionToken, deviceName } from '../lib/passkey.js';

const KEY = 'admin_passkeys';
const MAX_DEVICES = 10;
const secret = () => String(process.env.ADMIN_PASSWORD || '');

const loadPasskeys = async () => {
  const list = await getSetting(KEY, []);
  return Array.isArray(list) ? list : [];
};

const publicInfo = p => ({ id: p.id, name: p.name, createdAt: p.createdAt, lastUsedAt: p.lastUsedAt || null });

// El reto solo vale una vez: una respuesta interceptada no se puede reutilizar
const firstUse = challenge => withinRateLimit(`passkey-challenge:${challenge}`, 1, 600);

async function login(req, res, action) {
  applyCors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Método no permitido' });
  if (!SB_URL || !SB_KEY || !secret()) return res.status(503).json({ error: 'Servidor sin configurar' });
  const rp = relyingParty(req.headers.origin);
  if (!rp) return res.status(403).json({ error: 'Origen no permitido' });
  if (await adminLoginBlocked(req)) return res.status(429).json({ error: 'Demasiados intentos. Espera unos minutos.' });

  if (action === 'login-options') {
    const { challenge, state } = createChallenge('login', secret());
    const options = await generateAuthenticationOptions({ rpID: rp.rpID, challenge: Buffer.from(challenge, 'base64url'), userVerification: 'required', timeout: 60_000 });
    return res.json({ options, state });
  }

  const fail = async (msg = 'Face ID no válido', code) => {
    await countAdminLoginFail(req);
    return res.status(401).json({ error: msg, ...(code ? { code } : {}) });
  };
  const challenge = readChallenge(req.body?.state, 'login', secret());
  const response = req.body?.response;
  if (!challenge || !response?.id) return fail('El intento ha caducado. Vuelve a probar.');

  const passkeys = await loadPasskeys();
  const passkey = passkeys.find(p => p.id === response.id);
  if (!passkey) return fail('Face ID ya no está activado en este dispositivo. Entra con la contraseña.', 'unknown_passkey');
  if (!(await firstUse(challenge))) return fail('El intento ha caducado. Vuelve a probar.');

  let result;
  try {
    result = await verifyAuthenticationResponse({
      response,
      expectedChallenge: challenge,
      expectedOrigin: rp.origin,
      expectedRPID: rp.rpID,
      requireUserVerification: true,
      credential: {
        id: passkey.id,
        publicKey: Buffer.from(passkey.publicKey, 'base64url'),
        counter: passkey.counter || 0,
        transports: passkey.transports,
      },
    });
  } catch (err) {
    console.error('[passkey] login', err.message);
    return fail();
  }
  if (!result.verified) return fail();

  const now = new Date().toISOString();
  await putSetting(KEY, passkeys.map(p => (p.id === passkey.id
    ? { ...p, counter: result.authenticationInfo.newCounter, lastUsedAt: now } : p)));
  const { token, expiresAt } = createSessionToken(secret());
  return res.json({ token, expiresAt, device: publicInfo(passkey) });
}

export default async function handler(req, res) {
  const action = String(req.query?.action || '');
  if (action === 'login-options' || action === 'login') {
    try {
      return await login(req, res, action);
    } catch (err) {
      console.error('[passkey]', err);
      return res.status(500).json({ error: 'No se ha podido comprobar Face ID' });
    }
  }

  if (await guard(req, res)) return;
  try {
    if (req.method === 'GET') return res.json((await loadPasskeys()).map(publicInfo));

    if (req.method === 'DELETE') {
      const id = String(req.query?.id || '');
      const passkeys = await loadPasskeys();
      const gone = passkeys.find(p => p.id === id);
      if (!gone) return res.status(404).json({ error: 'No encontrado' });
      await putSetting(KEY, passkeys.filter(p => p.id !== id));
      await logActivity('settings', null, 'updated', `Face ID quitado del panel (${gone.name})`);
      return res.json({ ok: true });
    }

    if (req.method !== 'POST') return res.status(405).json({ error: 'Método no permitido' });
    const rp = relyingParty(req.headers.origin);
    if (!rp) return res.status(403).json({ error: 'Face ID solo se puede activar desde dazenty.com' });
    const passkeys = await loadPasskeys();

    if (action === 'register-options') {
      if (passkeys.length >= MAX_DEVICES) return res.status(400).json({ error: 'Ya hay 10 dispositivos con Face ID. Quita alguno en Ajustes.' });
      const { challenge, state } = createChallenge('register', secret());
      const options = await generateRegistrationOptions({
        rpName: 'Dazenty OS',
        rpID: rp.rpID,
        userName: 'Dazenty',
        userDisplayName: 'Panel Dazenty',
        userID: new TextEncoder().encode('dazenty-admin'),
        challenge: Buffer.from(challenge, 'base64url'),
        attestationType: 'none',
        timeout: 60_000,
        excludeCredentials: passkeys.map(p => ({ id: p.id, transports: p.transports })),
        authenticatorSelection: { authenticatorAttachment: 'platform', residentKey: 'required', userVerification: 'required' },
      });
      return res.json({ options, state });
    }

    if (action === 'register') {
      const challenge = readChallenge(req.body?.state, 'register', secret());
      if (!challenge) return res.status(400).json({ error: 'El intento ha caducado. Vuelve a probar.' });
      let result;
      try {
        result = await verifyRegistrationResponse({
          response: req.body?.response,
          expectedChallenge: challenge,
          expectedOrigin: rp.origin,
          expectedRPID: rp.rpID,
          requireUserVerification: true,
        });
      } catch (err) {
        console.error('[passkey] register', err.message);
        return res.status(400).json({ error: 'No se ha podido activar Face ID' });
      }
      if (!result.verified || !result.registrationInfo) return res.status(400).json({ error: 'No se ha podido activar Face ID' });
      const { credential } = result.registrationInfo;
      const entry = {
        id: credential.id,
        publicKey: Buffer.from(credential.publicKey).toString('base64url'),
        counter: credential.counter || 0,
        transports: credential.transports || ['internal'],
        name: deviceName(req.headers['user-agent']),
        createdAt: new Date().toISOString(),
      };
      await putSetting(KEY, [...passkeys.filter(p => p.id !== entry.id), entry]);
      await logActivity('settings', null, 'updated', `Face ID activado en el panel (${entry.name})`);
      return res.json(publicInfo(entry));
    }

    return res.status(400).json({ error: 'Acción no válida' });
  } catch (err) {
    console.error('[passkey]', err);
    return res.status(500).json({ error: 'Error del servidor' });
  }
}
