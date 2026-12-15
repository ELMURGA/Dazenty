// js/admin-jobs.js — Vista "Búsqueda de trabajo" de Dazenty OS
// ==========================================================
// Candidaturas (las registra Claude con la skill /empleo y tú desde el panel), quién te ha
// contactado, y entrevistas con su preparación (artefacto de Claude). Cada entrevista con fecha
// aparece sola en el Calendario del panel (trigger en la BD, migración 024_empleo.sql).
// Usa los helpers globales de admin.html: adminPass, esc(), showToast(), switchView().
// ==========================================================

const JOB_COLUMNS = [
  { key: 'por_enviar', label: 'Por enviar', statuses: ['por_enviar'], color: '#d97762' },
  { key: 'enviada', label: 'Enviadas', statuses: ['enviada', 'vista'], drop: 'enviada', color: '#3b82f6' },
  { key: 'contactado', label: 'Me han contactado', statuses: ['contactado'], color: '#eab308' },
  { key: 'entrevista', label: 'Entrevista / prueba', statuses: ['entrevista', 'prueba'], drop: 'entrevista', color: '#22c55e' },
  { key: 'oferta', label: 'Oferta', statuses: ['oferta'], color: '#10b981' },
  { key: 'rechazada', label: 'Rechazadas', statuses: ['rechazada'], color: '#ef4444' },
  { key: 'descartada', label: 'Descartadas', statuses: ['descartada'], color: '#6b7280', hidden: true },
];

const JOB_STATUS_LABELS = {
  por_enviar: 'Por enviar', enviada: 'Enviada', vista: 'Vista por la empresa', contactado: 'Me han contactado',
  prueba: 'Prueba técnica', entrevista: 'Entrevista', oferta: 'Oferta', rechazada: 'Rechazada', descartada: 'Descartada',
};
const JOB_SENT = ['enviada', 'vista', 'contactado', 'prueba', 'entrevista', 'oferta', 'rechazada'];
const INTERVIEW_TYPES = ['Llamada con RR. HH.', 'Entrevista técnica', 'Entrevista con el equipo', 'Prueba técnica', 'Reunión final', 'Otra'];

const jobState = { profile: null, applications: [], interviews: [], search: '', portal: '', showDiscarded: false, loading: null, loaded: false };

function loadJobSearch() {
  if (jobState.loading) return jobState.loading;
  const board = document.getElementById('jobsBoard');
  if (board && !jobState.applications.length) board.innerHTML = '<p class="text-gray-600 text-sm">Cargando…</p>';
  jobState.loading = (async () => {
    try {
      const data = await jobApi('', 'GET');
      jobState.profile = data.profile;
      jobState.applications = data.applications || [];
      jobState.interviews = data.interviews || [];
      jobState.loaded = true;
      renderJobSearch();
    } catch (err) {
      console.error('[jobs]', err);
      if (board) board.innerHTML = '<p class="text-red-400 text-sm">No se pudo cargar: ' + esc(err.message) + '</p>';
    } finally {
      jobState.loading = null;
    }
  })();
  return jobState.loading;
}

function renderJobSearch() {
  renderJobKpis();
  renderJobInterviews();
  renderJobPortalFilter();
  renderJobsBoard();
  renderJobProfile();
}

