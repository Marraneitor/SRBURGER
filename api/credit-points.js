// Vercel Serverless Function: acredita puntos de lealtad al entregar un pedido.
// 1 punto por cada $10 del total. Idempotente: usa orders/{id}.pointsCredited y
// clientes/{uid}.creditedOrders (los mismos registros que api/mark-paid.js).
// Requiere:
// - FIREBASE_SERVICE_ACCOUNT_JSON (o GOOGLE_APPLICATION_CREDENTIALS)
// - ADMIN_KEY (header x-admin-key) — fail-closed si no está configurada
//
// Body: { orderId }
// Respuesta: { ok, pointsAdded, reason } con reason en
//   'ok' | 'already_credited' | 'missing_clienteId' | 'client_not_found' | 'cancelled'

const firebaseAdmin = require('firebase-admin');
const { applyCors, checkRateLimit, requireAdminKey, getClientIp } = require('./_security');

let _firebaseAdminApp = null;

function getFirebaseAdminApp() {
  if (_firebaseAdminApp) return _firebaseAdminApp;

  const jsonEnv = (process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '').trim();
  let credential = null;
  if (jsonEnv) {
    credential = firebaseAdmin.credential.cert(JSON.parse(jsonEnv));
  } else if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
    credential = firebaseAdmin.credential.applicationDefault();
  }
  if (!credential) return null;

  _firebaseAdminApp = firebaseAdmin.apps && firebaseAdmin.apps.length
    ? firebaseAdmin.app()
    : firebaseAdmin.initializeApp({ credential });
  return _firebaseAdminApp;
}

function computePoints(order) {
  const earned = Number(order && order.pointsEarned);
  if (Number.isFinite(earned) && earned >= 0) return Math.floor(earned);
  const candidates = [order && order.total, order && order.totals && order.totals.total, order && order.totalAmount];
  for (const v of candidates) {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) return Math.max(0, Math.floor(n / 10));
  }
  return 0;
}

module.exports = async (req, res) => {
  try {
    applyCors(req, res);
    res.setHeader('X-Content-Type-Options', 'nosniff');

    if (req.method === 'OPTIONS') return res.status(200).json({ ok: true });
    if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method not allowed' });

    if (!checkRateLimit(getClientIp(req), 'credit-points', { max: 60, windowMs: 60000 })) {
      return res.status(429).json({ ok: false, error: 'Demasiadas solicitudes. Intenta en un minuto.' });
    }
    if (!requireAdminKey(req, res)) return;

    const body = req.body || {};
    const orderId = String(body.orderId || '').replace(/<[^>]*>/g, '').trim().slice(0, 128);
    if (!orderId || orderId.includes('/')) {
      return res.status(400).json({ ok: false, error: 'Falta orderId.' });
    }

    if (!getFirebaseAdminApp()) {
      return res.status(500).json({ ok: false, error: 'Firebase Admin no está configurado.' });
    }

    const db = firebaseAdmin.firestore();
    const FieldValue = firebaseAdmin.firestore.FieldValue;
    const orderRef = db.collection('orders').doc(orderId);

    const result = await db.runTransaction(async (tx) => {
      const orderSnap = await tx.get(orderRef);
      if (!orderSnap.exists) {
        const err = new Error('Pedido no encontrado.');
        err.status = 404;
        throw err;
      }
      const order = orderSnap.data() || {};

      if (String(order.status || '').toLowerCase() === 'cancelled') {
        return { pointsAdded: 0, reason: 'cancelled' };
      }
      if (order.pointsCredited) {
        return { pointsAdded: Number(order.pointsAdded || 0) || 0, reason: 'already_credited' };
      }

      const clienteId = String(order.clienteId || '').trim();
      if (!clienteId) return { pointsAdded: 0, reason: 'missing_clienteId' };

      const clientRef = db.collection('clientes').doc(clienteId);
      const clientSnap = await tx.get(clientRef);
      if (!clientSnap.exists) return { pointsAdded: 0, reason: 'client_not_found' };

      const client = clientSnap.data() || {};
      const creditedOrders = Array.isArray(client.creditedOrders) ? client.creditedOrders : [];
      if (creditedOrders.includes(orderId)) {
        tx.set(orderRef, { pointsCredited: true, pointsCreditedAt: FieldValue.serverTimestamp() }, { merge: true });
        return { pointsAdded: 0, reason: 'already_credited' };
      }

      const pointsToAdd = computePoints(order);
      const current = Number(client.puntos || 0);

      tx.set(clientRef, {
        puntos: (Number.isFinite(current) ? current : 0) + pointsToAdd,
        creditedOrders: FieldValue.arrayUnion(orderId),
        updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true });

      tx.set(orderRef, {
        pointsEarned: pointsToAdd,
        pointsAdded: pointsToAdd,
        pointsCredited: true,
        pointsCreditedAt: FieldValue.serverTimestamp(),
      }, { merge: true });

      return { pointsAdded: pointsToAdd, reason: 'ok' };
    });

    return res.json({ ok: true, ...result });
  } catch (e) {
    const status = (e && e.status) ? Number(e.status) : 500;
    console.error('credit-points error:', e && e.message);
    return res.status(status).json({ ok: false, error: status === 500 ? 'No se pudieron acreditar los puntos.' : e.message });
  }
};
