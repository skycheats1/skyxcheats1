// src by SKY CHEATS. Copy right SKY CHEATS
// Admin panel API for the LicenseManager supplier.  Mounted at /api/admin/lm  (X-Admin-Secret required).
import express from 'express';
import { asyncHandler } from '../src/asyncHandler.js';
import { requireAdmin, adminCors } from '../src/firebase.js';
import { rateLimit, redact } from '../src/security.js';
import { lmBalance, lmKeyHistory, lmResetApis, lmResetKey, lmRateInfo, lmConfigured, LmError } from '../src/lmClient.js';
import { loadSettings, saveSettings } from '../src/lmPricing.js';
import { fetchGrouped, importGroups, repriceAll, setMargins, loadStats, listPending, recordReset } from '../src/lmCatalog.js';
import { resolvePending } from '../src/lmPurchase.js';
import { invalidateUserDoc } from '../src/userCache.js';

const router = express.Router();
router.use(adminCors);
router.use(rateLimit({ windowMs: 60_000, max: 60, name: 'admin-lm' }));
router.use(requireAdmin);

// Supplier errors become a clean JSON message for the panel (never the token, never raw HTML).
const wrap = (fn) => asyncHandler(async (req, res) => {
  try { await fn(req, res); }
  catch (e) {
    if (e instanceof LmError) {
      console.error('[lm-admin]', e.code, redact(e.detail || ''));
      return res.status(e.code === 'NOT_CONFIGURED' ? 503 : 502).json({ success: false, code: e.code, error: `${e.message}${e.detail ? ` (${redact(e.detail).slice(0, 120)})` : ''}` });
    }
    throw e;
  }
});

// Credit use + supplier balance + today / 14 days / all-time.
router.get('/overview', wrap(async (_req, res) => {
  const [settings, stats] = await Promise.all([loadSettings(), loadStats(14)]);
  let supplier = null; let supplierError = '';
  if (lmConfigured()) {
    try { const b = await lmBalance(); supplier = { username: b.username, balance: Number(b.balance), currency: b.currency || 'credit' }; }
    catch (e) { supplierError = e instanceof LmError ? `${e.code}${e.detail ? `: ${e.detail}` : ''}` : 'unreachable'; }
  } else supplierError = 'LM_API_TOKEN is not set on the backend';
  res.json({ success: true, configured: lmConfigured(), supplier, supplierError, rate: lmRateInfo(), settings, stats,
    balanceNrp: supplier ? Math.round(supplier.balance * settings.rate * 100) / 100 : null });
}));

router.get('/settings', wrap(async (_req, res) => res.json({ success: true, settings: await loadSettings() })));
router.post('/settings', wrap(async (req, res) => {
  const out = await saveSettings(req.body || {});
  if (out.error) return res.status(400).json({ success: false, error: out.error });
  res.json({ success: true, settings: out.settings });
}));

// ONE CLICK: fetch every product from the supplier, grouped by product.
router.get('/products', wrap(async (req, res) => {
  res.json({ success: true, ...(await fetchGrouped({ force: req.query.force === '1' })) });
}));

router.post('/import', wrap(async (req, res) => {
  const out = await importGroups(req.body?.groups);
  if (out.error) return res.status(400).json({ success: false, error: out.error });
  res.json({ success: true, ...out });
}));

// Re-price everything now from the supplier's current cost + current rate + each product's profit %.
router.post('/reprice', wrap(async (_req, res) => res.json({ success: true, ...(await repriceAll()) })));
router.post('/margins', wrap(async (req, res) => {
  const out = await setMargins({ skus: req.body?.skus, pcts: req.body?.pcts });
  if (out.error) return res.status(400).json({ success: false, error: out.error });
  res.json({ success: true, ...out });
}));

router.get('/history', wrap(async (req, res) => {
  const r = await lmKeyHistory(req.query.limit);
  // keys are secrets: only show the first characters in the panel
  const keys = (r.keys || []).map((k) => ({ at: k.created_at, product: k.product_type, validity: k.validity, price: k.price, key: String(k.key_value || '').slice(0, 6) + '…' }));
  res.json({ success: true, total: r.total, keys });
}));

router.get('/reset-apis', wrap(async (_req, res) => res.json({ success: true, apis: await lmResetApis() })));
router.post('/reset-key', wrap(async (req, res) => {
  const apiId = String(req.body?.api_id || '').trim(); const key = String(req.body?.key || '').trim();
  if (!apiId || !key || key.length > 300) return res.status(400).json({ success: false, error: 'api_id and key are required' });
  const r = await lmResetKey({ apiId, key, extra: { password: typeof req.body?.password === 'string' ? req.body.password : '' } });
  recordReset();
  res.json({ success: true, ...r });
}));

router.get('/pending', wrap(async (_req, res) => res.json({ success: true, pending: await listPending() })));
router.post('/pending/:id/resolve', wrap(async (req, res) => {
  const action = req.body?.action === 'delivered' ? 'delivered' : 'refund';
  const out = await resolvePending(req.params.id, action);
  if (out.error) return res.status(404).json({ success: false, error: out.error });
  if (out.uid) invalidateUserDoc(out.uid, { history: false });
  res.json({ success: true, ...out });
}));

export default router;