async function jobApi(path, method, body) {
  const r = await fetch('/api/job-search' + path, {
    method,
    headers: { 'Content-Type': 'application/json', 'x-admin-password': adminPass },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || 'Error ' + r.status);
  return data;
}

function cap(s) {
  s = String(s || '');
  return s.charAt(0).toUpperCase() + s.slice(1);
}
function isSafeHttps(url) { return /^https:\/\/\S+$/i.test(String(url || '')); }
function appById(id) { return jobState.applications.find((a) => a.id === id); }

// ─── Métricas ───────────────────────────────────────────────────────────────
function renderJobKpis() {
  const el = document.getElementById('jobsKpis');
  if (!el) return;
  const apps = jobState.applications;
  const weekAgo = Date.now() - 7 * 86400000;
  const count = (sts) => apps.filter((a) => sts.includes(a.status)).length;
  const sent = apps.filter((a) => JOB_SENT.includes(a.status));
  const responded = sent.filter((a) => ['contactado', 'prueba', 'entrevista', 'oferta', 'rechazada'].includes(a.status));
  const next = upcomingInterviews()[0];
  const kpis = [
    { label: 'CV enviados', value: sent.length, hint: sent.filter((a) => a.applied_at && new Date(a.applied_at).getTime() >= weekAgo).length + ' esta semana' },
    { label: 'Me han contactado', value: count(['contactado']) },
    { label: 'Entrevistas / pruebas', value: count(['entrevista', 'prueba']) },
    { label: 'Rechazadas', value: count(['rechazada']) },
    { label: 'Tasa de respuesta', value: sent.length ? Math.round((responded.length / sent.length) * 100) + '%' : '—', hint: responded.length + ' de ' + sent.length },
    { label: 'Próxima entrevista', value: next ? fmtInterviewDay(next.date).replace(/ \d{2}:\d{2}$/, '') : '—',
      hint: next ? new Date(next.date).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' }) + ' · ' + interviewCompany(next) : '' },
  ];
  el.innerHTML = kpis.map((k) =>
    '<div class="bg-brand-gray border border-white/5 rounded-2xl p-4 min-w-0">' +
      '<p class="text-gray-500 text-xs">' + esc(k.label) + '</p>' +
      '<p class="font-display font-bold text-2xl mt-1 truncate">' + esc(String(k.value)) + '</p>' +
      (k.hint ? '<p class="text-[11px] text-gray-600 mt-0.5 truncate">' + esc(k.hint) + '</p>' : '') +
    '</div>').join('');
}

// ─── Entrevistas y preparación ──────────────────────────────────────────────
function interviewCompany(iv) {
  const a = appById(iv.application_id);
  return (a && a.job && a.job.company) || 'Empresa';
}

function upcomingInterviews() {
  const from = Date.now() - 3 * 3600000;
  return jobState.interviews
    .filter((iv) => iv.status === 'pendiente' && iv.date && new Date(iv.date).getTime() >= from)
    .sort((x, y) => new Date(x.date) - new Date(y.date));
}

function fmtInterviewDay(iso) {
  if (!iso) return 'Sin fecha';
  const d = new Date(iso);
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const day = new Date(d); day.setHours(0, 0, 0, 0);
  const diff = Math.round((day - today) / 86400000);
  const time = d.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
  if (diff === 0) return 'Hoy ' + time;
  if (diff === 1) return 'Mañana ' + time;
  if (diff === -1) return 'Ayer ' + time;
  if (diff > 1 && diff < 7) return cap(d.toLocaleDateString('es-ES', { weekday: 'long' })) + ' ' + time;
  return d.toLocaleDateString('es-ES', { day: 'numeric', month: 'short' }) + ' ' + time;
}

function interviewCardHtml(iv) {
  const a = appById(iv.application_id) || {};
  const j = a.job || {};
  const past = iv.status !== 'pendiente' || (iv.date && new Date(iv.date).getTime() < Date.now() - 3 * 3600000);
  const badge = iv.status === 'hecha' ? '<span class="shrink-0 text-[10px] px-1.5 py-0.5 rounded bg-green-500/10 text-green-400">Hecha</span>'
    : iv.status === 'cancelada' ? '<span class="shrink-0 text-[10px] px-1.5 py-0.5 rounded bg-white/5 text-gray-500">Cancelada</span>' : '';
  return '<article class="bg-brand-gray border ' + (past ? 'border-white/5 opacity-70' : 'border-brand-blue/25') + ' rounded-2xl p-4 flex flex-col gap-3 min-w-0">' +
    '<div class="flex items-start justify-between gap-3">' +
      '<div class="min-w-0">' +
        '<p class="text-[11px] font-semibold uppercase tracking-widest ' + (past ? 'text-gray-500' : 'text-brand-blue') + '">' + esc(fmtInterviewDay(iv.date)) + '</p>' +
        '<h3 class="font-display font-semibold text-base mt-1 truncate">' + esc(j.company || 'Empresa') + '</h3>' +
        '<p class="text-xs text-gray-400 truncate">' + esc(iv.title || iv.type || j.title || 'Entrevista') + '</p>' +
      '</div>' + badge +
    '</div>' +
    (iv.summary ? '<p class="text-xs text-gray-400 leading-relaxed line-clamp-3">' + esc(iv.summary) + '</p>' : '') +
    '<div class="flex flex-wrap gap-2 mt-auto">' +
      (isSafeHttps(iv.artifact_url)
        ? '<a href="' + esc(iv.artifact_url) + '" target="_blank" rel="noopener noreferrer" class="bg-brand-blue text-black font-display font-semibold text-xs rounded-xl px-3 py-2 hover:opacity-90">Abrir preparación</a>'
        : '<span class="text-[11px] text-gray-500 px-1 py-2">Preparación pendiente: pídesela a Claude</span>') +
      (a.id ? '<button type="button" class="btn-chip" data-job-open="' + esc(a.id) + '">Ver candidatura</button>' : '') +
    '</div>' +
  '</article>';
}

function renderJobInterviews() {
  const el = document.getElementById('jobsInterviews');
  if (!el) return;
  const upcoming = upcomingInterviews();
  const upIds = new Set(upcoming.map((iv) => iv.id));
  const rest = jobState.interviews.filter((iv) => !upIds.has(iv.id)).slice(0, 9);
  const head =
    '<div class="mb-3"><h3 class="font-display font-semibold">Entrevistas y reuniones</h3>' +
    '<p class="text-xs text-gray-500 mt-0.5">Cada una con su preparación: Claude analiza la empresa y te prepara según tu perfil. También salen en el Calendario.</p></div>';
  if (!jobState.interviews.length) {
    el.innerHTML = head +
      '<div class="bg-brand-gray border border-dashed border-white/10 rounded-2xl p-5 text-sm text-gray-400">' +
        'Aún no hay entrevistas. Cuando tengas una, dile a Claude <span class="text-white">"/empleo tengo entrevista con &lt;empresa&gt; el &lt;día&gt;"</span> ' +
        'y aparecerá aquí con su preparación.</div>';
    return;
  }
  el.innerHTML = head +
    (upcoming.length ? '<div class="grid sm:grid-cols-2 xl:grid-cols-3 gap-3">' + upcoming.map(interviewCardHtml).join('') + '</div>'
      : '<p class="text-sm text-gray-500">No tienes entrevistas próximas.</p>') +
    (rest.length ? '<details class="mt-3"><summary class="cursor-pointer text-xs text-gray-500 hover:text-gray-300">Anteriores y sin fecha (' + rest.length + ')</summary>' +
      '<div class="grid sm:grid-cols-2 xl:grid-cols-3 gap-3 mt-3">' + rest.map(interviewCardHtml).join('') + '</div></details>' : '');
}

// ─── Perfil (lo que Claude sabe de ti) ──────────────────────────────────────
function renderJobProfile() {
  const el = document.getElementById('jobsProfile');
  if (!el) return;
  const p = jobState.profile && jobState.profile.analysis;
  if (!p) { el.innerHTML = ''; return; }
  const roles = (p.puestos_objetivo || []).slice(0, 6).map((r) =>
    '<li class="flex justify-between gap-3"><span class="text-gray-300">' + esc(r.titulo_es) + '</span><span class="text-gray-500">' + esc(String(r.encaje ?? '')) + '</span></li>').join('');
  const kw = [...((p.keywords_busqueda || {}).es || []), ...((p.keywords_busqueda || {}).en || [])].slice(0, 16)
    .map((k) => '<span class="text-[11px] px-2 py-1 rounded-lg bg-white/5 text-gray-300">' + esc(k) + '</span>').join(' ');
  el.innerHTML =
    '<details class="bg-brand-gray border border-white/5 rounded-2xl p-5 group">' +
      '<summary class="cursor-pointer list-none flex flex-wrap items-center justify-between gap-3">' +
        '<div><p class="text-xs font-semibold text-brand-blue uppercase tracking-widest mb-1">Tu perfil</p>' +
        '<p class="font-display font-semibold">' + esc(cap(p.seniority)) + (p.anos_experiencia_total != null ? ' · ' + esc(String(p.anos_experiencia_total)) + ' años' : '') +
          ((p.puestos_objetivo || [])[0] ? ' · ' + esc(p.puestos_objetivo[0].titulo_es) : '') + '</p></div>' +
        '<span class="text-xs text-gray-500 group-open:rotate-180 transition-transform">▾</span>' +
      '</summary>' +
      '<div class="grid md:grid-cols-2 gap-5 mt-5 text-sm">' +
        '<div><p class="text-gray-500 text-xs uppercase tracking-widest mb-2">Puestos objetivo</p><ul class="space-y-1">' + roles + '</ul></div>' +
        '<div><p class="text-gray-500 text-xs uppercase tracking-widest mb-2">Palabras de búsqueda</p><div class="flex flex-wrap gap-1.5">' + kw + '</div></div>' +
      '</div>' +
    '</details>';
}

// ─── Filtros ────────────────────────────────────────────────────────────────
function renderJobPortalFilter() {
  const sel = document.getElementById('jobsPortalFilter');
  if (!sel) return;
  const portals = [...new Set(jobState.applications.map((a) => a.job && a.job.portal).filter(Boolean))].sort();
  sel.innerHTML = '<option value="">Todos los portales</option>' +
    portals.map((p) => '<option value="' + esc(p) + '"' + (p === jobState.portal ? ' selected' : '') + '>' + esc(p) + '</option>').join('');
}

function handleJobSearch(value) {
  jobState.search = String(value || '').toLowerCase().trim();
  renderJobsBoard();
}

function handleJobPortal(value) {
  jobState.portal = value || '';
  renderJobsBoard();
}

function toggleJobDiscarded() {
  jobState.showDiscarded = !jobState.showDiscarded;
  renderJobsBoard();
}

function filteredJobApps() {
  return jobState.applications.filter((a) => {
    const j = a.job || {};
    if (jobState.portal && j.portal !== jobState.portal) return false;
    if (!jobState.search) return true;
    return [j.title, j.company, j.location, j.portal, a.contact].join(' ').toLowerCase().includes(jobState.search);
  });
}

// ─── Tablero ────────────────────────────────────────────────────────────────
function daysSince(iso) {
  if (!iso) return null;
  return Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 86400000));
}

