// src by SKY CHEATS. Copy right SKY CHEATS
// Customer-facing key RESET (HWID / device unbind) through LicenseManager.  Mounted at /api/lm
// The supplier token never leaves the server. Customers must be logged in (Firebase), are rate-limited,
// have a daily cap, and (by default) can only reset keys they bought from us.
import express from 'express';
import { asyncHandler } from '../src/asyncHandler.js';
import { db, requireFirebaseUid, userCors } from '../src/firebase.js';
import { rateLimit, redact } from '../src/security.js';
import { lmResetApis, lmResetKey, LmError } from '../src/lmClient.js';
import { loadSettings } from '../src/lmPricing.js';
import { dayKey, recordReset } from '../src/lmCatalog.js';
import { invalidateUserDoc } from '../src/userCache.js';

const router = express.Router();
router.use(userCors);
router.use(requireFirebaseUid);
router.use(rateLimit({ windowMs: 60_000, max: 12, name: 'lm-user' }));

router.get('/reset/apis', asyncHandler(async (_req, res) => {
  const [apis, s] = await Promise.all([lmResetApis().catch(() => []), loadSettings()]);
  res.json({ success: true, apis: apis.map((a) => ({ id: String(a.id), name: String(a.name || ''), needsPassword: /br\s*-?mods?/i.test(String(a.name || '')) })), price: s.resetPriceNrp, perDay: s.resetPerUserDaily });
}));

router.post('/reset/key', asyncHandler(async (req, res) => {
  const apiId = String(req.body?.api_id || '').trim();
  let key = String(req.body?.key || '').trim();
  let password = typeof req.body?.password === 'string' ? req.body.password.slice(0, 200) : '';
  // BRMOD accepts "user:pass" or "👤user🔑pass" pasted into the first box: split it here too.
  const isBr = (await lmResetApis().catch(() => [])).some((a) => String(a.id) === apiId && /br\s*-?mods?/i.test(String(a.name || '')));
  if (isBr && !password) {
    const m = key.match(/^\u{1F464}?\s*(.+?)\s*(?:\u{1F511}|:)\s*(.+)$/u);
    if (m) { key = m[1].trim(); password = m[2].trim().slice(0, 200); }
  }
  if (!/^[A-Za-z0-9_-]{1,20}$/.test(apiId)) return res.status(400).json({ success: false, error: 'Pick a reset API' });
  if (key.length < 3 || key.length > 300 || /[\u0000-\u001f]/.test(key)) return res.status(400).json({ success: false, error: 'Enter a valid key' });

  const [s, userSnap] = await Promise.all([loadSettings(), db().collection('users').doc(req.uid).get()]);
  const u = userSnap.exists ? userSnap.data() : {};
  if (s.resetRequireOwnership) {
    const owns = (Array.isArray(u.purchaseHistory) ? u.purchaseHistory : []).some((h) => {
      const k = String(h?.key || '').trim();
      return k && (k === key || k.includes(key));
    });
    if (!owns) return res.status(403).json({ success: false, error: 'You can only reset a key you bought from us.' });
  }
  const price = Math.max(0, Math.floor(Number(s.resetPriceNrp) || 0));
  if (Number(u.balance || 0) < price) return res.status(402).json({ success: false, code: 'INSUFFICIENT_BALANCE', error: `A reset costs NRP ${price}. Please top up first.` });

  // Daily cap per user (counted before the call, given back if the supplier refuses).
  const capRef = db().collection('lmResets').doc(`${req.uid}_${dayKey()}`);
  const cap = Math.max(0, Math.floor(Number(s.resetPerUserDaily) || 0));
  const used = await db().runTransaction(async (tx) => {
    const snap = await tx.get(capRef);
    const n = snap.exists ? Number(snap.data().n || 0) : 0;
    if (n >= cap) return -1;
    tx.set(capRef, { n: n + 1, uid: req.uid, at: Date.now() }, { merge: true });
    return n + 1;
  });
  if (used < 0) return res.status(429).json({ success: false, error: `Daily reset limit reached (${cap}). Try again tomorrow.` });

  try {
    await lmResetKey({ apiId, key, extra: password ? { password } : {} });
  } catch (e) {
    await capRef.set({ n: Math.max(0, used - 1) }, { merge: true }).catch(() => {});
    if (e instanceof LmError) {
      console.error('[lm-reset]', e.code, redact(e.detail || ''));
      const msg = e.code === 'REJECTED' && e.detail ? `Reset refused: ${redact(e.detail).slice(0, 120)}` : e.message;
      return res.status(e.status === 429 || e.code === 'RATE_LIMIT' ? 429 : 502).json({ success: false, error: msg });
    }
    throw e;
  }
  if (price > 0) {
    await db().runTransaction(async (tx) => {
      const ref = db().collection('users').doc(req.uid);
      const snap = await tx.get(ref);
      const cur = Number(snap.data()?.balance || 0);
      const take = Math.min(price, cur);
      const log = snap.data()?.adminLog || [];
      log.push({ delta: -take, note: 'Key reset', resultingBalance: cur - take, at: new Date().toISOString() });
      tx.set(ref, { balance: cur - take, adminLog: log }, { merge: true });
    });
    invalidateUserDoc(req.uid, { history: false });
  }
  recordReset();
  res.json({ success: true, charged: price, left: Math.max(0, cap - used) });
}));

export default router;
