// api/job-search.js — Búsqueda de empleo (vista "Búsqueda de trabajo" del panel)
// ==========================================================
// Tablas ja_* (migración 024_empleo.sql). Las rellena Claude con la skill /empleo y el panel.
// Cada entrevista con fecha crea/actualiza/borra sola su evento del Calendario (trigger en la BD).
//
// GET    /api/job-search                  → { profile, applications, interviews }
// POST   /api/job-search                  → nueva candidatura (crea la oferta y la candidatura)
// PUT    /api/job-search?id=xxx           → actualizar candidatura
// POST   /api/job-search?type=interview   → nueva entrevista/reunión
// PUT    /api/job-search?interview=xxx    → actualizar entrevista
// DELETE /api/job-search?interview=xxx    → borrar entrevista (y su evento)
// Todas requieren x-admin-password.
// ==========================================================

import { guard, sbSelect, sbInsert, sbUpdate, sbDelete } from '../lib/db.js';

const JOB_STATUSES = ['por_enviar', 'enviada', 'vista', 'contactado', 'prueba', 'entrevista', 'oferta', 'rechazada', 'descartada'];
const PRE_SEND = ['por_enviar', 'descartada'];
const APP_FIELDS = ['status', 'notes', 'cover_letter', 'contact', 'cv_version'];
const REMOTE_TYPES = ['remoto', 'hibrido', 'presencial', 'desconocido'];
const INTERVIEW_FIELDS = ['date', 'duration_min', 'type', 'title', 'location', 'artifact_url', 'summary', 'status', 'feedback'];
const INTERVIEW_STATUSES = ['pendiente', 'hecha', 'cancelada'];

const text = (v, max = 500) => (v == null ? null : String(v).trim().slice(0, max) || null);
const isUuid = (v) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(v || ''));

function badRequest(msg) {
  const e = new Error(msg);
  e.status = 400;
  return e;
}

function isoDate(v, field) {
  if (!v) return null;
  if (Number.isNaN(Date.parse(v))) throw badRequest(`${field} no es una fecha válida`);
  return new Date(v).toISOString();
}

function cleanInterview(input) {
  const body = {};
  for (const k of INTERVIEW_FIELDS) if (k in (input || {})) body[k] = input[k];
  for (const [k, max] of [['title', 200], ['type', 80], ['location', 500], ['summary', 4000], ['feedback', 4000]]) {
    if (k in body) body[k] = text(body[k], max);
  }
  if ('artifact_url' in body) {
    body.artifact_url = text(body.artifact_url, 1000);
    if (body.artifact_url && !/^https:\/\/\S+$/i.test(body.artifact_url)) throw badRequest('artifact_url debe empezar por https://');
  }
  if ('date' in body) body.date = isoDate(body.date, 'date');
  if ('duration_min' in body) {
    const n = Number(body.duration_min);
    if (!Number.isInteger(n) || n < 5 || n > 600) throw badRequest('duration_min debe estar entre 5 y 600');
    body.duration_min = n;
  }
  if ('status' in body && !INTERVIEW_STATUSES.includes(body.status)) {
    throw badRequest(`status de entrevista inválido. Usa: ${INTERVIEW_STATUSES.join(', ')}`);
  }
  return body;
}

async function createApplication(input) {
  const company = text(input.company, 200);
  if (!company) throw badRequest('company es obligatorio');
  const status = input.status || 'enviada';
  if (!JOB_STATUSES.includes(status)) throw badRequest(`status inválido. Usa: ${JOB_STATUSES.join(', ')}`);
  const url = text(input.url, 1000);
  if (url && !/^https?:\/\//i.test(url)) throw badRequest('url debe empezar por http(s)://');

  const job = await sbInsert('ja_jobs', {
    portal: text(input.portal, 60) || 'directo',
    url: url || '',
    title: text(input.title, 200) || 'Candidatura',
    company,
    location: text(input.location, 200),
    remote_type: REMOTE_TYPES.includes(input.remote_type) ? input.remote_type : null,
    salary: text(input.salary, 120),
  });
  try {
    const app = await sbInsert('ja_applications', {
      job_id: job.id,
      status,
      applied_at: PRE_SEND.includes(status) ? null : (isoDate(input.applied_at, 'applied_at') || new Date().toISOString()),
      notes: text(input.notes, 4000),
      contact: text(input.contact, 300),
      cv_version: text(input.cv_version, 120),
      source: input.source === 'claude' ? 'claude' : 'manual',
    });
    return { ...app, job };
  } catch (err) {
    await sbDelete('ja_jobs', job.id).catch(() => {});
    throw err;
  }
}

export default async function handler(req, res) {
  if (await guard(req, res)) return;
  const { id, interview, type } = req.query;

  try {
    if (req.method === 'GET') {
      const [profiles, applications, interviews] = await Promise.all([
        sbSelect('ja_profile', 'slug=eq.principal&select=analysis,preferences,updated_at'),
        sbSelect('ja_applications', 'select=*,job:ja_jobs(id,portal,url,title,company,location,remote_type,salary,posted_at,created_at)&order=updated_at.desc&limit=2000'),
        sbSelect('ja_interviews', 'select=*&order=date.desc.nullslast,created_at.desc&limit=500'),
      ]);
      return res.json({ profile: profiles[0] || null, applications, interviews });
    }

    if (req.method === 'POST' && type === 'interview') {
      if (!isUuid(req.body?.application_id)) throw badRequest('application_id es obligatorio');
      const body = { ...cleanInterview(req.body), application_id: req.body.application_id };
      return res.status(201).json(await sbInsert('ja_interviews', body));
    }

    if (req.method === 'POST') {
      return res.status(201).json(await createApplication(req.body || {}));
    }

    if (req.method === 'PUT' && interview) {
      if (!isUuid(interview)) throw badRequest('interview no válido');
      const body = cleanInterview(req.body);
      if (!Object.keys(body).length) throw badRequest(`Nada que actualizar. Campos: ${INTERVIEW_FIELDS.join(', ')}`);
      return res.json(await sbUpdate('ja_interviews', interview, body));
    }

    if (req.method === 'DELETE' && interview) {
      if (!isUuid(interview)) throw badRequest('interview no válido');
      await sbDelete('ja_interviews', interview);
      return res.json({ ok: true });
    }

    if (req.method === 'PUT') {
      if (!isUuid(id)) throw badRequest('Parámetro id requerido');
      const body = {};
      for (const k of APP_FIELDS) if (k in (req.body || {})) body[k] = req.body[k];
      if (!Object.keys(body).length) throw badRequest(`Nada que actualizar. Campos: ${APP_FIELDS.join(', ')}`);
      if (body.status && !JOB_STATUSES.includes(body.status)) throw badRequest(`status inválido. Usa: ${JOB_STATUSES.join(', ')}`);
      for (const [k, max] of [['contact', 300], ['cv_version', 120]]) if (k in body) body[k] = text(body[k], max);
      if (body.status && !PRE_SEND.includes(body.status)) {
        const [current] = await sbSelect('ja_applications', `id=eq.${id}&select=applied_at`);
        if (current && !current.applied_at) body.applied_at = new Date().toISOString();
      }
      return res.json(await sbUpdate('ja_applications', id, body));
    }

    return res.status(405).json({ error: 'Método no permitido' });
  } catch (err) {
    console.error('[api/job-search]', err);
    return res.status(err.status || 500).json({ error: err.message || 'Error del servidor' });
  }
}