function jobCardHtml(a) {
  const j = a.job || {};
  const d = daysSince(a.applied_at);
  const ivs = jobState.interviews.filter((iv) => iv.application_id === a.id).length;
  const chip = (txt, cls) => '<span class="px-1.5 py-0.5 rounded ' + cls + '">' + esc(txt) + '</span>';
  return '<div class="bg-brand-card border border-white/5 rounded-xl p-3 cursor-pointer hover:border-brand-blue/40 transition-colors" draggable="true" tabindex="0" role="button" data-job-app="' + esc(a.id) + '">' +
    '<p class="text-sm font-medium leading-snug">' + esc(j.company || 'Empresa') + '</p>' +
    '<p class="text-xs text-gray-400 mt-1 leading-snug">' + esc(j.title || '') + '</p>' +
    (j.location || j.remote_type ? '<p class="text-[11px] text-gray-500 mt-1 truncate">' + esc([j.location, j.remote_type].filter(Boolean).join(' · ')) + '</p>' : '') +
    '<div class="flex flex-wrap items-center gap-1.5 mt-2 text-[10px] text-gray-500">' +
      (j.portal ? chip(j.portal, 'bg-white/5') : '') +
      (a.status === 'vista' ? chip('Vista', 'bg-purple-500/10 text-purple-300') : '') +
      (a.status === 'prueba' ? chip('Prueba técnica', 'bg-cyan-500/10 text-cyan-300') : '') +
      (ivs ? chip(ivs + (ivs === 1 ? ' reunión' : ' reuniones'), 'bg-green-500/10 text-green-400') : '') +
      (d != null ? '<span>hace ' + d + ' d</span>' : '') +
    '</div>' +
  '</div>';
}

