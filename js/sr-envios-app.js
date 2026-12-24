/**
 * js/sr-envios-app.js — Control de envíos como app del celular.
 *
 * 1) App instalable: registra /sw.js y muestra cómo instalarla (Android: botón
 *    "Instalar"; iPhone: Compartir → Agregar a inicio).
 * 2) Avisos de pedidos nuevos: pide permiso, se suscribe a Web Push con la llave que
 *    publica el servidor de la Mac (Firestore push-config/web) y guarda la suscripción
 *    (firebasePushManager en js/firebase-config.js). Con la app abierta en segundo plano
 *    también avisa sola (notifyLocal).
 * 3) Confirmación por la API de Meta: "Confirmar pedido" guarda waConfirmPending y el
 *    servidor (services/wa-envios-app.js) manda el mensaje. Aquí se pinta en la tarjeta
 *    si ya se mandó, si va en camino o si falló (con botón para abrirlo en WhatsApp).
 *
 * Usa del script principal de controldeenvios.html: orders, escapeHtml, showNotification,
 * displayOrders, openOrderDetails.
 */
(function () {
  'use strict';

  const CONFIRM_TIMEOUT_MS = 60 * 1000;   // sin respuesta del servidor en 1 min → ofrecer WhatsApp
  const SENT_VISIBLE_MS = 20 * 60 * 1000; // "Confirmación enviada" se ve 20 min
  const SITE_ORIGIN = 'https://www.srsburger.com';

  const esc = (s) => (typeof escapeHtml === 'function' ? escapeHtml(String(s == null ? '' : s)) : String(s == null ? '' : s));
  const notify = (msg, type) => { try { showNotification(msg, type || 'success'); } catch (_) { console.log(msg); } };
  const findOrder = (id) => (typeof orders !== 'undefined' ? orders : []).find((o) => o.id === id);
  const toMs = (v) => {
    if (!v) return 0;
    if (typeof v.toDate === 'function') return v.toDate().getTime();
    if (typeof v === 'object' && v.seconds) return v.seconds * 1000;
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : 0;
  };

  const isStandalone = () => window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  const isIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

  // ── Service worker ───────────────────────────────────────────────────────
  let swReg = null;
  async function registerSW() {
    if (!('serviceWorker' in navigator) || location.protocol === 'file:') return null;
    try {
      swReg = await navigator.serviceWorker.register('/sw.js');
      return swReg;
    } catch (e) {
      console.warn('[App] No se pudo registrar el service worker:', e.message);
      return null;
    }
  }

  // ── Instalar ─────────────────────────────────────────────────────────────
  let deferredInstall = null;
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredInstall = e;
    refreshAppUi();
  });
  window.addEventListener('appinstalled', () => {
    deferredInstall = null;
    notify('App instalada. Ábrela desde la pantalla de inicio.', 'success');
    refreshAppUi();
  });

  async function installApp() {
    if (!deferredInstall) return;
    try {
      deferredInstall.prompt();
      await deferredInstall.userChoice;
    } catch (_) { /* el usuario cerró */ }
    deferredInstall = null;
    refreshAppUi();
  }

  // ── Notificaciones push ─────────────────────────────────────────────────
  function urlBase64ToUint8Array(base64) {
    const pad = '='.repeat((4 - (base64.length % 4)) % 4);
    const raw = atob((base64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(raw, (c) => c.charCodeAt(0));
  }

  async function waitForPushManager() {
    for (let i = 0; i < 40 && !window.firebasePushManager; i++) await new Promise((r) => setTimeout(r, 150));
    return window.firebasePushManager || null;
  }

  let pushState = 'unknown'; // unknown | on | off | denied | unsupported | no-key | ios-install
  async function readPushState() {
    if (!pushSupported()) { pushState = isIOS() && !isStandalone() ? 'ios-install' : 'unsupported'; return pushState; }
    if (Notification.permission === 'denied') { pushState = 'denied'; return pushState; }
    const reg = swReg || (await navigator.serviceWorker.getRegistration('/'));
    const sub = reg ? await reg.pushManager.getSubscription() : null;
    pushState = sub && Notification.permission === 'granted' ? 'on' : 'off';
    return pushState;
  }

  async function enablePush() {
    try {
      if (!pushSupported()) { notify(isIOS() ? 'En iPhone primero instala la app (Compartir → Agregar a inicio) y ábrela desde ahí.' : 'Este navegador no permite avisos.', 'error'); return; }
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') { notify('Sin permiso no pueden llegar avisos. Actívalo en los ajustes del navegador.', 'error'); await readPushState(); refreshAppUi(); return; }
      const reg = swReg || (await registerSW());
      if (!reg) throw new Error('No se pudo preparar la app');
      const mgr = await waitForPushManager();
      if (!mgr) throw new Error('Firebase no está listo');
      const publicKey = await mgr.getPublicKey();
      if (!publicKey) {
        pushState = 'no-key';
        notify('Falta que el servidor de WhatsApp (la Mac) tenga la versión nueva encendida.', 'error');
        refreshAppUi();
        return;
      }
      let sub = await reg.pushManager.getSubscription();
      const sameKey = sub && sub.options && sub.options.applicationServerKey
        && btoa(String.fromCharCode(...new Uint8Array(sub.options.applicationServerKey))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') === publicKey;
      if (sub && !sameKey) { await sub.unsubscribe().catch(() => {}); sub = null; }
      if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(publicKey) });
      const device = `${isIOS() ? 'iPhone' : /android/i.test(navigator.userAgent) ? 'Android' : 'Computadora'}${isStandalone() ? ' (app)' : ''}`;
      await mgr.saveSubscription(sub, device);
      pushState = 'on';
      notify('Avisos activados: te llegará una notificación con cada pedido nuevo.', 'success');
    } catch (e) {
      console.error('[App] Avisos:', e);
      notify('No se pudieron activar los avisos: ' + (e.message || e), 'error');
    }
    refreshAppUi();
  }

  async function disablePush() {
    try {
      const reg = swReg || (await navigator.serviceWorker.getRegistration('/'));
      const sub = reg ? await reg.pushManager.getSubscription() : null;
      if (sub) {
        const mgr = await waitForPushManager();
        if (mgr) await mgr.removeSubscription(sub.endpoint).catch(() => {});
        await sub.unsubscribe();
      }
      pushState = 'off';
      notify('Avisos apagados en este dispositivo.', 'success');
    } catch (e) {
      notify('No se pudieron apagar los avisos.', 'error');
    }
    refreshAppUi();
  }

  async function testNotification() {
    try {
      if (!('Notification' in window) || Notification.permission !== 'granted') { notify('Primero activa los avisos.', 'error'); return; }
      const reg = swReg || (await navigator.serviceWorker.getRegistration('/'));
      if (!reg) throw new Error('sin service worker');
      await reg.showNotification('Prueba de aviso 🍔', { body: 'Así te llegarán los pedidos nuevos.', icon: '/img/app/envios-192.png', badge: '/img/app/envios-192.png', tag: 'prueba' });
    } catch (e) {
      notify('No se pudo mostrar el aviso de prueba.', 'error');
    }
  }

  /** Aviso del sistema cuando la app está abierta pero en segundo plano. */
  async function notifyLocal(list) {
    if (!document.hidden || !('Notification' in window) || Notification.permission !== 'granted') return;
    const reg = swReg || (await navigator.serviceWorker.getRegistration('/').catch(() => null));
    if (!reg) return;
    for (const o of (list || []).slice(0, 3)) {
      const num = String(o.orderNumber || '').split('-').pop();
      const name = (o.customer && o.customer.name) || '';
      reg.showNotification('Nuevo pedido', {
        body: [num ? '#' + num : '', name, Number(o.total) > 0 ? '$' + Number(o.total).toLocaleString('es-MX') : ''].filter(Boolean).join(' · ') || 'Toca para verlo',
        icon: '/img/app/envios-192.png',
        badge: '/img/app/envios-192.png',
        tag: `pedido-${o.id}`,
        data: { url: `/controldeenvios.html#pedido-${o.id}`, orderId: o.id },
      }).catch(() => {});
    }
  }

  /**
   * La Mac repite el aviso hasta que el pedido tiene pushAckAt. Se marca al ver el pedido en
   * la app instalada en un celular; una pantalla fija de cocina o PC no apaga los avisos.
   */
  const isPhoneApp = () => isStandalone() && (isIOS() || /android/i.test(navigator.userAgent));
  const acked = new Set();
  async function ackVisibleOrders() {
    if (document.hidden || !isPhoneApp() || !window.firebaseOrderManager) return;
    const list = (typeof orders !== 'undefined' ? orders : [])
      .filter((o) => String(o.status || '').toLowerCase() === 'pending' && !o.confirmed && !o.pushAckAt && !acked.has(o.id));
    for (const o of list) {
      acked.add(o.id);
      try {
        await window.firebaseOrderManager.updateOrder(o.id, { pushAckAt: new Date().toISOString() });
      } catch (_) {
        acked.delete(o.id); // se reintenta en la siguiente vuelta
      }
    }
    if (!list.length || !swReg) return;
    const shown = await swReg.getNotifications().catch(() => []);
    shown.filter((n) => n.data && list.some((o) => o.id === n.data.orderId)).forEach((n) => n.close());
  }
  document.addEventListener('visibilitychange', ackVisibleOrders);

  // ── ¿El servidor de la Mac está vivo? (latido en push-config/web cada 5 min) ──
  const SERVER_FRESH_MS = 12 * 60 * 1000;
  let serverReady = false;
  async function refreshServerStatus() {
    try {
      const mgr = await waitForPushManager();
      if (!mgr || typeof mgr.getServerStatus !== 'function') { serverReady = false; return; }
      const st = await mgr.getServerStatus();
      serverReady = !!(st.publicKey && st.heartbeatAt && Date.now() - toMs(st.heartbeatAt) < SERVER_FRESH_MS);
    } catch (_) {
      serverReady = false;
    }
  }

  // ── Abrir un pedido desde la notificación (#pedido-<id>) ─────────────────
  function openOrderFromHash() {
    const m = /^#pedido-(.+)$/.exec(location.hash || '');
    if (!m) return;
    const id = decodeURIComponent(m[1]);
    let tries = 0;
    const attempt = () => {
      if (findOrder(id) && typeof openOrderDetails === 'function') {
        openOrderDetails(id);
        history.replaceState(null, '', location.pathname + location.search);
      } else if (tries++ < 40) {
        setTimeout(attempt, 250);
      }
    };
    attempt();
  }
  window.addEventListener('hashchange', openOrderFromHash);
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', (e) => {
      if (e.data && e.data.type === 'open-order' && e.data.id) {
        location.hash = `pedido-${e.data.id}`;
      }
    });
  }

  // ── Confirmación por la API (estado en la tarjeta) ──────────────────────
  function confirmMessageText(order) {
    const name = (order.customer && order.customer.name) ? String(order.customer.name) : '';
    const num = order.orderNumber ? String(order.orderNumber) : '';
    const lines = [`Hola${name ? ' ' + name : ''} ✅`, 'Recibimos tu pedido. En unos momentos lo empezaremos a preparar. 🍔🔥'];
    if (num) {
      const origin = (location.origin && location.origin.startsWith('http')) ? location.origin : SITE_ORIGIN;
      lines.push(`\n*Número de orden:* ${num}`, '\n📦 *Rastrea tu pedido:*', `${origin}/tuenvio.html?order=${encodeURIComponent(num)}`);
    }
    return lines.join('\n');
  }

  function renderConfirmMsgStrip(order) {
    if (!order || !order.confirmed) return '';
    const id = esc(order.id);
    const sentMs = toMs(order.waConfirmSentAt);
    if (sentMs) {
      if (Date.now() - sentMs > SENT_VISIBLE_MS) return '';
      return `<div class="kds-wa kds-confirm-msg"><div class="kds-wa-line"><i class="fab fa-whatsapp"></i><span>Confirmación enviada al cliente</span></div></div>`;
    }
    if (order.waConfirmPending) {
      const late = Date.now() - toMs(order.waConfirmRequestedAt) > CONFIRM_TIMEOUT_MS;
      if (!late) {
        return `<div class="kds-wa kds-confirm-msg"><div class="kds-wa-line"><i class="fas fa-spinner fa-spin"></i><span>Mandando la confirmación por WhatsApp…</span></div></div>`;
      }
      return `<div class="kds-wa kds-confirm-msg is-warn" onclick="event.stopPropagation()">
          <div class="kds-wa-line"><i class="fas fa-triangle-exclamation"></i><span>El servidor de WhatsApp no responde</span></div>
          <button type="button" class="kds-confirm-fallback" onclick="openConfirmWhatsApp('${id}')"><i class="fab fa-whatsapp"></i>Mandarlo desde WhatsApp</button>
        </div>`;
    }
    if (order.waConfirmError && !order.waConfirmManualAt) {
      return `<div class="kds-wa kds-confirm-msg is-warn" onclick="event.stopPropagation()">
          <div class="kds-wa-line"><i class="fas fa-triangle-exclamation"></i><span>No se mandó la confirmación: ${esc(order.waConfirmError)}</span></div>
          <div class="kds-confirm-row">
            <button type="button" class="kds-confirm-fallback" onclick="openConfirmWhatsApp('${id}')"><i class="fab fa-whatsapp"></i>Abrir WhatsApp</button>
            <button type="button" class="kds-confirm-fallback ghost" onclick="retryConfirmMessage('${id}')"><i class="fas fa-rotate-right"></i>Reintentar</button>
          </div>
        </div>`;
    }
    return '';
  }

  // Repintar cuando se cumple el minuto de espera (para mostrar el botón de respaldo)
  let checkTimer = null;
  function scheduleConfirmMsgCheck() {
    clearTimeout(checkTimer);
    checkTimer = setTimeout(() => { try { displayOrders(); } catch (_) {} }, CONFIRM_TIMEOUT_MS + 1500);
  }

  async function updateOrder(id, data) {
    const order = findOrder(id);
    if (order) Object.assign(order, data);
    try { displayOrders(); } catch (_) {}
    if (window.firebaseOrderManager) await window.firebaseOrderManager.updateOrder(id, data);
  }

  function openConfirmWhatsApp(id) {
    const order = findOrder(id);
    if (!order) return;
    let phone = String((order.customer && order.customer.phone) || '').replace(/\D/g, '');
    if (!phone && order.waJid) phone = String(order.waJid).split('@')[0];
    if (!phone) { notify('El pedido no tiene teléfono', 'error'); return; }
    window.open(`https://wa.me/${phone}?text=${encodeURIComponent(confirmMessageText(order))}`, '_blank');
    updateOrder(id, { waConfirmPending: false, waConfirmManualAt: new Date().toISOString() }).catch(() => {});
  }

  function retryConfirmMessage(id) {
    updateOrder(id, { waConfirmPending: true, waConfirmRequestedAt: new Date().toISOString(), waConfirmError: null })
      .then(() => notify('Reintentando por WhatsApp…', 'success'))
      .catch(() => notify('No se pudo reintentar', 'error'));
    scheduleConfirmMsgCheck();
  }

  // ── Botón "App" en la barra y su ventana ────────────────────────────────
  function injectStyles() {
    const css = `
      .kds-confirm-msg.is-warn { border-color: rgba(251, 191, 36, 0.55); background: rgba(69, 26, 3, 0.55); }
      .kds-confirm-msg.is-warn .kds-wa-line { color: #fde68a; }
      .kds-confirm-row { display: flex; gap: 0.35rem; }
      .kds-confirm-fallback { margin-top: 0.35rem; flex: 1; display: inline-flex; align-items: center; justify-content: center; gap: 0.35rem; min-height: 2.4rem; padding: 0 0.7rem; border-radius: 9999px; background: #16a34a; color: #fff; font-weight: 800; font-size: 0.75rem; transition: all 200ms ease; }
      .kds-confirm-fallback:hover { background: #22c55e; }
      .kds-confirm-fallback:active { transform: scale(0.96); }
      .kds-confirm-fallback:focus-visible { outline: 3px solid #fde047; outline-offset: 2px; }
      .kds-confirm-fallback.ghost { background: transparent; border: 1px solid rgba(253, 230, 138, 0.5); color: #fde68a; }
      .kds-confirm-fallback.ghost:hover { background: rgba(253, 230, 138, 0.12); }
      #kds-app-btn { position: relative; }
      #kds-app-btn .kds-app-dot { position: absolute; top: -2px; right: -2px; width: 0.6rem; height: 0.6rem; border-radius: 9999px; background: #ef4444; border: 2px solid #0f172a; }
      .kds-app-list { display: flex; flex-direction: column; gap: 0.75rem; padding: 1rem; }
      .kds-app-item { border: 1px solid var(--kds-line, #334155); border-radius: 1rem; padding: 0.85rem; background: rgba(30, 41, 59, 0.55); }
      .kds-app-item h3 { margin: 0; font-family: 'Poppins', sans-serif; font-weight: 800; font-size: 0.8rem; display: flex; align-items: center; gap: 0.5rem; }
      .kds-app-item p { margin: 0.3rem 0 0; color: #cbd5e1; font-size: 0.72rem; line-height: 1.5; }
      .kds-app-item .ok { color: #86efac; font-weight: 700; }
      .kds-app-item .warn { color: #fde68a; font-weight: 700; }
      .kds-app-actions { display: flex; flex-wrap: wrap; gap: 0.5rem; margin-top: 0.6rem; }
      .kds-app-actions button { display: inline-flex; align-items: center; gap: 0.4rem; min-height: 2.6rem; padding: 0 1rem; border-radius: 9999px; font-weight: 800; font-size: 0.72rem; background: #16a34a; color: #fff; transition: all 200ms ease; }
      .kds-app-actions button:hover { background: #22c55e; }
      .kds-app-actions button:active { transform: scale(0.96); }
      .kds-app-actions button:focus-visible { outline: 3px solid #fde047; outline-offset: 2px; }
      .kds-app-actions button.ghost { background: transparent; border: 1px solid #475569; color: #e2e8f0; }
      .kds-app-actions button.ghost:hover { background: rgba(51, 65, 85, 0.6); }
    `;
    const style = document.createElement('style');
    style.textContent = css;
    document.head.appendChild(style);
  }

  function injectButton() {
    const bar = document.querySelector('.kds-toolbar-right');
    if (!bar || document.getElementById('kds-app-btn')) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'kds-app-btn';
    btn.className = 'kds-tool';
    btn.title = 'App del celular y avisos de pedidos';
    btn.setAttribute('aria-label', 'App del celular y avisos de pedidos');
    btn.innerHTML = '<i class="fas fa-mobile-screen-button"></i><span class="kds-app-dot hidden"></span>';
    btn.addEventListener('click', openAppSheet);
    const sound = document.getElementById('kds-sound-btn');
    if (sound && sound.parentNode === bar) sound.insertAdjacentElement('afterend', btn);
    else bar.appendChild(btn);

    const sheet = document.createElement('div');
    sheet.id = 'kds-app-sheet';
    sheet.className = 'kds-sheet hidden';
    sheet.setAttribute('role', 'dialog');
    sheet.setAttribute('aria-modal', 'true');
    sheet.setAttribute('aria-label', 'App del celular');
    sheet.innerHTML = '<div class="kds-sheet-backdrop" data-close></div><div class="kds-sheet-panel" id="kds-app-panel"></div>';
    sheet.addEventListener('click', (e) => {
      const t = e.target.closest('[data-close],[data-act]');
      if (!t) return;
      if (t.hasAttribute('data-close')) { closeAppSheet(); return; }
      const act = t.getAttribute('data-act');
      if (act === 'install') installApp();
      if (act === 'push-on') enablePush();
      if (act === 'push-off') disablePush();
      if (act === 'push-test') testNotification();
    });
    document.body.appendChild(sheet);
  }

  function openAppSheet() {
    const sheet = document.getElementById('kds-app-sheet');
    if (!sheet) return;
    sheet.classList.remove('hidden');
    document.body.classList.add('kds-sheet-open');
    refreshAppUi();
    readPushState().then(() => refreshAppUi(), () => refreshAppUi());
  }
  function closeAppSheet() {
    const sheet = document.getElementById('kds-app-sheet');
    if (sheet) sheet.classList.add('hidden');
    document.body.classList.remove('kds-sheet-open');
  }
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeAppSheet(); });

  function installBlock() {
    if (isStandalone()) return '<p class="ok"><i class="fas fa-circle-check"></i> Ya la tienes instalada.</p>';
    if (deferredInstall) return '<p>Queda como app en tu pantalla de inicio, sin barra del navegador.</p><div class="kds-app-actions"><button type="button" data-act="install"><i class="fas fa-download"></i>Instalar app</button></div>';
    if (isIOS()) return '<p>En Safari toca <b>Compartir</b> <i class="fas fa-arrow-up-from-bracket"></i> y luego <b>Agregar a inicio</b>. Después ábrela desde el ícono.</p>';
    return '<p>En Chrome toca el menú <b>⋮</b> y luego <b>Instalar app</b> o <b>Agregar a la pantalla de inicio</b>.</p>';
  }

  function pushBlock() {
    const testBtn = '<button type="button" class="ghost" data-act="push-test"><i class="fas fa-bell"></i>Probar aviso</button>';
    switch (pushState) {
      case 'on':
        return `<p class="ok"><i class="fas fa-circle-check"></i> Activados en este dispositivo.</p><p>Con cada pedido nuevo te llega un aviso que se repite cada 30 segundos hasta que lo abres, aunque la app esté cerrada (la Mac del bot debe estar encendida).</p><div class="kds-app-actions">${testBtn}<button type="button" class="ghost" data-act="push-off"><i class="fas fa-bell-slash"></i>Apagar</button></div>`;
      case 'denied':
        return '<p class="warn">Los avisos están bloqueados. Actívalos en Ajustes → Notificaciones del navegador o de la app, y vuelve aquí.</p>';
      case 'ios-install':
        return '<p class="warn">En iPhone los avisos solo funcionan con la app instalada. Instálala arriba y ábrela desde el ícono.</p>';
      case 'unsupported':
        return '<p class="warn">Este navegador no permite avisos. Usa Chrome en Android o Safari en iPhone.</p>';
      case 'no-key':
        return '<p class="warn">El servidor de WhatsApp (la Mac) todavía no tiene la versión nueva. Cuando la tenga, toca Activar otra vez.</p><div class="kds-app-actions"><button type="button" data-act="push-on"><i class="fas fa-bell"></i>Activar avisos</button></div>';
      default:
        return '<p>Recibe una notificación con sonido cada vez que entra un pedido, aunque tengas el celular bloqueado.</p><div class="kds-app-actions"><button type="button" data-act="push-on"><i class="fas fa-bell"></i>Activar avisos</button></div>';
    }
  }

  function refreshAppUi() {
    const dot = document.querySelector('#kds-app-btn .kds-app-dot');
    if (dot) dot.classList.toggle('hidden', pushState === 'on' || pushState === 'unsupported' || pushState === 'unknown');
    const panel = document.getElementById('kds-app-panel');
    if (!panel) return;
    panel.innerHTML = `
      <div class="kds-sheet-head">
        <div class="min-w-0">
          <div class="kds-order-no">Control de envíos</div>
          <div class="kds-sheet-title">App del celular</div>
        </div>
        <button type="button" class="kds-tool" data-close aria-label="Cerrar"><i class="fas fa-xmark"></i></button>
      </div>
      <div class="kds-sheet-body">
        <div class="kds-app-list">
          <section class="kds-app-item"><h3><i class="fas fa-mobile-screen-button"></i>Instalar en el celular</h3>${installBlock()}</section>
          <section class="kds-app-item"><h3><i class="fas fa-bell"></i>Avisos de pedidos nuevos</h3>${pushBlock()}</section>
          <section class="kds-app-item"><h3><i class="fab fa-whatsapp"></i>Confirmar sin abrir WhatsApp</h3>
            <p>Al tocar <b>Confirmar pedido</b>, el mensaje al cliente sale solo desde el número del negocio. Si la Mac del bot está apagada, se abre WhatsApp como antes. Si no sale (por ejemplo, el cliente no ha escrito en 24 h), la tarjeta te ofrece mandarlo desde WhatsApp.</p>
          </section>
        </div>
      </div>`;
  }

  // ── Arranque ─────────────────────────────────────────────────────────────
  function init() {
    injectStyles();
    injectButton();
    registerSW().then(() => readPushState()).then(refreshAppUi).catch(() => {});
    refreshServerStatus();
    setInterval(refreshServerStatus, 2 * 60 * 1000);
    setInterval(ackVisibleOrders, 3000);
    openOrderFromHash();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  window.srEnviosApp = { notifyLocal, enablePush, installApp, openAppSheet, isServerReady: () => serverReady };
  window.renderConfirmMsgStrip = renderConfirmMsgStrip;
  window.scheduleConfirmMsgCheck = scheduleConfirmMsgCheck;
  window.openConfirmWhatsApp = openConfirmWhatsApp;
  window.retryConfirmMessage = retryConfirmMessage;
})();
