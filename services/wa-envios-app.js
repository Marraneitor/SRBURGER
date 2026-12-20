/**
 * services/wa-envios-app.js
 * Control de envíos como app (corre en el servidor local de la Mac, junto al bot).
 *
 * 1) Confirmación por la API de Meta: al tocar "Confirmar pedido" la página guarda
 *    `waConfirmPending: true` en el pedido. Aquí se revisa Firestore cada pocos
 *    segundos, se arma el mensaje (siempre el mismo texto, al teléfono del pedido) y se
 *    manda por WhatsApp con el número del negocio. Resultado en el pedido:
 *    `waConfirmSentAt` o `waConfirmError` (la página ofrece abrir WhatsApp si falla).
 *
 * 2) Notificaciones push: cuando llega un pedido nuevo (status 'pending', sin confirmar)
 *    se manda un aviso Web Push a cada celular que activó notificaciones en la app.
 *    Las suscripciones viven en Firestore `push_subscriptions`; la llave pública VAPID se
 *    publica en `push-config/web`. La llave privada se queda en data/web-push.json
 *    (no se sube a git). Sin dependencias: VAPID y el cifrado aes128gcm van con `crypto`.
 *
 * Firestore (colecciones nuevas):
 *   push_subscriptions/{id}  { endpoint, keys: { p256dh, auth }, device, createdAt }
 *   push-config/web          { publicKey, updatedAt }
 */

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const store = require('./wa-firestore');
const { normalizeDigits } = require('./wa-cloud');

const KEYS_FILE = path.join(__dirname, '..', 'data', 'web-push.json');
const SITE_URL = String(process.env.WA_PUBLIC_SITE_URL || 'https://www.srsburger.com').replace(/\/$/, '');
const VAPID_SUBJECT = SITE_URL;

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const FAST_POLL_MS = 6 * SEC;      // de 3 PM a medianoche (hora de México)
const SLOW_POLL_MS = 90 * SEC;     // el resto del día
const NEW_ORDER_MAX_AGE_MS = 45 * MIN;
const HEARTBEAT_MS = 5 * MIN;
const CONFIRM_MAX_AGE_MS = 24 * HOUR;
const REQUEST_MAX_AGE_MS = 10 * MIN;   // confirmación vieja (servidor apagado): no mandarla tarde

const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64url = (s) => Buffer.from(String(s || '').replace(/-/g, '+').replace(/_/g, '/'), 'base64');

function mexicoHour(date = new Date()) {
  const h = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Mexico_City', hour: '2-digit', hourCycle: 'h23' }).format(date);
  return Number(h);
}

function toMillis(v) {
  if (!v) return 0;
  if (typeof v.toDate === 'function') return v.toDate().getTime();
  if (v instanceof Date) return v.getTime();
  if (typeof v === 'object' && v.seconds) return Number(v.seconds) * 1000;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : 0;
}

// ── Firestore: consultas (admin SDK si hay credenciales, si no REST) ────────
const PROJECT_ID = 'sr-sra-burger';
const WEB_API_KEY = 'AIzaSyCf7-6oLHjpNgU1zr4qdTrOKuXGe1ht2Zs';
const REST_DOCS = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents`;

function adminDb() {
  try {
    const admin = require('firebase-admin');
    const app = admin.apps.find(a => a && a.name === 'wa-order-bot');
    return app ? app.firestore() : null;
  } catch (_) { return null; }
}

/** Documentos de `collection` donde `field == value` (máx. `limit`). Devuelve [{ id, ...datos }]. */
async function queryEq(collection, field, value, limit = 20) {
  const db = adminDb();
  if (db) {
    const snap = await db.collection(collection).where(field, '==', value).limit(limit).get();
    return snap.docs.map(d => {
      const data = d.data();
      for (const [k, v] of Object.entries(data)) if (v && typeof v.toDate === 'function') data[k] = v.toDate().toISOString();
      return { id: d.id, ...data };
    });
  }
  const encoded = store._encodeFields({ v: value }).v;
  const res = await fetch(`${REST_DOCS}:runQuery?key=${WEB_API_KEY}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      structuredQuery: {
        from: [{ collectionId: collection }],
        where: { fieldFilter: { field: { fieldPath: field }, op: 'EQUAL', value: encoded } },
        limit,
      },
    }),
  });
  const body = await res.json().catch(() => []);
  if (!res.ok) throw new Error(`Firestore ${res.status}: ${(body && body[0] && body[0].error && body[0].error.message) || body?.error?.message || 'error'}`);
  return (Array.isArray(body) ? body : [])
    .filter(r => r && r.document)
    .map(r => ({ id: String(r.document.name).split('/').pop(), ...store._decodeFields(r.document.fields || {}) }));
}