function renderJobsBoard() {
  const board = document.getElementById('jobsBoard');
  if (!board) return;
  const apps = filteredJobApps();
  const discarded = apps.filter((a) => a.status === 'descartada').length;
  const label = document.getElementById('jobsCountLabel');
  if (label) {
    label.innerHTML = jobState.applications.length
      ? esc(apps.length + ' de ' + jobState.applications.length + ' candidaturas') +
        (discarded ? ' · <button type="button" class="text-brand-blue hover:text-white" onclick="toggleJobDiscarded()">' +
          (jobState.showDiscarded ? 'Ocultar' : 'Ver') + ' descartadas (' + discarded + ')</button>' : '')
      : '';
  }
  if (!jobState.applications.length) {
    board.innerHTML = '<div class="bg-brand-gray border border-white/5 rounded-2xl p-8 text-center text-gray-500 text-sm w-full">' +
      'Todavía no hay candidaturas. Pulsa "Añadir candidatura" o pídele a Claude que registre las que has enviado.</div>';
    return;
  }
  board.innerHTML = JOB_COLUMNS.filter((col) => !col.hidden || jobState.showDiscarded).map((col) => {
    const items = apps.filter((a) => col.statuses.includes(a.status))
      .sort((x, y) => String(y.applied_at || y.updated_at || '').localeCompare(String(x.applied_at || x.updated_at || '')));
    return '<section class="shrink-0 w-[78vw] sm:w-64 bg-brand-gray/60 border border-white/5 rounded-2xl p-3 min-h-[160px] snap-start" data-job-col="' + col.key + '" aria-label="' + esc(col.label) + '">' +
      '<div class="flex items-center justify-between mb-3 px-1">' +
        '<h3 class="text-xs font-semibold flex items-center gap-2"><span class="w-2 h-2 rounded-full" style="background:' + col.color + '"></span>' + esc(col.label) + '</h3>' +
        '<span class="text-[11px] text-gray-500">' + items.length + '</span>' +
      '</div>' +
      '<div class="space-y-2 max-h-[70vh] overflow-y-auto overscroll-contain pr-0.5">' +
        (items.length ? items.map(jobCardHtml).join('') : '<p class="text-[11px] text-gray-600 px-1">Nada aquí.</p>') +
      '</div>' +
    '</section>';
  }).join('');
}

