// src by SKY CHEATS. Copy right SKY CHEATS
// Admin panel API for the LicenseManager supplier.  Mounted at /api/admin/lm  (X-Admin-Secret required).
import express from 'express';
import { asyncHandler } from '../src/asyncHandler.js';
import { requireAdmin, adminCors } from '../src/firebase.js';
import { rateLimit, redact } from '../src/security.js';
import { lmKeyHistory, lmResetApis, lmResetKey, LmError } from '../src/lmClient.js';
import { PROVIDERS } from '../src/providers.js';
import { loadSettings, saveSettings, rateFor } from '../src/lmPricing.js';
import { fetchGrouped, importGroups, repriceAll, setMargins, setAutoPrice, loadStats, listPending, recordReset } from '../src/lmCatalog.js';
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

// Credit use + every supplier's balance + today / 14 days / all-time.
router.get('/overview', wrap(async (_req, res) => {
  const [settings, stats] = await Promise.all([loadSettings(), loadStats(14)]);
  const suppliers = await Promise.all(Object.values(PROVIDERS).map(async (P) => {
    const base = { id: P.id, label: P.label, unit: P.unit, configured: P.configured(), rate: rateFor(settings, P.id), api: P.rateInfo(), balance: null, balanceNrp: null, error: '' };
    if (!base.configured) return { ...base, error: 'API key is not set on the backend' };
    try { const b = await P.balance(); return { ...base, balance: b.balance, username: b.username, balanceNrp: Number.isFinite(b.balance) ? Math.round(b.balance * base.rate * 100) / 100 : null }; }
    catch (e) { return { ...base, error: e instanceof LmError ? `${e.code}${e.detail ? `: ${redact(e.detail).slice(0, 100)}` : ''}` : 'unreachable' }; }
  }));
  res.json({ success: true, suppliers, settings, stats });
}));

router.get('/settings', wrap(async (_req, res) => res.json({ success: true, settings: await loadSettings() })));
router.post('/settings', wrap(async (req, res) => {
  const out = await saveSettings(req.body || {});
  if (out.error) return res.status(400).json({ success: false, error: out.error });
  res.json({ success: true, settings: out.settings });
}));

// ONE CLICK: fetch every product from the supplier, grouped by product.
router.get('/products', wrap(async (req, res) => {
  const provider = String(req.query.provider || 'licensemanager');
  if (!PROVIDERS[provider]) return res.status(400).json({ success: false, error: 'Unknown supplier' });
  res.json({ success: true, ...(await fetchGrouped({ provider, force: req.query.force === '1' })) });
}));

router.post('/import', wrap(async (req, res) => {
  const provider = String(req.body?.provider || 'licensemanager');
  if (!PROVIDERS[provider]) return res.status(400).json({ success: false, error: 'Unknown supplier' });
  const out = await importGroups(provider, req.body?.groups);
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

// Per-product auto price switch (ON re-prices immediately, OFF freezes the listed price).
router.post('/auto-price', wrap(async (req, res) => {
  const out = await setAutoPrice({ skus: req.body?.skus, enabled: !!req.body?.enabled });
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