async function listCollection(collection, limit = 50) {
  const db = adminDb();
  if (db) {
    const snap = await db.collection(collection).limit(limit).get();
    return snap.docs.map(d => ({ id: d.id, ...d.data() }));
  }
  const res = await fetch(`${REST_DOCS}/${collection}?pageSize=${limit}&key=${WEB_API_KEY}`);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Firestore ${res.status}: ${body?.error?.message || 'error'}`);
  return (body.documents || []).map(d => ({ id: String(d.name).split('/').pop(), ...store._decodeFields(d.fields || {}) }));
}

async function deleteDoc(docPath) {
  const db = adminDb();
  if (db) { await db.doc(docPath).delete(); return; }
  await fetch(`${REST_DOCS}/${docPath}?key=${WEB_API_KEY}`, { method: 'DELETE' });
}

// ── Web Push (VAPID + aes128gcm, RFC 8291 / 8292) ───────────────────────────
function loadOrCreateVapidKeys() {
  try {
    const saved = JSON.parse(fs.readFileSync(KEYS_FILE, 'utf8'));
    if (saved && saved.publicKey && saved.privateJwk) return saved;
  } catch (_) { /* se crean abajo */ }
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const pubJwk = publicKey.export({ format: 'jwk' });
  const keys = {
    publicKey: b64url(Buffer.concat([Buffer.from([4]), fromB64url(pubJwk.x), fromB64url(pubJwk.y)])),
    privateJwk: privateKey.export({ format: 'jwk' }),
    createdAt: new Date().toISOString(),
  };
  fs.mkdirSync(path.dirname(KEYS_FILE), { recursive: true });
  fs.writeFileSync(KEYS_FILE, JSON.stringify(keys, null, 2), { mode: 0o600 });
  console.log('[Envíos app] Llaves de notificaciones creadas en data/web-push.json');
  return keys;
}

function vapidAuthHeader(endpoint, keys) {
  const aud = new URL(endpoint).origin;
  const header = b64url(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const claims = b64url(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: VAPID_SUBJECT }));
  const key = crypto.createPrivateKey({ key: keys.privateJwk, format: 'jwk' });
  const sig = crypto.sign('sha256', Buffer.from(`${header}.${claims}`), { key, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${header}.${claims}.${b64url(sig)}, k=${keys.publicKey}`;
}

/** Cifra `payload` para una suscripción (Content-Encoding: aes128gcm). */
function encryptPayload(subscription, payload) {
  const uaPublic = fromB64url(subscription.keys.p256dh);
  const authSecret = fromB64url(subscription.keys.auth);
  const ecdh = crypto.createECDH('prime256v1');
  const asPublic = ecdh.generateKeys();
  const shared = ecdh.computeSecret(uaPublic);
  const salt = crypto.randomBytes(16);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', shared, authSecret, keyInfo, 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([cipher.update(Buffer.concat([Buffer.from(payload), Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const rs = Buffer.alloc(4); rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, body]);
}

async function sendPush(subscription, data, keys) {
  const body = encryptPayload(subscription, JSON.stringify(data));
  const res = await fetch(subscription.endpoint, {
    method: 'POST',
    headers: {
      Authorization: vapidAuthHeader(subscription.endpoint, keys),
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: '3600',
      Urgency: 'high',
    },
    body,
  });
  return res.status;
}

// ── Servicio ────────────────────────────────────────────────────────────────
class EnviosAppService {
  constructor(wa) {
    this.wa = wa;
    this.keys = null;
    this._timer = null;
    this._busy = false;
    this._notified = new Set(); // ids de pedidos ya avisados (además de pushNotifiedAt)
    this._sentIds = new Map();  // id del mensaje de Meta → pedido, para enterarse si falla después
  }

