// Same-visit campaign labels only. No raw referrer, click ID, audited URL or storage.
const SOURCES = new Set(['instagram', 'tiktok', 'linkedin', 'google']);
const PLACEMENTS = new Set(['bio', 'story', 'post', 'reel', 'video', 'profile', 'perfil', 'search', 'story_reel_01']);

export function attribution(input = {}) {
  const origin = input.origin === 'auditor' ? 'auditor' : 'web';
  const source = SOURCES.has(input.utm_source) ? input.utm_source : 'unknown';
  const expectedMedium = source === 'google' ? 'organic_search' : 'organic_social';
  // Treat labels as declared campaign labels, not proof of a visitor's identity/referrer.
  const tagged = source !== 'unknown' && input.utm_medium === expectedMedium && input.utm_campaign === 'auditor_dazenty';
  return {
    origin,
    source: tagged ? source : 'unknown',
    medium: tagged ? expectedMedium : null,
    campaign: tagged ? 'auditor_dazenty' : null,
    placement: tagged && PLACEMENTS.has(input.utm_content) ? input.utm_content : null,
  };
}

export function attributionLabel(a) {
  return [a.source === 'unknown' ? 'sin atribución' : a.source, a.origin, a.campaign, a.placement].filter(Boolean).join(' · ');
}

// Count each recorded request, not unique visitors/leads or conversions. Unknown is explicit.
export function auditorRequests(rows) {
  const counts = {instagram:0,tiktok:0,linkedin:0,google:0,unknown:0};
  const seen = new Set();
  for (const row of rows) {
    if (!row.id || seen.has(row.id) || row.metadata?.kind !== 'contact_inbound' || row.metadata.origin !== 'auditor') continue;
    seen.add(row.id);
    const source = SOURCES.has(row.metadata.source) ? row.metadata.source : 'unknown';
    counts[source]++;
  }
  return Object.entries(counts).map(([source, count]) => ({source, count}));
}