function mergeApp(id, data) {
  const i = jobState.applications.findIndex((a) => a.id === id);
  if (i >= 0) jobState.applications[i] = { ...jobState.applications[i], ...data, job: jobState.applications[i].job };
}

async function updateJobApplication(id, body, okMsg) {
  try {
    mergeApp(id, await jobApi('?id=' + encodeURIComponent(id), 'PUT', body));
    renderJobKpis();
    renderJobsBoard();
    if (okMsg) showToast(okMsg);
    return true;
  } catch (err) {
    showToast('No se pudo guardar: ' + err.message, 'error');
    return false;
  }
}

// Arrastrar y soltar entre columnas
document.addEventListener('dragstart', (e) => {
  const card = e.target.closest && e.target.closest('[data-job-app]');
  if (!card) return;
  e.dataTransfer.setData('text/plain', card.dataset.jobApp);
  e.dataTransfer.effectAllowed = 'move';
  card.style.opacity = '0.5';
});
document.addEventListener('dragend', (e) => {
  const card = e.target.closest && e.target.closest('[data-job-app]');
  if (card) card.style.opacity = '';
  document.querySelectorAll('[data-job-col]').forEach((c) => c.classList.remove('ring-1', 'ring-brand-blue/50'));
});
document.addEventListener('dragover', (e) => {
  const col = e.target.closest && e.target.closest('[data-job-col]');
  if (!col) return;
  e.preventDefault();
  col.classList.add('ring-1', 'ring-brand-blue/50');
});
document.addEventListener('dragleave', (e) => {
  const col = e.target.closest && e.target.closest('[data-job-col]');
  if (col && !col.contains(e.relatedTarget)) col.classList.remove('ring-1', 'ring-brand-blue/50');
});
document.addEventListener('drop', (e) => {
  const col = e.target.closest && e.target.closest('[data-job-col]');
  if (!col) return;
  e.preventDefault();
  const id = e.dataTransfer.getData('text/plain');
  const target = JOB_COLUMNS.find((c) => c.key === col.dataset.jobCol);
  const app = appById(id);
  if (!target || !app || target.statuses.includes(app.status)) return;
  updateJobApplication(id, { status: target.drop || target.statuses[0] }, 'Movida a "' + target.label + '"');
});
document.addEventListener('click', (e) => {
  if (!e.target.closest) return;
  const open = e.target.closest('[data-job-open]');
  if (open) { openJobDetail(open.dataset.jobOpen); return; }
  const card = e.target.closest('[data-job-app]');
  if (card) openJobDetail(card.dataset.jobApp);
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeJobDetail();
  if (e.key === 'Enter' && e.target.matches && e.target.matches('[data-job-app]')) openJobDetail(e.target.dataset.jobApp);
});

// ─── Modal: el fondo no se mueve (también en iOS) ───────────────────────────
let jobScrollY = 0;
let jobScrollLocked = false;
function jobLockScroll() {
  if (jobScrollLocked) return;
  jobScrollLocked = true;
  jobScrollY = window.scrollY;
  Object.assign(document.body.style, { position: 'fixed', top: -jobScrollY + 'px', left: '0', right: '0', width: '100%' });
}
function jobUnlockScroll() {
  if (!jobScrollLocked) return;
  jobScrollLocked = false;
  Object.assign(document.body.style, { position: '', top: '', left: '', right: '', width: '' });
  window.scrollTo(0, jobScrollY);
}

function ensureJobModal() {
  let ov = document.getElementById('jobDetailOverlay');
  if (ov) return ov;
  ov = document.createElement('div');
  ov.id = 'jobDetailOverlay';
  ov.className = 'fixed inset-0 bg-black/75 backdrop-blur-sm z-40 hidden items-start justify-center overflow-y-auto p-4';
  ov.style.overscrollBehavior = 'contain';
  ov.setAttribute('role', 'dialog');
  ov.setAttribute('aria-modal', 'true');
  ov.innerHTML = '<div id="jobDetailBox" class="bg-brand-gray border border-white/10 rounded-2xl w-full max-w-2xl my-10 p-6"></div>';
  ov.addEventListener('click', (e) => { if (e.target === ov) closeJobDetail(); });
  document.body.appendChild(ov);
  return ov;
}

function showJobModal() {
  const ov = ensureJobModal();
  if (ov.classList.contains('hidden')) jobLockScroll();
  ov.classList.remove('hidden');
  ov.classList.add('flex');
  ov.scrollTop = 0;
}

function closeJobDetail() {
  const ov = document.getElementById('jobDetailOverlay');
  if (ov && !ov.classList.contains('hidden')) {
    ov.classList.add('hidden');
    ov.classList.remove('flex');
    jobUnlockScroll();
  }
}
window.addEventListener('pagehide', closeJobDetail);

