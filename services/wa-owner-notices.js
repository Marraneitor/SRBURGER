/**
 * services/wa-owner-notices.js
 * Avisos del bot de pedidos al WhatsApp del dueño (Joel lo pidió el 20-dic-2026):
 *
 *   1.- COSTO DE ENVIO PENDIENTE  → cuando un pedido queda esperando el envío: productos,
 *       cliente, teléfono, dirección y link de Maps. El dueño contesta solo el número
 *       (ej. "60") y el bot hace lo mismo que el botón "Enviar" de Control de envíos:
 *       guarda `waShippingFee` en el pedido y le manda al cliente su total.
 *   2.- TICKET DEL CLIENTE        → cuando el cliente ya confirmó y dijo cómo paga.
 *
 * El número NO va en git (el repositorio es público): se pone en data/wa-order-bot.json
 *   "avisos": { "numero": "92XXXXXXXX" }
 * o en la variable de entorno WA_AVISOS_NUMERO. Sin número, no se manda nada.
 *
 * Ventana de 24 h de Meta: la API oficial solo deja escribirle a un número que le escribió
 * al negocio en las últimas 24 h. Si el aviso no sale por eso:
 *   - se intenta por la sesión de Baileys de los grupos, solo si es el MISMO número del negocio;
 *   - si tampoco, queda guardado y se manda en cuanto el dueño escriba cualquier cosa.
 * Control de envíos sigue funcionando igual en todos los casos.
 *
 * El número del dueño es solo de administrador (Joel, dic-20): el bot nunca le toma pedidos.
 * Toma como envío la respuesta a un aviso o un número suelto ("60", "#123 60"); a lo demás
 * le contesta una ayuda corta. Para probar como cliente hay que usar otro número.
 */

const store = require('./wa-firestore');
const addressText = require('../js/sr-address');

const RESTAURANT = { lat: 17.9919, lng: -94.3529 }; // mismo origen que "Ver en Maps" (server.js)
const BUSINESS_CITY = { city: 'Minatitlán', state: 'Veracruz' };
const TITLE_FEE = '*1.- COSTO DE ENVIO PENDIENTE*';
const TITLE_TICKET = '*2.- TICKET DEL CLIENTE*';
const MAX_FEE = 2000; // mismo tope que Control de envíos
const SENT_KEEP = 300;
const QUEUE_KEEP_MS = 12 * 60 * 60 * 1000;
const PENDING_MAX_MS = 6 * 60 * 60 * 1000; // igual que WAITING_EXPIRE_MS del bot
// Comandos del dueño (texto ya sin acentos ni signos)
const CLOSE_CMD_RE = /^(?:ya )?(?:cerrar|cerramos|cerrado|cierra|cierre|cerrar hoy|cerramos por hoy|cerrado por hoy|cerrar por hoy|no hay servicio(?: hoy)?)$/;
const OPEN_CMD_RE = /^(?:ya )?(?:abrir|abrimos|abierto|abre|abrir hoy|abrimos hoy)$/;
const HELP_EVERY_MS = 10 * 60 * 1000; // la ayuda al dueño, a lo más cada 10 min

const fmt = n => `$${Number(n || 0).toLocaleString('es-MX', { maximumFractionDigits: 2 })}`;
const digits = v => String(v || '').replace(/\D/g, '');
const fold = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

function phone10(value) {
  let d = digits(String(value || '').split('@')[0].split(':')[0]);
  if (d.length === 13 && d.startsWith('521')) d = d.slice(3);
  else if (d.length === 12 && d.startsWith('52')) d = d.slice(2);
  return d.length === 10 ? d : '';
}

/** "20261220-123" → "123" (lo que el dueño escribe como "#123"). */
function shortCode(orderNumber) {
  const m = String(orderNumber || '').match(/-(\d{3,4})$/);
  return m ? m[1] : '';
}

