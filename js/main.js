// Detectar iOS — Lenis causa problemas graves en iOS Safari
const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) && !window.MSStream;

// Detectar cualquier dispositivo táctil — Lenis (scroll virtualizado) también
// puede "trabar"/ralentizar el scroll con el dedo en Android/Chrome móvil,
// no solo en iOS. En táctil dejamos el scroll nativo (ya es fluido de por sí).
const isTouchDevice = isIOS
    || ('ontouchstart' in window)
    || navigator.maxTouchPoints > 0
    || (window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

let lenis = null;

function initLenis() {
    // Detectar Chrome/Chromium para ajustar duración
    const isChrome = /Chrome/.test(navigator.userAgent) && !/Edg|OPR/.test(navigator.userAgent);
    lenis = new Lenis({
        duration: isChrome ? 0.85 : 1.0,
        easing: (t) => Math.min(1, 1.001 - Math.pow(2, -10 * t)),
        smooth: true,
        smoothTouch: false,
    });
    window.lenis = lenis; // Export global for other scripts (like portfolio.html drawer)

    function raf(time) {
        if (lenis) lenis.raf(time);
        requestAnimationFrame(raf);
    }
    requestAnimationFrame(raf);
}

// Cargar Lenis solo en desktop/no-táctil (ahorra una petición CDN en móvil
// y evita el scroll trabado que provoca en dispositivos táctiles)
// ?plain desactiva el scroll suave (útil para capturas y pruebas automáticas)
const plainScroll = new URLSearchParams(window.location.search).has('plain');
if (!isTouchDevice && !reducedMotion.matches && !plainScroll) {
    const lenisScript = document.createElement('script');
    lenisScript.src = 'https://cdn.jsdelivr.net/gh/studio-freight/lenis@1.0.29/bundled/lenis.min.js';
    lenisScript.onload = initLenis;
    lenisScript.onerror = () => console.warn('No se pudo cargar Lenis; se mantiene el scroll nativo.');
    document.head.appendChild(lenisScript);
}

// Logo → scroll suave al top (solo en la home; en el resto navega a "/")
const logoLink = document.querySelector('.site-header__logo');
const isHomePage = window.location.pathname === '/' || /\/index\.html$/.test(window.location.pathname);
if (logoLink && isHomePage) {
    logoLink.addEventListener('click', (e) => {
        e.preventDefault();
        if (lenis) {
            lenis.scrollTo(0);
        } else {
            window.scrollTo({ top: 0, behavior: 'smooth' });
        }
    });
}

// Header — menú móvil (panel a pantalla completa, sin overflow posible)
const navToggle = document.getElementById('nav-toggle');
const mobileNav  = document.getElementById('mobile-nav');
if (navToggle && mobileNav) {

    // Submenú de servicios (acordeón)
    const mnavToggle = mobileNav.querySelector('.mnav-toggle');
    const mnavSub = mobileNav.querySelector('.mnav-sub');
    function setMnav(open) {
        if (!mnavToggle || !mnavSub) return;
        mnavToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
        mnavSub.classList.toggle('is-open', open);
    }
    if (mnavToggle) mnavToggle.addEventListener('click', () => setMnav(mnavToggle.getAttribute('aria-expanded') !== 'true'));

    let savedY = 0;
    const background = [...document.body.children].filter(el =>
        !el.contains(navToggle) && el !== mobileNav && !el.inert && !el.matches('script,style'));
    function closeMobileNav() {
        if (!mobileNav.classList.contains('is-open')) return;
        background.forEach(el => { el.inert = false; });
        Object.assign(document.body.style, { position: '', top: '', width: '' });
        window.scrollTo({ top: savedY, behavior: 'instant' });
        navToggle.focus({ preventScroll: true });
        navToggle.setAttribute('aria-label', 'Abrir menú');
        setMnav(false);
        navToggle.classList.remove('is-active');
        navToggle.setAttribute('aria-expanded', 'false');
        mobileNav.classList.remove('is-open');
        document.body.classList.remove('nav-open');
    }
    function openMobileNav() {
        savedY = window.scrollY;
        Object.assign(document.body.style, { position: 'fixed', top: '-' + savedY + 'px', width: '100%' });
        background.forEach(el => { el.inert = true; });
        navToggle.setAttribute('aria-label', 'Cerrar menú');
        navToggle.classList.add('is-active');
        navToggle.setAttribute('aria-expanded', 'true');
        mobileNav.classList.add('is-open');
        document.body.classList.add('nav-open');
    }

    navToggle.addEventListener('click', () => {
        if (mobileNav.classList.contains('is-open')) {
            closeMobileNav();
        } else {
            openMobileNav();
        }
    });

    // Cerrar al pulsar un enlace del menú
    mobileNav.querySelectorAll('a').forEach(link => link.addEventListener('click', closeMobileNav));

    // Cerrar con Escape
    document.addEventListener('keydown', (e) => {
        if (!mobileNav.classList.contains('is-open')) return;
        if (e.key === 'Escape') closeMobileNav();
        if (e.key === 'Tab') {
            const items = [navToggle, ...mobileNav.querySelectorAll('a,button')].filter(el =>
                !el.closest('.mnav-sub:not(.is-open)') && el.getClientRects().length);
            const index = items.indexOf(document.activeElement);
            e.preventDefault();
            items[(index + (e.shiftKey ? -1 : 1) + items.length) % items.length].focus();
        }
    });

    // Si se pasa a escritorio con el menú abierto, cerrarlo
    window.addEventListener('resize', () => {
        if (window.innerWidth >= 768) closeMobileNav();
    });
}

// Desktop reveals are progressive enhancements; mobile content is always visible.
if (!isTouchDevice && !reducedMotion.matches && 'IntersectionObserver' in window) {
    const revealObserver = new IntersectionObserver((entries) => {
        entries.forEach(entry => {
            if (!entry.isIntersecting) return;
            entry.target.animate(
                [{ opacity: 0 }, { opacity: 1 }],
                { duration: 800, easing: 'ease-out' }
            );
            revealObserver.unobserve(entry.target);
        });
    }, { threshold: 0.1 });
    document.querySelectorAll('.service-card, .project-item, .scrol-reveal').forEach(item => {
        revealObserver.observe(item);
    });

    const counterObserver = new IntersectionObserver((entries) => {
        entries.forEach(entry => {
            if (!entry.isIntersecting) return;
            const counter = entry.target;
            const target = Number(counter.dataset.target);
            const suffix = counter.dataset.suffix || '';
            const start = performance.now();
            function tick(now) {
                const progress = Math.min((now - start) / 2000, 1);
                counter.textContent = Math.round(target * (1 - (1 - progress) ** 3)) + suffix;
                if (progress < 1) requestAnimationFrame(tick);
            }
            requestAnimationFrame(tick);
            counterObserver.unobserve(counter);
        });
    }, { threshold: 0.1 });
    document.querySelectorAll('.counter').forEach(counter => {
        counterObserver.observe(counter);
    });
}

// Contact Form — AJAX para evitar que la página navegue/suba al enviar
const contactForm = document.getElementById('contactForm');
if (contactForm) {
    const auditorHost = document.documentElement.dataset.auditorHost;
    delete document.documentElement.dataset.auditorHost;
    const message = contactForm.querySelector('[name="message"]');
    if (auditorHost && message && !message.value) {
        message.value = `Hola, he usado el auditor de Dazenty para ${auditorHost} y me gustaría pedir presupuesto para corregir los fallos del informe.`;
    }

    const campaignQuery = new URLSearchParams(window.location.search);
    const campaignParam = key => campaignQuery.getAll(key).length === 1 ? campaignQuery.get(key) : null;
    // Instagram's existing profile link is the homepage, with Meta's explicit legacy UTM labels.
    // Keep that profile link without requiring a mobile-only edit. Never infer from referrer.
    const legacyIgBio = campaignParam('utm_source') === 'ig' && campaignParam('utm_medium') === 'social' && campaignParam('utm_content') === 'link_in_bio';
    const rawSource = campaignParam('utm_source');
    const campaignSource = legacyIgBio ? 'instagram' : ['instagram', 'tiktok', 'linkedin', 'google'].includes(rawSource) ? rawSource : null;
    const campaignMedium = campaignSource === 'google' ? 'organic_search' : 'organic_social';
    const campaignValid = legacyIgBio || (campaignSource && campaignParam('utm_medium') === campaignMedium && campaignParam('utm_campaign') === 'auditor_dazenty');
    const campaignPlacement = legacyIgBio ? 'bio' : campaignParam('utm_content');
    const campaignTags = campaignValid ? { utm_source: campaignSource, utm_medium: campaignMedium, utm_campaign: 'auditor_dazenty',
        ...(['bio', 'story', 'post', 'reel', 'video', 'profile', 'perfil', 'search', 'story_reel_01'].includes(campaignPlacement) ? { utm_content: campaignPlacement } : {}) } : {};
    const inboundAttribution = {
        origin: auditorHost || campaignParam('origin') === 'auditor' ? 'auditor' : 'web',
        ...campaignTags,
    };
    if (campaignValid) {
        // Propagate only fixed campaign labels to the auditor on a same-page click; no storage or click IDs.
        document.querySelectorAll('a[href="/auditor"]').forEach(link => {
            link.setAttribute('href', '/auditor?' + new URLSearchParams(campaignTags).toString());
        });
    }

    let requestId;
    contactForm.addEventListener('input', () => { requestId = null; });
    // iOS FIX: el teclado virtual hace que Safari salte al top cuando el body
    // tiene overflow:hidden (que Lenis aplica). Solución: guardar la posición
    // en touchstart (antes de que el teclado abra), parar Lenis, y restaurar
    // la posición inmediatamente con requestAnimationFrame + visualViewport.

    let _savedScrollY = 0;

    // touchstart se dispara ANTES de focusin → capturamos posición a tiempo
    contactForm.addEventListener('touchstart', () => {
        _savedScrollY = window.scrollY;
    }, { passive: true });

    contactForm.addEventListener('focusin', () => {
        if (lenis) lenis.stop();
        // Solo restaurar posición en iOS (en desktop _savedScrollY sería 0 y saltaría al top)
        if (isIOS) {
            requestAnimationFrame(() => {
                window.scrollTo(0, _savedScrollY);
                requestAnimationFrame(() => {
                    window.scrollTo(0, _savedScrollY);
                });
            });
        }
    });

    // visualViewport: detecta cuando el teclado iOS abre/cierra para re-anclarse
    if (isIOS && 'visualViewport' in window) {
        window.visualViewport.addEventListener('resize', () => {
            const active = document.activeElement;
            const isField = active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT');
            if (isField) {
                window.scrollTo(0, _savedScrollY);
            }
        });
    }

    contactForm.addEventListener('focusout', () => {
        // Esperar a que el teclado iOS cierre completamente (~400ms)
        setTimeout(() => {
            if (lenis) {
                lenis.scrollTo(window.scrollY, { immediate: true });
                lenis.start();
            }
        }, 450);
    });

    contactForm.addEventListener('submit', async function (e) {
        e.preventDefault();
        e.stopPropagation();

        const submitBtn  = contactForm.querySelector('button[type="submit"]');
        if (submitBtn.disabled) return;
        const feedback = document.getElementById('contact-feedback');
        feedback.textContent = '';
        const origText   = submitBtn.textContent;
        submitBtn.disabled    = true;
        submitBtn.textContent = 'Enviando...';

        const payload = {
            name:    contactForm.querySelector('[name="name"]').value.trim(),
            email:   contactForm.querySelector('[name="email"]').value.trim(),
            service: contactForm.querySelector('[name="service"]').value,
            message: contactForm.querySelector('[name="message"]').value.trim(),
            website: contactForm.querySelector('[name="website"]').value,
            ...inboundAttribution,
            requestId: requestId ||= globalThis.crypto?.randomUUID?.(),
        };

        try {
            const res = await fetch('/api/contact', {
                method:  'POST',
                body:    JSON.stringify(payload),
                headers: { 'Content-Type': 'application/json' }
            });

            const result = await res.json().catch(() => null);
            if (res.ok && result?.ok === true) {
                requestId = null;
                feedback.textContent = 'Hemos recibido tu solicitud.';
                window.analyticsAllowed && window.va && window.va('event', { name: 'Contact Form Submitted', data: { service: payload.service, ...(inboundAttribution.origin === 'auditor' ? { source: 'auditor' } : {}), channel: inboundAttribution.utm_source || 'unknown' } });
                contactForm.reset();
                submitBtn.textContent = '✓ Mensaje enviado. ¡Gracias!';
                submitBtn.style.background = '#22c55e';
                setTimeout(() => {
                    submitBtn.textContent  = origText;
                    submitBtn.style.background = '';
                    submitBtn.disabled     = false;
                }, 5000);
            } else {
                feedback.textContent = res.status === 429 ? 'Espera un poco antes de volver a enviar.'
                    : res.status === 400 ? 'Revisa el nombre, el correo y el mensaje.'
                    : 'No hemos podido confirmar el envío. Vuelve a intentarlo.';
                throw new Error('server_error');
            }
        } catch {
            feedback.textContent ||= 'Comprueba tu conexión e inténtalo de nuevo.';
            submitBtn.textContent = 'Hubo un error. Inténtalo de nuevo';
            submitBtn.disabled    = false;
            setTimeout(() => { submitBtn.textContent = origText; }, 4000);
        }
    });
}

// Vercel Analytics — Custom Events
function _va(name, data) {
    if (typeof window.va === 'function') window.va('event', Object.assign({ name }, data || {}));
}

// WhatsApp clicks
document.querySelectorAll('a[href*="wa.me"]').forEach(el => {
    el.addEventListener('click', () => _va('WhatsApp Click'));
});

// Phone clicks
document.querySelectorAll('a[href^="tel:"]').forEach(el => {
    el.addEventListener('click', () => _va('Phone Click'));
});

// Preseleccionar el servicio en el formulario cuando se llega desde una página de servicio (/?servicio=...)
(function () {
    const select = document.getElementById('contact-service');
    if (!select) return;
    const wanted = new URLSearchParams(window.location.search).get('servicio');
    if (!wanted) return;
    const option = Array.from(select.options).find(o => o.value === wanted);
    if (option) select.value = option.value;
})();