function listHtml(title, items, cls) {
  const arr = Array.isArray(items) ? items : (items ? [items] : []);
  if (!arr.length) return '';
  return '<div><p class="text-gray-500 text-xs uppercase tracking-widest mb-2">' + esc(title) + '</p>' +
    '<ul class="space-y-1 text-sm list-disc pl-4 ' + cls + '">' +
    arr.map((x) => '<li>' + esc(typeof x === 'string' ? x : JSON.stringify(x)) + '</li>').join('') + '</ul></div>';
}

function interviewRowHtml(iv) {
  return '<li class="border border-white/5 rounded-xl p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2">' +
    '<div class="min-w-0"><p class="text-sm font-medium">' + esc(iv.title || iv.type || 'Entrevista') + '</p>' +
      '<p class="text-xs text-gray-500">' + esc(fmtInterviewDay(iv.date)) + (iv.location ? ' · ' + esc(iv.location) : '') +
        (iv.status !== 'pendiente' ? ' · ' + esc(iv.status) : '') + '</p></div>' +
    '<div class="flex flex-wrap gap-1.5">' +
      (isSafeHttps(iv.artifact_url) ? '<a href="' + esc(iv.artifact_url) + '" target="_blank" rel="noopener noreferrer" class="btn-chip">Preparación</a>' : '') +
      (iv.status === 'pendiente' ? '<button type="button" class="btn-chip" data-iv-done="' + esc(iv.id) + '">Hecha</button>' : '') +
      '<button type="button" class="btn-chip" data-iv-del="' + esc(iv.id) + '" aria-label="Borrar entrevista">Borrar</button>' +
    '</div></li>';
}

