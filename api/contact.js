// api/contact.js — Serverless function: Vercel + Resend
import { withinRateLimit, clientIp } from '../lib/db.js';
import { attribution, attributionLabel } from '../lib/attribution.js';
import { registerInbound, REQUEST_ID_RE } from '../lib/contact-inbound.js';

export default async function handler(req, res) {
    if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Method not allowed' });
    }

    const { name: rawName, email: address, service = '', message: text, website, requestId } = req.body ?? {};
    if (website || [rawName, address, text, service].some(v => typeof v !== 'string')) {
        return res.status(400).json({ error: 'Revisa los campos del formulario.' });
    }
    const campaign = attribution(req.body);
    const name = rawName.trim();
    const email = address.trim();
    const message = text.trim();

    // Validación básica
    if (!name || !email || !message) {
        return res.status(400).json({ error: 'Faltan campos obligatorios' });
    }

    // Validación básica de formato de email
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ error: 'Email inválido' });
    }

    if ([name, email, service, message].some((v) => v != null && typeof v !== 'string') ||
        name.length > 100 || email.length > 254 || (service || '').length > 100 || message.length > 5000) {
        return res.status(400).json({ error: 'Alguno de los campos no es válido o es demasiado largo' });
    }

    // Límite contra abuso: 5 mensajes por hora y por IP (el honeypot y `ts` los controla el cliente)
    if (!(await withinRateLimit(`contact:${clientIp(req)}`, 5, 3600))) {
        return res.status(429).json({ error: 'Demasiadas solicitudes. Inténtalo más tarde.' });
    }

    // Anti-XSS: escapar valores antes de inyectarlos en el HTML del email
    const esc = (str) =>
        String(str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');

    try {
        const response = await fetch('https://api.resend.com/emails', {
            method: 'POST',
            signal: AbortSignal.timeout(10000),
            headers: {
                ...(REQUEST_ID_RE.test(requestId || '') ? { 'Idempotency-Key': 'contact-' + requestId } : {}),
                'Authorization': `Bearer ${process.env.RESEND_API_KEY}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                from: 'Dazenty Web <noreply@dazenty.com>',
                to: ['designerazenty@gmail.com'],
                reply_to: email,
                subject: `Nuevo Lead desde Web Dazenty — ${name.replace(/[\r\n]+/g, ' ')}`,
                html: `
                    <h2 style="color:#1a1a1a">Nuevo mensaje de contacto</h2>
                    <p><strong>Nombre:</strong> ${esc(name)}</p>
                    <p><strong>Email:</strong> ${esc(email)}</p>
                    <p><strong>Servicio:</strong> ${esc(service || 'No especificado')}</p>
                    <p><strong>Origen:</strong> ${esc(attributionLabel(campaign))}</p>
                    ${REQUEST_ID_RE.test(requestId || '') ? `<p><strong>Referencia de solicitud:</strong> ${esc(requestId)}</p>` : ''}
                    <p><strong>Mensaje:</strong></p>
                    <p style="white-space:pre-wrap">${esc(message)}</p>
                `,
            }),
        });

        if (!response.ok || !(await response.json().catch(() => null))?.id) {
            console.error('Fallo de entrega de contacto', response.status);
            return res.status(502).json({ error: 'Error al enviar el email' });
        }

        // Keep email delivery independent. A CRM outage must not lose a real enquiry.
        // Its email contains attribution + request reference for a controlled recovery.
        let crmRecorded;
        if (campaign.origin === 'auditor' || campaign.source !== 'unknown') {
            crmRecorded = false;
            try {
                await registerInbound({ name, email, service, message, requestId, campaign });
                crmRecorded = true;
            } catch {
                console.error('Contacto aceptado por correo, pendiente de registro CRM');
            }
        }
        return res.status(200).json({ ok: true, ...(crmRecorded !== undefined ? { crmRecorded } : {}) });
    } catch (err) {
        console.error('Fallo de conexión con correo');
        return res.status(500).json({ error: 'Error interno del servidor' });
    }
}
