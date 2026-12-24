/**
 * sw.js — Service Worker · SR & SRA BURGER
 * SKILL-10: Cache estratégica para assets estáticos (Cache-First)
 *           y navegación HTML (Network-First con fallback).
 *
 * Versiona el cache incrementando CACHE_VERSION al desplegar cambios.
 */

const CACHE_VERSION = 'sr-v46';
const STATIC_CACHE  = `${CACHE_VERSION}-static`;
const IMAGE_CACHE   = `${CACHE_VERSION}-images`;

// Assets locales que se pre-cachean en el install
const PRECACHE_URLS = [
  '/paginaburger.html',
  '/codigosacc.html',
  '/codigoacc.html',
  '/Publicidad.html',
  '/js/script.js.backup',
  '/js/firebase-config.js',
  '/js/spa-router.js',
  '/js/sr-auth-modal.js',
  '/js/sr-shell.js',
  '/js/sr-image-fallback.js',
  '/js/sr-guest-address.js',
  '/js/sr-wa-tools.js',
  '/js/sr-address.js',
  '/js/sr-envios-app.js',
  '/styles/sr-ui.css',
  '/styles/variables.css',
];

// ── Install: pre-cachear assets estáticos ────────────────────────────────────
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(STATIC_CACHE)
      .then((cache) => cache.addAll(PRECACHE_URLS))
      .then(() => self.skipWaiting())
  );
});

// ── Activate: limpiar caches de versiones anteriores ─────────────────────────
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k.startsWith('sr-') && k !== STATIC_CACHE && k !== IMAGE_CACHE)
          .map((k) => caches.delete(k))
      )
    ).then(() => self.clients.claim())
  );
});

// ── Fetch ─────────────────────────────────────────────────────────────────────
self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);

  // No interceptar solicitudes cross-origin a Firebase/Auth/APIs
  if (
    url.hostname.includes('firestore.googleapis.com') ||
    url.hostname.includes('identitytoolkit.googleapis.com') ||
    url.hostname.includes('securetoken.googleapis.com') ||
    url.hostname.includes('mercadopago') ||
    url.pathname.startsWith('/api/')
  ) {
    return; // dejar que el navegador lo maneje
  }

  // Imágenes de Imgur → Cache-First con deduplicated IMAGE_CACHE
  // Fotos locales de productos (/img/...) → mismo cache de imágenes
  if (url.hostname === 'i.imgur.com' || (url.origin === self.location.origin && url.pathname.startsWith('/img/'))) {
    event.respondWith(_cacheFirst(request, IMAGE_CACHE));
    return;
  }

  // Assets estáticos locales → Cache-First
  if (
    request.destination === 'script' ||
    request.destination === 'style' ||
    request.destination === 'font' ||
    url.hostname.includes('cdnjs.cloudflare.com') ||
    url.hostname.includes('fonts.gstatic.com') ||
    url.hostname.includes('fonts.googleapis.com')
  ) {
    event.respondWith(_cacheFirst(request, STATIC_CACHE));
    return;
  }

  // Navegación HTML → Network-First con fallback a cache
  if (request.mode === 'navigate') {
    event.respondWith(_networkFirst(request, STATIC_CACHE));
    return;
  }
});

// ── Helpers ──────────────────────────────────────────────────────────────────

async function _cacheFirst(request, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(request);
  if (cached) return cached;
  try {
    const response = await fetch(request);
    if (response.ok) cache.put(request, response.clone());
    return response;
  } catch (_) {
    return cached || new Response('Sin conexión', { status: 503 });
  }
}

async function _networkFirst(request, cacheName) {
  const cache = await caches.open(cacheName);
  try {
    const response = await fetch(request);
    if (response.ok) cache.put(request, response.clone());
    return response;
  } catch (_) {
    return (await cache.match(request)) || new Response('Sin conexión', { status: 503 });
  }
}

// ── Avisos push de Control de envíos (los manda services/wa-envios-app.js) ──────
// El servidor repite el aviso cada 15 s hasta que el pedido tiene `pushAckAt`, que se
// escribe aquí al tocar la notificación (y en js/sr-envios-app.js al abrir el pedido desde ella).
const ORDERS_REST = 'https://firestore.googleapis.com/v1/projects/sr-sra-burger/databases/(default)/documents/orders';
const WEB_API_KEY = 'AIzaSyCf7-6oLHjpNgU1zr4qdTrOKuXGe1ht2Zs'; // la misma llave web pública de js/firebase-config.js

async function _ackOrder(orderId) {
  const params = `updateMask.fieldPaths=pushAckAt&currentDocument.exists=true&key=${WEB_API_KEY}`;
  try {
    await fetch(`${ORDERS_REST}/${encodeURIComponent(orderId)}?${params}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: { pushAckAt: { timestampValue: new Date().toISOString() } } }),
    });
  } catch (_) { /* sin señal: la app lo marca al abrirse */ }
}

async function _orderNotifications(orderId) {
  const all = await self.registration.getNotifications();
  return all.filter((n) => n.data && n.data.orderId === orderId);
}

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (_) {
    data = { body: event.data ? event.data.text() : '' };
  }
  const orderId = data.orderId || '';
  event.waitUntil((async () => {
    const previous = orderId ? await _orderNotifications(orderId).catch(() => []) : [];
    // Etiqueta distinta cada vez: el iPhone no vuelve a sonar si solo se reemplaza el aviso
    await self.registration.showNotification(data.title || 'Nuevo pedido', {
      body: data.body || 'Toca para verlo',
      icon: '/img/app/envios-192.png',
      badge: '/img/app/envios-192.png',
      tag: orderId ? `pedido-${orderId}-${Date.now()}` : 'pedido',
      renotify: true,
      requireInteraction: true,
      vibrate: [300, 120, 300, 120, 300],
      data: { url: data.url || '/controldeenvios.html', orderId },
    });
    previous.forEach((n) => n.close()); // que no se amontonen
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const { url = '/controldeenvios.html', orderId = '' } = event.notification.data || {};
  const openApp = async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const open = wins.find((w) => new URL(w.url).pathname === '/controldeenvios.html');
    if (open) {
      await open.focus();
      if (orderId) open.postMessage({ type: 'open-order', id: orderId });
      return;
    }
    await self.clients.openWindow(url);
  };
  const stopRepeating = async () => {
    if (!orderId) return;
    await Promise.all([
      _ackOrder(orderId),
      _orderNotifications(orderId).then((list) => list.forEach((n) => n.close())).catch(() => {}),
    ]);
  };
  event.waitUntil(Promise.all([openApp(), stopRepeating()]));
});