function openJobDetail(id) {
  const a = appById(id);
  if (!a) return;
  const j = a.job || {};
  ensureJobModal();
  const box = document.getElementById('jobDetailBox');
  const statusOptions = Object.keys(JOB_STATUS_LABELS).map((s) =>
    '<option value="' + s + '"' + (s === a.status ? ' selected' : '') + '>' + JOB_STATUS_LABELS[s] + '</option>').join('');
  const ivs = jobState.interviews.filter((iv) => iv.application_id === id);
  box.innerHTML =
    '<div class="flex items-start justify-between gap-4 mb-5">' +
      '<div class="min-w-0"><p class="text-xs text-gray-500 mb-1">' + esc([j.portal, j.location, j.remote_type, a.source === 'claude' ? 'registrada por Claude' : ''].filter(Boolean).join(' · ')) + '</p>' +
      '<h2 class="font-display font-bold text-xl">' + esc(j.company || 'Empresa') + '</h2>' +
      '<p class="text-gray-400 text-sm mt-0.5">' + esc(j.title || '') + (j.salary ? ' · ' + esc(j.salary) : '') + '</p></div>' +
      '<button type="button" data-job-close class="text-gray-500 hover:text-white p-1" aria-label="Cerrar">✕</button>' +
    '</div>' +
    '<div class="flex flex-wrap gap-2 mb-6">' +
      (/^https?:\/\//i.test(String(j.url || '')) ? '<a href="' + esc(j.url) + '" target="_blank" rel="noopener noreferrer" class="bg-brand-blue text-black font-display font-semibold text-sm rounded-xl px-4 py-2.5 hover:opacity-90">Abrir oferta</a>' : '') +
      (a.status === 'por_enviar' ? '<button type="button" data-job-sent class="border border-white/10 text-sm rounded-xl px-4 py-2.5 hover:border-white/20 text-gray-300">Ya la he enviado</button>' : '') +
      '<label class="sr-only" for="jobStatusSel">Estado</label><select id="jobStatusSel" data-job-status class="!w-auto text-sm">' + statusOptions + '</select>' +
    '</div>' +
    '<div class="mb-6">' +
      '<p class="text-gray-500 text-xs uppercase tracking-widest mb-2">Entrevistas y reuniones</p>' +
      (ivs.length ? '<ul class="space-y-2 mb-3">' + ivs.map(interviewRowHtml).join('') + '</ul>'
        : '<p class="text-sm text-gray-500 mb-3">Ninguna todavía. Pídele a Claude la preparación y aparecerá aquí y en el Calendario, o añádela tú.</p>') +
      '<details><summary class="cursor-pointer text-xs text-brand-blue hover:text-white">+ Añadir entrevista</summary>' +
        '<div class="grid sm:grid-cols-2 gap-2 mt-3">' +
          '<label class="text-xs text-gray-500">Fecha y hora<input type="datetime-local" data-iv-date class="mt-1 text-sm"></label>' +
          '<label class="text-xs text-gray-500">Tipo<select data-iv-type class="mt-1 text-sm">' + INTERVIEW_TYPES.map((t) => '<option>' + esc(t) + '</option>').join('') + '</select></label>' +
          '<label class="text-xs text-gray-500 sm:col-span-2">Lugar o enlace de la videollamada<input type="text" data-iv-location class="mt-1 text-sm"></label>' +
          '<label class="text-xs text-gray-500 sm:col-span-2">Enlace a la preparación (opcional)<input type="url" data-iv-url placeholder="https://claude.ai/…" class="mt-1 text-sm"></label>' +
        '</div>' +
        '<button type="button" data-iv-add class="mt-2 border border-white/10 text-sm rounded-xl px-4 py-2 hover:border-white/20 text-gray-300">Guardar entrevista</button>' +
      '</details>' +
    '</div>' +
    '<div class="grid sm:grid-cols-2 gap-5 mb-6">' +
      listHtml('Por qué encaja', a.reasons, 'text-gray-300') +
      listHtml('Te falta', a.missing_requirements, 'text-yellow-300/90') +
      listHtml('Red flags', a.red_flags, 'text-red-300/90') +
    '</div>' +
    '<label class="block text-gray-500 text-xs uppercase tracking-widest mb-2" for="jobContact">Contacto (quién lleva el proceso)</label>' +
    '<input id="jobContact" type="text" data-job-contact class="mb-4 text-sm" placeholder="Nombre, email o teléfono" value="' + esc(a.contact || '') + '">' +
    (a.cover_letter ? '<label class="block text-gray-500 text-xs uppercase tracking-widest mb-2" for="jobLetter">Carta de presentación</label>' +
      '<textarea id="jobLetter" data-job-letter rows="6" class="mb-4">' + esc(a.cover_letter) + '</textarea>' : '') +
    '<label class="block text-gray-500 text-xs uppercase tracking-widest mb-2" for="jobNotes">Notas</label>' +
    '<textarea id="jobNotes" data-job-notes rows="3" class="mb-4" placeholder="Notas sobre esta candidatura">' + esc(a.notes || '') + '</textarea>' +
    '<div class="flex items-center justify-between gap-3">' +
      '<p class="text-xs text-gray-600">' + (a.applied_at ? 'Enviada el ' + new Date(a.applied_at).toLocaleDateString('es-ES') : 'Registrada el ' + new Date(a.created_at).toLocaleDateString('es-ES')) + '</p>' +
      '<button type="button" data-job-save class="bg-brand-blue text-black font-display font-semibold text-sm rounded-xl px-4 py-2.5 hover:opacity-90">Guardar</button>' +
    '</div>';

  box.querySelector('[data-job-close]').onclick = closeJobDetail;
  const sent = box.querySelector('[data-job-sent]');
  if (sent) sent.onclick = async () => { if (await updateJobApplication(id, { status: 'enviada' }, 'Marcada como enviada')) openJobDetail(id); };
  box.querySelector('[data-job-status]').onchange = async (e) => { if (await updateJobApplication(id, { status: e.target.value }, 'Estado actualizado')) openJobDetail(id); };
  box.querySelector('[data-iv-add]').onclick = async () => {
    const date = box.querySelector('[data-iv-date]').value;
    const kind = box.querySelector('[data-iv-type]').value;
    try {
      const iv = await jobApi('?type=interview', 'POST', {
        application_id: id,
        date: date ? new Date(date).toISOString() : null,
        type: kind,
        title: kind,
        location: box.querySelector('[data-iv-location]').value.trim() || null,
        artifact_url: box.querySelector('[data-iv-url]').value.trim() || null,
      });
      jobState.interviews.unshift(iv);
      if (!['entrevista', 'prueba', 'oferta'].includes(a.status)) await updateJobApplication(id, { status: kind === 'Prueba técnica' ? 'prueba' : 'entrevista' });
      renderJobSearch();
      showToast(date ? 'Entrevista guardada y añadida al Calendario' : 'Entrevista guardada');
      openJobDetail(id);
    } catch (err) { showToast('No se pudo guardar: ' + err.message, 'error'); }
  };
  box.querySelectorAll('[data-iv-done]').forEach((b) => { b.onclick = () => updateInterview(b.dataset.ivDone, { status: 'hecha' }, id); });
  box.querySelectorAll('[data-iv-del]').forEach((b) => { b.onclick = () => deleteInterview(b.dataset.ivDel, id); });
  box.querySelector('[data-job-save]').onclick = async () => {
    const body = { notes: box.querySelector('[data-job-notes]').value, contact: box.querySelector('[data-job-contact]').value };
    const letter = box.querySelector('[data-job-letter]');
    if (letter) body.cover_letter = letter.value;
    if (await updateJobApplication(id, body, 'Guardado')) closeJobDetail();
  };

  showJobModal();
}

async function updateInterview(ivId, body, appId) {
  try {
    const data = await jobApi('?interview=' + encodeURIComponent(ivId), 'PUT', body);
    const i = jobState.interviews.findIndex((x) => x.id === ivId);
    if (i >= 0) jobState.interviews[i] = { ...jobState.interviews[i], ...data };
    renderJobKpis(); renderJobInterviews();
    showToast('Entrevista actualizada');
    if (appId) openJobDetail(appId);
  } catch (err) { showToast('No se pudo guardar: ' + err.message, 'error'); }
}

async function deleteInterview(ivId, appId) {
  try {
    await jobApi('?interview=' + encodeURIComponent(ivId), 'DELETE');
    jobState.interviews = jobState.interviews.filter((x) => x.id !== ivId);
    renderJobSearch();
    showToast('Entrevista borrada (y quitada del Calendario)');
    if (appId) openJobDetail(appId);
  } catch (err) { showToast('No se pudo borrar: ' + err.message, 'error'); }
}

// ─── Añadir candidatura a mano ──────────────────────────────────────────────
function openNewJobApplication() {
  ensureJobModal();
  const box = document.getElementById('jobDetailBox');
  const opts = ['enviada', 'por_enviar', 'contactado', 'entrevista', 'rechazada'].map((s) =>
    '<option value="' + s + '">' + JOB_STATUS_LABELS[s] + '</option>').join('');
  box.innerHTML =
    '<div class="flex items-start justify-between gap-4 mb-5">' +
      '<h2 class="font-display font-bold text-xl">Añadir candidatura</h2>' +
      '<button type="button" data-job-close class="text-gray-500 hover:text-white p-1" aria-label="Cerrar">✕</button>' +
    '</div>' +
    '<form data-job-new class="grid sm:grid-cols-2 gap-3">' +
      '<label class="text-xs text-gray-500">Empresa *<input name="company" required maxlength="200" class="mt-1 text-sm"></label>' +
      '<label class="text-xs text-gray-500">Puesto<input name="title" maxlength="200" class="mt-1 text-sm"></label>' +
      '<label class="text-xs text-gray-500">Estado<select name="status" class="mt-1 text-sm">' + opts + '</select></label>' +
      '<label class="text-xs text-gray-500">Fecha de envío<input name="applied_at" type="date" class="mt-1 text-sm" value="' + new Date().toISOString().slice(0, 10) + '"></label>' +
      '<label class="text-xs text-gray-500">Portal<input name="portal" maxlength="60" placeholder="linkedin, infojobs, directo…" class="mt-1 text-sm"></label>' +
      '<label class="text-xs text-gray-500">Ubicación<input name="location" maxlength="200" class="mt-1 text-sm"></label>' +
      '<label class="text-xs text-gray-500 sm:col-span-2">Enlace a la oferta<input name="url" type="url" class="mt-1 text-sm" placeholder="https://…"></label>' +
      '<label class="text-xs text-gray-500 sm:col-span-2">Contacto<input name="contact" maxlength="300" class="mt-1 text-sm" placeholder="Nombre, email o teléfono"></label>' +
      '<label class="text-xs text-gray-500 sm:col-span-2">Notas<textarea name="notes" rows="3" class="mt-1 text-sm"></textarea></label>' +
      '<div class="sm:col-span-2 flex justify-end"><button type="submit" class="bg-brand-blue text-black font-display font-semibold text-sm rounded-xl px-4 py-2.5 hover:opacity-90">Guardar</button></div>' +
    '</form>';
  box.querySelector('[data-job-close]').onclick = closeJobDetail;
  box.querySelector('[data-job-new]').onsubmit = async (e) => {
    e.preventDefault();
    const body = Object.fromEntries(new FormData(e.target).entries());
    try {
      const app = await jobApi('', 'POST', body);
      jobState.applications.unshift(app);
      renderJobSearch();
      closeJobDetail();
      showToast('Candidatura añadida');
    } catch (err) { showToast('No se pudo guardar: ' + err.message, 'error'); }
  };
  showJobModal();
  box.querySelector('input[name="company"]').focus();
}

// ─── Desde el Calendario: un evento de entrevista abre su candidatura ───────
async function openInterviewFromEvent(eventId) {
  if (!jobState.loaded) await loadJobSearch();
  const iv = jobState.interviews.find((x) => x.event_id === eventId);
  if (!iv) return false;
  openJobDetail(iv.application_id);
  return true;
}
