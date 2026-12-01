/**
 * services/wa-firestore.js
 * Acceso mínimo a Firestore para el bot de WhatsApp (get / create / merge).
 * - Si hay credenciales de servicio (FIREBASE_SERVICE_ACCOUNT_JSON / _PATH) usa firebase-admin
 *   con una app con nombre propio (no choca con la app por defecto de server.js).
 * - Si no, usa la API REST pública con la misma configuración web que usa el sitio
 *   (mismas reglas que paginaburger.html y controldeenvios.html).
 */

const fs = require('fs');

const WEB_CONFIG = {
  apiKey: 'AIzaSyCf7-6oLHjpNgU1zr4qdTrOKuXGe1ht2Zs',
  projectId: 'sr-sra-burger',
};
const REST_BASE = `https://firestore.googleapis.com/v1/projects/${WEB_CONFIG.projectId}/databases/(default)/documents`;

let _adminDb;
function getAdminDb() {
  if (_adminDb !== undefined) return _adminDb;
  _adminDb = null;
  try {
    const admin = require('firebase-admin');
    const existing = admin.apps.find(a => a && a.name === 'wa-order-bot');
    if (existing) { _adminDb = existing.firestore(); return _adminDb; }
    const jsonEnv = (process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '').trim();
    const pathEnv = (process.env.FIREBASE_SERVICE_ACCOUNT_PATH || '').trim();
    let creds = null;
    if (jsonEnv) creds = JSON.parse(jsonEnv);
    else if (pathEnv) creds = JSON.parse(fs.readFileSync(pathEnv, 'utf8'));
    if (!creds) return null;
    const app = admin.initializeApp({ credential: admin.credential.cert(creds) }, 'wa-order-bot');
    _adminDb = app.firestore();
    console.log('[WA bot] Firestore: firebase-admin');
  } catch (e) {
    console.warn('[WA bot] firebase-admin no disponible, se usa REST:', e.message);
    _adminDb = null;
  }
  return _adminDb;
}

// ── Codificación REST ───────────────────────────────────────────────────────
function encodeValue(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (v instanceof Date) return { timestampValue: v.toISOString() };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') {
    return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  }
  if (typeof v === 'string') return { stringValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(encodeValue) } };
  if (typeof v === 'object') return { mapValue: { fields: encodeFields(v) } };
  return { stringValue: String(v) };
}
function encodeFields(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (v === undefined) continue;
    out[k] = encodeValue(v);
  }
  return out;
}
function decodeValue(v) {
  if (!v || typeof v !== 'object') return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('booleanValue' in v) return !!v.booleanValue;
  if ('timestampValue' in v) return v.timestampValue;
  if ('nullValue' in v) return null;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(decodeValue);
  if ('mapValue' in v) return decodeFields(v.mapValue.fields || {});
  return null;
}
function decodeFields(fields) {
  const out = {};
  for (const [k, v] of Object.entries(fields || {})) out[k] = decodeValue(v);
  return out;
}
function fieldPaths(obj) {
  return Object.keys(obj).filter(k => obj[k] !== undefined)
    .map(k => (/^[A-Za-z_][A-Za-z_0-9]*$/.test(k) ? k : '`' + k.replace(/`/g, '\\`') + '`'));
}

async function restFetch(url, opts = {}) {
  const sep = url.includes('?') ? '&' : '?';
  const res = await fetch(`${url}${sep}key=${WEB_CONFIG.apiKey}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  if (res.status === 404) return null;
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Firestore ${res.status}: ${body.error?.message || 'error'}`);
  return body;
}

// ── API pública ─────────────────────────────────────────────────────────────
async function getDoc(docPath) {
  const db = getAdminDb();
  if (db) {
    const snap = await db.doc(docPath).get();
    if (!snap.exists) return null;
    const data = snap.data();
    for (const [k, v] of Object.entries(data)) {
      if (v && typeof v.toDate === 'function') data[k] = v.toDate().toISOString();
    }
    return data;
  }
  const body = await restFetch(`${REST_BASE}/${docPath}`);
  return body ? decodeFields(body.fields || {}) : null;
}

/** Crea un documento con id automático. Devuelve el id. */
async function addDoc(collectionPath, data) {
  const db = getAdminDb();
  if (db) {
    const ref = await db.collection(collectionPath).add(data);
    return ref.id;
  }
  const body = await restFetch(`${REST_BASE}/${collectionPath}`, {
    method: 'POST',
    body: JSON.stringify({ fields: encodeFields(data) }),
  });
  return String(body.name || '').split('/').pop();
}

/** Escribe solo los campos dados (merge), creando el documento si no existe. */
async function mergeDoc(docPath, data) {
  const db = getAdminDb();
  if (db) {
    await db.doc(docPath).set(data, { merge: true });
    return;
  }
  const mask = fieldPaths(data).map(f => `updateMask.fieldPaths=${encodeURIComponent(f)}`).join('&');
  await restFetch(`${REST_BASE}/${docPath}?${mask}`, {
    method: 'PATCH',
    body: JSON.stringify({ fields: encodeFields(data) }),
  });
}

module.exports = { getDoc, addDoc, mergeDoc, _encodeFields: encodeFields, _decodeFields: decodeFields };
