// Read a complete, stable snapshot of only the identity/status fields.
// A partial/failed look-up can never be interpreted as permission to send.
import { sbSelect } from './db.js';
import { createLeadIdentityIndex, identitySelect } from './lead-suppression.js';

export async function fetchLeadPages(params, select = '*') {
  const rows = [], page = 1000;
  for (let offset=0; offset<100000; offset+=page) {
    const batch = await sbSelect('leads', `select=${select}&${params}&limit=${page}&offset=${offset}`);
    if (!Array.isArray(batch)) throw new Error('Respuesta de CRM incompleta');
    rows.push(...batch);
    if (batch.length < page) return rows;
  }
  throw new Error('No se pudo completar la comprobación de supresión');
}
export async function loadLeadIdentityIndex() {
  return createLeadIdentityIndex(await fetchLeadPages('order=id.asc', identitySelect));
}
export async function checkDoNotContact(lead) {
  return (await loadLeadIdentityIndex()).check(lead).do_not_contact;
}
