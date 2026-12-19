/**
 * services/wa-order-bot.js
 * Bot de pedidos por WhatsApp de SR & SRA BURGER.
 *
 * Flujo (solo servicio a domicilio, solo en horario):
 *   nombre → menú (imágenes) → pedido → "¿algo más? aros o coca" → ubicación
 *   → pedido a Control de envíos. Ahí se pone el costo de envío y "Enviar": eso guarda
 *   `waShippingFee` en el pedido y el bot (revisa cada 15 s) le manda al cliente el
 *   total con envío y le pregunta "¿confirmamos su pedido?". Al confirmar pregunta el pago
 *   (efectivo → con cuánto y cambio; transferencia → datos y comprobante). Cierra con el
 *   ticket, "en 45 min aprox" y el recordatorio de los puntos de la página web.
 *
 * El estado de cada conversación vive en chat.pedidoBot (se guarda en data/wa-chats.json).
 * Si alguien del negocio escribe a mano en un chat, el bot se calla 2 horas en ese chat.
 */

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const parser = require('./wa-order-parser');
const ai = require('./wa-ai');
const store = require('./wa-firestore');
const { loadLiveMenu } = require('./wa-live-menu');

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
const LIVE_MENU_TTL_MS = 10 * MIN;    // precios de la web se refrescan cada 10 min

const NO_RE = /^(no+|nop|nel|nada|nada mas|es todo|eso es todo|seria todo|asi esta bien|asi|listo|ya|ya es todo|solo eso|no gracias|no,? gracias|ninguno|ninguna|terminar|ya no)\b/;
const YES_RE = /^(si+|sip|claro|va|ok|okey|dale|sale)\b/;
const CONFIRM_RE = /^(si+|sip|simon|claro|va|ok|okey|oki|dale|sale|confirm\w*|adelante|correcto|de acuerdo|esta bien|bien|perfecto|por favor|porfa|listo)\b/;
const RESET_RE = /\b(borra|borrar|empezar de nuevo|empezar otra vez|reiniciar|cancela|cancelar)\b/;
const HUMAN_RE = /\b(asesor|humano|una persona|encargad[oa]|hablar con alguien)\b/;
const RESET_TEST_RE = /^\s*-\s*reset\s*$/i;  // "-reset": olvidar la conversación (pruebas)
const ORDER_VERB_RE = /^(quiero|quisiera|me (das|da|regalas|mandas|pones)|dame|mandame|regalame|ponme|pideme|ordeno|ordenar|seria|serian|van a ser|para mi)\b/;
const QUESTION_RE = /\b(traen?|incluyen?|vienen?)\b|^(que|cuanto|cuantos|cuanta|como|tienen|hay|traen?|incluyen?|lleva|llevan|de que)\b|que (trae|traen|lleva|llevan|tiene|tienen|incluye|incluyen)|ingredientes|cuanto (cuesta|cuestan|vale|valen|sale|salen|es)|precio/;
const PAPAS_FAQ_RE = /papas|papitas/;
const PAPAS_ASK_RE = /(incluy|trae|vien|lleva|tiene|con papas|sin papas)/;
const CASH_RE = /(efectivo|cash|billete|en persona|contra ?entrega)/;
const CARD_RE = /(tarjeta|terminal|debito|credito)/;
const TRANSFER_RE = /(transferencia|transferir|deposito|spei|clabe)/;
const CLOSED_MENU_MS = 30 * MIN;      // cerrado: aviso de horario + menú, máximo cada 30 min por chat
const CLOSED_REMINDER_MS = 2 * MIN;   // cerrado: entre medio, recordatorio corto máximo cada 2 min

// Horario (igual que js/sr-horario.js). 0 = domingo. [abre, cierra] en minutos.
const CLOSE_MIN = 21 * 60 + 50;
const SCHEDULE = { 0: [16 * 60, CLOSE_MIN], 1: null, 2: [18 * 60, CLOSE_MIN], 3: [18 * 60, CLOSE_MIN], 4: [18 * 60, CLOSE_MIN], 5: [18 * 60, CLOSE_MIN], 6: [16 * 60, CLOSE_MIN] };
const SCHEDULE_TEXT = 'Martes a viernes de 6 PM a 9:50 PM, sábado y domingo de 4 PM a 9:50 PM (lunes descansamos)';
function isOpenNow(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Mexico_City', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(date);
  const get = t => (parts.find(p => p.type === t) || {}).value;
  const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(get('weekday'));
  const min = Number(get('hour')) * 60 + Number(get('minute'));
  const sch = SCHEDULE[day];
  return !!(sch && min >= sch[0] && min < sch[1]);
}

/** Cuándo se abre la próxima vez, en palabras: "hoy a las 6 PM", "mañana a las 4 PM", "el martes a las 6 PM". */
function nextOpeningText(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Mexico_City', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(date);
  const get = t => (parts.find(p => p.type === t) || {}).value;
  const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(get('weekday'));
  const min = Number(get('hour')) * 60 + Number(get('minute'));
  const names = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
  const hourText = m => { const h = Math.floor(m / 60), mm = m % 60; return `${h % 12 || 12}${mm ? ':' + String(mm).padStart(2, '0') : ''} ${h >= 12 ? 'PM' : 'AM'}`; };
  for (let i = 0; i < 8; i++) {
    const d = (day + i) % 7;
    const sch = SCHEDULE[d];
    if (!sch || (i === 0 && min >= sch[0])) continue;
    const when = i === 0 ? 'hoy' : i === 1 ? 'mañana' : `el ${names[d]}`;
    return `${when} a las ${hourText(sch[0])}`;
  }
  return '';
}

const GENERIC_BURGER_RE = /\b(hamburguesas?|hamburgesas?|amburguesas?|burgers?|burguers?)\b/;
const QTY_WORDS = { un: 1, una: 1, uno: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6 };
const HAS_QTY_RE = /\b(\d{1,2}|una?|uno|dos|tres|cuatro|cinco|seis)\b/;

