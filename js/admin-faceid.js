// js/admin-faceid.js — Entrar al panel con Face ID (passkeys / WebAuthn)
// ==========================================================
// - Pantalla de bloqueo al abrir el panel si este dispositivo tiene Face ID activado.
// - Hoja para activarlo, que se ofrece una vez tras entrar con contraseña.
// - Apartado en Ajustes para activarlo o quitarlo de cada dispositivo.
// La contraseña sigue valiendo siempre: si Face ID falla, el botón de contraseña pasa a ser el principal.
// Usa globales de admin.html: adminPass, doLogin, leadApi, showToast.
// ==========================================================
(function () {
  const FLAG = 'dz-faceid';          // { id, name } de la passkey de este dispositivo
  const DISMISSED = 'dz-faceid-no';  // pulsó «Ahora no» en la hoja
  const ua = navigator.userAgent;
  const bioName = /iPhone|iPad/.test(ua) ? 'Face ID' : /Macintosh/.test(ua) ? 'Touch ID' : 'huella o cara';
  const supported = !!(window.PublicKeyCredential && navigator.credentials);
  let platformOk = null;
  let busy = false;

  const $ = id => document.getElementById(id);
  const readJson = (store, key) => { try { return JSON.parse(store.getItem(key) || 'null'); } catch { return null; } };
  const getFlag = () => readJson(localStorage, FLAG);
  const setFlag = v => { try { v ? localStorage.setItem(FLAG, JSON.stringify(v)) : localStorage.removeItem(FLAG); } catch { /* noop */ } };

  async function canActivate() {
    if (platformOk !== null) return platformOk;
    try { platformOk = supported && await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable(); }
    catch { platformOk = false; }
    return platformOk;
  }

  // ── base64url ⇄ bytes (el servidor habla JSON, WebAuthn habla ArrayBuffer)
  const toBuf = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - s.length % 4) % 4)), c => c.charCodeAt(0)).buffer;
  const toB64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

  async function api(action, body, headers = {}) {
    const res = await fetch(`/api/passkey?action=${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body || {}),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || 'No se ha podido comprobar'), { code: data.code, status: res.status });
    return data;
  }

  // Mensaje legible para los errores del propio navegador
  function niceError(err) {
    if (err?.name === 'NotAllowedError' || err?.name === 'AbortError') return `${bioName} cancelado o no reconocido.`;
    if (err?.name === 'InvalidStateError') return `${bioName} ya estaba activado en este dispositivo.`;
    if (err?.name === 'SecurityError') return `${bioName} solo funciona en dazenty.com.`;
    return err?.message || 'Algo ha fallado.';
  }

  // ── Entrar ─────────────────────────────────────────────────────────────
  async function faceIdLogin() {
    const { options, state } = await api('login-options');
    const flag = getFlag();
    const cred = await navigator.credentials.get({
      publicKey: {
        ...options,
        challenge: toBuf(options.challenge),
        // Pedimos la passkey de este dispositivo: así no sale el selector de cuentas
        allowCredentials: flag?.id ? [{ type: 'public-key', id: toBuf(flag.id), transports: ['internal', 'hybrid'] }] : [],
      },
    });
    const r = cred.response;
    const data = await api('login', {
      state,
      response: {
        id: cred.id, rawId: toB64u(cred.rawId), type: cred.type,
        authenticatorAttachment: cred.authenticatorAttachment || undefined,
        clientExtensionResults: cred.getClientExtensionResults?.() || {},
        response: {
          clientDataJSON: toB64u(r.clientDataJSON),
          authenticatorData: toB64u(r.authenticatorData),
          signature: toB64u(r.signature),
          userHandle: r.userHandle ? toB64u(r.userHandle) : undefined,
        },
      },
    });
    if (!flag || flag.id !== cred.id) setFlag({ id: cred.id, name: data.device?.name });
    return data;
  }

  function setLockState(state, message = '') {
    const lock = $('faceLock');
    lock.dataset.state = state; // idle | scanning | failed
    $('faceLockHint').textContent = state === 'scanning' ? 'Comprobando…' : `Pulsa para entrar con ${bioName}`;
    $('faceLockError').textContent = message;
    $('faceLockBtn').disabled = state === 'scanning';
  }

  async function unlock({ auto = false } = {}) {
    if (busy) return;
    busy = true;
    setLockState('scanning');
    try {
      await faceIdLogin();
      $('faceLock').style.display = 'none';
      await doLogin({ preventDefault() {} }, true);
    } catch (err) {
      if (err.code === 'unknown_passkey') setFlag(null);
      // Un intento automático que el navegador no deja lanzar sin pulsar no cuenta como fallo
      if (auto && err?.name === 'NotAllowedError') setLockState('idle');
      else setLockState('failed', niceError(err));
      if (err.code === 'unknown_passkey') showPasswordLogin();
    } finally {
      busy = false;
    }
  }

  function showLock({ auto = false } = {}) {
    if (!supported || !getFlag()) return false;
    $('loginScreen').style.display = 'none';
    $('faceLock').style.display = 'flex';
    setLockState('idle');
    if (auto) setTimeout(() => unlock({ auto: true }), 250);
    return true;
  }

  function showPasswordLogin() {
    $('faceLock').style.display = 'none';
    $('loginScreen').style.display = 'flex';
    $('loginInput').value = '';
    $('loginError').style.display = 'none';
    $('loginInput').focus();
  }

  // ── Activar ────────────────────────────────────────────────────────────
  async function activate() {
    const headers = { 'x-admin-password': adminPass };
    const { options, state } = await api('register-options', {}, headers);
    const cred = await navigator.credentials.create({
      publicKey: {
        ...options,
        challenge: toBuf(options.challenge),
        user: { ...options.user, id: toBuf(options.user.id) },
        excludeCredentials: (options.excludeCredentials || []).map(c => ({ ...c, id: toBuf(c.id) })),
      },
    });
    const r = cred.response;
    const device = await api('register', {
      state,
      response: {
        id: cred.id, rawId: toB64u(cred.rawId), type: cred.type,
        authenticatorAttachment: cred.authenticatorAttachment || undefined,
        clientExtensionResults: cred.getClientExtensionResults?.() || {},
        response: {
          clientDataJSON: toB64u(r.clientDataJSON),
          attestationObject: toB64u(r.attestationObject),
          transports: r.getTransports?.() || ['internal'],
        },
      },
    }, headers);
    setFlag({ id: device.id, name: device.name });
    return device;
  }

  function openSheet() {
    const sheet = $('faceSheet');
    sheet.dataset.state = 'idle';
    $('faceSheetTitle').textContent = 'Entra con una mirada';
    $('faceSheetText').textContent = `Activa ${bioName} y abre el panel sin escribir la contraseña. Tu cara no sale de este dispositivo.`;
    $('faceSheetError').textContent = '';
    $('faceSheetBtn').textContent = `Activar ${bioName}`;
    $('faceSheetBtn').disabled = false;
    if (!sheet.open) sheet.showModal();
  }

  function closeSheet(dismiss) {
    if (dismiss && !getFlag()) { try { localStorage.setItem(DISMISSED, '1'); } catch { /* noop */ } }
    $('faceSheet').close();
  }

  async function sheetActivate() {
    const btn = $('faceSheetBtn');
    btn.disabled = true;
    btn.textContent = 'Activando…';
    $('faceSheet').dataset.state = 'working';
    $('faceSheetError').textContent = '';
    try {
      await activate();
      $('faceSheet').dataset.state = 'done';
      $('faceSheetTitle').textContent = '¡Listo!';
      $('faceSheetText').textContent = `La próxima vez que abras el panel, solo tienes que mirar ${/iPhone|iPad/.test(ua) ? 'el iPhone' : 'la pantalla'}.`;
      renderSettings();
      setTimeout(() => closeSheet(false), 2000);
    } catch (err) {
      $('faceSheet').dataset.state = 'idle';
      $('faceSheetError').textContent = niceError(err);
      btn.disabled = false;
      btn.textContent = `Activar ${bioName}`;
    }
  }

  // Tras entrar con contraseña: se ofrece una vez
  async function offerAfterLogin() {
    if (getFlag() || localStorage.getItem(DISMISSED) || !(await canActivate())) return;
    setTimeout(() => { if ($('dashboard').style.display !== 'none') openSheet(); }, 1200);
  }

  // ── Ajustes ────────────────────────────────────────────────────────────
  const fmtDate = iso => new Date(iso).toLocaleString('es-ES', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  async function renderSettings() {
    const list = $('faceIdList');
    const btn = $('faceIdActivateBtn');
    const status = $('faceIdStatus');
    if (!list) return;
    const flag = getFlag();
    const can = await canActivate();
    btn.style.display = can && !flag ? '' : 'none';
    btn.textContent = `Activar ${bioName} en este dispositivo`;
    status.textContent = flag ? `Activado en este dispositivo (${flag.name || bioName}).`
      : can ? 'No está activado en este dispositivo.' : 'Este navegador no permite entrar con Face ID.';
    let devices;
    try { devices = await leadApi('/api/passkey'); } catch (err) { list.innerHTML = `<li class="text-xs text-red-400">${esc(err.message)}</li>`; return; }
    if (flag && !devices.some(d => d.id === flag.id)) { setFlag(null); return renderSettings(); }
    list.innerHTML = devices.length ? devices.map(d => `
      <li class="faceid-row">
        <span><strong>${esc(d.name)}${flag?.id === d.id ? ' · este' : ''}</strong>
        <small>Activado el ${fmtDate(d.createdAt)}${d.lastUsedAt ? ` · último uso ${fmtDate(d.lastUsedAt)}` : ''}</small></span>
        <button type="button" data-id="${esc(d.id)}" class="faceid-remove">Quitar</button>
      </li>`).join('') : '<li class="text-xs text-gray-500">Ningún dispositivo tiene Face ID activado.</li>';
    list.querySelectorAll('.faceid-remove').forEach(b => b.addEventListener('click', () => removeDevice(b.dataset.id)));
  }

  async function removeDevice(id) {
    if (!confirm('¿Quitar Face ID de este dispositivo? Tendrá que entrar con la contraseña.')) return;
    try {
      await leadApi(`/api/passkey?id=${encodeURIComponent(id)}`, 'DELETE');
      if (getFlag()?.id === id) setFlag(null);
      showToast('✓ Face ID quitado');
      renderSettings();
    } catch (err) { showToast(err.message, 'error'); }
  }

  // ── Arranque ───────────────────────────────────────────────────────────
  $('faceLockBtn').addEventListener('click', () => unlock());
  $('faceLockPassBtn').addEventListener('click', showPasswordLogin);
  $('loginFaceIdBtn').addEventListener('click', () => showLock({ auto: true }));
  $('faceSheetBtn').addEventListener('click', sheetActivate);
  $('faceSheetLater').addEventListener('click', () => closeSheet(true));
  $('faceSheet').addEventListener('cancel', e => { e.preventDefault(); closeSheet(true); });
  $('faceIdActivateBtn')?.addEventListener('click', openSheet);
  $('loginFaceIdBtn').textContent = `Entrar con ${bioName}`;

  window.faceId = {
    isToken: pass => String(pass || '').startsWith('dzs.'),
    lock: showLock,
    offerAfterLogin,
    renderSettings,
    refreshLoginButton: () => { $('loginFaceIdBtn').style.display = supported && getFlag() ? '' : 'none'; },
  };
  window.faceId.refreshLoginButton();

  // Al abrir el panel sin sesión: pantalla de Face ID y se lanza solo
  let saved = null;
  try { saved = sessionStorage.getItem('dz-active'); } catch { /* noop */ }
  let signedOut = false;
  try { signedOut = !!sessionStorage.getItem('dz-signed-out'); } catch {}
  if (!saved) showLock({ auto: !signedOut });
})();
