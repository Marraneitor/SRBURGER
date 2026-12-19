/**
 * js/sr-wa-tools.js — Herramientas de WhatsApp para Control de envíos.
 *
 * 1) Pedidos del bot de WhatsApp (source === 'whatsapp-bot'):
 *    panel del pedido (renderWaBotPanel) y casilla del costo de envío junto a los
 *    botones (renderWaShippingBox). Al pulsar "Enviar" se guarda `waShippingFee` en
 *    el pedido; el bot (servidor local) le escribe al cliente el total con envío y
 *    le pregunta si confirma; después, cómo paga.
 * 2) "Enviar ticket": dibuja un ticket con logo y lo manda por WhatsApp al cliente
 *    (servidor local). Si el servidor no está, lo comparte/descarga como imagen.
 *
 * Usa del script principal de controldeenvios.html: orders, escapeHtml,
 * showNotification, viewLocation, WA_LOCAL_BASE.
 */
(function () {
  'use strict';

  const TICKET_LOGO = 'img/logo-srsburger.jpg';
  const BUSINESS_NAME = 'SR & SRA BURGER';

  const money = (n) => '$' + Number(n || 0).toLocaleString('es-MX', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
  const findOrder = (id) => (typeof orders !== 'undefined' ? orders : []).find((o) => o.id === id);
  const notify = (msg, type) => { try { showNotification(msg, type || 'success'); } catch (_) { console.log(msg); } };
  const esc = (s) => (typeof escapeHtml === 'function' ? escapeHtml(String(s == null ? '' : s)) : String(s == null ? '' : s));

  function businessName() {
    try {
      const cfg = (typeof getRuntimeRestaurantConfig === 'function') ? getRuntimeRestaurantConfig() : null;
      return String((cfg && cfg.name) || BUSINESS_NAME);
    } catch (_) { return BUSINESS_NAME; }
  }

  function orderTotals(order) {
    const subtotal = Number(order.subtotal || 0) || (order.items || []).reduce((s, it) => s + Number(it.price || 0), 0);
    const fee = Number(order.deliveryFee || order.deliveryCost || 0) || 0;
    const discount = Number(order.discountAmount || 0) || 0;
    const stored = Number(order.total || 0);
    const total = stored > 0 ? stored : Math.max(0, subtotal - discount + fee);
    return { subtotal, fee, discount, total };
  }

  // ── 1) Panel de pedidos del bot ─────────────────────────────────────────
  // Lo que se va tecleando en cada casilla de envío. La página vuelve a pintar todas las
  // tarjetas cuando cambia cualquier pedido; sin esto se borraría lo escrito a medias.
  const feeDrafts = new Map();

  function rememberBotFee(orderId, value) {
    // Vacío también cuenta: si borró la casilla para corregir, no debe reaparecer lo guardado
    feeDrafts.set(orderId, String(value == null ? '' : value).replace(/[^\d.]/g, '').slice(0, 7));
  }

  /**
   * Si se estaba escribiendo en la casilla cuando la página la volvió a pintar, regresa el cursor
   * al final de lo escrito. Si no se puede, borra lo que iba: mejor volver a teclearlo que mandar
   * una cifra a medias.
   */
  function keepFeeFocus(orderId) {
    if (typeof document === 'undefined') return;
    const id = `wa-fee-${orderId}`;
    const active = document.activeElement;
    if (!active || active.id !== id) return;
    const restore = () => {
      const el = document.getElementById(id);
      if (!el || el === document.activeElement) return;
      el.focus({ preventScroll: true });
      if (document.activeElement === el) {
        const v = el.value; el.value = ''; el.value = v; // deja el cursor al final
      } else {
        feeDrafts.delete(orderId);
        el.value = '';
      }
    };
    Promise.resolve().then(restore);
    setTimeout(restore, 0);
  }

  /** En qué va el cliente después de recibir el total: confirmar el pedido → decir cómo paga. */
  function botStatusHtml(order) {
    let statusHtml;
    if (order.paymentMethod && order.paymentMethod !== 'Por confirmar') {
      statusHtml = `<div class="mt-1 text-sm text-slate-200"><i class="fa-solid fa-wallet mr-1 text-green-300"></i>Pago: <b>${esc(order.paymentMethod)}</b>${order.cashAmount ? ` · paga con ${money(order.cashAmount)} · cambio ${money(order.changeAmount)}` : ''}</div>`;
    } else if (order.waConfirmedAt) {
      statusHtml = '<div class="mt-1 text-xs text-slate-300"><i class="fa-solid fa-circle-check mr-1 text-emerald-300"></i>El cliente confirmó su pedido. Esperando que diga cómo paga…</div>';
    } else {
      statusHtml = '<div class="mt-1 text-xs text-slate-400">Esperando que el cliente confirme su pedido…</div>';
    }
    // El bot pidió ayuda de una persona en este pedido (ej. el cliente quiere cambiar algo)
    const helpHtml = order.waNeedsHuman
      ? `<div class="mt-2 text-xs font-semibold text-amber-300"><i class="fa-solid fa-triangle-exclamation mr-1"></i>${esc(order.waNeedsHuman)}</div>`
      : '';
    return `
        <div class="flex items-center gap-2 text-sm font-semibold text-emerald-300">
          <i class="fa-solid fa-circle-check text-base"></i>
          Envío ${money(order.waShippingFee)} enviado al cliente · Total ${money(orderTotals(order).total)}
        </div>
        ${statusHtml}${helpHtml}`;
  }

  /** Casilla del costo de envío + botón Enviar (mientras el bot no se lo haya mandado al cliente). */
  function feeFormHtml(order) {
    const requested = order.waShippingFee != null;
    const saved = requested ? Number(order.waShippingFee) : '';
    const draft = feeDrafts.get(order.id);
    const feeVal = draft != null ? draft : saved;
    keepFeeFocus(order.id);
    return `
        <label for="wa-fee-${order.id}" class="block text-xs font-semibold uppercase tracking-wider text-slate-300 mb-1">Costo de envío</label>
        <div class="flex gap-2">
          <div class="relative flex-1 min-w-0">
            <span class="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 font-bold">$</span>
            <input id="wa-fee-${order.id}" type="number" inputmode="numeric" min="0" step="5" value="${esc(feeVal)}"
              placeholder="60" class="w-full pl-7 pr-3 py-3 rounded-2xl bg-slate-900 border border-slate-600 text-slate-100 text-lg font-bold focus:outline-none focus-visible:ring-2 focus-visible:ring-green-500"
              oninput="rememberBotFee('${order.id}', this.value)"
              onkeydown="if(event.key==='Enter'){sendBotShipping('${order.id}')}">
          </div>
          <button type="button" onclick="sendBotShipping('${order.id}')" data-wa-ship-btn="${order.id}"
            class="shrink-0 px-5 py-3 rounded-full font-bold text-white bg-green-600 hover:bg-green-500 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-green-300 transition-all duration-200 shadow-md">
            <i class="fa-solid fa-paper-plane mr-1"></i> Enviar
          </button>
        </div>
        ${requested ? `<div class="mt-2 text-xs text-amber-300"><i class="fa-solid fa-clock mr-1"></i>Guardado (${money(saved)}). El bot se lo manda al cliente en unos segundos; necesita el servidor de WhatsApp encendido.</div>` : '<div class="mt-2 text-xs text-slate-400">El cliente recibe el total con envío y el bot le pregunta si confirma su pedido.</div>'}`;
  }

  /**
   * Casilla del costo de envío para ponerla junto a los botones del pedido (Ver en Maps, Marcar
   * como listo…). Solo sale en pedidos del bot. Ya enviado, queda una línea de confirmación.
   */
  function renderWaShippingBox(order) {
    if (!order || order.source !== 'whatsapp-bot') return '';
    if (order.waShippingSentAt) feeDrafts.delete(order.id);
    const inner = order.waShippingSentAt
      ? `<div class="flex items-center gap-2 text-sm font-semibold text-emerald-300"><i class="fa-solid fa-circle-check text-base"></i>Envío ${money(order.waShippingFee)} enviado al cliente</div>`
      : feeFormHtml(order);
    return `
      <div class="rounded-2xl border border-green-500/40 bg-green-950/40 p-3 shadow-sm text-left" data-wa-ship-box="${order.id}" onclick="event.stopPropagation()">
        ${inner}
      </div>`;
  }

  /**
   * Panel del pedido del bot: de dónde viene, total sin envío, dirección y en qué va el cliente.
   * Trae también "Ver en Maps" y la casilla de envío, salvo con { shippingBox: false }, que es
   * para las páginas que ponen la casilla junto a sus botones con renderWaShippingBox(order).
   */
  function renderWaBotPanel(order, opts) {
    if (!order || order.source !== 'whatsapp-bot') return '';
    const withBox = !(opts && opts.shippingBox === false);
    const { subtotal } = orderTotals(order);
    const address = (order.customer && order.customer.address) || '';
    const sent = !!order.waShippingSentAt;
    if (sent) feeDrafts.delete(order.id);

    const mapsHtml = withBox ? `
        <button type="button" onclick="viewLocation('${order.id}')"
          class="w-full mb-3 py-3 rounded-full font-bold text-white bg-blue-600 hover:bg-blue-500 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-300 transition-all duration-200 shadow-md">
          <i class="fa-solid fa-route mr-2 text-lg"></i>Ver en Maps (ruta y distancia)
        </button>` : '';
    let bottomHtml = '';
    if (sent) bottomHtml = botStatusHtml(order);
    else if (withBox) bottomHtml = feeFormHtml(order);
    else if (order.waShippingFee == null) bottomHtml = '<div class="text-xs text-slate-400"><i class="fa-solid fa-truck-fast mr-1"></i>Falta poner el costo de envío (junto a los botones del pedido).</div>';

    return `
      <div class="mb-4 rounded-2xl border border-green-500/40 bg-green-950/40 p-4 shadow-sm" onclick="event.stopPropagation()">
        <div class="flex items-center justify-between gap-2 mb-2">
          <span class="inline-flex items-center gap-1 px-3 py-1 rounded-full text-xs font-semibold uppercase tracking-wider bg-green-900/60 text-green-200">
            <i class="fa-brands fa-whatsapp text-sm"></i> Pedido por WhatsApp
          </span>
          <span class="text-sm text-slate-300">Sin envío: <b class="text-slate-100">${money(subtotal)}</b></span>
        </div>
        <div class="text-sm text-slate-200${mapsHtml || bottomHtml ? ' mb-3' : ''}"><i class="fa-solid fa-location-dot text-green-300 mr-1"></i>${esc(address) || '<span class="text-slate-400">Sin dirección</span>'}</div>${mapsHtml}
        ${bottomHtml}
      </div>`;
  }

  async function sendBotShipping(orderId) {
    const order = findOrder(orderId);
    if (!order) return;
    const input = document.getElementById(`wa-fee-${orderId}`);
    const raw = input ? String(input.value || '').trim() : '';
    const fee = Number(raw);
    if (raw === '' || !isFinite(fee) || fee < 0 || fee > 2000) {
      notify('Escribe el costo de envío (ej. 60)', 'error');
      if (input) input.focus();
      return;
    }
    const { subtotal, discount } = orderTotals({ ...order, total: 0, deliveryFee: 0 });
    const total = Math.max(0, Number((subtotal - discount + fee).toFixed(2)));
    const btn = document.querySelector(`[data-wa-ship-btn="${orderId}"]`);
    if (btn) { btn.disabled = true; btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i>'; }
    try {
      if (!window.firebaseOrderManager || typeof window.firebaseOrderManager.updateOrder !== 'function') throw new Error('Firebase no disponible');
      await window.firebaseOrderManager.updateOrder(orderId, {
        deliveryFee: fee,
        total,
        waShippingFee: fee,
        waShippingRequestedAt: new Date().toISOString(),
      });
      feeDrafts.delete(orderId);
      notify(`Envío ${money(fee)} guardado. Total ${money(total)}. El bot avisa al cliente.`, 'success');
    } catch (e) {
      console.error('[Envío bot]', e);
      notify('No se pudo guardar el envío: ' + (e.message || e), 'error');
      if (btn) { btn.disabled = false; btn.innerHTML = '<i class="fa-solid fa-paper-plane mr-1"></i> Enviar'; }
    }
  }

  // ── 2) Ticket virtual ───────────────────────────────────────────────────
  function loadImage(src) {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => resolve(null);
      img.src = src;
    });
  }

  function wrapText(ctx, text, maxWidth) {
    const words = String(text || '').split(/\s+/).filter(Boolean);
    const lines = [];
    let line = '';
    for (const w of words) {
      const test = line ? line + ' ' + w : w;
      if (ctx.measureText(test).width > maxWidth && line) { lines.push(line); line = w; }
      else line = test;
    }
    if (line) lines.push(line);
    return lines;
  }

  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  async function buildTicketCanvas(order) {
    try { if (document.fonts && document.fonts.ready) await document.fonts.ready; } catch (_) {}
    const logo = await loadImage(TICKET_LOGO);
    const W = 720;
    const PAD = 48;
    const inner = W - PAD * 2;
    const HEAD = 'Poppins, Inter, Arial, sans-serif';
    const BODY = 'Inter, Arial, sans-serif';
    const customer = order.customer || {};
    const items = Array.isArray(order.items) ? order.items : [];
    const t = orderTotals(order);
    const number = order.orderNumber || String(order.id || '').slice(-6).toUpperCase();
    let fecha = '';
    try {
      const d = order.timestamp ? new Date(order.timestamp) : new Date();
      fecha = d.toLocaleString('es-MX', { timeZone: 'America/Mexico_City', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true });
    } catch (_) {}

    // Medir primero (alto dinámico)
    const measure = document.createElement('canvas').getContext('2d');
    measure.font = `500 22px ${BODY}`;
    const rows = items.map((it) => {
      const name = `${Number(it.quantity || 1)}x ${it.name || ''}`;
      measure.font = `600 24px ${BODY}`;
      const nameLines = wrapText(measure, name, inner - 150);
      measure.font = `400 19px ${BODY}`;
      const custLines = it.customizations ? wrapText(measure, it.customizations, inner - 150) : [];
      return { nameLines, custLines, price: Number(it.price || 0) };
    });
    const headerH = 330;
    const infoH = 150;
    const itemsH = rows.reduce((s, r) => s + r.nameLines.length * 32 + r.custLines.length * 26 + 18, 0);
    const totalsH = 60 + (t.discount > 0 ? 40 : 0) + 40 + 40 + 90;
    const footH = 150;
    const H = headerH + infoH + itemsH + totalsH + footH;

    const canvas = document.createElement('canvas');
    const scale = 1.5;
    canvas.width = W * scale;
    canvas.height = H * scale;
    const ctx = canvas.getContext('2d');
    ctx.scale(scale, scale);

    // Fondo
    ctx.fillStyle = '#F1F5F9';
    ctx.fillRect(0, 0, W, H);
    roundRect(ctx, 16, 16, W - 32, H - 32, 28);
    ctx.fillStyle = '#FFFFFF';
    ctx.fill();

    // Encabezado oscuro con logo
    ctx.save();
    roundRect(ctx, 16, 16, W - 32, headerH - 16, 28);
    ctx.clip();
    const grad = ctx.createLinearGradient(0, 16, 0, headerH);
    grad.addColorStop(0, '#3B0F0A');
    grad.addColorStop(1, '#0B1220');
    ctx.fillStyle = grad;
    ctx.fillRect(16, 16, W - 32, headerH - 16);
    ctx.restore();
    if (logo) {
      const lh = 210;
      const lw = (logo.width / logo.height) * lh;
      ctx.save();
      roundRect(ctx, (W - lw) / 2, 36, lw, lh, 20);
      ctx.clip();
      ctx.drawImage(logo, (W - lw) / 2, 36, lw, lh);
      ctx.restore();
    } else {
      ctx.fillStyle = '#FFFFFF';
      ctx.font = `800 44px ${HEAD}`;
      ctx.textAlign = 'center';
      ctx.fillText(businessName(), W / 2, 150);
    }
    ctx.textAlign = 'center';
    ctx.fillStyle = '#FBBF24';
    ctx.font = `800 26px ${HEAD}`;
    ctx.fillText('TICKET DE COMPRA', W / 2, 282);

    // Datos del pedido
    let y = headerH + 40;
    ctx.textAlign = 'left';
    ctx.fillStyle = '#0F172A';
    ctx.font = `800 30px ${HEAD}`;
    ctx.fillText(`Pedido #${number}`, PAD, y);
    ctx.textAlign = 'right';
    ctx.fillStyle = '#64748B';
    ctx.font = `500 19px ${BODY}`;
    ctx.fillText(fecha, W - PAD, y);
    y += 44;
    ctx.textAlign = 'left';
    ctx.fillStyle = '#334155';
    ctx.font = `600 23px ${BODY}`;
    ctx.fillText(`Cliente: ${customer.name || '—'}`, PAD, y);
    y += 34;
    ctx.fillStyle = '#64748B';
    ctx.font = `400 20px ${BODY}`;
    const meta = [customer.phone, order.paymentMethod ? `Pago: ${order.paymentMethod}` : ''].filter(Boolean).join('  ·  ');
    ctx.fillText(meta, PAD, y);
    y += 30;

    const dashed = (yy) => {
      ctx.save();
      ctx.strokeStyle = '#CBD5E1';
      ctx.setLineDash([8, 8]);
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(PAD, yy);
      ctx.lineTo(W - PAD, yy);
      ctx.stroke();
      ctx.restore();
    };
    dashed(y);
    y += 42;

    // Productos
    for (const r of rows) {
      ctx.textAlign = 'left';
      ctx.fillStyle = '#0F172A';
      ctx.font = `600 24px ${BODY}`;
      r.nameLines.forEach((ln, i) => ctx.fillText(ln, PAD, y + i * 32));
      ctx.textAlign = 'right';
      ctx.font = `700 24px ${BODY}`;
      ctx.fillText(money(r.price), W - PAD, y);
      y += r.nameLines.length * 32;
      ctx.textAlign = 'left';
      ctx.fillStyle = '#64748B';
      ctx.font = `400 19px ${BODY}`;
      r.custLines.forEach((ln) => { ctx.fillText(ln, PAD + 8, y - 4); y += 26; });
      y += 18;
    }
    dashed(y - 10);
    y += 34;

    // Totales
    const totalRow = (label, value, color) => {
      ctx.textAlign = 'left';
      ctx.fillStyle = '#475569';
      ctx.font = `500 22px ${BODY}`;
      ctx.fillText(label, PAD, y);
      ctx.textAlign = 'right';
      ctx.fillStyle = color || '#0F172A';
      ctx.font = `600 22px ${BODY}`;
      ctx.fillText(value, W - PAD, y);
      y += 40;
    };
    totalRow('Subtotal', money(t.subtotal));
    if (t.discount > 0) totalRow('Descuento', '-' + money(t.discount), '#DC2626');
    totalRow('Envío', t.fee > 0 ? money(t.fee) : (order.source === 'whatsapp-bot' && order.waShippingFee == null ? 'Por confirmar' : 'Sin costo'));
    y += 6;
    roundRect(ctx, PAD - 12, y - 10, inner + 24, 74, 18);
    ctx.fillStyle = '#DCFCE7';
    ctx.fill();
    ctx.textAlign = 'left';
    ctx.fillStyle = '#15803D';
    ctx.font = `800 30px ${HEAD}`;
    ctx.fillText('TOTAL', PAD + 8, y + 38);
    ctx.textAlign = 'right';
    ctx.font = `800 38px ${HEAD}`;
    ctx.fillText(money(t.total), W - PAD - 8, y + 40);
    y += 74 + 56;

    // Pie
    ctx.textAlign = 'center';
    ctx.fillStyle = '#0F172A';
    ctx.font = `700 24px ${HEAD}`;
    ctx.fillText('¡Gracias por tu compra! 🍔', W / 2, y);
    y += 34;
    ctx.fillStyle = '#64748B';
    ctx.font = `500 19px ${BODY}`;
    ctx.fillText('srsburger.com', W / 2, y);

    return canvas;
  }

  function customerJid(order) {
    if (order.waJid) return order.waJid;
    let d = String((order.customer && order.customer.phone) || '').replace(/\D/g, '');
    if (d.length === 13 && d.startsWith('521')) d = d.slice(3);
    else if (d.length === 12 && d.startsWith('52')) d = d.slice(2);
    if (d.length !== 10) return null;
    return `52${d}@s.whatsapp.net`;
  }

  async function postImage(jid, dataUrl, caption, key) {
    const base = (typeof WA_LOCAL_BASE !== 'undefined') ? WA_LOCAL_BASE : 'http://localhost:3010';
    const r = await fetch(`${base}/api/whatsapp/chat/${encodeURIComponent(jid)}/send-image`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(key ? { 'x-admin-key': key } : {}) },
      body: JSON.stringify({ image: dataUrl, caption }),
    });
    const data = await r.json().catch(() => ({}));
    return { status: r.status, ok: r.ok && data.ok !== false, error: data.error };
  }

  async function shareOrDownload(canvas, number) {
    const blob = await new Promise((res) => canvas.toBlob(res, 'image/jpeg', 0.92));
    if (!blob) return false;
    const file = new File([blob], `ticket-${number}.jpg`, { type: 'image/jpeg' });
    try {
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: `Ticket ${number}` });
        return true;
      }
    } catch (_) { /* cancelado */ }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = file.name;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
    return true;
  }

  async function sendVirtualTicket(orderId) {
    const order = findOrder(orderId);
    if (!order) return;
    const btn = document.querySelector(`[data-wa-ticket-btn="${orderId}"]`);
    const orig = btn ? btn.innerHTML : '';
    if (btn) { btn.disabled = true; btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin mr-2"></i>Generando…'; }
    const restore = () => { if (btn) { btn.disabled = false; btn.innerHTML = orig; } };
    try {
      const canvas = await buildTicketCanvas(order);
      const number = order.orderNumber || String(order.id || '').slice(-6).toUpperCase();
      const jid = customerJid(order);
      if (!jid) {
        notify('El pedido no tiene un teléfono válido. Te descargo el ticket.', 'error');
        await shareOrDownload(canvas, number);
        return restore();
      }
      const dataUrl = canvas.toDataURL('image/jpeg', 0.9);
      const caption = `🧾 Tu ticket de ${businessName()} · Pedido #${number}\n¡Gracias por tu compra! 🍔`;
      let key = '';
      try { key = localStorage.getItem('sr_admin_key') || ''; } catch (_) {}
      let res;
      try {
        res = await postImage(jid, dataUrl, caption, key);
        if (res.status === 401) {
          const entered = (window.prompt('Clave del servidor (ADMIN_KEY) para enviar por WhatsApp. Se pide una sola vez:') || '').trim();
          if (entered) {
            try { localStorage.setItem('sr_admin_key', entered); } catch (_) {}
            res = await postImage(jid, dataUrl, caption, entered);
          }
        }
      } catch (e) {
        res = { ok: false, offline: true, error: e.message };
      }
      if (res.ok) {
        notify('Ticket enviado por WhatsApp ✅', 'success');
        if (btn) { btn.innerHTML = '<i class="fa-solid fa-check mr-2"></i>Ticket enviado'; setTimeout(restore, 3000); }
        return;
      }
      notify(res.offline ? 'Servidor de WhatsApp apagado: comparte el ticket desde aquí.' : ('No se pudo enviar: ' + (res.error || 'error')), 'error');
      await shareOrDownload(canvas, number);
      restore();
    } catch (e) {
      console.error('[Ticket]', e);
      notify('No se pudo generar el ticket', 'error');
      restore();
    }
  }

  window.renderWaBotPanel = renderWaBotPanel;
  window.renderWaShippingBox = renderWaShippingBox;
  window.rememberBotFee = rememberBotFee;
  window.sendBotShipping = sendBotShipping;
  window.sendVirtualTicket = sendVirtualTicket;
  window.buildTicketCanvas = buildTicketCanvas;
})();