/** Ruta en Maps desde el local: con el punto exacto si mandó su ubicación; si no, calle, número y colonia. */
function mapsUrl(customer = {}) {
  const c = customer.coordinates || null;
  const origin = `${RESTAURANT.lat},${RESTAURANT.lng}`;
  if (c && Number.isFinite(Number(c.lat)) && Number.isFinite(Number(c.lng)) && !(Number(c.lat) === 0 && Number(c.lng) === 0)) {
    return `https://www.google.com/maps/dir/?api=1&origin=${origin}&destination=${Number(c.lat)},${Number(c.lng)}&travelmode=driving`;
  }
  if (!customer.address && !customer.direccion) return '';
  const parts = addressText.addressParts(customer);
  const query = addressText.mapsQuery(parts.address, { ...BUSINESS_CITY, crossStreets: parts.crossStreets });
  return query ? `https://www.google.com/maps/dir/?api=1&origin=${origin}&destination=${encodeURIComponent(query)}&travelmode=driving` : '';
}

/** Productos como en el total que recibe el cliente. */
function itemRows(items) {
  return (Array.isArray(items) ? items : []).map((it) => {
    const bits = [...new Set([...String(it.waOpciones || '').split(', '), ...String(it.specifications || '').split(' · ')].filter(Boolean))];
    return `• ${Number(it.quantity || 1)} ${it.name}${bits.length ? ` (${bits.join(' · ')})` : ''} — ${fmt(it.price)}`;
  });
}

function customerRows(customer = {}) {
  const rows = [];
  if (customer.name) rows.push(`👤 ${customer.name}`);
  if (customer.phone) rows.push(`📞 ${customer.phone}`);
  if (customer.address) {
    const parts = addressText.addressParts(customer);
    rows.push(`📍 ${parts.address || customer.address}`);
    if (parts.crossStreets) rows.push(`↔ ${parts.crossStreets}`);
    if (parts.references) rows.push(`🏠 ${parts.references}`);
  }
  const url = mapsUrl(customer);
  if (url) rows.push(`🗺 Maps: ${url}`);
  return rows;
}

// Palabras que pueden acompañar al número: "envío 60", "son 60 pesos", "#123 60", "cóbrale 60".
const FEE_FILLER_RE = /^(?:envio|el|la|de|del|es|son|seria|serian|sera|cobra|cobrale|cobrarle|cobro|cobrar|ponle|pon|pesos?|mxn|varos|para|al|a|pedido|orden|ok|listo|va|sale|y|con|costo|cuesta|total|ese|este|eso|gracias|porfa)$/;
const FREE_RE = /\b(?:gratis|sin costo|sin cobro|envio gratis|no se cobra|no le cobres|no cobres)\b/;

/**
 * Lee la respuesta del dueño: { fee, code } (code = "123" si escribió el pedido) o null.
 * strict: solo números y palabras de relleno (un mensaje cualquiera no se toma como envío).
 */
