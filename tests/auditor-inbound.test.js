import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {callHandler, createFakeSupabase} from './helpers/fake-supabase.js';
import {attribution,auditorRequests} from '../lib/attribution.js';
process.env.SUPABASE_URL = 'https://fake.supabase.test';
process.env.SUPABASE_SERVICE_KEY = 'test-only';
process.env.RESEND_API_KEY = 'test-only';
process.env.N8N_WEBHOOK_SECRET = 'test-only';
const fake = createFakeSupabase(['leads', 'activities']);
fake.install();
const dbFetch = globalThis.fetch;
let mails = [], failDb = false, failMail = false;
globalThis.fetch = async (url, opts) => {
  if (String(url) === 'https://api.resend.com/emails') {
    mails.push(JSON.parse(opts.body));
    return Response.json(failMail ? {} : {id: randomUUID()}, {status: failMail ? 503 : 200});
  }
  assert.equal(new URL(url).hostname, 'fake.supabase.test');
  if(failDb && String(url).includes('/rest/v1/leads')) return Response.json({}, {status: 503});
  return dbFetch(url,opts);
};
const {default: contact} = await import('../api/contact.js');
const {default: webhookLead} = await import('../api/webhook-lead.js');
const body = (source = 'instagram') => ({name:'Demo', email:'Demo+1@example.invalid', service:'Diseño web', message:'Consulta de prueba sobre demo.example',requestId:randomUUID(),origin:'auditor',utm_source:source,utm_medium:source==='google'?'organic_search':'organic_social',utm_campaign:'auditor_dazenty',utm_content:'profile'});
const post = (body) => callHandler(contact,{method:'POST',body,headers:{}});
test.beforeEach(() => {fake.reset(); mails=[]; failDb=false; failMail=false;});

test('allowlists exact campaign tags and strips arbitrary or inconsistent labels',()=>{
  assert.deepEqual(attribution(body('google')),{origin:'auditor',source:'google',medium:'organic_search',campaign:'auditor_dazenty',placement:'profile'});
  assert.equal(attribution({...body(),utm_source:'private@example.invalid'}).source,'unknown');
  assert.equal(attribution({...body(),utm_medium:'other'}).source,'unknown');
  assert.equal(attribution({...body(),utm_content:'sensitive'}).placement,null);
  assert.equal(attribution({origin:'fake'}).origin,'web');
});
test('creates one lead per email and one request per id, tags channel in mail and preserves original lead source', async()=>{
  const b=body();
  assert.equal((await post(b)).body.crmRecorded,true);
  assert.equal((await post(b)).body.crmRecorded,true);
  assert.equal(fake.db.leads.length,1);
  assert.equal(fake.db.activities.length,1);
  const l=fake.db.leads[0];
  assert.equal(l.source,'instagram'); assert.equal(l.stage,'nuevo'); assert.equal(l.awaiting_reply,true);
  assert.equal(l.email,'demo+1@example.invalid'); assert.match(l.external_id,/^inbound-web:/);
  for(const field of ['website','email_cuerpo','email_asunto','whatsapp_msg','instagram_msg','whatsapp_contacted_at','last_contact_at'])assert.equal(l[field],undefined);
  const next=body('tiktok');
  assert.equal((await post(next)).body.crmRecorded,true);
  assert.equal(fake.db.leads.length,1); assert.equal(l.source,'instagram'); assert.equal(fake.db.activities.length,2);
  assert.equal(fake.db.activities[1].metadata.source,'tiktok');
  assert.match(mails[0].html,/Origen:<\/strong> instagram · auditor/); assert.match(mails[0].html,/Referencia de solicitud/);
});
test('concurrent retries cannot make duplicate leads or activities',async()=>{
  const b=body('linkedin'); await Promise.all([post(b),post(b),post(b)]);
  assert.equal(fake.db.leads.length,1); assert.equal(fake.db.activities.length,1);
});
test('existing opted out lead keeps exact stage, source and previous notes',async()=>{
  const existing={id:randomUUID(),email:'DEMO+1@example.invalid',stage:'perdido',lost_reason:'baja',source:'n8n',notes:'No contactar',awaiting_reply:false};
  fake.db.leads.push({...existing});
  assert.equal((await post(body())).body.crmRecorded,true);
  assert.deepEqual(fake.db.leads,[existing]); assert.equal(fake.db.activities[0].entity_id,existing.id);
});
test('ordinary website contact still email-only; invalid tag never leaks into mail or CRM',async()=>{
  const old=body(); delete old.origin; delete old.utm_source; delete old.utm_medium; delete old.utm_campaign;
  assert.equal((await post(old)).body.ok,true); assert.equal(fake.db.leads.length,0);
  const b={...body(),utm_source:'sensitive@example.invalid',utm_content:'secret'};
  assert.equal((await post(b)).body.crmRecorded,true);
  assert.equal(fake.db.leads[0].source,'auditor'); assert.equal(fake.db.activities[0].metadata.source,'unknown');
  assert.doesNotMatch(mails[1].html,/sensitive@example.invalid|secret/);
});
test('failed provider creates no CRM lead; CRM outage preserves accepted email and retries safely',async()=>{
  const b=body(); failMail=true; assert.equal((await post(b)).code,502); assert.equal(fake.db.leads.length,0);
  failMail=false; failDb=true; const r=await post(b); assert.equal(r.code,200); assert.equal(r.body.crmRecorded,false);
  failDb=false; assert.equal((await post(b)).body.crmRecorded,true); assert.equal(fake.db.leads.length,1);
});

test('dashboard counts requests separately from people, de-duplicates and rejects non-auditor metadata',()=>{
 const a={id:'a',metadata:{kind:'contact_inbound',origin:'auditor',source:'instagram'}};
 const rows=[a,a,{id:'b',metadata:{kind:'contact_inbound',origin:'auditor',source:'tiktok'}},{id:'c',metadata:{kind:'contact_inbound',origin:'web',source:'instagram'}},{id:'d',metadata:{kind:'contact_inbound',origin:'auditor',source:'arbitrary'}}];
 assert.deepEqual(Object.fromEntries(auditorRequests(rows).map(r=>[r.source,r.count])),{instagram:1,tiktok:1,linkedin:0,google:0,unknown:1});
});

test('inbound origin is excluded even if someone later populates outbound fields',async()=>{
 await post(body());
 const incoming=fake.db.leads[0]; Object.assign(incoming,{website:'https://example.invalid',email_cuerpo:'not for automated outreach'});
 const other={id:randomUUID(),stage:'nuevo',email:'outbound@example.invalid',email_cuerpo:'draft',website:'https://example.invalid',external_id:'legacy-id'};
 fake.db.leads.push(other);
 for(const action of ['list_pending_email','list_missing_whatsapp']) {
  const r=await callHandler(webhookLead,{method:'POST',body:{action},headers:{'x-webhook-secret':'test-only'}});
  assert.equal(r.code,200);
  assert.equal(r.body.leads.some(l=>l.id===incoming.id),false);
  assert.equal(r.body.leads.some(l=>l.id===other.id),true);
 }
});