  /**
   * Meta acepta el mensaje al instante y, si no lo pudo entregar (p. ej. 131047: el cliente
   * no ha escrito en 24 h), avisa después por el webhook con un status "failed". Para no
   * tocar services/wa-cloud.js se envuelve su _onMessages y solo se leen esos status.
   */
  _watchDeliveryFailures() {
    const cloud = this.wa && this.wa.cloud;
    if (!cloud || cloud._enviosAppWrapped || typeof cloud._onMessages !== 'function') return;
    const original = cloud._onMessages.bind(cloud);
    cloud._onMessages = async (value) => {
      try {
        for (const st of (value && value.statuses) || []) {
          if (st.status !== 'failed' || !this._sentIds.has(st.id)) continue;
          const { orderId } = this._sentIds.get(st.id);
          this._sentIds.delete(st.id);
          const err = (st.errors || [])[0] || {};
          const msg = Number(err.code) === 131047
            ? 'El cliente no ha escrito por WhatsApp en las últimas 24 h; Meta no deja mandarle texto libre'
            : `WhatsApp no lo entregó (${err.code || ''} ${err.title || err.message || ''})`.trim();
          store.mergeDoc(`orders/${orderId}`, { waConfirmSentAt: null, waConfirmError: msg.slice(0, 200) })
            .catch(e => console.warn('[Envíos app] No se pudo guardar el error de entrega:', e.message));
          console.warn(`[Envíos app] La confirmación del pedido ${orderId} no se entregó: ${msg}`);
        }
        const cutoff = Date.now() - HOUR;
        for (const [id, v] of this._sentIds) if (v.at < cutoff) this._sentIds.delete(id);
      } catch (e) {
        console.warn('[Envíos app] status:', e.message);
      }
      return original(value);
    };
    cloud._enviosAppWrapped = true;
  }

  start() {
    if (this._timer) return;
    this._watchDeliveryFailures();
    try {
      this.keys = loadOrCreateVapidKeys();
      store.mergeDoc('push-config/web', { publicKey: this.keys.publicKey, updatedAt: new Date(), heartbeatAt: new Date() })
        .catch(e => console.warn('[Envíos app] No se pudo publicar la llave de notificaciones:', e.message));
    } catch (e) {
      console.warn('[Envíos app] Notificaciones desactivadas:', e.message);
    }
    const loop = async () => {
      await this.tick().catch(e => console.warn('[Envíos app]', e.message));
      const h = mexicoHour();
      this._timer = setTimeout(loop, h >= 15 ? FAST_POLL_MS : SLOW_POLL_MS);
      if (this._timer.unref) this._timer.unref();
    };
    this._timer = setTimeout(loop, 3 * SEC);
    console.log('[Envíos app] Vigilando confirmaciones y pedidos nuevos');
  }

  async tick() {
    if (this._busy) return;
    this._busy = true;
    try {
      // Latido: la página solo usa la API para confirmar si el servidor dio señal hace poco
      if (Date.now() - (this._lastBeat || 0) > HEARTBEAT_MS && this.wa && this.wa.connected) {
        this._lastBeat = Date.now();
        await store.mergeDoc('push-config/web', { heartbeatAt: new Date() }).catch(() => {});
      }
      await this._processConfirmations();
      if (this.keys) await this._notifyNewOrders();
    } finally {
      this._busy = false;
    }
  }

  // 1) Confirmaciones por la API
  confirmText(order) {
    const name = String(order.customer?.name || '').trim().slice(0, 60);
    const num = String(order.orderNumber || '').trim();
    const lines = [`Hola${name ? ' ' + name : ''} ✅`, 'Recibimos tu pedido. En unos momentos lo empezaremos a preparar. 🍔🔥'];
    if (num) {
      lines.push(`\n*Número de orden:* ${num}`);
      lines.push('\n📦 *Rastrea tu pedido:*');
      lines.push(`${SITE_URL}/tuenvio.html?order=${encodeURIComponent(num)}`);
    }
    return lines.join('\n');
  }

  orderJid(order) {
    if (order.waJid && /@s\.whatsapp\.net$/.test(order.waJid)) return order.waJid;
    let d = normalizeDigits(order.customer?.phone);
    if (d.length === 10) d = '52' + d;
    return d.length >= 11 ? `${d}@s.whatsapp.net` : '';
  }

