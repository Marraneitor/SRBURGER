/**
 * services/wa-order-bot.js
 * Bot de pedidos por WhatsApp de SR & SRA BURGER.
 *
 * Flujo: nombre → menú (imágenes) → pedido → "¿algo más?" (papas, aros, coca)
 *        → total sin envío → dirección escrita (o pin) → pedido a Control de envíos.
 * En Control de envíos se pone el costo de envío y se pulsa "Enviar": eso guarda
 * `waShippingFee` en el pedido, y este bot (que revisa cada 15 s) le escribe al
 * cliente el envío, el total y el tiempo de entrega.
 *
 * El estado de cada conversación vive en chat.pedidoBot (se guarda en data/wa-chats.json).
 * Si alguien del negocio escribe a mano en un chat, el bot se calla 2 horas en ese chat.
 */

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const parser = require('./wa-order-parser');
const store = require('./wa-firestore');

const ROOT = path.join(__dirname, '..');
const BOT_CONFIG_FILE = path.join(ROOT, 'data', 'wa-order-bot.json');

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const HUMAN_PAUSE_MS = 2 * HOUR;      // si el negocio escribe a mano, el bot se calla
const CART_EXPIRE_MS = 2 * HOUR;      // pedido a medias olvidado
const WAITING_EXPIRE_MS = 6 * HOUR;   // esperando envío sin respuesta
const DONE_QUIET_MS = 3 * HOUR;       // tras confirmar, no iniciar otro pedido enseguida
const REMINDER_COOLDOWN_MS = 10 * MIN;
const WATCH_INTERVAL_MS = 15 * 1000;

const NO_RE = /^(no+|nop|nel|nada|nada mas|es todo|eso es todo|seria todo|asi esta bien|asi|listo|ya|ya es todo|solo eso|no gracias|no,? gracias|ninguno|ninguna|terminar|ya no)\b/;
const YES_RE = /^(si+|sip|claro|va|ok|okey|dale|sale)\b/;
const RESET_RE = /\b(borra|borrar|empezar de nuevo|empezar otra vez|reiniciar|cancela|cancelar)\b/;
const HUMAN_RE = /\b(asesor|humano|una persona|encargad[oa]|hablar con alguien)\b/;

const fmt = n => `$${Number(n || 0).toLocaleString('es-MX', { maximumFractionDigits: 2 })}`;

function phone10FromJid(jid) {
  let d = String(jid || '').split('@')[0].replace(/\D/g, '');
  if (d.length === 13 && d.startsWith('521')) d = d.slice(3);
  else if (d.length === 12 && d.startsWith('52')) d = d.slice(2);
  return d;
}

