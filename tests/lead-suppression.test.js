import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createFakeSupabase,callHandler} from './helpers/fake-supabase.js';
import {createLeadIdentityIndex,enforceSuppression,isOptOut,isDoNotContact} from '../lib/lead-suppression.js';
import {dueFollowups} from '../lib/lead-rules.js';
process.env.SUPABASE_URL='https://fake.supabase.test';
process.env.SUPABASE_SERVICE_KEY='fixture-only';
process.env.N8N_WEBHOOK_SECRET='fixture-only';
const fake=createFakeSupabase(['leads','activities']);fake.install();
const {default:webhook}=await import('../api/webhook-lead.js');
const call=body=>callHandler(webhook,{method:'POST',body,headers:{'x-webhook-secret':'fixture-only'}});
const lead=(over={})=>({id:randomUUID(),company:'Taller Ejemplo',stage:'nuevo',created_at:'2026-01-01',...over});
test.beforeEach(()=>fake.reset());
test('only explicit recorded opposition, not quoted footers, generic baja priority, positive or negative replies',()=>{
 for(const r of [
  {lost_reason:'BAJA expresa por WhatsApp el 26-12-2026'},
  {reply_type:'baja',lost_reason:'Solicitan no recibir información comercial'},
  {lost_reason:'No interesadas por WhatsApp; BAJA expresa en Instagram'},
 ]) assert.equal(isOptOut(r),true);
 assert.equal(isDoNotContact({priority:'no_contactar'}),true);
 assert.equal(isOptOut({lost_reason:'Pidió no recibir más llamadas (agente de llamadas)'}),false);
 assert.equal(isDoNotContact({lost_reason:'Pidió no recibir más llamadas (agente de llamadas)'}),true);
 for(const r of [{priority:'baja'},{reply_type:'negativa',lost_reason:'rechazado'},
 {reply_type:'positiva',notes:'Si prefieres no recibir más mensajes, responde BAJA.'},
 {lost_reason:'Precio demasiado bajo'},{lost_reason:'Solicita recibir más información'}]) assert.equal(isDoNotContact(r),false);
});
test('canonical suppression preserves historical reason, avoids reactivation',()=>{
 const old={stage:'perdido',reply_type:'baja',lost_reason:'BAJA por escrito.',priority:'no_contactar'};
 assert.deepEqual(enforceSuppression(old,{stage:'nuevo',reply_type:'positiva',priority:'alta',lost_reason:'otra',next_followup_at:'2027-01-01'}),{stage:'perdido',reply_type:'baja',priority:'no_contactar',lost_reason:'BAJA por escrito.',next_followup_at:null,awaiting_reply:false});
 assert.equal(enforceSuppression(null,{stage:'nuevo',priority:'no_contactar'}).reply_type,undefined);
});
test('matches company punctuation, casing, phone lists/forms, email and IG URL/handle; all duplicates considered',async()=>{
 const opt=lead({company:'Tállér, S.L.',email:'DEMO@example.invalid',whatsapp:'34600000111, +34 600 000 222',instagram:'@taller_demo',stage:'perdido',reply_type:'baja',lost_reason:'BAJA expresa',created_at:'2020-01-01'});
 fake.db.leads.push(opt,...Array.from({length:6},()=>lead({company:'Taller SL',created_at:'2026-12-31'})));
 for(const input of [{company:'taller sl'},{email:'demo@EXAMPLE.invalid'},{phone:'600 000 222'},{whatsapp:'https://wa.me/34600000111'},{instagram:'https://www.instagram.com/taller_demo/?x=1'},{lead_id:opt.id}]) {
  const r=await call({action:'check_duplicate',...input});
  assert.equal(r.code,200);assert.equal(r.body.do_not_contact,true);assert.equal(r.body.lead.id,opt.id);
 }
 assert.equal((await call({action:'check_duplicate',company:'Other, S.L.'})).body.do_not_contact,false);
 assert.equal((await call({action:'check_duplicate'})).code,400);
});
test('alias chain resolves blocked lead via another contact on matching company',()=>{
 const opt=lead({company:'Taller Uno',email:'old@example.invalid',reply_type:'baja'});
 const alias=lead({company:'Taller Uno',email:'new@example.invalid',phone:'34600999888'});
 const idx=createLeadIdentityIndex([opt,alias]);
 assert.equal(idx.check({email:'new@example.invalid'}).do_not_contact,true);
 assert.equal(idx.check({phone:'600999888'}).do_not_contact,true);
 assert.equal(idx.check({phone:'+56 600999888'}).do_not_contact,false);
 assert.equal(dueFollowups([opt,{...alias,awaiting_reply:true}],'2027-01-01').length,0);
});
test('all queues exclude suppression and closed rows, including alias and inbound, without starving ordinary rows',async()=>{
 const opt=lead({company:'Bloqueado',email:'old@example.invalid',reply_type:'baja',stage:'perdido',website:'https://x.invalid',email_cuerpo:'fake'});
 const alias=lead({company:'Bloqueado',email:'fresh@example.invalid',website:'https://x.invalid',email_cuerpo:'fake'});
 const closed=lead({company:'Rechazo',stage:'perdido',website:'https://x.invalid',email_cuerpo:'fake'});
 const allowed=lead({company:'Permitido',email:'yes@example.invalid',website:'https://x.invalid',email_cuerpo:'fake'});
 const pendingWA=lead({company:'WhatsApp permitido',whatsapp:'34633000000',whatsapp_msg:'fake'});
 const bannedWA=lead({company:'Bloqueado',whatsapp:'+34 633 000 123',whatsapp_msg:'fake'});
 fake.db.leads.push(opt,alias,closed,allowed,pendingWA,bannedWA);
 for(const [action,expected] of [['list_pending_email',allowed],['list_missing_whatsapp',allowed],['list_pending_whatsapp',pendingWA]]) {
  const r=await call({action,limit:1});
  assert.equal(r.code,200);
  assert.deepEqual(r.body.leads.map(x=>x.id),[expected.id]);
 }
 assert.equal((await call({action:'find_by_company',query:'Bloqueado'})).body.encontrado,false);
});
test('webhook updates real UUID only, no overwrite of opposition, no contact registration or duplicate create',async()=>{
 const original=lead({stage:'perdido',reply_type:'baja',lost_reason:'Solicita BAJA por escrito',email:'blocked@example.invalid'});
 fake.db.leads.push(original);
 const r=await call({action:'update',lead_id:original.id,stage:'nuevo',lost_reason:'no',reply_type:'positiva',priority:'alta',email:'other@example.invalid'});
 assert.equal(r.code,200);assert.equal(r.body.stage,'perdido');assert.equal(r.body.email,'blocked@example.invalid');assert.equal(r.body.lost_reason,'Solicita BAJA por escrito');
 assert.equal((await call({action:'update',lead_id:randomUUID(),stage:'nuevo'})).code,404);
 assert.equal((await call({action:'create',name:'Otro',email:'blocked@example.invalid'})).code,409);
});
test('voice opt-out writes status and keeps original narrative',async()=>{
 const row=lead({company:'Contacto de ejemplo'});
 fake.db.leads.push(row);
 const r=await call({action:'update',lead_id:row.id,stage:'perdido',lost_reason:'Pidió no recibir más llamadas (agente de llamadas)',priority:'no_contactar',mark_replied:false});
 assert.equal(r.code,200);assert.equal(r.body.stage,'perdido');assert.equal(r.body.priority,'no_contactar');assert.equal(r.body.next_followup_at,null);assert.equal(r.body.awaiting_reply,false);assert.notEqual(r.body.reply_type,'baja');
});
test('voice contact updates known lead only without email or WhatsApp date; blocks suppression',async()=>{
 const row=lead({company:'Test llamada'}); fake.db.leads.push(row);
 const r=await call({action:'update',lead_id:row.id,stage:'reunion',mark_voice_contact:true});
 assert.equal(r.code,200);assert.equal(r.body.channel,'llamada');assert.ok(r.body.last_contact_at);
 assert.equal(r.body.whatsapp_contacted_at,undefined);assert.equal(r.body.email_contacted_at,undefined);
 Object.assign(row,{stage:'perdido',priority:'no_contactar'});
 assert.equal((await call({action:'update',lead_id:row.id,stage:'reunion',mark_voice_contact:true})).code,409);
 assert.equal((await call({action:'create',company:'Test otro',mark_voice_contact:true})).code,400);
});
test('DB failure never appears as do_not_contact false',async()=>{
 const prev=globalThis.fetch;
 globalThis.fetch=async()=>Response.json({}, {status:503});
 try {const r=await call({action:'check_duplicate',company:'Demo'});assert.equal(r.code,500);assert.notEqual(r.body.do_not_contact,false);}finally{globalThis.fetch=prev;}
});
