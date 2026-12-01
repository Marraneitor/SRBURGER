// Vercel Serverless Function: canje de recompensas con puntos de lealtad.
// El navegador NO modifica puntos: aquí se valida el token de Firebase Auth del
// cliente y se descuentan los puntos dentro de una transacción.
// Requiere FIREBASE_SERVICE_ACCOUNT_JSON (o GOOGLE_APPLICATION_CREDENTIALS).
//
// Headers: Authorization: Bearer <idToken>
// Body: { type: 'DESC_10' | 'DESC_25' | 'ENVIO_GRATIS' }
// Respuesta: { ok, newPoints, reward } o { ok:false, error, code }

const firebaseAdmin = require('firebase-admin');
const { applyCors, checkRateLimit, getClientIp } = require('./_security');

const REWARDS = {
  DESC_10: { cost: 75, discountPercent: 10, freeDelivery: false, label: '10% de descuento' },
  DESC_25: { cost: 150, discountPercent: 25, freeDelivery: false, label: '25% de descuento' },
  ENVIO_GRATIS: { cost: 75, discountPercent: 0, freeDelivery: true, label: 'envío gratis' },
};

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

function fail(status, error, code) {
  const err = new Error(error);
  err.status = status;
  err.code = code;
  return err;
}

module.exports = async (req, res) => {
  try {
    applyCors(req, res);
    res.setHeader('X-Content-Type-Options', 'nosniff');

    if (req.method === 'OPTIONS') return res.status(200).json({ ok: true });
    if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method not allowed' });

    if (!checkRateLimit(getClientIp(req), 'redeem-reward', { max: 10, windowMs: 60000 })) {
      return res.status(429).json({ ok: false, error: 'Demasiados intentos. Espera un minuto.', code: 'RATE_LIMIT' });
    }

    const body = req.body || {};
    const type = String(body.type || '').trim().toUpperCase();
    const reward = REWARDS[type];
    if (!reward) throw fail(400, 'Recompensa no válida.', 'INVALID_REWARD');

    const authHeader = String(req.headers.authorization || '');
    const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!idToken) throw fail(401, 'Debes iniciar sesión para canjear recompensas.', 'UNAUTHENTICATED');

    if (!getFirebaseAdminApp()) throw fail(500, 'Firebase Admin no está configurado.', 'SERVER_CONFIG');

    let uid;
    try {
      uid = (await firebaseAdmin.auth().verifyIdToken(idToken)).uid;
    } catch (_) {
      throw fail(401, 'Tu sesión expiró. Vuelve a iniciar sesión.', 'UNAUTHENTICATED');
    }

    const db = firebaseAdmin.firestore();
    const clientRef = db.collection('clientes').doc(uid);

    const result = await db.runTransaction(async (tx) => {
      const snap = await tx.get(clientRef);
      if (!snap.exists) throw fail(404, 'No se encontró el perfil del cliente.', 'CLIENT_NOT_FOUND');

      const data = snap.data() || {};
      if (data.activeReward && data.activeReward.type) {
        throw fail(409, 'Ya tienes una recompensa activa. Úsala en tu próxima compra antes de canjear otra.', 'REWARD_ACTIVE');
      }

      const current = Number(data.puntos || 0);
      const points = Number.isFinite(current) ? current : 0;
      if (points < reward.cost) throw fail(400, 'No tienes puntos suficientes para esta recompensa.', 'INSUFFICIENT_POINTS');

      const newPoints = points - reward.cost;
      const activeReward = {
        type,
        label: reward.label,
        discountPercent: reward.discountPercent,
        freeDelivery: reward.freeDelivery,
        redeemedAt: new Date().toISOString(),
      };

      tx.update(clientRef, {
        puntos: newPoints,
        activeReward,
        updatedAt: firebaseAdmin.firestore.FieldValue.serverTimestamp(),
      });

      return { newPoints, reward: activeReward };
    });

    return res.json({ ok: true, ...result });
  } catch (e) {
    const status = (e && e.status) ? Number(e.status) : 500;
    if (status === 500) console.error('redeem-reward error:', e && e.message);
    return res.status(status).json({
      ok: false,
      error: status === 500 ? 'No se pudo canjear la recompensa. Intenta de nuevo.' : e.message,
      code: (e && e.code) || 'REDEEM_FAILED',
    });
  }
};