function cleanName(text) {
  let t = String(text || '').trim()
    .replace(/^(hola[,!. ]*)/i, '')
    .replace(/^(soy|me llamo|mi nombre es|habla|le escribe|te escribe)\s+/i, '')
    .replace(/[^\p{L}\s.'-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!t || t.length < 2 || t.length > 40) return null;
  if (t.split(' ').length > 5) return null;
  return t.split(' ').map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(' ');
}

function mxDateParts(d = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City', year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(d).reduce((a, p) => (a[p.type] = p.value, a), {});
  return `${parts.year}${parts.month}${parts.day}`;
}

class OrderBot {
  constructor(wa) {
    this.wa = wa;
    this.menu = null;
    this.botMsgIds = new Set();
    this._watchTimer = null;
    this._watching = false;
    this._config = this._loadConfig();
    this._reloadMenu();
  }

  // ── Config ────────────────────────────────────────────────────────────
  _loadConfig() {
    try {
      if (fs.existsSync(BOT_CONFIG_FILE)) return { enabled: true, ...JSON.parse(fs.readFileSync(BOT_CONFIG_FILE, 'utf8')) };
    } catch (_) {}
    return { enabled: true };
  }
  isEnabled() {
    if (String(process.env.WA_ORDER_BOT || '').toLowerCase() === 'off') return false;
    return this._config.enabled !== false;
  }
  setEnabled(enabled) {
    this._config.enabled = !!enabled;
    try {
      fs.mkdirSync(path.dirname(BOT_CONFIG_FILE), { recursive: true });
      fs.writeFileSync(BOT_CONFIG_FILE, JSON.stringify(this._config, null, 2));
    } catch (e) { console.error('[WA bot] No se pudo guardar config:', e.message); }
  }
  _reloadMenu() {
    try { this.menu = parser.loadMenu(); }
    catch (e) { console.error('[WA bot] Error leyendo config/wa-bot-menu.json:', e.message); this.menu = null; }
  }
  _product(key) { return this.menu.productos.find(p => p.key === key); }

  // ── Envío de mensajes (se marcan como del bot para no confundirlos con Joel) ──
  _newId() { return '3EB0' + crypto.randomBytes(8).toString('hex').toUpperCase(); }

  async _send(chat, content, logExtra = {}) {
    const sock = this.wa.sock;
    if (!sock || !this.wa.connected) throw new Error('WhatsApp no conectado');
    const id = this._newId();
    this.botMsgIds.add(id);
    if (this.botMsgIds.size > 500) this.botMsgIds.delete(this.botMsgIds.values().next().value);
    await sock.sendMessage(chat.jid, content, { messageId: id });
    this.wa._pushMessage(chat, {
      id,
      ts: Date.now(),
      fromMe: true,
      bot: true,
      type: content.image ? 'image' : 'text',
      text: content.text || content.caption || '',
      imageUrl: logExtra.imageUrl || null,
    });
  }
  _say(chat, text) { return this._send(chat, { text }); }

  async _sendMenu(chat) {
    // 1) Imágenes subidas desde el panel (data/menu-images); 2) las del repo (img/menu-whatsapp)
    let sent = 0;
    for (const img of this.wa.listMenuImages()) {
      try {
        await this._send(chat, { image: fs.readFileSync(img.absPath), caption: img.caption || '', mimetype: img.mimetype },
          { imageUrl: `/api/whatsapp/menu-images/${encodeURIComponent(img.filename)}` });
        sent++;
      } catch (e) { console.error('[WA bot] Imagen menú:', e.message); }
    }
    if (sent) return;
    for (const rel of this.menu.imagenesMenu || []) {
      const abs = path.join(ROOT, rel);
      if (!fs.existsSync(abs)) continue;
      try {
        await this._send(chat, { image: fs.readFileSync(abs), mimetype: 'image/jpeg' }, { imageUrl: '/' + rel });
        sent++;
      } catch (e) { console.error('[WA bot] Imagen menú:', e.message); }
    }
    if (!sent) await this._say(chat, 'Puedes ver el menú completo en *srsburger.com* 🍔');
  }

  // ── Mensajes propios (fromMe) ─────────────────────────────────────────
  /** Llamar con cada mensaje fromMe. Si no lo mandó el bot, alguien del negocio tomó el chat. */
  onOwnMessage(chat, m) {
    const id = m?.key?.id;
    if (!id || this.botMsgIds.has(id)) return;
    const ts = m.messageTimestamp ? Number(m.messageTimestamp) * 1000 : Date.now();
    if (Date.now() - ts > 2 * MIN) return; // historial viejo
    const st = chat.pedidoBot || (chat.pedidoBot = { state: 'idle' });
    st.humanUntil = Date.now() + HUMAN_PAUSE_MS;
    this.wa._scheduleChatsSave();
  }

  // ── Mensajes del cliente ──────────────────────────────────────────────
  async handle(chat, m, text) {
    if (!this.isEnabled() || !this.menu) return false;
    if (chat.botPaused) return true;

    const now = Date.now();
    const st = chat.pedidoBot || (chat.pedidoBot = { state: 'idle' });
    if (st.humanUntil && now < st.humanUntil) return true;

    // Caducar conversaciones viejas
    const age = now - (st.updatedAt || 0);
    if (['ask_name', 'ordering', 'ask_option', 'more', 'ask_address'].includes(st.state) && age > CART_EXPIRE_MS) this._reset(st);
    if (st.state === 'awaiting_shipping' && age > WAITING_EXPIRE_MS) this._reset(st);
    if (st.state === 'done' && age > DONE_QUIET_MS) this._reset(st);

    const loc = m?.message?.locationMessage || m?.message?.liveLocationMessage || null;
    const t = parser.normalize(text);
    if (!t && !loc) return true; // stickers, audios… los ve Joel

    try {
      // Pedir a una persona
      if (HUMAN_RE.test(t) && !['awaiting_shipping', 'done'].includes(st.state)) {
        chat.botPaused = true;
        await this._say(chat, 'Claro 🙌 En un momento te atiende una persona.');
        return this._touch(st);
      }

      // Horario / ubicación del local: responder sin cambiar el paso
      if (!['ask_address', 'awaiting_shipping', 'done', 'ask_name'].includes(st.state)) {
        const intent = this.wa._detectIntent(text);
        if (intent === 'hours' || (intent === 'location' && st.state === 'idle')) {
          const reply = this.wa._intentReply(intent);
          if (reply) await this._say(chat, reply);
          if (st.state === 'idle') return true;
        }
      }

      switch (st.state) {
        case 'idle': await this._start(chat, st, text); break;
        case 'ask_name': await this._onName(chat, st, text); break;
        case 'ordering': await this._onOrdering(chat, st, text, t); break;
        case 'ask_option': await this._onOption(chat, st, text, t); break;
        case 'more': await this._onMore(chat, st, text, t); break;
        case 'ask_address': await this._onAddress(chat, st, text, loc); break;
        case 'awaiting_shipping':
          if (!st.lastReminderAt || now - st.lastReminderAt > REMINDER_COOLDOWN_MS) {
            st.lastReminderAt = now;
            await this._say(chat, 'Ya tenemos tu pedido 🙌 En un momento te confirmo el envío.');
          }
          return true; // no actualizar updatedAt para que caduque bien
        case 'done':
        default:
          return true;
      }
    } catch (e) {
      console.error('[WA bot] Error:', e.message);
    }
    this._touch(st);
    return true;
  }

  _touch(st) { st.updatedAt = Date.now(); this.wa._scheduleChatsSave(); return true; }

  _reset(st) {
    const keep = { name: st.name, registered: st.registered, address: st.address };
    for (const k of Object.keys(st)) delete st[k];
    Object.assign(st, keep, { state: 'idle', cart: [] });
  }

  async _lookupName(phone10) {
    try {
      const manual = await store.getDoc(`manual_customers/p_${encodeURIComponent(phone10)}`);
      if (manual && manual.name) return { name: manual.name, address: manual.address || '' };
      const uniq = await store.getDoc(`unique_phones/${encodeURIComponent(phone10)}`);
      if (uniq && uniq.uid) {
        const cli = await store.getDoc(`clientes/${uniq.uid}`);
        if (cli && cli.nombre) return { name: cli.nombre, clienteId: uniq.uid };
      }
    } catch (e) { console.warn('[WA bot] Buscar cliente:', e.message); }
    return null;
  }

  /** Registro en la web: lista de clientes (manual_customers, misma que Pedido manual / Clientes). */
  async _registerClient(chat, st) {
    const phone10 = phone10FromJid(chat.jid);
    if (!phone10 || !st.name) return;
    try {
      const id = `p_${encodeURIComponent(phone10)}`;
      const existing = await store.getDoc(`manual_customers/${id}`);
      const now = new Date();
      const data = {
        name: st.name,
        nameLower: st.name.toLowerCase(),
        phone: phone10,
        phoneDigits: phone10,
        origen: existing?.origen || 'whatsapp',
        updatedAt: now,
      };
      if (st.address) data.address = st.address;
      else if (!existing) data.address = '';
      if (!existing) data.createdAt = now;
      await store.mergeDoc(`manual_customers/${id}`, data);
      st.registered = true;
    } catch (e) { console.warn('[WA bot] Registrar cliente:', e.message); }
  }

  // ── Pasos ─────────────────────────────────────────────────────────────
  async _start(chat, st, text) {
    st.cart = [];
    st.fails = 0;
    this._addLines(st, parser.parseOrderText(this.menu, text));

    if (!st.name) {
      const found = await this._lookupName(phone10FromJid(chat.jid));
      if (found) { st.name = found.name; st.clienteId = found.clienteId; if (found.address && !st.address) st.address = found.address; st.registered = true; }
    }

    if (!st.name) {
      st.state = 'ask_name';
      await this._say(chat, `¡Hola! 👋 Bienvenido a *${this.menu.negocio}* 🍔\n¿Me compartes tu nombre?`);
      return;
    }
    const first = st.name.split(' ')[0];
    if (st.cart.length) {
      await this._say(chat, `¡Hola, ${first}! 👋`);
      await this._askPendingOrMore(chat, st);
    } else {
      await this._say(chat, `¡Hola, ${first}! 👋 Qué gusto saludarte. Te paso el menú 👇`);
      await this._askOrder(chat, st);
    }
  }

  async _askOrder(chat, st) {
    await this._sendMenu(chat);
    st.state = 'ordering';
    await this._say(chat, '¿Qué te gustaría pedir? Escríbelo así:\n_2 Premium y 1 papas gajo_');
  }

  async _onName(chat, st, text) {
    const lines = parser.parseOrderText(this.menu, text);
    if (lines.length) {
      this._addLines(st, lines);
      await this._say(chat, '¡Anotado! 📝 ¿A nombre de quién?');
      return;
    }
    const name = cleanName(text);
    if (!name) {
      await this._say(chat, '¿Me dices tu nombre, por favor? 😊');
      return;
    }
    st.name = name;
    this._registerClient(chat, st); // sin esperar
    const first = name.split(' ')[0];
    if (st.cart && st.cart.length) {
      await this._say(chat, `Mucho gusto, ${first} 🙌`);
      await this._askPendingOrMore(chat, st);
    } else {
      await this._say(chat, `Mucho gusto, ${first} 🙌 Te paso el menú 👇`);
      await this._askOrder(chat, st);
    }
  }

  async _onOrdering(chat, st, text, t) {
    if (RESET_RE.test(t)) { st.cart = []; await this._say(chat, 'Listo, sin pedido 👍 Si se te antoja algo, aquí estoy.'); this._reset(st); return; }
    const lines = parser.parseOrderText(this.menu, text);
    if (!lines.length) {
      if (NO_RE.test(t) && !(st.cart || []).length) {
        await this._say(chat, 'Va 👍 Aquí estoy cuando se te antoje.');
        this._reset(st);
        return;
      }
      return this._notUnderstood(chat, st, 'No lo encontré en el menú 😅 Escríbelo como aparece, ej: *1 Premium* o *Combo Duo*.');
    }
    st.fails = 0;
    this._addLines(st, lines);
    await this._askPendingOrMore(chat, st);
  }

  async _notUnderstood(chat, st, msg) {
    st.fails = (st.fails || 0) + 1;
    if (st.fails >= 3) {
      chat.botPaused = true;
      await this._say(chat, 'Te paso con una persona para ayudarte 🙌 En un momento te responden.');
      return;
    }
    await this._say(chat, st.fails === 2 ? `${msg}\nSi prefieres, escribe *asesor*.` : msg);
  }

  _addLines(st, lines) {
    st.cart = st.cart || [];
    for (const l of lines) {
      // Sumar a un renglón igual ya completo
      const same = st.cart.find(c => c.key === l.key && c.size === l.size && !c.missing.length && !l.missing.length
        && JSON.stringify(c.options) === JSON.stringify(l.options));
      if (same) same.qty += l.qty;
      else st.cart.push({ key: l.key, qty: l.qty, size: l.size, options: { ...l.options }, missing: [...l.missing] });
    }
  }

  _questionFor(line, what) {
    const p = this._product(line.key);
    const label = p.key === 'papas_burger' || p.key === 'papas' ? '' : `${p.nombre}: `;
    if (what === 'size') {
      const opts = p.tamanos.map(t => `*${t.nombre}*`);
      const list = opts.length > 1 ? `${opts.slice(0, -1).join(', ')} o ${opts[opts.length - 1]}` : opts[0];
      return `¿De qué tamaño ${p.tipo === 'bebida' ? 'la' : 'el'} ${p.nombre}? ${list}`;
    }
    const op = this.menu.opciones[what];
    return `${label}${op ? op.pregunta : '¿Cuál prefieres?'}`;
  }

  async _askPendingOrMore(chat, st) {
    const idx = st.cart.findIndex(c => c.missing.length);
    if (idx >= 0) {
      st.state = 'ask_option';
      st.asking = { idx, what: st.cart[idx].missing[0] };
      st.optionFails = 0;
      await this._say(chat, this._questionFor(st.cart[idx], st.asking.what));
      return;
    }
    st.state = 'more';
    await this._say(chat, this._summary(st) + '\n\n' + this._moreQuestion(st));
  }

  async _onOption(chat, st, text, t) {
    const { idx, what } = st.asking || {};
    const line = st.cart[idx];
    if (!line) return this._askPendingOrMore(chat, st);
    const p = this._product(line.key);
    let value = null;
    const num = /^\s*([1-9])\s*$/.exec(t);
    if (what === 'size') {
      value = parser.resolveSize(p, t);
      if (!value && num) value = (p.tamanos[Number(num[1]) - 1] || {}).nombre || null;
    } else {
      value = parser.resolveOption(this.menu, what, t);
      if (!value && num) value = Object.keys(this.menu.opciones[what]?.valores || {})[Number(num[1]) - 1] || null;
    }
    if (!value) {
      st.optionFails = (st.optionFails || 0) + 1;
      if (st.optionFails >= 3) { chat.botPaused = true; await this._say(chat, 'Te paso con una persona para ayudarte 🙌'); return; }
      await this._say(chat, `Perdón, no te entendí 😅 ${this._questionFor(line, what)}`);
      return;
    }
    if (what === 'size') line.size = value; else line.options[what] = value;
    line.missing = line.missing.filter(x => x !== what);
    await this._askPendingOrMore(chat, st);
  }

  _priced(st) {
    return (st.cart || []).map(l => parser.priceLine(this.menu, l)).filter(Boolean);
  }
  _subtotal(st) { return this._priced(st).reduce((s, l) => s + l.price, 0); }

  _summary(st) {
    const rows = this._priced(st).map(l => {
      const extra = l.extras.length ? ` (${l.extras.join(', ')})` : '';
      return `• ${l.quantity} ${l.name}${extra} — ${fmt(l.price)}`;
    });
    return `Anoté ✅\n${rows.join('\n')}\nSubtotal: *${fmt(this._subtotal(st))}*`;
  }

  _suggestions(st) {
    const keys = new Set((st.cart || []).map(c => c.key));
    const tipos = new Set((st.cart || []).map(c => this._product(c.key)?.tipo));
    return (this.menu.sugerencias || []).filter(s => {
      if (keys.has(s.key)) return false;
      if (s.soloSiHay && !s.soloSiHay.some(tp => tipos.has(tp))) return false;
      return true;
    });
  }

  _moreQuestion(st) {
    const sugs = this._suggestions(st);
    st.sugs = sugs.map(s => s.key);
    const emojis = ['1️⃣', '2️⃣', '3️⃣', '4️⃣'];
    const list = sugs.map((s, i) => `${emojis[i]} ${s.texto}`).join('\n');
    return `¿Algo más? 😋${list ? '\n' + list : ''}\nO escribe *no* para terminar.`;
  }

  async _onMore(chat, st, text, t) {
    if (RESET_RE.test(t)) {
      st.cart = [];
      st.state = 'ordering';
      await this._say(chat, 'Listo, borré tu pedido 👍 ¿Qué te gustaría pedir?');
      return;
    }
    // Números de las sugerencias: "1", "1 y 2", "1,3"
    if (/^\s*[1-4](\s*(,|y|\s)\s*[1-4])*\s*$/.test(t)) {
      const picks = [...new Set(t.match(/[1-4]/g).map(Number))];
      for (const n of picks) {
        const key = (st.sugs || [])[n - 1];
        const sug = (this.menu.sugerencias || []).find(s => s.key === key);
        if (!sug) continue;
        const p = this._product(key);
        let qty = 1;
        if (key === 'papas_burger') {
          qty = st.cart.filter(c => ['burger', 'hotdog'].includes(this._product(c.key)?.tipo)).reduce((s, c) => s + c.qty, 0) || 1;
        }
        const line = { key, qty, size: sug.tamano || null, options: {}, missing: [...(p.opciones || [])] };
        if (p.tamanos && !line.size) line.size = p.tamanos[0].nombre;
        this._addLines(st, [line]);
      }
      st.fails = 0;
      return this._askPendingOrMore(chat, st);
    }
    const lines = parser.parseOrderText(this.menu, text);
    if (lines.length) {
      st.fails = 0;
      this._addLines(st, lines);
      return this._askPendingOrMore(chat, st);
    }
    if (NO_RE.test(t)) {
      st.state = 'ask_address';
      const known = st.address ? `\n\nO escribe *misma* si es en ${st.address}` : '';
      await this._say(chat, `Tu total *sin envío* es *${fmt(this._subtotal(st))}* 🧾\n\n📍 ¿Me escribes tu dirección? Calle, número, colonia y una referencia.${known}`);
      return;
    }
    if (YES_RE.test(t)) {
      await this._say(chat, '¿Qué más te agrego? 😊');
      return;
    }
    return this._notUnderstood(chat, st, 'No te entendí 😅 Escribe lo que quieras agregar o *no* para terminar.');
  }

  async _onAddress(chat, st, text, loc) {
    let address = '';
    let coords = null;
    if (loc && typeof loc.degreesLatitude === 'number') {
      coords = { lat: loc.degreesLatitude, lng: loc.degreesLongitude };
      address = [loc.name, loc.address].filter(Boolean).join(', ') || 'Ubicación enviada por WhatsApp (pin)';
    } else {
      const t = parser.normalize(text);
      if (st.address && /^(misma|la misma|igual|la de siempre|misma direccion)\b/.test(t)) {
        address = st.address;
      } else {
        address = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 300);
        if (address.length < 8 || !/[a-zA-ZáéíóúñÁÉÍÓÚÑ]/.test(address)) {
          await this._say(chat, '¿Me escribes la dirección completa? Calle, número y colonia 🙏');
          return;
        }
      }
    }
    st.address = address;
    st.coords = coords;

    let orderId = null;
    try {
      orderId = await this._createOrder(chat, st);
    } catch (e) {
      console.error('[WA bot] No se pudo crear el pedido en Firebase:', e.message);
    }
    this._registerClient(chat, st);
    const first = (st.name || '').split(' ')[0];
    await this._say(chat, `¡Listo${first ? ', ' + first : ''}! ✅ Tu pedido quedó registrado.\nEn un momento te confirmo el total con envío 🛵`);
    st.state = 'awaiting_shipping';
    st.orderId = orderId;
    st.lastReminderAt = Date.now();
    if (!orderId) {
      // Sin Firebase: que lo atienda una persona
      st.humanUntil = Date.now() + 3 * HOUR;
      this.wa.emit('order-bot-error', { jid: chat.jid });
    }
    this._ensureWatcher();
  }

  async _createOrder(chat, st) {
    const priced = this._priced(st);
    const subtotal = priced.reduce((s, l) => s + l.price, 0);
    const phone10 = phone10FromJid(chat.jid);
    const items = priced.map(l => {
      const item = {
        name: l.name,
        quantity: l.quantity,
        unitPrice: l.unitPrice,
        price: l.price,
        customizations: [l.detalle, ...l.extras].filter(Boolean).join(' · '),
        specifications: '',
      };
      if (l.productId != null) { item.id = l.productId; item.productId = l.productId; }
      return item;
    });
    const order = {
      customer: {
        name: st.name || chat.name || phone10,
        phone: phone10,
        address: st.address,
        ...(st.coords ? { coordinates: st.coords } : {}),
      },
      items,
      subtotal,
      subtotalAfterDiscount: subtotal,
      deliveryFee: 0,
      total: subtotal,
      notes: 'Pedido por WhatsApp (bot) · envío por confirmar',
      deliveryType: 'delivery',
      paymentMethod: 'Por confirmar',
      discountAmount: 0,
      source: 'whatsapp-bot',
      waJid: chat.jid,
      waShippingPending: true,
      orderNumber: `${mxDateParts()}-${Math.floor(Math.random() * 900) + 100}`,
      timestamp: new Date(),
      status: 'pending',
      confirmed: false,
      onWaySent: false,
      arrivedSent: false,
      paid: false,
      pointsEarned: Math.max(0, Math.floor(subtotal / 10)),
      pointsCredited: false,
      pointsAdded: 0,
      estimatedTime: 15 + items.length * 5,
    };
    if (st.clienteId) order.clienteId = st.clienteId;
    const id = await store.addDoc('orders', order);
    console.log(`[WA bot] Pedido ${order.orderNumber} creado (${id}) para ${phone10}`);
    return id;
  }

  // ── Vigilar pedidos esperando costo de envío ─────────────────────────
  _ensureWatcher() {
    if (this._watchTimer) return;
    this._watchTimer = setInterval(() => this._checkShipping().catch(e => console.warn('[WA bot] watcher:', e.message)), WATCH_INTERVAL_MS);
    if (this._watchTimer.unref) this._watchTimer.unref();
  }

  start() {
    // Reanudar vigilancia de pedidos pendientes tras reiniciar el servidor
    const pending = Object.values(this.wa._chats || {}).some(c => c.pedidoBot && c.pedidoBot.state === 'awaiting_shipping');
    if (pending) this._ensureWatcher();
  }

  async _checkShipping() {
    if (this._watching || !this.wa.connected) return;
    this._watching = true;
    try {
      const chats = Object.values(this.wa._chats || {}).filter(c => c.pedidoBot && c.pedidoBot.state === 'awaiting_shipping' && c.pedidoBot.orderId);
      if (!chats.length) { clearInterval(this._watchTimer); this._watchTimer = null; return; }
      for (const chat of chats) {
        const st = chat.pedidoBot;
        const order = await store.getDoc(`orders/${st.orderId}`);
        if (!order) {
          const hist = await store.getDoc(`orders_history/${st.orderId}`);
          if (!hist) { st.state = 'done'; this._touch(st); }
          continue;
        }
        const status = String(order.status || '').toLowerCase();
        if (['canceled', 'cancelled', 'cancelado'].includes(status)) { st.state = 'done'; this._touch(st); continue; }
        if (order.waShippingFee == null || order.waShippingSentAt) continue;

        const fee = Number(order.waShippingFee) || 0;
        const subtotal = Number(order.subtotal || 0);
        const total = Number(order.total) > 0 ? Number(order.total) : subtotal + fee;
        const eta = this.menu.tiempoEntrega || '45-50 min';
        const msg = fee > 0
          ? `Tu envío es de *${fmt(fee)}* 🛵\nTotal a pagar: *${fmt(total)}*\n\nEn ${eta} estamos con tu pedido; si es antes, te avisamos 🙌`
          : `¡Tu envío va sin costo! 🎉\nTotal a pagar: *${fmt(total)}*\n\nEn ${eta} estamos con tu pedido; si es antes, te avisamos 🙌`;
        try {
          await this._say(chat, msg);
          await store.mergeDoc(`orders/${st.orderId}`, { waShippingSentAt: new Date(), waShippingPending: false });
          st.state = 'done';
          st.humanUntil = 0;
          this._touch(st);
        } catch (e) {
          console.error('[WA bot] No se pudo confirmar envío:', e.message);
        }
      }
    } finally {
      this._watching = false;
    }
  }
}

module.exports = { OrderBot, phone10FromJid, cleanName };
