/**
 * services/wa-cloud.js
 * Transporte de WhatsApp por la API oficial de Meta (Cloud API) en modo COEXISTENCIA:
 * el mismo número sigue funcionando en la app WhatsApp Business del celular y, a la vez,
 * el bot recibe y contesta por la API.
 *
 * Cómo encaja con el resto:
 *   - services/whatsapp.js usa `this.sock.sendMessage(jid, contenido)` (estilo Baileys).
 *     Este módulo expone un objeto con esa misma forma (`createSock()`), así el bot de
 *     pedidos, el panel de chats y el botón "Enviar ticket" funcionan sin cambios.
 *   - Los webhooks de Meta se convierten a mensajes con forma de Baileys y se pasan a
 *     `_handleIncomingMessage`, así que el flujo del bot es exactamente el mismo.
 *   - Lo que Joel escribe desde la app del celular llega como `smb_message_echoes`
 *     (fromMe = true) → el bot se calla 2 h en ese chat, igual que antes.
 *
 * Variables de entorno (.env):
 *   WA_MODE=cloud                 activa este transporte (si no, sigue Baileys)
 *   META_APP_ID, META_APP_SECRET  app de Meta (Tech Provider); el secreto valida la firma del webhook
 *   WA_VERIFY_TOKEN               texto que se pega en "Verify token" del webhook en Meta
 *   WA_ES_CONFIG_ID               configuración de Embedded Signup (Facebook Login for Business)
 *   WA_GRAPH_VERSION              opcional, por defecto v24.0
 *   WA_WEBHOOK_URL                opcional: URL pública completa del webhook de ESTE servidor. Úsala cuando
 *                                 la app de Meta ya tiene otro webhook; se aplica solo a la cuenta que se da de alta
 *   WA_CLOUD_TOKEN, WA_CLOUD_PHONE_ID, WA_CLOUD_WABA_ID
 *                                 opcionales: si no están, se usan los que guarda el alta
 *                                 (data/wa-cloud.json, NO se sube a git)
 */

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const STATE_FILE = path.join(__dirname, '..', 'data', 'wa-cloud.json');
const GRAPH = 'https://graph.facebook.com';

function env(name) { return String(process.env[name] || '').trim(); }

/** Números de México: la API a veces manda 521 + 10 dígitos; usamos 52 + 10 (igual que los chats viejos). */
function normalizeDigits(value) {
  let d = String(value || '').replace(/\D/g, '');
  if (d.length === 13 && d.startsWith('521')) d = '52' + d.slice(3);
  return d;
}
function jidFromPhone(value) {
  const d = normalizeDigits(value);
  return d ? `${d}@s.whatsapp.net` : '';
}
function phoneFromJid(jid) { return normalizeDigits(String(jid || '').split('@')[0]); }

class CloudTransport {
  constructor(service) {
    this.wa = service;               // WhatsAppService (services/whatsapp.js)
    this.state = this._loadState();
    this.lastWebhookAt = 0;
    this.lastError = null;
  }