const COMPLEMENT_ANSWER_RE = /(burger|hamburguesa|hot ?dog|complemento|25|para (la|mi|el|las|mis|los))/;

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
    this._live = null;
    this._liveAt = 0;
    this._reloadMenu();
    this._refreshLiveMenu();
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
    try { this.menu = parser.applyLiveMenu(parser.loadMenu(), this._live); }
    catch (e) { console.error('[WA bot] Error leyendo config/wa-bot-menu.json:', e.message); this.menu = null; }
  }
  _product(key) { return this.menu.productos.find(p => p.key === key); }

  /** Precios, descripciones y ocultos de srsburger.com (menuData + admin-settings/main). */
  async _refreshLiveMenu(force = false) {
    if (!force && Date.now() - this._liveAt < LIVE_MENU_TTL_MS) return;
    this._liveAt = Date.now();
    try {
      const live = await loadLiveMenu();
      if (live && live.size) {
        this._live = live;
        this._reloadMenu();
        console.log(`[WA bot] Menú de la web cargado (${live.size} productos)`);
      }
    } catch (e) {
      console.warn('[WA bot] No se pudo leer el menú de la web; uso precios del JSON:', e.message);
    }
  }

  _price(key, size) {
    const line = parser.priceLine(this.menu, { key, qty: 1, size: size || null, options: {} });
    return line ? line.unitPrice : 0;
  }

  _burgerCount(st) {
    return (st.cart || []).filter(c => ['burger', 'hotdog'].includes(this._product(c.key)?.tipo)).reduce((n, c) => n + c.qty, 0);
  }

  // ── Lo que Joel oculta en el Admin de la web no se ofrece ──────────────
  /**
   * Tipos de papas que hay (Gajo, Francesas). Si en la web están ocultas todas las órdenes de
   * un tipo, ese tipo se da por agotado también como complemento y en combos.
   * Con `size`, la combinación exacta de la orden suelta (ej. Gajo XL).
   */
  _papasTypes(size) {
    const op = this.menu.opciones && this.menu.opciones.papas;
    if (!op) return [];
    const loose = this._product('papas');
    const hidden = (loose && loose._ocultoPor) || {};
    const sizes = ((loose && loose.tamanos) || []).map(t => t.nombre);
    return Object.keys(op.valores || {}).filter(v => {
      if (size) return !hidden[`${v} ${size}`];
      return !(sizes.length && sizes.every(sz => hidden[`${v} ${sz}`]));
    });
  }
  _tiposTexto(tipos) { return tipos.map(v => `*${v.toLowerCase()}*`).join(' o '); }

  /** Tamaños que se pueden pedir de un renglón (sin los ocultos en la web). */
  _sizesFor(line) {
    const p = this._product(line.key);
    let sizes = ((p && p.tamanos) || []).filter(t => !t._ocultoWeb);
    const tipo = line.options && line.options.papas;
    if (p && p.key === 'papas' && tipo && p._ocultoPor) sizes = sizes.filter(t => !p._ocultoPor[`${tipo} ${t.nombre}`]);
    return sizes;
  }

  /** "*M* $65 o *XL* $130": las órdenes de papas sueltas que hay. */
  _sueltasTexto(sep = ' o ') {
    const loose = this._product('papas');
    if (!loose || !parser.isAvailable(loose)) return '';
    return this._sizesFor({ key: 'papas', options: {} }).map(t => `*${t.nombre}* ${fmt(t.precio)}`).join(sep);
  }

  _papasRule() {
    const base = 'Las hamburguesas y hotdogs no incluyen papas 🍟';
    const tipos = this._papasTypes();
    if (!tipos.length) return `${base}\nPor ahora no tenemos papas 😔`;
    const sueltas = this._sueltasTexto(' y ');
    return `${base}\nSe les agregan papas ${this._tiposTexto(tipos)} con queso cheddar líquido por *+${fmt(this._price('papas_burger'))}* la porción.${sueltas ? `\nTambién hay órdenes de papas: ${sueltas}.` : ''}`;
  }

  /** Las papas de $25 solo van con hamburguesa u hotdog, y no más de una porción por cada una. */
  _fixPapas(st) {
    const n = this._burgerCount(st);
    const lines = (st.cart || []).filter(c => c.key === 'papas_burger');
    if (!lines.length) return null;
    if (n === 0) {
      st.cart = st.cart.filter(c => c.key !== 'papas_burger');
      const sueltas = this._sueltasTexto();
      return `Las papas de ${fmt(this._price('papas_burger'))} son complemento de hamburguesa u hotdog 🍟${sueltas ? ` Sueltas tenemos ${sueltas}.` : ''}`;
    }
    let total = lines.reduce((a, c) => a + c.qty, 0);
    for (let i = lines.length - 1; i >= 0 && total > n; i--) {
      const cut = Math.min(lines[i].qty, total - n);
      lines[i].qty -= cut;
      total -= cut;
    }
    st.cart = st.cart.filter(c => c.key !== 'papas_burger' || c.qty > 0);
    return null;
  }

  /** Quita del pedido lo que está oculto en la web (producto, tamaño o tipo de papas) y avisa. */
  _filterAvailable(lines) {
    const ok = [];
    const off = [];
    const notes = [];
    const tipos = this._papasTypes();
    for (const l of lines) {
      const p = this._product(l.key);
      if (!parser.isAvailable(p)) { off.push(p.nombre); continue; }
      const esPapas = p.key === 'papas' || p.key === 'papas_burger';
      if ((p.opciones || []).includes('papas')) {
        if (!tipos.length) {
          if (esPapas) { off.push('papas'); continue; }
          // Combo o boneless: se anota, pero sin preguntar el tipo de papas
          l.missing = l.missing.filter(x => x !== 'papas');
          delete l.options.papas;
        } else if (l.options.papas && !tipos.includes(l.options.papas)) {
          const pedidas = `papas ${l.options.papas.toLowerCase()}`;
          if (esPapas) { off.push(`${pedidas} (sí hay ${this._tiposTexto(tipos)})`); continue; }
          notes.push(`Por ahora no tenemos ${pedidas} 😔`);
          delete l.options.papas;
          if (!l.missing.includes('papas')) l.missing.push('papas');
        }
      }
      if (l.size) {
        const sizes = this._sizesFor(l);
        if (!sizes.some(t => t.nombre === l.size)) {
          const nombre = p.key === 'papas' ? `Papas ${l.options.papas || ''} ${l.size}`.replace(/\s+/g, ' ') : `${p.nombre} ${l.size}`;
          off.push(sizes.length ? `${nombre} (sí hay ${sizes.map(t => `*${t.nombre}*`).join(' o ')})` : nombre);
          continue;
        }
        // No dijo tamaño y el de siempre está oculto: no se le anota otro por nuestra cuenta
        // (cuesta distinto); se le pregunta.
        if (l.sizeDefault && l.size !== p.tamanos[0].nombre) {
          l.size = null;
          if (!l.missing.includes('size')) l.missing.unshift('size');
        }
      }
      ok.push(l);
    }
    if (off.length) notes.unshift(`Por ahora no tenemos ${[...new Set(off)].join(', ')} 😔`);
    return { ok, note: notes.length ? [...new Set(notes)].join('\n') : null };
  }

  /** Cuando solo queda una opción posible no se pregunta: se anota y se avisa. */
  _autoFill(st) {
    const notes = [];
    const tipos = this._papasTypes();
    for (const l of st.cart || []) {
      const p = this._product(l.key);
      if (!p) continue;
      const esPapas = p.key === 'papas' || p.key === 'papas_burger';
      // Combo o boneless con un solo tipo de papas disponible
      if (l.missing.includes('papas') && tipos.length === 1 && !esPapas) {
        l.options.papas = tipos[0];
        l.missing = l.missing.filter(x => x !== 'papas');
        notes.push(`Por ahora solo tenemos papas ${tipos[0].toLowerCase()} 🍟`);
      }
      // Solo queda el tamaño de siempre (el primero): se anota sin preguntar. Si el que queda es
      // otro, se pregunta con su precio. Las papas con hamburguesa se preguntan: complemento u orden.
      if (l.missing.includes('size') && !(p.key === 'papas' && this._burgerCount(st) > 0 && !l.aparte)) {
        const sizes = this._sizesFor(l);
        if (sizes.length === 1 && sizes[0].nombre === p.tamanos[0].nombre) { l.size = sizes[0].nombre; l.missing = l.missing.filter(x => x !== 'size'); }
      }
    }
    return notes.length ? [...new Set(notes)].join('\n') : null;
  }

  _productInfo(key) {
    const p = this._product(key);
    if (!p) return '';
    let price = '';
    if (p.tamanos && p.tamanos.length) {
      price = p.tamanos.filter(t => !t._ocultoWeb).map(t => `${t.nombre} ${fmt(t.precio)}`).join(' · ');
    } else {
      price = fmt(p.precio);
    }
    const desc = p.descripcion || p.detalle || '';
    let txt = `*${p.nombre}* — ${price}${desc ? '\n' + desc : ''}`;
    const tiposPapas = this._papasTypes();
    if (['burger', 'hotdog'].includes(p.tipo) && tiposPapas.length) txt += `\n🍟 No incluye papas: puede agregarle ${tiposPapas.map(v => v.toLowerCase()).join(' o ')} con cheddar por +${fmt(this._price('papas_burger'))}.`;
    if (!parser.isAvailable(p)) txt = `Por ahora no tenemos *${p.nombre}* 😔`;
    return txt;
  }

  /** Preguntas: "¿qué trae la premium?", "¿traen papas?", "¿cuánto cuesta el combo duo?" */
  // ── "Una hamburguesa" sin decir cuál ───────────────────────────────────
  /** Lista de hamburguesas disponibles con precio, para preguntar de cuál. */
  _burgerListQuestion() {
    const rows = this.menu.productos
      .filter(p => p.tipo === 'burger' && parser.isAvailable(p))
      .map(p => `• *${p.nombre.replace(/^Hamburguesa\s+/i, '')}* ${fmt(p.precio)}`);
    return `Con gusto 🍔 ¿De cuál?\n${rows.join('\n')}`;
  }

  /** ¿Pidió "hamburguesa(s)" en general, sin que se reconociera ninguna del menú? Guarda la cantidad. */
  _isGenericBurger(st, t, lines) {
    if (!GENERIC_BURGER_RE.test(t)) return false;
    if (lines.some(l => this._product(l.key)?.tipo === 'burger')) return false;
    // "las papas son para la hamburguesa": habla de la que ya pidió, no pide otra
    if (this._burgerCount(st) > 0 && new RegExp('\\bpara (la|las|mi|mis|su|sus|el|los) ' + GENERIC_BURGER_RE.source.replace(/^\\b/, '')).test(t)) return false;
    const qm = new RegExp(HAS_QTY_RE.source + '\\s+(?:de\\s+)?(?:las\\s+|los\\s+)?' + GENERIC_BURGER_RE.source.replace(/^\\b/, '')).exec(t);
    const qty = qm ? (Number(qm[1]) || QTY_WORDS[qm[1]] || 1) : 1;
    st.genericQty = qty > 1 ? qty : null;
    return true;
  }

  /** "2 hamburguesas" → "premium": la cantidad dicha antes aplica a la que eligió. */
  _applyGenericQty(st, t, lines) {
    if (!lines.length) return;
    const qty = st.genericQty;
    st.genericQty = null;
    if (!qty || lines.length !== 1 || HAS_QTY_RE.test(t)) return;
    if (this._product(lines[0].key)?.tipo === 'burger') lines[0].qty = qty;
  }

  /**
   * Tras preguntar "¿de cuál hamburguesa?", acepta el nombre corto ("bbq", "la guacamole").
   * Devuelve renglones solo si el texto apunta a UNA hamburguesa.
   */
  _pickBurgerByWord(t) {
    const words = new Set(t.split(/\s+/).filter(w => w.length >= 3));
    const hits = this.menu.productos.filter(p => p.tipo === 'burger' && parser.isAvailable(p)
      && parser.normalize(p.nombre).split(/\s+/).some(w => w.length >= 3 && !/^(hamburguesa|burger)$/.test(w) && words.has(w)));
    if (hits.length !== 1) return [];
    const qm = HAS_QTY_RE.exec(t);
    return [{ key: hits[0].key, qty: qm ? (Number(qm[1]) || QTY_WORDS[qm[1]] || 1) : 1, size: null, options: {}, missing: [] }];
  }

  // ── IA: interpreta lo que las reglas no entendieron ────────────────────
  _menuTextForAI() {
    const rows = [];
    for (const p of this.menu.productos) {
      if (!parser.isAvailable(p)) continue;
      if (p.key === 'papas_burger' && !this._papasTypes().length) continue;
      const price = p.tamanos && p.tamanos.length
        ? p.tamanos.filter(x => !x._ocultoWeb).map(x => `${x.nombre} ${fmt(x.precio)}`).join(' / ')
        : fmt(p.precio);
      const opts = (p.opciones || []).map(o => {
        const op = this.menu.opciones[o];
        if (!op) return '';
        const valores = o === 'papas' ? this._papasTypes() : Object.keys(op.valores);
        return valores.length ? `${op.etiqueta.toLowerCase()}: ${valores.join(' o ')}` : '';
      }).filter(Boolean).join('; ');
      const desc = p.descripcion || p.detalle || '';
      const nota = p.key === 'papas_burger' ? ' (solo como complemento de hamburguesa u hot dog)' : '';
      rows.push(`- [${p.tipo}] ${p.nombre}${nota}: ${price}${opts ? ` | elegir ${opts}` : ''}${desc ? ` | ${String(desc).slice(0, 160)}` : ''}`);
    }
    return rows.join('\n');
  }

  /**
   * Pide a la IA que interprete el mensaje. Devuelve true si ya se contestó al cliente
   * (se anotó algo o se mandó una respuesta), false si hay que seguir con las reglas.
   */
  async _tryAI(chat, st, text) {
    if (!ai.isEnabled()) return false;
    const cart = this._priced(st).map(l => `${l.quantity} ${l.name}`).join(', ');
    const out = await ai.interpret({
      jid: chat.jid,
      text,
      negocio: this.menu.negocio,
      menuText: this._menuTextForAI(),
      rulesText: `- ${this._papasRule().replace(/[*🍟]/g, '').replace(/\n/g, '\n- ')}`,
      scheduleText: SCHEDULE_TEXT,
      cartText: cart,
      stateText: st.state === 'more' ? 'ya tiene productos anotados; se le preguntó si desea agregar algo más' : 'se le pidió que diga qué quiere pedir',
      history: (chat.messages || []).filter(m => m.text).slice(-9, -1),
    });
    if (!out) return false;
    if (out.pedido) {
      const lines = parser.parseOrderText(this.menu, out.pedido);
      if (lines.length) {
        if (st.state === 'more') {
          for (const l of lines) {
            if (l.key === 'coca' && l.missing.includes('size') && parser.sizeAvailable(this._product('coca'), '600 ml')) { l.size = '600 ml'; l.missing = l.missing.filter(x => x !== 'size'); }
          }
        }
        st.fails = 0;
        st.genericQty = null;
        this._take(st, lines);
        await this._askPendingOrMore(chat, st);
        return true;
      }
    }
    if (out.respuesta) {
      st.fails = 0;
      await this._say(chat, out.respuesta);
      return true;
    }
    return false;
  }

  async _maybeAnswer(chat, st, text, t) {
    const isQuestion = /\?/.test(String(text || '')) || QUESTION_RE.test(t);
    if (!isQuestion || ORDER_VERB_RE.test(t)) return false;
    if (PAPAS_FAQ_RE.test(t) && PAPAS_ASK_RE.test(t)) {
      await this._say(chat, this._papasRule());
      return true;
    }
    const lines = parser.parseOrderText(this.menu, text);
    if (!lines.length) return false;
    const keys = [...new Set(lines.map(l => l.key))].slice(0, 3);
    const parts = keys.map(k => this._productInfo(k)).filter(Boolean);
    const canAdd = st.state === 'ordering' || st.state === 'more';
    if (canAdd) st.lastAsked = lines.filter(l => parser.isAvailable(this._product(l.key)));
    await this._say(chat, parts.join('\n\n') + (canAdd && st.lastAsked.length ? '\n\n¿Se lo anoto? 😊' : ''));
    return true;
  }

  /** "-reset": olvidar todo del chat para probar como cliente nuevo. */
  _testReset(chat) {
    chat.pedidoBot = { state: 'idle', cart: [], skipLookup: true, updatedAt: Date.now() };
    chat.botPaused = false;
    this.wa._scheduleChatsSave();
  }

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
    if (!sent) await this._say(chat, 'Puede ver el menú completo en *srsburger.com* 🍔');
  }

  // ── Mensajes propios (fromMe) ─────────────────────────────────────────
  /** Llamar con cada mensaje fromMe. Si no lo mandó el bot, alguien del negocio tomó el chat. */
  onOwnMessage(chat, m) {
    const id = m?.key?.id;
    if (!id || this.botMsgIds.has(id)) return;
    // "-reset" escrito desde el teléfono del negocio en ese chat
    if (RESET_TEST_RE.test(this.wa._extractText(m.message || {}))) { this._testReset(chat); return; }
    const ts = m.messageTimestamp ? Number(m.messageTimestamp) * 1000 : Date.now();
    if (Date.now() - ts > 2 * MIN) return; // historial viejo
    const st = chat.pedidoBot || (chat.pedidoBot = { state: 'idle' });
    st.humanUntil = Date.now() + HUMAN_PAUSE_MS;
    this.wa._scheduleChatsSave();
  }

  // ── Mensajes del cliente ──────────────────────────────────────────────
  async handle(chat, m, text) {
    if (!this.isEnabled() || !this.menu) return false;

    // Pruebas: "-reset" olvida la conversación y lo trata como cliente nuevo
    if (RESET_TEST_RE.test(String(text || ''))) {
      this._testReset(chat);
      try { await this._say(chat, '🔄 Listo, olvidé esta conversación (modo prueba). Escriba algo para empezar como cliente nuevo.'); } catch (_) {}
      return true;
    }
    if (chat.botPaused) return true;
    this._refreshLiveMenu();

    const now = Date.now();
    const st = chat.pedidoBot || (chat.pedidoBot = { state: 'idle' });

    // Si alguien del negocio tomó el chat a mano, el bot no se mete (tampoco fuera de horario)
    if (st.humanUntil && now < st.humanUntil) return true;

    // Fuera de horario: avisa el horario y manda el menú, pero NO levanta pedidos.
    // Los pedidos que ya estaban en curso siguen su flujo.
    const enCurso = ['awaiting_shipping', 'confirm_order', 'ask_payment', 'ask_cash', 'done'].includes(st.state);
    if (!enCurso && this._config.respetarHorario !== false && !isOpenNow()) {
      const abre = nextOpeningText();
      try {
        if (!st.closedNoticeAt || now - st.closedNoticeAt > CLOSED_MENU_MS) {
          if (!['idle', 'ask_name'].includes(st.state)) this._reset(st); // un carrito a medias no se queda abierto
          st.closedNoticeAt = now;
          st.closedReminderAt = now;
          this.wa._scheduleChatsSave();
          await this._say(chat, `¡Hola! 😊 Por ahora estamos cerrados${abre ? ` y abrimos ${abre}` : ''}.\nNuestro horario: ${SCHEDULE_TEXT}.\n\nLe comparto el menú para que lo vaya viendo 🍔`);
          await this._sendMenu(chat);
          await this._say(chat, `Para pedir, escríbanos ${abre || 'en nuestro horario'} y con gusto tomamos su pedido 🙌`);
        } else if (!st.closedReminderAt || now - st.closedReminderAt > CLOSED_REMINDER_MS) {
          st.closedReminderAt = now;
          this.wa._scheduleChatsSave();
          await this._say(chat, `Por ahora estamos cerrados y no podemos tomar pedidos 🙏 Abrimos ${abre || 'en nuestro horario'}. Arriba le dejé el menú.`);
        }
      } catch (e) { console.error('[WA bot] Aviso de cerrado:', e.message); }
      return true;
    }

    // Caducar conversaciones viejas
    const age = now - (st.updatedAt || 0);
    if (['ask_name', 'ordering', 'ask_option', 'more', 'ask_address'].includes(st.state) && age > CART_EXPIRE_MS) this._reset(st);
    if (['awaiting_shipping', 'confirm_order', 'ask_payment', 'ask_cash'].includes(st.state) && age > WAITING_EXPIRE_MS) this._reset(st);
    if (st.state === 'done' && age > DONE_QUIET_MS) this._reset(st);

    const loc = m?.message?.locationMessage || m?.message?.liveLocationMessage || null;
    // Con faltas de ortografía corregidas hacia el menú ("efetivo", "amburgesa"); el nombre y la dirección se dejan tal cual
    const t = ['ask_name', 'ask_address', 'ask_cash'].includes(st.state) ? parser.normalize(text) : parser.fixTypos(this.menu, parser.normalize(text));
    if (!t && !loc) return true; // stickers, audios… los ve Joel

    try {
      // Pedir a una persona
      if (HUMAN_RE.test(t) && !['awaiting_shipping', 'done'].includes(st.state)) {
        chat.botPaused = true;
        await this._say(chat, 'Claro 🙌 En un momento le atiende una persona.');
        return this._touch(st);
      }

      // Horario / "¿dónde están?": solo servicio a domicilio (no se da la dirección del local)
      if (['idle', 'ordering', 'more'].includes(st.state)) {
        let reply = null;
        if (/\b(horario|a que hora|hasta que hora|abren|cierran)\b/.test(t)) reply = `🕐 ${SCHEDULE_TEXT}.`;
        else if (/(donde (estan|se ubican|quedan|se encuentran)|su (direccion|ubicacion)|(ir|pasar) por|recoger|sucursal|para llevar|comer ahi)/.test(t)) {
          reply = 'Por ahora solo tenemos *servicio a domicilio* 🛵 Le llevamos su pedido hasta su casa.';
        }
        if (reply) {
          await this._say(chat, reply);
          if (st.state === 'idle') await this._start(chat, st, '');
          return this._touch(st);
        }
      }

      // Preguntas sobre el menú (qué trae, cuánto cuesta, si incluye papas)
      if (['idle', 'ordering', 'more', 'ask_option'].includes(st.state) && await this._maybeAnswer(chat, st, text, t)) {
        if (st.state === 'idle') await this._start(chat, st, '');
        else if (st.state === 'ask_option' && st.cart[st.asking?.idx]) await this._say(chat, this._questionFor(st.cart[st.asking.idx], st.asking.what, st));
        return this._touch(st);
      }

      switch (st.state) {
        case 'idle': await this._start(chat, st, text); break;
        case 'ask_name': await this._onName(chat, st, text); break;
        case 'ordering': await this._onOrdering(chat, st, text, t); break;
        case 'ask_option': await this._onOption(chat, st, text, t); break;
        case 'more': await this._onMore(chat, st, text, t); break;
        case 'ask_address': await this._onAddress(chat, st, text, loc); break;
        case 'confirm_order': await this._onConfirm(chat, st, text, t); break;
        case 'ask_payment': await this._onPayment(chat, st, text, t); break;
        case 'ask_cash': await this._onCash(chat, st, text, t); break;
        case 'awaiting_shipping':
          if (!st.lastReminderAt || now - st.lastReminderAt > REMINDER_COOLDOWN_MS) {
            st.lastReminderAt = now;
            await this._say(chat, 'Ya tenemos su pedido 🙌 En un momento le mando el total.');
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
    st.pendingNote = null;
    const firstLines = parser.parseOrderText(this.menu, text);
    this._take(st, firstLines);
    st.askBurger = this._isGenericBurger(st, parser.normalize(text), firstLines);

    if (!st.name && !st.skipLookup) {
      const found = await this._lookupName(phone10FromJid(chat.jid));
      if (found) { st.name = found.name; st.clienteId = found.clienteId; if (found.address && !st.address) st.address = found.address; st.registered = true; }
    }

    if (!st.name) {
      st.state = 'ask_name';
      await this._say(chat, `¡Hola! 😊 Bienvenido a *${this.menu.negocio}* 🍔\n¿Me regala su nombre?`);
      return;
    }
    const first = st.name.split(' ')[0];
    if (st.cart.length) {
      await this._say(chat, `¡Hola, ${first}! 👋`);
      await this._askPendingOrMore(chat, st);
    } else {
      await this._say(chat, `¡Hola, ${first}! 👋 Le paso el menú 👇`);
      await this._askOrder(chat, st);
    }
  }

  async _askOrder(chat, st) {
    await this._sendMenu(chat);
    st.state = 'ordering';
    const note = st.pendingNote ? st.pendingNote + '\n\n' : '';
    st.pendingNote = null;
    if (st.askBurger) {
      st.askBurger = false;
      await this._say(chat, note + this._burgerListQuestion());
      return;
    }
    await this._say(chat, note + '¿Qué se le antoja? 😋');
  }

  async _onName(chat, st, text) {
    const lines = parser.parseOrderText(this.menu, text, { fuzzy: false }); // un nombre no se "corrige" hacia el menú
    if (lines.length) {
      this._take(st, lines);
      await this._say(chat, '¡Anotado! 📝 ¿A nombre de quién?');
      return;
    }
    if (this._isGenericBurger(st, parser.normalize(text), lines)) {
      st.askBurger = true;
      await this._say(chat, 'Claro 🍔 Primero, ¿me regala su nombre?');
      return;
    }
    const name = cleanName(text);
    if (!name) {
      await this._say(chat, '¿Me regala su nombre, por favor? 😊');
      return;
    }
    st.name = name;
    this._registerClient(chat, st); // sin esperar
    const first = name.split(' ')[0];
    if (st.cart && st.cart.length) {
      await this._say(chat, `Mucho gusto, ${first} 🙌`);
      await this._askPendingOrMore(chat, st);
    } else {
      await this._say(chat, `Mucho gusto, ${first} 🙌 Le paso el menú 👇`);
      await this._askOrder(chat, st);
    }
  }

  async _onOrdering(chat, st, text, t) {
    if (RESET_RE.test(t)) { st.cart = []; await this._say(chat, 'Listo, sin pedido 👍 Aquí estamos cuando guste.'); this._reset(st); return; }
    if (YES_RE.test(t) && st.lastAsked && st.lastAsked.length) {
      const asked = st.lastAsked; st.lastAsked = null;
      this._take(st, asked);
      return this._askPendingOrMore(chat, st);
    }
    if (/\b(menu|carta)\b/.test(t)) { await this._askOrder(chat, st); return; }
    let lines = parser.parseOrderText(this.menu, text);
    const fromAsked = this._linesFromLastAsked(st, text, t, lines);
    if (fromAsked) lines = fromAsked;
    if (this._isGenericBurger(st, t, lines)) {
      if (lines.length) { st.fails = 0; this._take(st, lines); }
      const note = st.pendingNote ? st.pendingNote + '\n\n' : '';
      st.pendingNote = null;
      await this._say(chat, note + this._burgerListQuestion());
      return;
    }
    if (!lines.length) lines = this._pickBurgerByWord(t);
    this._applyGenericQty(st, t, lines);
    if (!lines.length) {
      if (NO_RE.test(t) && !(st.cart || []).length) {
        await this._say(chat, 'Va 👍 Aquí estamos cuando guste.');
        this._reset(st);
        return;
      }
      if (await this._tryAI(chat, st, text)) return;
      return this._notUnderstood(chat, st, 'Perdón, no lo encontré en el menú 😅 ¿Me lo escribe como aparece? Ej: *1 Premium*.');
    }
    st.fails = 0;
    this._take(st, lines);
    await this._askPendingOrMore(chat, st);
  }

  /**
   * Después de "¿qué trae la premium?": "1 con papas" / "dame 2" se refiere a ese producto.
   * Devuelve los renglones a agregar o null.
   */
  _linesFromLastAsked(st, text, t, lines) {
    const asked = st.lastAsked;
    if (!asked || !asked.length) return null;
    const onlyPapas = lines.every(l => l.key === 'papas' || l.key === 'papas_burger');
    if (!onlyPapas) return null;
    const qm = /^\s*(\d{1,2}|una?|uno|dos|tres|cuatro|cinco)\b/.exec(t);
    const words = { un: 1, una: 1, uno: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5 };
    if (!qm && !lines.length && !YES_RE.test(t)) return null;
    const qty = qm ? (Number(qm[1]) || words[qm[1]] || 1) : null;
    const out = asked.map(l => ({ ...l, qty: qty || l.qty, options: { ...l.options }, missing: [...l.missing] }));
    const isMain = out.some(l => ['burger', 'hotdog'].includes(this._product(l.key)?.tipo));
    for (const l of lines) {
      if (isMain && /con papas|papas/.test(t)) {
        out.push({ ...l, key: 'papas_burger', size: null, qty: qty || 1, missing: l.options.papas ? [] : ['papas'] });
      } else {
        out.push(l);
      }
    }
    st.lastAsked = null;
    return out;
  }

  /** Agrega renglones: quita lo no disponible y aplica la regla de papas complemento. */
  _take(st, lines) {
    st.lastAsked = null;
    const { ok, note } = this._filterAvailable(lines);
    this._addLines(st, ok);
    const papasNote = this._fixPapas(st);
    const autoNote = this._autoFill(st);
    const notes = [st.pendingNote, note, autoNote, papasNote].filter(Boolean);
    st.pendingNote = notes.length ? notes.join('\n') : null;
  }

  async _notUnderstood(chat, st, msg) {
    st.fails = (st.fails || 0) + 1;
    if (st.fails >= 3) {
      chat.botPaused = true;
      await this._say(chat, 'Le paso con una persona para ayudarle 🙌 En un momento le responden.');
      return;
    }
    await this._say(chat, st.fails === 2 ? `${msg}\nSi prefiere, escriba *asesor*.` : msg);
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

  /** ¿Estas papas sueltas podrían ser el complemento de $25? (hay hamburguesa u hot dog en el pedido) */
  _puedeComplemento(line, st) {
    const comp = this._product('papas_burger');
    const tipo = line.options && line.options.papas;
    const tipos = this._papasTypes();
    return this._burgerCount(st || this._st || {}) > 0 && !line.aparte && !!comp && parser.isAvailable(comp)
      && (tipo ? tipos.includes(tipo) : tipos.length > 0);
  }

  /** "En XL no tenemos papas gajo 😔 (sí hay en *M*)" o "Por ahora no tenemos papas gajo 😔". */
  _noHayPapas(tipo, size) {
    const nombre = `papas ${String(tipo).toLowerCase()}`;
    if (size && this._papasTypes().includes(tipo)) {
      const otros = this._sizesFor({ key: 'papas', options: { papas: tipo } }).map(sz => `*${sz.nombre}*`);
      return `En *${size}* no tenemos ${nombre} 😔${otros.length ? ` (sí hay en ${otros.join(' o ')})` : ''}`;
    }
    return `Por ahora no tenemos ${nombre} 😔`;
  }

  _questionFor(line, what, st) {
    const p = this._product(line.key);
    const label = p.key === 'papas_burger' || p.key === 'papas' ? '' : `${p.nombre}: `;
    if (what === 'size') {
      const sizes = this._sizesFor(line);
      if (p.key === 'papas' && this._puedeComplemento(line, st)) {
        return `¿Las papas son *para su burger* (+${fmt(this._price('papas_burger'))}, con cheddar) o una orden aparte: ${sizes.map(t => `*${t.nombre}* ${fmt(t.precio)}`).join(' o ')}?`;
      }
      // Solo queda un tamaño y no es el de siempre: se confirma con su precio
      if (sizes.length === 1) {
        const tipo = p.key === 'papas' && line.options && line.options.papas;
        const nombre = p.key === 'papas' ? `las papas${tipo ? ' ' + tipo.toLowerCase() : ''}` : p.nombre;
        return `Por ahora ${nombre} solo hay en *${sizes[0].nombre}* (${fmt(sizes[0].precio)}) ¿Se lo anoto así?`;
      }
      if (p.key === 'papas') return `¿Las papas ${sizes.map(t => `*${t.nombre}* (${fmt(t.precio)})`).join(' o ')}?`;
      const opts = sizes.map(t => `*${t.nombre}*`);
      const list = opts.length > 1 ? `${opts.slice(0, -1).join(', ')} o ${opts[opts.length - 1]}` : opts[0];
      return `¿De qué tamaño ${p.tipo === 'bebida' ? 'la' : 'el'} ${p.nombre}? ${list}`;
    }
    if (what === 'papas') {
      const size = p.key === 'papas' ? line.size : null;
      const tipos = this._papasTypes(size);
      if (tipos.length === 1) {
        // En ese tamaño solo queda un tipo, o de plano solo hay un tipo de papas
        const donde = size && this._papasTypes().length > 1 ? `En *${size}* solo` : 'Por ahora solo';
        return `${label}${donde} tenemos papas *${tipos[0].toLowerCase()}* 🍟 ¿Se las pongo así?`;
      }
    }
    const op = this.menu.opciones[what];
    return `${label}${op ? op.pregunta : '¿Cuál prefiere?'}`;
  }

  async _askPendingOrMore(chat, st) {
    this._st = st;
    const note = st.pendingNote ? st.pendingNote + '\n\n' : '';
    st.pendingNote = null;
    const idx = st.cart.findIndex(c => c.missing.length);
    if (idx >= 0) {
      st.state = 'ask_option';
      st.asking = { idx, what: st.cart[idx].missing[0] };
      st.optionFails = 0;
      await this._say(chat, note + this._questionFor(st.cart[idx], st.asking.what, st));
      return;
    }
    if (!st.cart.length) {
      st.state = 'ordering';
      await this._say(chat, note + '¿Qué le gustaría pedir? 😊');
      return;
    }
    st.state = 'more';
    await this._say(chat, note + this._moreQuestion(st));
  }

  async _onOption(chat, st, text, t) {
    const { idx, what } = st.asking || {};
    const line = st.cart[idx];
    if (!line) return this._askPendingOrMore(chat, st);
    const p = this._product(line.key);
    let value = null;
    const num = /^\s*([1-9])\s*$/.exec(t);
    // Papas sin tamaño + hay burger: "para la burger" → papas complemento de $25
    if (what === 'size' && p.key === 'papas' && this._burgerCount(st) > 0 && COMPLEMENT_ANSWER_RE.test(t) && !parser.resolveSize(p, t)) {
      const yaTiene = st.cart.filter(c => c.key === 'papas_burger').reduce((n, c) => n + c.qty, 0);
      line.key = 'papas_burger';
      line.size = null;
      line.qty = Math.max(1, this._burgerCount(st) - yaTiene);
      // "gajo, para la burger": el tipo dicho en la misma respuesta también cuenta
      const tipoDicho = parser.resolveOption(this.menu, 'papas', t);
      if (tipoDicho && this._papasTypes().includes(tipoDicho)) line.options.papas = tipoDicho;
      line.missing = line.options.papas ? [] : ['papas'];
      const papasNote = this._fixPapas(st);
      if (papasNote) st.pendingNote = papasNote;
      return this._askPendingOrMore(chat, st);
    }
    if (what === 'size' && p.key === 'papas' && /(aparte|orden|suelta|sola|separad)/.test(t) && !parser.resolveSize(p, t)) {
      line.aparte = true;
      return this._askPendingOrMore(chat, st);
    }
    // Alias de tamaños de las papas sueltas y de tipos (gajo/francesas), para separar "xl francesas"
    const loose = this._product('papas');
    const sizeRes = loose ? loose.tamanos.flatMap(tm => tm._aliases) : [];
    const typeRes = ((this.menu.opciones.papas || {})._valores || []).flatMap(v => v.res);
    const strip = (txt, res) => res.reduce((acc, re) => { re.lastIndex = 0; return acc.replace(re, ' '); }, txt);

    // Se preguntaba el tipo del complemento ($25) y contestó con un tamaño ("xl francesas") o
    // "aparte": quiere una orden suelta, no el complemento.
    if (p.key === 'papas_burger' && what === 'papas' && loose && parser.isAvailable(loose)
      && (parser.resolveSize(loose, strip(t, typeRes)) || /\b(aparte|orden|suelta|sola|separad\w*)\b/.test(t))) {
      const qm = HAS_QTY_RE.exec(t);
      line.key = 'papas';
      line.size = null;
      line.aparte = true;
      line.qty = qm ? (Number(qm[1]) || QTY_WORDS[qm[1]] || 1) : 1;
      line.missing = ['size', ...(line.options.papas ? [] : ['papas'])];
      st.asking = { idx, what: 'size' };
      return this._onOption(chat, st, text, t);
    }

    // Papas sueltas: puede decir tamaño y tipo juntos ("gajo m"), o cambiar de tamaño cuando el
    // tipo que quería no hay en el que pidió ("en XL no hay gajo, sí en M" → "m").
    if (p.key === 'papas') {
      // En las palabras que valen para las dos cosas ("normales") manda lo que se preguntó
      const sz = what === 'size' ? parser.resolveSize(p, t) : parser.resolveSize(p, strip(t, typeRes));
      const tp = what === 'size' ? parser.resolveOption(this.menu, 'papas', strip(t, sizeRes)) : parser.resolveOption(this.menu, 'papas', t);
      const size2 = sz || line.size;
      const tipo2 = tp || line.options.papas || line.wantedPapas;
      const cambia = (sz && sz !== line.size) || (tp && tp !== line.options.papas);
      if (cambia && size2 && tipo2) {
        const oculto = (p._ocultoPor || {})[`${tipo2} ${size2}`] || !parser.sizeAvailable(p, size2);
        if (!oculto) {
          line.size = size2;
          line.options.papas = tipo2;
          line.missing = [];
          delete line.wantedPapas;
          return this._askPendingOrMore(chat, st);
        }
        // Pidió una combinación que no hay ("gajo xl"): se queda el tamaño y se ofrece lo que sí hay
        if (sz && tp && parser.sizeAvailable(p, size2)) {
          line.size = size2;
          delete line.options.papas;
          line.missing = ['papas'];
          line.wantedPapas = tipo2;
          st.asking = { idx, what: 'papas' };
          const hay = this._papasTypes(size2);
          const q = hay.length === 1 ? `¿Se las pongo *${hay[0].toLowerCase()}*?` : this._questionFor(line, 'papas', st);
          await this._say(chat, `${this._noHayPapas(tipo2, size2)} ${q}`);
          return;
        }
      }
    }
    if (what === 'size') {
      value = parser.resolveSize(p, t);
      if (!value && num) value = (p.tamanos[Number(num[1]) - 1] || {}).nombre || null;
      // "Solo hay en XL ($95), ¿se lo anoto así?" → sí / no
      const sizes = this._sizesFor(line);
      if (!value && sizes.length === 1 && !(p.key === 'papas' && this._puedeComplemento(line, st))) {
        if (YES_RE.test(t)) value = sizes[0].nombre;
        else if (NO_RE.test(t)) {
          st.cart.splice(idx, 1);
          return this._askPendingOrMore(chat, st);
        }
      }
    } else {
      value = parser.resolveOption(this.menu, what, t);
      if (!value && num) value = Object.keys(this.menu.opciones[what]?.valores || {})[Number(num[1]) - 1] || null;
    }
    // Lo oculto en la web no se anota
    if (what === 'size' && value && !this._sizesFor(line).some(sz => sz.nombre === value)) {
      await this._say(chat, `Ese tamaño no lo tenemos 😔 ${this._questionFor(line, what, st)}`);
      return;
    }
    if (what === 'papas') {
      const size = p.key === 'papas' ? line.size : null;
      const tipos = this._papasTypes(size);
      const esPapas = p.key === 'papas' || p.key === 'papas_burger';
      if (!value && tipos.length === 1 && YES_RE.test(t)) value = tipos[0];
      if (!value && tipos.length === 1 && esPapas && NO_RE.test(t)) {
        st.cart.splice(idx, 1); // "solo tenemos francesas, ¿se las pongo así?" → "no"
        st.papasOffered = true;  // ya dijo que no: no se le vuelven a ofrecer
        return this._askPendingOrMore(chat, st);
      }
      if (value && !tipos.includes(value)) {
        line.wantedPapas = value;
        const q = tipos.length === 1 ? `¿Se las pongo *${tipos[0].toLowerCase()}*?` : this._questionFor(line, what, st);
        await this._say(chat, `${this._noHayPapas(value, size)} ${q}`);
        return;
      }
    }
    if (!value) {
      // Contestó otra cosa que también faltaba ("francesas" cuando se preguntó el tamaño)
      let filled = false;
      let noHay = null;
      for (const other of line.missing.filter(x => x !== what)) {
        let v = other === 'size' ? parser.resolveSize(p, t) : parser.resolveOption(this.menu, other, t);
        if (v && other === 'size' && !this._sizesFor(line).some(sz => sz.nombre === v)) v = null;
        if (v && other === 'papas' && !this._papasTypes().includes(v)) { noHay = v; v = null; }
        if (v) {
          if (other === 'size') line.size = v; else line.options[other] = v;
          line.missing = line.missing.filter(x => x !== other);
          filled = true;
        }
      }
      if (filled) return this._askPendingOrMore(chat, st);
      if (noHay) {
        const hay = this._papasTypes();
        await this._say(chat, `${this._noHayPapas(noHay, null)}${hay.length ? ` (sí hay ${this._tiposTexto(hay)})` : ''} ${this._questionFor(line, what, st)}`);
        return;
      }
      st.optionFails = (st.optionFails || 0) + 1;
      if (st.optionFails >= 3) { chat.botPaused = true; await this._say(chat, 'Le paso con una persona para ayudarle 🙌'); return; }
      await this._say(chat, `Perdón, no le entendí 😅 ${this._questionFor(line, what, st)}`);
      return;
    }
    if (what === 'size') line.size = value; else line.options[what] = value;
    line.missing = line.missing.filter(x => x !== what);
    delete line.wantedPapas;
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
      // Oculto en la web (el producto o ese tamaño): no se ofrece
      const p = this._product(s.key);
      if (!parser.isAvailable(p) || (s.tamano && !parser.sizeAvailable(p, s.tamano))) return false;
      if (s.soloSiHay && !s.soloSiHay.some(tp => tipos.has(tp))) return false;
      return true;
    });
  }

  /** Ofrece papas una vez por pedido: complemento si hay hamburguesa/hot dog, y siempre las órdenes M/XL. */
  _papasOffer(st) {
    st.papasOffer = null;
    const hasPapas = (st.cart || []).some(c => c.key === 'papas' || c.key === 'papas_burger');
    if (hasPapas || st.papasOffered) return '';
    const tamanos = this._sueltasTexto();
    const sueltas = tamanos ? `órdenes de papas ${tamanos}` : '';
    const comp = this._product('papas_burger');
    const tiposPapas = this._papasTypes();
    const n = this._burgerCount(st);
    st.papasOffered = true;
    if (n > 0 && comp && parser.isAvailable(comp) && tiposPapas.length) {
      st.papasOffer = 'complemento';
      const tipos = new Set(st.cart.map(c => this._product(c.key)?.tipo));
      const nombres = [tipos.has('burger') && (n > 1 ? 'hamburguesas' : 'hamburguesa'), tipos.has('hotdog') && (n > 1 ? 'hot dogs' : 'hot dog')].filter(Boolean);
      const paraQue = `${n > 1 ? 'sus' : 'su'} ${nombres.join(' y ')}`;
      const cuales = tiposPapas.map((v, i) => `*${i === 0 ? v : v.toLowerCase()}*`).join(' o ');
      return `\n🍟 ¿Le agrego papas a ${paraQue}? ${cuales} con cheddar por +${fmt(this._price('papas_burger'))}${n > 1 ? ' cada una' : ''}.${sueltas ? ` También hay ${sueltas}.` : ''}`;
    }
    if (sueltas) { st.papasOffer = 'sueltas'; return `\n🍟 También tenemos ${sueltas}.`; }
    return '';
  }

  _moreQuestion(st) {
    const sugs = this._suggestions(st);
    st.sugs = sugs.map(s => s.key);
    const offer = sugs.map(s => `${s.texto} (${s.prefijo || ''}${fmt(this._price(s.key, s.tamano))})`);
    const list = offer.length > 1 ? `${offer.slice(0, -1).join(', ')} o ${offer[offer.length - 1]}` : (offer[0] || '');
    // Repite en corto lo que lleva, para que el cliente vea que se le entendió bien
    const llevo = this._priced(st).map(l => `${l.quantity} ${l.name}`).join(', ');
    return `Anotado ✅ ${llevo} — *${fmt(this._subtotal(st))}*\n¿Algo más?${list ? ` Tenemos ${list} 😋` : ''}${this._papasOffer(st)}`;
  }

  async _onMore(chat, st, text, t) {
    if (RESET_RE.test(t)) {
      st.cart = [];
      st.state = 'ordering';
      await this._say(chat, 'Listo, borré su pedido 👍 ¿Qué le gustaría pedir?');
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
        this._take(st, [line]);
      }
      st.fails = 0;
      return this._askPendingOrMore(chat, st);
    }
    if (YES_RE.test(t) && st.lastAsked && st.lastAsked.length) {
      const asked = st.lastAsked; st.lastAsked = null;
      this._take(st, asked);
      return this._askPendingOrMore(chat, st);
    }
    let lines = parser.parseOrderText(this.menu, text);
    const fromAsked = this._linesFromLastAsked(st, text, t, lines);
    if (fromAsked) lines = fromAsked;
    if (this._isGenericBurger(st, t, lines)) {
      if (lines.length) { st.fails = 0; this._take(st, lines); }
      const note = st.pendingNote ? st.pendingNote + '\n\n' : '';
      st.pendingNote = null;
      await this._say(chat, note + this._burgerListQuestion());
      return;
    }
    if (!lines.length && st.papasOffer !== 'complemento') lines = this._pickBurgerByWord(t);
    this._applyGenericQty(st, t, lines);
    // Se ofrecieron papas para su hamburguesa/hot dog: "sí", "gajo", "francesas"
    const soloPapasSinTamano = lines.length === 1 && lines[0].key === 'papas' && lines[0].missing.includes('size')
      && !/(aparte|orden|suelta|sola|separad)/.test(t);
    if ((!lines.length || soloPapasSinTamano) && st.papasOffer === 'complemento') {
      let tipoPapas = parser.resolveOption(this.menu, 'papas', t);
      if (tipoPapas || soloPapasSinTamano || (YES_RE.test(t) && !(st.lastAsked && st.lastAsked.length))) {
        // La oferta ya decía cuál hay: si solo queda un tipo, es ese
        const hay = this._papasTypes();
        if (!tipoPapas && hay.length === 1) tipoPapas = hay[0];
        const yaTiene = st.cart.filter(c => c.key === 'papas_burger').reduce((n, c) => n + c.qty, 0);
        const qm = HAS_QTY_RE.exec(t);
        const pedidas = qm ? (Number(qm[1]) || QTY_WORDS[qm[1]] || 0) : 0;
        const qty = pedidas || Math.max(1, this._burgerCount(st) - yaTiene);
        st.fails = 0;
        this._take(st, [{ key: 'papas_burger', qty, size: null, options: tipoPapas ? { papas: tipoPapas } : {}, missing: tipoPapas ? [] : ['papas'] }]);
        return this._askPendingOrMore(chat, st);
      }
    }
    if (lines.length) {
      // Se ofreció Coca de 600: si no dice tamaño, es esa
      for (const l of lines) {
        if (l.key === 'coca' && l.missing.includes('size') && parser.sizeAvailable(this._product('coca'), '600 ml')) { l.size = '600 ml'; l.missing = l.missing.filter(x => x !== 'size'); }
      }
      st.fails = 0;
      this._take(st, lines);
      return this._askPendingOrMore(chat, st);
    }
    if (NO_RE.test(t)) {
      st.state = 'ask_address';
      const known = st.address ? `\nO escriba *misma* si es en ${st.address}` : '';
      await this._say(chat, `Perfecto 👍 ¿Me comparte su ubicación 📍 o su dirección con una referencia?${known}`);
      return;
    }
    if (YES_RE.test(t)) {
      await this._say(chat, '¿Qué más le agrego? 😊');
      return;
    }
    if (await this._tryAI(chat, st, text)) return;
    return this._notUnderstood(chat, st, 'Perdón, no le entendí 😅 Dígame qué más le agrego, o *no* si es todo.');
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
          await this._say(chat, '¿Me comparte su ubicación 📍 o me escribe la dirección completa (calle, número y colonia)? 🙏');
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
    await this._say(chat, `¡Gracias${first ? ', ' + first : ''}! 🙌 En un momento le mando el total con envío 🛵`);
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

  // ── Método de pago ────────────────────────────────────────────────────
  _transferText() {
    return String(this._config.transferencia || this.menu.transferencia || '').trim();
  }

  async _savePayment(st, data) {
    if (!st.orderId) return;
    try { await store.mergeDoc(`orders/${st.orderId}`, data); }
    catch (e) { console.warn('[WA bot] Guardar pago:', e.message); }
  }

  /** Ticket del pedido en texto: nombre, productos, dirección, envío, total y forma de pago. */
  _ticketText(st) {
    const tk = st.ticket || {};
    const rows = [`🧾 *Ticket · ${this.menu.negocio}*`];
    if (tk.orderNumber) rows.push(`Pedido: ${tk.orderNumber}`);
    if (st.name) rows.push(`Cliente: ${st.name}`);
    if (st.address) rows.push(`Entrega: ${st.address}`);
    rows.push('', ...(tk.rows || []));
    rows.push(`Envío: ${tk.fee > 0 ? fmt(tk.fee) : 'gratis'}`, `*Total: ${fmt(st.total)}*`);
    if (st.paymentText) rows.push(`Pago: ${st.paymentText}`);
    return rows.join('\n');
  }

  async _finish(chat, st, prefix = '') {
    const eta = this.menu.tiempoEntrega || '45 min';
    await this._say(chat, this._ticketText(st));
    await this._say(chat, `${prefix}En ${eta} aproximadamente estamos con usted 🛵 ¡Gracias por su pedido! 🍔`);
    const web = this.menu.web || 'https://srsburger.com';
    await this._say(chat, `⭐ La próxima vez, si pide por nuestra página gana puntos que se canjean por descuentos: ${web}`);
    st.state = 'done';
  }

  /** Tras mandar el total con envío: "¿confirmamos su pedido?" */
  async _onConfirm(chat, st, text, t) {
    // Si ya dice cómo paga, eso también es confirmar
    if (CASH_RE.test(t) || CARD_RE.test(t) || TRANSFER_RE.test(t)) {
      await this._savePayment(st, { waConfirmedAt: new Date() });
      st.state = 'ask_payment';
      return this._onPayment(chat, st, text, t);
    }
    if (CONFIRM_RE.test(t)) {
      await this._savePayment(st, { waConfirmedAt: new Date() });
      st.state = 'ask_payment';
      await this._say(chat, '¡Confirmado! ✅ ¿Paga en *efectivo* o por *transferencia*?');
      return;
    }
    if (NO_RE.test(t) || RESET_RE.test(t) || /\b(cambi|quita|agrega|falt|mejor)\w*/.test(t)) {
      st.humanUntil = Date.now() + 3 * HOUR;
      this.wa.emit('order-bot-error', { jid: chat.jid });
      await this._savePayment(st, { waNeedsHuman: 'El cliente no confirmó: quiere cambiar algo. Escríbale por WhatsApp.' });
      await this._say(chat, 'Sin problema 🙌 En un momento le atiende una persona para ajustarlo.');
      return;
    }
    await this._say(chat, `Su total es *${fmt(st.total)}* con envío. ¿Confirmamos su pedido? 😊`);
  }

  async _onPayment(chat, st, text, t) {
    if (CASH_RE.test(t)) {
      st.state = 'ask_cash';
      await this._say(chat, `¿Con cuánto va a pagar? Para llevarle su cambio 💵 (su total es ${fmt(st.total)})`);
      return;
    }
    if (CARD_RE.test(t)) {
      await this._savePayment(st, { paymentMethod: 'Tarjeta', notes: 'Pedido por WhatsApp (bot) · Pago: Tarjeta' });
      st.paymentText = 'Tarjeta al recibir';
      return this._finish(chat, st, 'Perfecto, pago con tarjeta al recibir 💳\n');
    }
    if (TRANSFER_RE.test(t)) {
      const datos = this._transferText();
      await this._savePayment(st, { paymentMethod: 'Transferencia', notes: 'Pedido por WhatsApp (bot) · Pago: Transferencia (esperando comprobante)' });
      st.paymentText = 'Transferencia';
      if (datos) {
        await this._say(chat, `Perfecto 👍 Estos son los datos para transferencia:\n${datos}\n\nMonto: *${fmt(st.total)}*\nPor favor mándenos su comprobante a este mismo número 🙏`);
        return this._finish(chat, st);
      }
      await this._say(chat, `Perfecto 👍 En un momento le pasamos los datos para transferencia. Monto: *${fmt(st.total)}*\nPor favor mándenos su comprobante a este mismo número 🙏`);
      this.wa.emit('order-bot-error', { jid: chat.jid });
      await this._savePayment(st, { waNeedsHuman: 'Falta mandarle al cliente los datos para la transferencia.' });
      await this._finish(chat, st);
      st.humanUntil = Date.now() + 3 * HOUR; // los datos se mandan a mano
      return;
    }
    await this._say(chat, '¿Paga en *efectivo* o por *transferencia*? 😊');
  }

  async _onCash(chat, st, text, t) {
    const total = Number(st.total || 0);
    let amount = null;
    if (/(exacto|justo|completo|cabal|sin cambio)/.test(t)) amount = total;
    else {
      const m = String(text || '').replace(/,(?=\d{3}\b)/g, '').match(/\d+(?:\.\d{1,2})?/);
      if (m) amount = Number(m[0]);
    }
    if (amount == null || !isFinite(amount)) {
      await this._say(chat, `¿Con cuánto va a pagar? Su total es *${fmt(total)}* 💵`);
      return;
    }
    if (amount < total) {
      await this._say(chat, `Su total es *${fmt(total)}* 😊 ¿Con cuánto va a pagar?`);
      return;
    }
    const change = Number((amount - total).toFixed(2));
    await this._savePayment(st, {
      paymentMethod: 'Efectivo',
      cashAmount: String(amount),
      changeAmount: change.toFixed(2),
      notes: `Pedido por WhatsApp (bot) · Pago: $${amount} | Cambio: $${change.toFixed(2)}`,
    });
    st.paymentText = change > 0 ? `Efectivo (paga con ${fmt(amount)}, cambio ${fmt(change)})` : 'Efectivo (pago exacto)';
    const prefix = change > 0 ? `Perfecto 👍 Le llevamos *${fmt(change)}* de cambio.\n` : 'Perfecto 👍 Pago exacto.\n';
    return this._finish(chat, st, prefix);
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
        const rows = (Array.isArray(order.items) ? order.items : [])
          .map(it => `• ${Number(it.quantity || 1)} ${it.name} — ${fmt(it.price)}`);
        rows.push(`• Envío — ${fee > 0 ? fmt(fee) : 'gratis 🎉'}`);
        st.ticket = { rows: rows.slice(0, -1), fee, orderNumber: order.orderNumber || '' };
        const msg = `Su pedido 🧾\n${rows.join('\n')}\n\nEl total de su pedido es *${fmt(total)}* (${fee > 0 ? `${fmt(fee)} de envío` : 'envío gratis'}).\n¿Confirmamos su pedido? 😊`;
        try {
          await this._say(chat, msg);
          await store.mergeDoc(`orders/${st.orderId}`, { waShippingSentAt: new Date(), waShippingPending: false });
          st.state = 'confirm_order';
          st.total = total;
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
