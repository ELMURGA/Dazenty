// Private CRM intake; not the prospecting webhook. Keep contact requests out of outbound queues.
import { createHash, randomUUID } from 'node:crypto';
import { sbSelect, sbInsert } from './db.js';
import { isDoNotContact } from './lead-suppression.js';
import { attributionLabel } from './attribution.js';

export const INBOUND_PREFIX = 'inbound-web:';
export const REQUEST_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// A deterministic UUID makes the existing primary key the concurrency guard, without a migration.
function stableUuid(kind, ...parts) {
  const hex = createHash('sha256').update(JSON.stringify([kind, ...parts])).digest('hex');
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-5${hex.slice(13,16)}-a${hex.slice(17,20)}-${hex.slice(20,32)}`;
}

async function insertOnce(table, row) {
  try { return await sbInsert(table, row); }
  catch (err) {
    if (err.status !== 409 || err.body?.code !== '23505') throw err;
    const [existing] = await sbSelect(table, `select=id&id=eq.${row.id}&limit=1`);
    if (!existing) throw err; // a different unique constraint is not a successful retry
    return existing;
  }
}

export async function registerInbound({name, email, service, message, requestId, campaign}) {
  const normalizedEmail = email.trim().toLowerCase();
  const stableRequest = REQUEST_ID_RE.test(requestId || '') ? requestId.toLowerCase() : randomUUID();
  const eventId = stableUuid('dazenty-contact-request-v1', normalizedEmail, stableRequest);
  const [already] = await sbSelect('activities', `select=id&id=eq.${eventId}&limit=1`);
  if (already) return { recorded: true };

  // Search exact email (case insensitive). Escape PostgREST LIKE metacharacters, then check exact equality.
  const pattern = normalizedEmail.replace(/[\\%_*]/g, c => '\\' + c);
  const matching = (await sbSelect('leads', new URLSearchParams({select:'id,email,stage,lost_reason,reply_type,priority',email:`ilike.${pattern}`,limit:'100'}).toString()))
    .filter(row => String(row.email || '').trim().toLowerCase() === normalizedEmail);
  // Ambiguous legacy records remain untouched; link the new request to one stable matching record.
  // Always prefer a suppression record, so it cannot make a former opt-out prospectable again.
  matching.sort((a,b) => Number(isDoNotContact(b)) - Number(isDoNotContact(a)) || a.id.localeCompare(b.id));
  let lead = matching[0];
  if (!lead) {
    const id = stableUuid('dazenty-inbound-contact-v1', normalizedEmail);
    lead = await insertOnce('leads', {
      id, external_id: INBOUND_PREFIX + id,
      name, email: normalizedEmail,
      source: campaign.source === 'unknown' ? campaign.origin : campaign.source,
      stage: 'nuevo', temperature: 'caliente', channel: 'email',
      awaiting_reply: true, replied_at: new Date().toISOString(),
      notes: `Solicitud entrante desde el formulario · ${attributionLabel(campaign)}. Ver historial.`,
      // Do not set website from an audited host or generate any outbound targeting fields.
    });
  }

  // An inbound request is separate from original lead attribution/stage, even if a lead exists.
  // User's message stays in the private CRM only; no personal data reaches analytics.
  const description = `Solicitud entrante · ${attributionLabel(campaign)} · ${service || 'Sin servicio indicado'}\n${message}`;
  await insertOnce('activities', {
    id: eventId, entity_type: 'lead', entity_id: lead.id, action: 'note', description,
    metadata: {kind:'contact_inbound', ...campaign, request_id:stableRequest, service: service || null},
  });
  return { recorded: true };
}