  async _processConfirmations() {
    const pending = await queryEq('orders', 'waConfirmPending', true, 10);
    if (!pending.length) return;
    if (!this.wa || !this.wa.connected) return; // se queda pendiente; la página ofrece abrir WhatsApp
    for (const order of pending) {
      const docPath = `orders/${order.id}`;
      if (order.waConfirmSentAt) { await store.mergeDoc(docPath, { waConfirmPending: false }); continue; }
      const age = Date.now() - toMillis(order.timestamp);
      const requestedAge = Date.now() - toMillis(order.waConfirmRequestedAt);
      const jid = this.orderJid(order);
      let skip = '';
      if (!jid) skip = 'El pedido no tiene un teléfono válido';
      else if (toMillis(order.timestamp) && age > CONFIRM_MAX_AGE_MS) skip = 'El pedido tiene más de un día';
      else if (toMillis(order.waConfirmRequestedAt) && requestedAge > REQUEST_MAX_AGE_MS) skip = 'No se mandó: el servidor de WhatsApp estaba apagado cuando se confirmó';
      if (skip) {
        await store.mergeDoc(docPath, { waConfirmPending: false, waConfirmError: skip });
        continue;
      }
      try {
        const text = this.confirmText(order);
        const sent = await this.wa.sock.sendMessage(jid, { text });
        const msgId = sent && sent.key && sent.key.id;
        if (msgId) this._sentIds.set(msgId, { orderId: order.id, at: Date.now() });
        try {
          // Que se vea en el panel de chats igual que un mensaje mandado desde ahí
          this.wa._pushMessage(this.wa._ensureChat(jid), { id: msgId || `out_${Date.now()}`, ts: Date.now(), fromMe: true, bot: true, type: 'text', text });
        } catch (_) { /* solo es el historial local */ }
        await store.mergeDoc(docPath, { waConfirmPending: false, waConfirmSentAt: new Date(), waConfirmError: null });
        console.log(`[Envíos app] Confirmación enviada por la API · pedido ${order.orderNumber || order.id}`);
      } catch (e) {
        const outside24h = e.code === 131047;
        await store.mergeDoc(docPath, {
          waConfirmPending: false,
          waConfirmError: outside24h
            ? 'El cliente no ha escrito por WhatsApp en las últimas 24 h; Meta no deja mandarle texto libre'
            : String(e.message || 'Error al enviar').slice(0, 200),
        });
        console.warn(`[Envíos app] No se pudo confirmar ${order.orderNumber || order.id}:`, e.message);
      }
    }
  }

  // 2) Aviso push de pedidos nuevos
  async _notifyNewOrders() {
    const pending = await queryEq('orders', 'status', 'pending', 30);
    const fresh = pending.filter(o => !o.confirmed && !o.pushNotifiedAt && !this._notified.has(o.id)
      && Date.now() - toMillis(o.timestamp) < NEW_ORDER_MAX_AGE_MS);
    if (!fresh.length) return;
    const subs = await listCollection('push_subscriptions', 50);
    for (const order of fresh) {
      this._notified.add(order.id);
      const total = Number(order.total || 0);
      const fromBot = order.source === 'whatsapp-bot';
      const data = {
        title: `Nuevo pedido${order.orderNumber ? ' #' + String(order.orderNumber).split('-').pop() : ''}${fromBot ? ' · WhatsApp' : ''}`,
        body: [String(order.customer?.name || '').slice(0, 40), total > 0 ? `$${total.toLocaleString('es-MX')}` : '', `${(order.items || []).length} producto(s)`].filter(Boolean).join(' · '),
        tag: `pedido-${order.id}`,
        url: `/controldeenvios.html#pedido-${order.id}`,
      };
      let ok = 0;
      for (const sub of subs) {
        if (!sub.endpoint || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) continue;
        try {
          const status = await sendPush(sub, data, this.keys);
          if (status === 404 || status === 410) await deleteDoc(`push_subscriptions/${sub.id}`).catch(() => {});
          else if (status >= 200 && status < 300) ok++;
          else console.warn(`[Envíos app] Push respondió ${status} (${new URL(sub.endpoint).host})`);
        } catch (e) {
          console.warn('[Envíos app] Push falló:', e.message);
        }
      }
      await store.mergeDoc(`orders/${order.id}`, { pushNotifiedAt: new Date() }).catch(() => {});
      if (subs.length) console.log(`[Envíos app] Aviso de pedido ${order.orderNumber || order.id} a ${ok}/${subs.length} celular(es)`);
    }
  }
}

let _instance = null;
function startEnviosApp(wa) {
  if (!_instance) { _instance = new EnviosAppService(wa); _instance.start(); }
  return _instance;
}

module.exports = { startEnviosApp, EnviosAppService, encryptPayload, vapidAuthHeader, loadOrCreateVapidKeys };