  // ── Configuración ───────────────────────────────────────────────────────
  _loadState() {
    try {
      if (fs.existsSync(STATE_FILE)) return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) || {};
    } catch (e) { console.warn('[WA cloud] No se pudo leer data/wa-cloud.json:', e.message); }
    return {};
  }
  _saveState() {
    try {
      fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
      fs.writeFileSync(STATE_FILE, JSON.stringify(this.state, null, 2));
    } catch (e) { console.error('[WA cloud] No se pudo guardar data/wa-cloud.json:', e.message); }
  }

  get version() { return env('WA_GRAPH_VERSION') || 'v24.0'; }
  get token() { return env('WA_CLOUD_TOKEN') || this.state.token || ''; }
  get phoneNumberId() { return env('WA_CLOUD_PHONE_ID') || this.state.phoneNumberId || ''; }
  get wabaId() { return env('WA_CLOUD_WABA_ID') || this.state.wabaId || ''; }
  isConfigured() { return !!(this.token && this.phoneNumberId); }

  /** Datos públicos para la página de alta (sin secretos). */
  publicConfig() {
    return {
      appId: env('META_APP_ID'),
      configId: env('WA_ES_CONFIG_ID'),
      graphVersion: this.version,
      listo: !!(env('META_APP_ID') && env('WA_ES_CONFIG_ID') && env('META_APP_SECRET')),
    };
  }

  status() {
    return {
      configurado: this.isConfigured(),
      phoneNumberId: this.phoneNumberId || null,
      wabaId: this.wabaId || null,
      telefono: this.state.displayPhone || null,
      altaEn: this.state.onboardedAt || null,
      sincronizacion: this.state.syncs || {},
      ultimoWebhook: this.lastWebhookAt || null,
      webhookUrl: this.webhookUrl || null,
      webhookRegistrado: !!this.webhookUrl && this.state.webhookRegistrado === this.webhookUrl,
      ultimoError: this.lastError,
      appSecret: !!env('META_APP_SECRET'),
      verifyToken: !!env('WA_VERIFY_TOKEN'),
    };
  }

  // ── Graph API ───────────────────────────────────────────────────────────
  async _graph(method, pathPart, { body, token, form } = {}) {
    const url = `${GRAPH}/${this.version}/${pathPart.replace(/^\//, '')}`;
    const headers = { Authorization: `Bearer ${token || this.token}` };
    let payload;
    if (form) payload = form;
    else if (body !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
    const res = await fetch(url, { method, headers, body: payload });
    const text = await res.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch (_) { data = { raw: text }; }
    if (!res.ok || data.error) {
      const err = data.error || {};
      const e = new Error(`Meta ${res.status}: ${err.message || text.slice(0, 200)}${err.code ? ` (código ${err.code})` : ''}`);
      e.code = err.code;
      e.details = err.error_data?.details || null;
      throw e;
    }
    return data;
  }

  // ── Envío (misma firma que sock.sendMessage de Baileys) ─────────────────
  async sendMessage(jid, content = {}) {
    if (!this.isConfigured()) throw new Error('API de WhatsApp sin configurar (falta el alta en /wa-coexistencia.html)');
    const to = phoneFromJid(jid);
    if (!to) throw new Error('Número inválido');
    let msg;
    if (content.image) {
      const mediaId = await this._uploadMedia(content.image, content.mimetype || 'image/jpeg');
      msg = { type: 'image', image: { id: mediaId, ...(content.caption ? { caption: String(content.caption).slice(0, 1024) } : {}) } };
    } else if (typeof content.text === 'string') {
      msg = { type: 'text', text: { body: content.text.slice(0, 4096), preview_url: false } };
    } else {
      throw new Error('Tipo de mensaje no soportado por la API');
    }
    try {
      const data = await this._graph('POST', `${this.phoneNumberId}/messages`, {
        body: { messaging_product: 'whatsapp', recipient_type: 'individual', to, ...msg },
      });
      this.lastError = null;
      const id = data.messages?.[0]?.id || '';
      return { key: { id, remoteJid: jid, fromMe: true } };
    } catch (e) {
      this.lastError = { at: Date.now(), message: e.message };
      // 131047 = pasaron más de 24 h desde el último mensaje del cliente (hace falta plantilla)
      if (e.code === 131047) e.message = 'Pasaron más de 24 h desde el último mensaje del cliente; Meta solo deja enviar plantillas.';
      throw e;
    }
  }

  async _uploadMedia(buffer, mimetype) {
    const form = new FormData();
    form.append('messaging_product', 'whatsapp');
    form.append('type', mimetype);
    form.append('file', new Blob([buffer], { type: mimetype }), mimetype === 'image/png' ? 'imagen.png' : 'imagen.jpg');
    const data = await this._graph('POST', `${this.phoneNumberId}/media`, { form });
    return data.id;
  }

  /** Descarga una foto que mandó el cliente (devuelve Buffer o null). */
  async downloadMedia(mediaId) {
    try {
      const meta = await this._graph('GET', mediaId);
      if (!meta.url) return null;
      const res = await fetch(meta.url, { headers: { Authorization: `Bearer ${this.token}` } });
      if (!res.ok) return null;
      return { buffer: Buffer.from(await res.arrayBuffer()), mimetype: meta.mime_type || 'image/jpeg' };
    } catch (e) {
      console.warn('[WA cloud] No se pudo descargar media:', e.message);
      return null;
    }
  }

  /** Objeto con forma de socket de Baileys para services/whatsapp.js. */
  createSock(groupSockGetter) {
    const self = this;
    return {
      cloud: true,
      get user() { return { id: `${self.state.displayPhone || ''}@s.whatsapp.net`, name: '' }; },
      async sendMessage(jid, content, opts) {
        // Los grupos no existen en la API oficial: si está activado, van por la sesión de Baileys
        if (String(jid).endsWith('@g.us')) {
          const g = groupSockGetter && groupSockGetter();
          if (!g) throw new Error('Los grupos no funcionan con la API oficial. Activa WA_GRUPOS_BAILEYS=on o usa contactos.');
          return g.sendMessage(jid, content, opts);
        }
        return self.sendMessage(jid, content);
      },
      async groupFetchAllParticipating() {
        const g = groupSockGetter && groupSockGetter();
        return g ? g.groupFetchAllParticipating() : {};
      },
    };
  }

  // ── Webhook ─────────────────────────────────────────────────────────────
  /** GET de verificación que hace Meta al guardar la URL del webhook. */
  verifyChallenge(query) {
    const expected = env('WA_VERIFY_TOKEN');
    if (expected && query['hub.mode'] === 'subscribe' && query['hub.verify_token'] === expected) {
      return String(query['hub.challenge'] || '');
    }
    return null;
  }

  /** Comprueba la firma X-Hub-Signature-256 con el App Secret (fail-closed). */
  verifySignature(rawBody, header) {
    const secret = env('META_APP_SECRET');
    if (!secret || !rawBody || !header) return false;
    const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
    const a = Buffer.from(expected);
    const b = Buffer.from(String(header));
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  /** Procesa el cuerpo de un webhook ya verificado. */
  async handleWebhook(body) {
    this.lastWebhookAt = Date.now();
    if (!body || body.object !== 'whatsapp_business_account') return;
    for (const entry of body.entry || []) {
      for (const change of entry.changes || []) {
        const value = change.value || {};
        // Ignorar eventos de otros números (si la app tuviera varios)
        const pid = value.metadata?.phone_number_id;
        if (pid && this.phoneNumberId && pid !== this.phoneNumberId) continue;
        try {
          switch (change.field) {
            case 'messages': await this._onMessages(value); break;
            case 'smb_message_echoes': await this._onEchoes(value); break;
            case 'history': this._onHistory(value); break;
            case 'smb_app_state_sync': this._onContactsSync(value); break;
            case 'account_update':
              console.log(`[WA cloud] account_update: ${value.event || ''}`);
              if (value.event === 'PARTNER_REMOVED') this.lastError = { at: Date.now(), message: 'El número se desconectó de la API desde la app (PARTNER_REMOVED).' };
              break;
            default:
              console.log(`[WA cloud] webhook ${change.field} (sin manejar)`);
          }
        } catch (e) {
          console.error(`[WA cloud] Error en webhook ${change.field}:`, e.message);
        }
      }
    }
  }

  async _onMessages(value) {
    const names = {};
    for (const c of value.contacts || []) names[normalizeDigits(c.wa_id)] = c.profile?.name || '';

    for (const st of value.statuses || []) {
      if (st.status === 'failed') {
        const err = (st.errors || [])[0] || {};
        console.warn(`[WA cloud] Mensaje a ${st.recipient_id} falló: ${err.code || ''} ${err.title || err.message || ''}`);
        this.lastError = { at: Date.now(), message: `${err.code || ''} ${err.title || err.message || 'envío fallido'}`.trim() };
        // El bot de pedidos lo usa para reintentar sus avisos al dueño (ej. 131047: ventana de 24 h cerrada)
        try { this.wa.emit('wa-status', { id: st.id, status: st.status, code: err.code || null, recipient: st.recipient_id }); } catch (_) {}
      }
    }

    for (const msg of value.messages || []) {
      if (msg.type === 'unsupported') {
        // 131060 pasa a veces con el primer mensaje en coexistencia; se ve en la app del celular
        console.warn('[WA cloud] Mensaje no soportado:', (msg.errors || [])[0]?.code || '');
      }
      const peer = msg.from || msg.from_user_id;
      const m = this._toBaileys(msg, { peer, fromMe: false, pushName: names[normalizeDigits(msg.from)] || '' });
      if (!m) continue;
      await this.wa._handleIncomingMessage(m);
    }
  }

  async _onEchoes(value) {
    for (const msg of value.message_echoes || []) {
      const m = this._toBaileys(msg, { peer: msg.to || msg.to_user_id, fromMe: true });
      if (!m) continue;
      await this.wa._handleIncomingMessage(m);
    }
  }

  _onHistory(value) {
    for (const h of value.history || []) {
      if (Array.isArray(h.errors) && h.errors.length) {
        const e = h.errors[0];
        console.warn(`[WA cloud] Historial no compartido: ${e.code} ${e.message || e.title || ''}`);
        this._markSync('history', { estado: 'rechazado', codigo: e.code });
        continue;
      }
      const meta = h.metadata || {};
      for (const thread of h.threads || []) {
        const peer = thread.id;
        for (const msg of thread.messages || []) {
          const fromMe = normalizeDigits(msg.from) !== normalizeDigits(peer);
          const m = this._toBaileys(msg, { peer, fromMe });
          if (m) this.wa._ingestHistoryMessage(m);
        }
      }
      if (meta.progress !== undefined) {
        this._markSync('history', { estado: Number(meta.progress) >= 100 ? 'completo' : 'en curso', progreso: Number(meta.progress), fase: meta.phase });
      }
    }
    this.wa.emit('chat-update', { jid: '*' });
  }

  _onContactsSync(value) {
    const list = [];
    for (const s of value.state_sync || []) {
      if (s.type !== 'contact' || !s.contact) continue;
      if (s.action === 'remove') continue;
      const jid = jidFromPhone(s.contact.phone_number);
      if (jid) list.push({ id: jid, name: s.contact.full_name || s.contact.first_name || '' });
    }
    if (list.length) this.wa._applyContacts(list);
    this._markSync('contacts', { estado: 'recibido', total: (this.state.syncs?.contacts?.total || 0) + list.length });
  }

  _markSync(kind, data) {
    this.state.syncs = this.state.syncs || {};
    this.state.syncs[kind] = { ...(this.state.syncs[kind] || {}), ...data, at: Date.now() };
    this._saveState();
  }

  /** Convierte un mensaje de la Cloud API al formato de Baileys que entiende services/whatsapp.js. */
  _toBaileys(msg, { peer, fromMe, pushName = '' }) {
    const jid = jidFromPhone(peer);
    if (!jid || !msg) return null;
    let message;
    switch (msg.type) {
      case 'text': message = { conversation: msg.text?.body || '' }; break;
      case 'image': message = { imageMessage: { caption: msg.image?.caption || '', mimetype: msg.image?.mime_type || 'image/jpeg' } }; break;
      case 'video': message = { videoMessage: { caption: msg.video?.caption || '' } }; break;
      case 'audio': message = { audioMessage: { ptt: !!msg.audio?.voice } }; break;
      case 'sticker': message = { stickerMessage: {} }; break;
      case 'document': message = { documentMessage: { fileName: msg.document?.filename || 'Documento', caption: msg.document?.caption || '' } }; break;
      case 'location': message = { locationMessage: {
        degreesLatitude: Number(msg.location?.latitude),
        degreesLongitude: Number(msg.location?.longitude),
        name: msg.location?.name || '',
        address: msg.location?.address || '',
      } }; break;
      case 'contacts': message = { contactsArrayMessage: {} }; break;
      case 'reaction': message = { reactionMessage: { text: msg.reaction?.emoji || '' } }; break;
      case 'button': message = { conversation: msg.button?.text || '' }; break;
      case 'interactive': {
        const r = msg.interactive?.button_reply || msg.interactive?.list_reply || {};
        message = { conversation: r.title || '' };
        break;
      }
      default:
        // Tipos no soportados: igual se registran para que Joel los vea en el panel
        message = { conversation: '' };
    }
    const media = msg.image?.id || null;
    return {
      key: { remoteJid: jid, fromMe: !!fromMe, id: msg.id || `cloud_${Date.now()}_${Math.random().toString(36).slice(2, 8)}` },
      messageTimestamp: Number(msg.timestamp) || Math.floor(Date.now() / 1000),
      pushName,
      message,
      _cloudMediaId: media,
      _cloudContextId: msg.context?.id || null, // si contestó citando un mensaje (deslizar → Responder)
    };
  }

  // ── Alta (Embedded Signup) ──────────────────────────────────────────────
  /**
   * Termina el alta: cambia el `code` de Embedded Signup por un token, suscribe la app a la
   * cuenta de WhatsApp (webhooks) y guarda los datos. En coexistencia NO se registra el número.
   */
  async completeOnboarding({ code, wabaId, phoneNumberId }) {
    const appId = env('META_APP_ID');
    const secret = env('META_APP_SECRET');
    if (!appId || !secret) throw new Error('Faltan META_APP_ID o META_APP_SECRET en el .env');
    if (!code || !wabaId || !phoneNumberId) throw new Error('Faltan datos del alta (code, waba_id o phone_number_id)');

    const q = new URLSearchParams({ client_id: appId, client_secret: secret, code });
    const res = await fetch(`${GRAPH}/${this.version}/oauth/access_token?${q}`);
    const tok = await res.json().catch(() => ({}));
    if (!res.ok || !tok.access_token) throw new Error(`No se pudo obtener el token: ${tok.error?.message || res.status}`);
    const token = tok.access_token;

    // Si la app de Meta ya manda sus webhooks a otro sistema, WA_WEBHOOK_URL hace que SOLO esta
    // cuenta de WhatsApp los mande a este servidor (override por cuenta), sin tocar el webhook de la app.
    const webhookUrl = this.webhookUrl;
    const override = webhookUrl
      ? { override_callback_uri: webhookUrl, verify_token: env('WA_VERIFY_TOKEN') }
      : undefined;
    await this._graph('POST', `${wabaId}/subscribed_apps`, { token, body: override });
    if (webhookUrl) this.state.webhookRegistrado = webhookUrl;

    let info = {};
    try { info = await this._graph('GET', `${phoneNumberId}?fields=display_phone_number,verified_name,is_on_biz_app,platform_type`, { token }); }
    catch (e) { console.warn('[WA cloud] No se pudo leer el número:', e.message); }

    this.state = {
      ...this.state,
      token,
      wabaId: String(wabaId),
      phoneNumberId: String(phoneNumberId),
      displayPhone: normalizeDigits(info.display_phone_number || ''),
      verifiedName: info.verified_name || '',
      onboardedAt: Date.now(),
      syncs: {},
    };
    this._saveState();
    console.log(`✅ [WA cloud] Alta completa: ${info.display_phone_number || phoneNumberId} is_on_biz_app=${info.is_on_biz_app} platform=${info.platform_type}`);
    return { ...info, phoneNumberId, wabaId };
  }

  /** URL pública del webhook: la del túnel automático (services/wa-tunnel.js) o la fija del .env. */
  get webhookUrl() { return this._tunnelWebhookUrl || env('WA_WEBHOOK_URL') || ''; }

  /**
   * Cambia la URL a la que Meta manda los mensajes de ESTA cuenta (override por cuenta).
   * La usa el túnel automático cada vez que la dirección pública cambia. Meta verifica la
   * URL en ese momento, así que el servidor ya debe responder por ella.
   */
  async setWebhookUrl(url) {
    this._tunnelWebhookUrl = url;
    if (!this.isConfigured() || !this.wabaId) return { registrado: false, motivo: 'sin alta' };
    if (this.state.webhookRegistrado === url) return { registrado: true, sinCambios: true };
    await this._graph('POST', `${this.wabaId}/subscribed_apps`, {
      body: { override_callback_uri: url, verify_token: env('WA_VERIFY_TOKEN') },
    });
    this.state.webhookRegistrado = url;
    this._saveState();
    console.log('✅ [WA cloud] Meta ya manda los mensajes a la nueva dirección del túnel');
    return { registrado: true };
  }

  /**
   * Pide a Meta los contactos y el historial de la app (solo se puede UNA vez por alta,
   * y dentro de las 24 h siguientes). Llegan después por webhook.
   */
  async requestSync(kind) {
    if (!this.isConfigured()) throw new Error('API sin configurar');
    const syncType = kind === 'history' ? 'history' : 'smb_app_state_sync';
    const key = kind === 'history' ? 'history' : 'contacts';
    if (this.state.syncs?.[key]?.solicitado) throw new Error('Ya se pidió esta sincronización (Meta solo la permite una vez por alta)');
    const data = await this._graph('POST', `${this.phoneNumberId}/smb_app_data`, {
      body: { messaging_product: 'whatsapp', sync_type: syncType },
    });
    this._markSync(key, { solicitado: true, requestId: data.request_id || null, estado: 'solicitado' });
    return data;
  }

  /** Consulta a Meta si el número está en coexistencia. */
  async checkNumber() {
    if (!this.isConfigured()) throw new Error('API sin configurar');
    return this._graph('GET', `${this.phoneNumberId}?fields=display_phone_number,verified_name,is_on_biz_app,platform_type,quality_rating`);
  }
}

module.exports = { CloudTransport, normalizeDigits, jidFromPhone, phoneFromJid };
