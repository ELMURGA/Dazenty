import { scrypt } from 'node:crypto';
import { promisify } from 'node:util';
import { adminLoginBlocked, countAdminLoginFail, withinRateLimit, clientIp, sessionSecret,
  sessionKey, sessionHeader, sbInsert, safeEqual, logActivity } from '../lib/db.js';
import { createSessionToken, verifySessionToken, relyingParty } from '../lib/passkey.js';

const derive = promisify(scrypt);

export function issueSession(res, device) {
  const { token, expiresAt } = createSessionToken(sessionSecret);
  res.setHeader('Set-Cookie', 'dz_admin=' + token + '; HttpOnly; Secure; SameSite=Strict; Path=/api; Max-Age=43200');
  return res.json({ token: 'session', expiresAt, device });
}

// Con ADMIN_PASSWORD_HASH (sal:resultado scrypt) se compara el hash; si no, la contraseña de siempre.
async function verifyPassword(password) {
  if (typeof password !== 'string' || !password || password.length > 512) return false;
  const [salt, digest] = (process.env.ADMIN_PASSWORD_HASH || '').split(':');
  if (salt && digest) {
    const key = await derive(password, salt, 64, { N: 131072, r: 8, p: 1, maxmem: 192 * 1024 ** 2 });
    return safeEqual(key.toString('base64url'), digest);
  }
  const expected = process.env.ADMIN_PASSWORD || '';
  return !!expected && safeEqual(password, expected);
}

export default async function session(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).end();
  if (!relyingParty(req.headers.origin)) return res.status(403).end();
  if (req.headers['x-portal-request'] === '1') {
    res.setHeader('Set-Cookie', 'dz_portal=; HttpOnly; Secure; SameSite=Lax; Path=/api; Max-Age=0');
    return res.json({ ok: true });
  }
  const unavailable = () => res.status(503).json({ error: 'Acceso temporalmente indisponible.' });
  if (!sessionSecret || sessionSecret.length < 32) return unavailable();
  try {
    const { action, password } = req.body || {};
    if (action === 'logout') {
      const token = sessionHeader(req);
      if (verifySessionToken(token, sessionSecret)) {
        await sbInsert('app_settings', { key: sessionKey(token), value: true }).catch(err => {
          if (err.status !== 409) throw err;
        });
      }
      res.setHeader('Set-Cookie', 'dz_admin=; HttpOnly; Secure; SameSite=Strict; Path=/api; Max-Age=0');
      return res.json({ ok: true });
    }
    const limited = () => res.status(429).json({ error: 'Espera unos minutos antes de volver a intentarlo.' });
    if (await adminLoginBlocked(req) || !await withinRateLimit('login:' + clientIp(req), 20, 900)) return limited();
    const deny = async () => {
      await countAdminLoginFail(req);
      return res.status(401).json({ error: 'Contraseña incorrecta.' });
    };
    if (action !== 'password') return await deny();
    if (!await verifyPassword(password)) return await deny();
    await logActivity('settings', null, 'login', 'Acceso al panel con contraseña');
    return issueSession(res);
  } catch {
    return unavailable();
  }
}