function parseFeeReply(text, { strict = true } = {}) {
  const t = fold(text).replace(/\s+/g, ' ').trim();
  if (!t) return null;
  let code = '';
  let rest = t.replace(/(?:#|\bnum(?:ero)?\.?\s*|\bpedido\s+#?)\s*(\d{3,4})\b/, (_, d) => { code = d; return ' '; });
  if (FREE_RE.test(rest)) {
    const left = rest.replace(FREE_RE, ' ').replace(/[^a-z0-9#$ ]/g, ' ').split(' ').filter(Boolean);
    if (!strict || left.every(w => FEE_FILLER_RE.test(w))) return { fee: 0, code, free: true };
  }
  const nums = [];
  rest = rest.replace(/\$?\s*(\d{1,5}(?:[.,]\d{1,2})?)/g, (_, n) => { nums.push(Number(n.replace(',', '.'))); return ' '; });
  if (!nums.length) return null;
  if (strict) {
    const words = rest.replace(/[^a-z0-9 ]/g, ' ').split(' ').filter(Boolean);
    if (!words.every(w => FEE_FILLER_RE.test(w))) return null;
  }
  if (nums.length === 1) return { fee: nums[0], code };
  if (nums.length === 2 && !code) return { fee: null, code: '', pair: nums }; // "123 60": se decide con los pedidos pendientes
  return null;
}

class OwnerNotices {
  constructor(bot) {
    this.bot = bot;
    this.wa = bot.wa;
    this.sent = new Map();   // id del mensaje → { kind, orderId, text, chatJid, state }
    this.queue = [];         // avisos que no salieron (ventana de 24 h): se mandan cuando el dueño escriba
    if (typeof this.wa.on === 'function') {
      this.wa.on('wa-status', (s) => { this._onStatus(s).catch(e => console.warn('[WA avisos] estado:', e.message)); });
    }
  }

  number() {
    const cfg = (this.bot._config && this.bot._config.avisos) || {};
    return phone10(cfg.numero || cfg.number || process.env.WA_AVISOS_NUMERO || '');
  }
  enabled() {
    const cfg = (this.bot._config && this.bot._config.avisos) || {};
    return !!this.number() && cfg.activo !== false;
  }
  jid() { return `52${this.number()}@s.whatsapp.net`; }
  isOwnerChat(chat) { return this.enabled() && phone10(chat && chat.jid) === this.number(); }

  _ownerChat() {
    const jid = this.jid();
    if (typeof this.wa._ensureChat === 'function') return this.wa._ensureChat(jid, '');
    this._fallbackChat = this._fallbackChat || { jid, messages: [] };
    return this._fallbackChat;
  }

  // ── Envío de avisos ─────────────────────────────────────────────────────
  async _deliver(entry) {
    const chat = this._ownerChat();
    try {
      const id = await this.bot._send(chat, { text: entry.text });
      entry.state = 'sent';
      if (id) this._remember(id, entry);
      return true;
    } catch (e) {
      console.warn(`[WA avisos] No salió "${entry.kind}" por la API: ${e.message}`);
      return this._fallback(entry);
    }
  }

  _remember(id, entry) {
    this.sent.set(id, entry);
    if (this.sent.size > SENT_KEEP) this.sent.delete(this.sent.keys().next().value);
  }

  /** Sesión de Baileys de los grupos, solo si es el mismo número del negocio. */
  _baileysSock() {
    const w = this.wa;
    const cfg = (this.bot._config && this.bot._config.avisos) || {};
    if (cfg.respaldoBaileys === false) return null;
    if (typeof w._isCloud !== 'function' || !w._isCloud() || !w._groupsReady || !w._baileysSock) return null;
    const own = phone10(w._baileysSock.user && w._baileysSock.user.id);
    const business = phone10((w.cloud && w.cloud.state && w.cloud.state.displayPhone) || w.phoneNumber);
    return own && own === business ? w._baileysSock : null;
  }

  async _fallback(entry) {
    const sock = this._baileysSock();
    if (sock) {
      try {
        let jid = this.jid();
        if (typeof sock.onWhatsApp === 'function') {
          const r = await sock.onWhatsApp(jid.split('@')[0]);
          if (Array.isArray(r) && r[0] && r[0].exists && r[0].jid) jid = r[0].jid;
        }
        const res = await sock.sendMessage(jid, { text: entry.text });
        entry.state = 'sent-baileys';
        const id = res && res.key && res.key.id;
        if (id) this._remember(id, entry);
        console.log(`[WA avisos] "${entry.kind}" salió por la sesión de grupos`);
        return true;
      } catch (e) {
        console.warn(`[WA avisos] Tampoco salió por la sesión de grupos: ${e.message}`);
      }
    }
    entry.state = 'queued';
    entry.queuedAt = Date.now();
    if (!this.queue.includes(entry)) this.queue.push(entry);
    console.warn(`[WA avisos] "${entry.kind}" guardado: sale cuando el dueño le escriba al negocio`);
    return false;
  }

  /** Meta avisa después que un mensaje falló (ej. 131047, más de 24 h sin que el dueño escriba). */
  async _onStatus(s) {
    if (!s || s.status !== 'failed' || !s.id) return;
    const entry = this.sent.get(s.id);
    if (!entry || entry.state !== 'sent') return;
    this.sent.delete(s.id);
    console.warn(`[WA avisos] Meta no entregó "${entry.kind}" (${s.code || 'error'})`);
    await this._fallback(entry);
  }

  /** El dueño escribió: la ventana de 24 h está abierta, salen los avisos guardados. */
  async _flush() {
    if (!this.queue.length) return 0;
    const pend = this.queue.splice(0);
    let n = 0;
    for (const entry of pend) {
      n++; // aunque ya no haga falta mandarlo, su "hola" era para recibir avisos: no se le contesta como cliente
      if (Date.now() - (entry.queuedAt || 0) > QUEUE_KEEP_MS) continue;
      if (entry.kind === 'envio') {
        const o = await store.getDoc(`orders/${entry.orderId}`).catch(() => null);
        if (!o || o.waShippingFee != null) continue; // ya se puso desde Control de envíos o ya no está
      }
      await this._deliver(entry);
    }
    return n;
  }

  // ── 1) Costo de envío pendiente ─────────────────────────────────────────
  async notifyShipping(chat, st, orderId, order) {
    if (!this.enabled() || !orderId || !order) return;
    const code = shortCode(order.orderNumber);
    const rows = [TITLE_FEE];
    if (code) rows.push(`Pedido #${code}`);
    rows.push(...customerRows(order.customer), '', ...itemRows(order.items));
    rows.push(`Subtotal (sin envío): *${fmt(order.subtotal)}*`);
    if (st && st.orderNote) rows.push(`📝 ${st.orderNote}`);
    rows.push('', `¿Cuánto cobro de envío? Responda a este mensaje solo con el número (ej. 60)${code ? ` o escriba #${code} 60` : ''}.`);
    try {
      await this._deliver({ kind: 'envio', orderId, chatJid: chat.jid, text: rows.join('\n') });
    } catch (e) { console.warn('[WA avisos] Aviso de envío:', e.message); }
  }

  // ── 2) Ticket del cliente ───────────────────────────────────────────────
  async notifyTicket(chat, st) {
    if (!this.enabled() || !st || !st.orderId) return;
    try {
      const order = (await store.getDoc(`orders/${st.orderId}`).catch(() => null)) || {};
      const customer = { ...(order.customer || {}) };
      if (!customer.name) customer.name = st.name || '';
      if (!customer.phone) customer.phone = phone10(chat.jid);
      if (!customer.address) customer.address = st.address || '';
      if (!customer.coordinates && st.coords) customer.coordinates = st.coords;
      const tk = st.ticket || {};
      const code = shortCode(order.orderNumber || tk.orderNumber);
      const fee = tk.fee != null ? Number(tk.fee) : Number(order.waShippingFee || order.deliveryFee || 0);
      const rows = [TITLE_TICKET];
      if (code) rows.push(`Pedido #${code}`);
      rows.push(...customerRows(customer), '');
      rows.push(...(Array.isArray(order.items) && order.items.length ? itemRows(order.items) : (tk.rows || [])));
      rows.push(`Envío: ${fee > 0 ? fmt(fee) : 'gratis'}`, `*Total: ${fmt(st.total || order.total)}*`);
      if (st.paymentText) rows.push(`💳 Pago: ${st.paymentText}`);
      if (st.orderNote) rows.push(`📝 ${st.orderNote}`);
      if (order.waNeedsHuman) rows.push(`⚠ ${order.waNeedsHuman}`);
      await this._deliver({ kind: 'ticket', orderId: st.orderId, chatJid: chat.jid, text: rows.join('\n') });
    } catch (e) { console.warn('[WA avisos] Ticket:', e.message); }
  }

  // ── Respuestas del dueño ────────────────────────────────────────────────
  /** Pedidos esperando que se ponga el envío. */
  _pending() {
    // Solo los de las últimas 6 h que ya traen orderAt (los de antes de los avisos o abandonados no cuentan)
    const now = Date.now();
    return Object.values(this.wa._chats || {})
      .filter(c => c && c.pedidoBot && c.pedidoBot.state === 'awaiting_shipping' && c.pedidoBot.orderId
        && c.pedidoBot.orderAt && now - c.pedidoBot.orderAt < PENDING_MAX_MS)
      .sort((a, b) => (a.pedidoBot.orderAt || 0) - (b.pedidoBot.orderAt || 0));
  }

  _quotedId(m) {
    return (m && (m._cloudContextId || m.message?.extendedTextMessage?.contextInfo?.stanzaId)) || null;
  }

  _label(c) {
    const st = c.pedidoBot || {};
    const code = shortCode(st.orderNumber);
    const name = (st.name || c.name || phone10(c.jid) || '').split(' ')[0];
    return `${code ? `#${code} ` : ''}${name}`.trim();
  }

  /**
   * Mensaje del número del dueño. Siempre true: ese número es solo de administrador
   * y nunca entra al flujo de pedidos de cliente.
   */
  async handleOwnerMessage(chat, m, text) {
    if (!this.isOwnerChat(chat)) return false;
    let flushed = 0;
    try { flushed = await this._flush(); } catch (e) { console.warn('[WA avisos] Pendientes:', e.message); }

    const quoted = this._quotedId(m);
    const entry = quoted ? this.sent.get(quoted) : null;
    if (entry && entry.kind === 'ticket') return true; // contestó al ticket: nada que hacer
    if (entry && entry.kind === 'envio') {
      const r = parseFeeReply(text, { strict: false });
      if (!r || r.fee == null) {
        await this._reply('Para ponerle el envío a ese pedido, respóndale solo con el número (ej. 60) 🙏');
        return true;
      }
      await this._applyFee(entry.orderId, r.fee);
      return true;
    }

    // El número del dueño es solo de administrador: nunca se le atiende como cliente
    // (para probar el bot como cliente hay que usar otro número)
    // "cerrar" / "abrir": cerrar el bot por hoy (sin servicio hasta la próxima apertura) o volver al horario normal
    const cmd = fold(text).replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim();
    if (CLOSE_CMD_RE.test(cmd)) {
      const abre = this.bot.setClosedToday(true);
      await this._reply(`🔒 Listo, cerrado por hoy. A quien escriba le digo que hoy ya no hay servicio${abre ? ` y que abrimos ${abre}` : ''}. Los pedidos que ya estaban en curso siguen normal.\nPara abrir antes, escriba *abrir*.`);
      return true;
    }
    if (OPEN_CMD_RE.test(cmd)) {
      this.bot.setClosedToday(false);
      await this._reply(this.bot._closedNow()
        ? '🔓 Listo, quité el cierre. Ahorita está fuera de horario, así que abre a su hora normal.'
        : '🔓 Listo, abierto otra vez: ya tomo pedidos.');
      return true;
    }

    const r = parseFeeReply(text, { strict: true });
    if (!r) {
      // "hola" para abrir la ventana de 24 h: si ya salieron avisos guardados, no hace falta contestar
      if (!flushed) await this._help();
      return true;
    }
    const pending = this._pending();
    if (!pending.length) {
      await this._reply('No hay pedidos esperando el costo de envío ahorita 👍');
      return true;
    }

    let target = null;
    let fee = r.fee;
    if (r.pair) {
      // "123 60": uno de los dos es el pedido
      for (const [a, b] of [[r.pair[0], r.pair[1]], [r.pair[1], r.pair[0]]]) {
        const hit = pending.filter(c => shortCode(c.pedidoBot.orderNumber) === String(a));
        if (hit.length === 1) { target = hit[0]; fee = b; break; }
      }
      if (!target) return this._askWhich(pending, 'No encontré ese pedido.');
    } else if (r.code) {
      const hit = pending.filter(c => shortCode(c.pedidoBot.orderNumber) === r.code);
      if (hit.length !== 1) return this._askWhich(pending, hit.length ? 'Hay dos pedidos con ese número.' : `No hay un pedido #${r.code} esperando envío.`);
      target = hit[0];
    } else if (pending.length === 1) {
      target = pending[0];
    } else {
      return this._askWhich(pending, `Hay ${pending.length} pedidos esperando envío.`);
    }
    await this._applyFee(target.pedidoBot.orderId, fee);
    return true;
  }

  async _help() {
    const now = Date.now();
    if (this._helpAt && now - this._helpAt < HELP_EVERY_MS) return;
    this._helpAt = now;
    const n = this._pending().length;
    const espera = n ? `Hay ${n} pedido${n > 1 ? 's' : ''} esperando envío.` : 'Ahorita no hay pedidos esperando envío.';
    await this._reply(`👋 Este número es el del dueño: aquí le aviso los pedidos y no le tomo pedidos. ${espera}\nPara ponerle el envío, responda al aviso con el número (ej. 60) o escriba #123 60.\nPara cerrar por hoy escriba *cerrar* (y *abrir* para volver).`);
  }

  async _askWhich(pending, why) {
    const list = pending.slice(0, 6).map(c => `• ${this._label(c)}`).join('\n');
    const ej = shortCode(pending[0].pedidoBot.orderNumber);
    await this._reply(`${why} ¿A cuál le pongo el envío?\n${list}\n\nResponda al aviso de ese pedido con el número${ej ? `, o escriba por ejemplo #${ej} 60` : ''}.`);
    return true;
  }

  async _reply(text) {
    try { await this.bot._send(this._ownerChat(), { text }); } catch (e) { console.warn('[WA avisos] Respuesta al dueño:', e.message); }
  }

  /** Igual que "Enviar" en Control de envíos: guarda el envío y el bot le manda el total al cliente. */
  async _applyFee(orderId, fee) {
    if (!Number.isFinite(fee) || fee < 0 || fee > MAX_FEE) {
      await this._reply(`El envío debe ser un número entre 0 y ${MAX_FEE} (ej. 60).`);
      return;
    }
    fee = Number(fee.toFixed(2));
    const chat = Object.values(this.wa._chats || {}).find(c => c && c.pedidoBot && c.pedidoBot.orderId === orderId) || null;
    const st = chat ? chat.pedidoBot : {};
    const who = chat ? this._label(chat) : '';
    let order;
    try { order = await store.getDoc(`orders/${orderId}`); } catch (e) {
      await this._reply('No pude leer el pedido (sin internet). Póngalo en Control de envíos, por favor.');
      return;
    }
    if (!order) { await this._reply(`El pedido ${who} ya no está en Control de envíos.`); return; }
    if (order.waShippingSentAt) {
      await this._reply(`El pedido ${who} ya tiene envío de ${fmt(order.waShippingFee)} y el cliente ya recibió su total. Si hay que cambiarlo, escríbale al cliente.`);
      return;
    }
    const subtotal = Number(order.subtotal || 0) || (order.items || []).reduce((s, it) => s + Number(it.price || 0), 0);
    const discount = Number(order.discountAmount || 0) || 0;
    const total = Math.max(0, Number((subtotal - discount + fee).toFixed(2)));
    try {
      await store.mergeDoc(`orders/${orderId}`, {
        deliveryFee: fee,
        total,
        waShippingFee: fee,
        waShippingRequestedAt: new Date().toISOString(),
        waShippingVia: 'whatsapp-dueno',
      });
    } catch (e) {
      await this._reply('No pude guardar el envío (sin internet). Póngalo en Control de envíos, por favor.');
      return;
    }
    try { await this.bot._checkShipping(); } catch (e) { console.warn('[WA avisos] Total al cliente:', e.message); }
    if (chat && chat.pedidoBot.state === 'confirm_order') {
      await this._reply(`✅ Listo: envío ${fee > 0 ? fmt(fee) : 'gratis'} para ${who}. Ya le mandé su total de *${fmt(st.total || total)}*.`);
    } else {
      await this._reply(`✅ Envío ${fee > 0 ? fmt(fee) : 'gratis'} guardado para ${who || 'el pedido'} (total ${fmt(total)}). Se lo mando al cliente en unos segundos.`);
    }
  }
}

module.exports = { OwnerNotices, parseFeeReply, shortCode, mapsUrl, phone10 };
