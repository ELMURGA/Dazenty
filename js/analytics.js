/**
 * Analytics — solo se carga si el usuario acepta las cookies.
 * El script cookies.js dispara el evento 'cookie-consent' con
 * detail.accepted = true/false.
 */

let analyticsLoaded = false;
function enableAnalytics() {
    if (!window.analyticsAllowed || analyticsLoaded) return;
    analyticsLoaded = true;
    window.dataLayer = window.dataLayer || [];
    window.gtag = function () { window.dataLayer.push(arguments); };
    window.va = function () { (window.vaq = window.vaq || []).push(arguments); };
    loadAnalytics();
}

function loadAnalytics() {
    for (const src of [
        'https://www.googletagmanager.com/gtag/js?id=G-QKRJPJPMF7',
        '/_vercel/insights/script.js'
    ]) {
        const script = document.createElement('script');
        script.src = src;
        script.async = true;
        script.onerror = () => console.warn('No se pudo cargar la analitica:', src);
        document.head.appendChild(script);
    }
    window.gtag('js', new Date());
    window.gtag('config', 'G-QKRJPJPMF7');
}

window.addEventListener('cookie-consent', enableAnalytics);
enableAnalytics();
