// Canonical exclusion rules. These act on CRM status fields, never on a message,
// notes, or a generated commercial footer (which can mention "BAJA" legitimately).
const normalize = (s) => String(s ?? '').trim().toLowerCase().normalize('NFD')
  .replace(/\p{M}/gu, '');

export function isOptOut(lead) {
  const reason = normalize(lead?.lost_reason);
  return normalize(lead?.reply_type) === 'baja' || reason === 'baja' ||
    /^(?:baja\s+(?:expresa|solicitada|comercial)|baja\s*:|solicita(?:n)?\s+baja\b)/.test(reason) ||
    /^(?:solicita(?:n)?|pidio|pide(?:n)?|solicito)\b.{0,80}\bno recibir mas (?:informacion|comunicacion(?:es)?|mensajes)\b/.test(reason) ||
    /^no quiere(?:n)? recibir mas (?:informacion|comunicacion(?:es)?|mensajes)\b/.test(reason) ||
    /(?:^|;\s*)baja expresa\b/.test(reason);
}

export function isDoNotContact(lead) {
  // Voice refusal is conservatively excluded from automated cold outreach, but
  // is NOT classified as a blanket commercial opt-out.
  const reason = normalize(lead?.lost_reason);
  return isOptOut(lead) || normalize(lead?.priority) === 'no_contactar' ||
    /^(?:pidio|solicita(?:n)?|pide(?:n)?|solicito)\b.{0,80}no recibir mas llamadas\b/.test(reason) || /^no quiere(?:n)? recibir mas llamadas\b/.test(reason);
}

const companyKey = (s) => normalize(s).replace(/[^\p{L}\p{N}]/gu, '');
const list = (v) => (Array.isArray(v) ? v.flatMap(list) : String(v ?? '').split(/[,;|\n]/).map(s => s.trim())).filter(Boolean);
const names = (v) => (Array.isArray(v) ? v : [v]).map(companyKey).filter(Boolean);
const add = (keys, kind, value) => { if (value) keys.add(kind + ':' + value); };
const emails = (v) => list(v).map(s => s.toLowerCase().replace(/^mailto:/,'').replace(/^.*<([^<>]+)>\s*$/,'$1').split('?')[0].trim()).filter(s => /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(s));
function phones(v) {
  return list(v).flatMap(s => {
    if (/https?:\/\//i.test(s)) {
      try {
        const url = new URL(s);
        if (url.hostname === 'wa.me') s = url.pathname.slice(1);
        else if (['api.whatsapp.com','web.whatsapp.com'].includes(url.hostname)) s = url.searchParams.get('phone') || '';
        else return [];
      } catch { return []; }
    }
    let digits = s.replace(/\D/g,'').replace(/^00/,'');
    if (!/^\d{7,15}$/.test(digits)) return [];
    // Same Spanish national/international number, not arbitrary 9-digit suffixes.
    if (/^[6789]\d{8}$/.test(digits)) digits = '34' + digits;
    return [digits];
  });
}
function handles(v) {
  return list(v).flatMap(s => {
    s = s.toLowerCase().trim();
    if (/^(?:https?:\/\/)?(?:www\.)?instagram\.com\//.test(s)) {
      try { s = new URL(/^https?:\/\//.test(s) ? s : 'https://' + s).pathname.replace(/^\/+|\/+$/g,''); }
      catch { return []; }
    }
    s = s.replace(/^@/,'').trim();
    return /^[a-z0-9._]{1,30}$/.test(s) && !['p','reel','stories','explore','direct'].includes(s) ? [s] : [];
  });
}

export function identityKeys(lead) {
  const keys = new Set();
  for (const id of [lead.id, lead.lead_id]) if (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(String(id || ''))) add(keys,'id',String(id).toLowerCase());
  add(keys,'external',String(lead.external_id ?? '').trim());
  for (const c of names(lead.company || lead.name)) add(keys,'company',c);
  for (const e of emails(lead.email)) add(keys,'email',e);
  for (const n of phones([lead.phone,lead.whatsapp])) add(keys,'phone',n);
  for (const h of handles(lead.instagram)) add(keys,'instagram',h);
  return keys;
}

// Never rely on the five newest duplicate rows: all identity matches, including
// aliases attached to other CRM rows, are considered before a decision.
export function createLeadIdentityIndex(rows) {
  const byKey = new Map(), keysByRow = new Map();
  for (const row of rows) {
    const keys = identityKeys(row);
    keysByRow.set(row, keys);
    for (const key of keys) {
      if (!byKey.has(key)) byKey.set(key, []);
      byKey.get(key).push(row);
    }
  }
  function matches(input) {
    const seenKeys = new Set(), seenRows = new Set(), pending = [...identityKeys(input)];
    for (let cursor = 0; cursor < pending.length; cursor++) {
      const key = pending[cursor];
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      for (const row of byKey.get(key) || []) {
        if (seenRows.has(row)) continue;
        seenRows.add(row);
        for (const alias of keysByRow.get(row)) if (!seenKeys.has(alias)) pending.push(alias);
      }
    }
    return [...seenRows];
  }
  function check(input) {
    const found = matches(input);
    found.sort((a,b) => Number(isDoNotContact(b)) - Number(isDoNotContact(a)) ||
      Number(b.stage === 'perdido') - Number(a.stage === 'perdido') ||
      String(b.created_at || '').localeCompare(String(a.created_at || '')) ||
      String(b.id).localeCompare(String(a.id)));
    return {exists:found.length>0, do_not_contact:found.some(isDoNotContact), lead:found[0] || null};
  }
  return { matches, check };
}

// Once recorded, commercial opposition is not cleared by incoming automation,
// contact logging or a routine update to unrelated properties.
export function enforceSuppression(existing, patch) {
  const old = existing || {}, combined = {...old,...patch};
  if (isOptOut(old) || isOptOut(combined)) {
    const originalReason = isOptOut(old) && old.lost_reason ? old.lost_reason : combined.lost_reason;
    return {...patch,stage:'perdido',reply_type:'baja',priority:'no_contactar',
      lost_reason: originalReason || 'baja', next_followup_at:null, awaiting_reply:false};
  }
  if (isDoNotContact(old) || isDoNotContact(combined)) {
    return {...patch,stage:old.stage === 'perdido' ? 'perdido' : combined.stage,priority:'no_contactar',
      lost_reason:isDoNotContact(old) && old.lost_reason ? old.lost_reason : combined.lost_reason,next_followup_at:null,awaiting_reply:false};
  }
  return patch;
}

export const identitySelect = 'id,external_id,company,name,email,phone,whatsapp,instagram,stage,lost_reason,reply_type,priority,created_at';
