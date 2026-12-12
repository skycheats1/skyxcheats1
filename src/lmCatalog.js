// src by SKY CHEATS. Copy right SKY CHEATS
// LicenseManager catalogue: one-click fetch of every product, grouped (same product, different duration / id),
// import into the store, smart re-pricing, usage stats and the "needs a human" pending list.
import admin from 'firebase-admin';
import { db } from './firebase.js';
import { lmProducts } from './lmClient.js';
import { loadSettings, tierPrices, costNrp, cleanPcts, toNum } from './lmPricing.js';
import { invalidateCustomProductCache, invalidateMaintenanceCache } from './sky_storage_product.js';

export const LM_SOURCE = 'licensemanager';
export const skuFor = (id) => `lm_${String(id).replace(/[^A-Za-z0-9]/g, '')}`;
const VALID_TAGS = ['NONROOT', 'ROOT', 'IOS', 'PC'];
const slug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'product';

// Nepal date (UTC+5:45) so "today" matches the owner's day.
export const dayKey = (ms = Date.now()) => new Date(ms + 5.75 * 3600_000).toISOString().slice(0, 10);

export function normalize(p) {
  const n = toNum(p.validity_days ?? p.validity);
  const unit = p.validity_unit === 'hours' || p.is_balamod ? 'hours' : 'days';
  const word = unit === 'hours' ? 'Hour' : 'Day';
  const mode = String(p.api_version_mode || '');
  return {
    id: String(p.id), type: String(p.type || '').trim(), apiName: String(p.name || '').trim(),
    validity: n, unit, label: Number.isFinite(n) ? `${n} ${word}${n === 1 ? '' : 's'}` : String(p.validity_days ?? ''),
    hours: Number.isFinite(n) ? (unit === 'hours' ? n : n * 24) : 0,
    credit: toNum(p.price), currency: p.currency || 'credit',
    apiMode: mode, needsAndroidId: mode === 'v1',
    stock: p.stock_display ?? null, inStock: p.in_stock !== false,
  };
}

async function importedMap() {
  const snap = await db().collection('customProducts').where('source', '==', LM_SOURCE).get();
  const map = new Map();
  snap.forEach((d) => map.set(d.id, { sku: d.id, ...d.data() }));
  return map;
}

// ONE-CLICK FETCH: every LicenseManager product, grouped by product type.
//   { groups: [{ type, label, items: [{ id, label, credit, costNrp, prices:{user,reseller,pro}, imported, sku }], listText }], total, settings }
export async function fetchGrouped({ force = false } = {}) {
  const [raw, settings, have] = await Promise.all([lmProducts({ maxAgeMs: force ? 0 : 60_000 }), loadSettings(), importedMap()]);
  const byType = new Map();
  for (const p of raw) {
    const it = normalize(p);
    if (!it.id || !it.type || !(it.credit > 0)) continue;
    const key = it.type.toLowerCase();
    if (!byType.has(key)) byType.set(key, { type: it.type, items: [] });
    byType.get(key).items.push(it);
  }
  const groups = [...byType.values()].map((g) => {
    g.items.sort((a, b) => a.hours - b.hours || a.credit - b.credit);
    const items = g.items.map((it) => {
      const sku = skuFor(it.id);
      const mine = have.get(sku);
      const pcts = mine?.pricing || settings.defaults;
      const t = tierPrices(it.credit, settings.rate, pcts);
      return { ...it, costNrp: costNrp(it.credit, settings.rate), prices: { user: t.price, reseller: t.priceReseller, pro: t.priceProReseller },
        imported: !!mine, sku, listed: mine ? { user: mine.price, reseller: mine.priceReseller, pro: mine.priceProReseller } : null, missing: false };
    });
    return {
      type: g.type, label: g.type.replace(/[_-]+/g, ' ').toUpperCase(), items,
      importedCount: items.filter((i) => i.imported).length,
      listText: items.map((i) => `${g.type} = id${i.id}`).join(', '),   // test1 = id43, test1 = id4778 ...
    };
  }).sort((a, b) => a.type.localeCompare(b.type));
  const present = new Set(raw.map((p) => skuFor(p.id)));
  const missing = [...have.values()].filter((m) => !present.has(m.sku)).map((m) => ({ sku: m.sku, name: m.name }));
  return { groups, total: groups.reduce((n, g) => n + g.items.length, 0), settings, missing };
}

// Import the chosen ids as store products. Idempotent: an id that is already imported is skipped, never duplicated.
//   input: [{ type, row, image, tags:[], ids:[..], pcts?:{user,reseller,pro} }]
export async function importGroups(input) {
  if (!Array.isArray(input) || !input.length) return { error: 'Select at least one product' };
  const [raw, settings, have] = await Promise.all([lmProducts({ maxAgeMs: 0 }), loadSettings(), importedMap()]);
  const live = new Map(raw.map((p) => [String(p.id), normalize(p)]));
  const batch = db().batch();
  const created = []; const skipped = [];
  let ops = 0;
  for (const g of input) {
    const row = String(g?.row || '').trim().slice(0, 100);
    const image = String(g?.image || '').trim();
    const tags = (Array.isArray(g?.tags) ? g.tags : []).map((t) => String(t).toUpperCase()).filter((t) => VALID_TAGS.includes(t));
    const ids = (Array.isArray(g?.ids) ? g.ids : []).map(String);
    if (!row) return { error: 'Every product needs a name' };
    if (!/^https:\/\/\S+$/i.test(image) || image.length > 500) return { error: `"${row}": upload a product image first` };
    if (!tags.length) return { error: `"${row}": pick at least one tag (${VALID_TAGS.join(', ')})` };
    if (!ids.length) return { error: `"${row}": select at least one duration` };
    const pcts = cleanPcts(g?.pcts || {}, settings.defaults);
    if (!pcts) return { error: `"${row}": profit % must be 0-1000` };
    for (const id of ids) {
      const it = live.get(id);
      const sku = skuFor(id);
      if (!it) { skipped.push({ id, reason: 'not in supplier list any more' }); continue; }
      if (have.has(sku)) { skipped.push({ id, reason: 'already imported' }); continue; }
      const t = tierPrices(it.credit, settings.rate, pcts);
      const doc = {
        pid: slug(it.type), row, name: `${row} ${it.label}`.slice(0, 160), duration: it.label,
        price: t.price, priceReseller: t.priceReseller, priceProReseller: t.priceProReseller,
        image, tags, createdAt: Date.now(), source: LM_SOURCE,
        lm: { productId: it.id, type: it.type, costCredit: it.credit, unit: it.unit, validity: it.validity, apiMode: it.apiMode, syncedAt: Date.now() },
        pricing: pcts, ...(it.needsAndroidId ? { requiresAndroidId: true } : {}),
      };
      batch.set(db().collection('customProducts').doc(sku), doc);
      created.push({ sku, id, name: doc.name, price: doc.price, priceReseller: doc.priceReseller, priceProReseller: doc.priceProReseller });
      if (++ops >= 450) return { error: 'Too many products at once - import fewer than 450 durations per click' };
    }
  }
  if (ops) await batch.commit();
  invalidateCustomProductCache(); invalidateMaintenanceCache();
  return { created, skipped };
}

// Re-price every imported product from the supplier's CURRENT credit cost, the current rate and each product's own profit %.
export async function repriceAll({ onlySkus = null } = {}) {
  const [raw, settings, have] = await Promise.all([lmProducts({ maxAgeMs: 0 }), loadSettings(), importedMap()]);
  const live = new Map(raw.map((p) => [String(p.id), normalize(p)]));
  const changes = []; let checked = 0; let missing = 0;
  let batch = db().batch(); let ops = 0;
  const flush = async () => { if (ops) { await batch.commit(); batch = db().batch(); ops = 0; } };
  for (const [sku, d] of have) {
    if (onlySkus && !onlySkus.includes(sku)) continue;
    checked++;
    const it = live.get(String(d.lm?.productId));
    const ref = db().collection('customProducts').doc(sku);
    if (!it) { if (!d.lm?.missing) { batch.update(ref, { 'lm.missing': true }); ops++; } missing++; continue; }
    const t = tierPrices(it.credit, settings.rate, d.pricing || settings.defaults);
    const same = t.price === d.price && t.priceReseller === d.priceReseller && t.priceProReseller === d.priceProReseller
      && Number(d.lm?.costCredit) === it.credit && !d.lm?.missing;
    if (same) continue;
    batch.update(ref, { price: t.price, priceReseller: t.priceReseller, priceProReseller: t.priceProReseller,
      'lm.costCredit': it.credit, 'lm.syncedAt': Date.now(), 'lm.missing': false });
    ops++;
    changes.push({ sku, name: d.name, oldPrice: d.price, newPrice: t.price, costCredit: it.credit });
    if (ops >= 450) await flush();
  }
  await flush();
  if (changes.length || missing) { invalidateCustomProductCache(); invalidateMaintenanceCache(); }
  return { checked, changed: changes.length, missing, changes: changes.slice(0, 200) };
}

// Change profit % (any tier) for some products, then re-price them.
export async function setMargins({ skus, pcts }) {
  const settings = await loadSettings();
  const clean = cleanPcts(pcts || {}, settings.defaults);
  if (!clean) return { error: 'Profit % must be between 0 and 1000' };
  if (!Array.isArray(skus) || !skus.length) return { error: 'No products selected' };
  const refs = skus.slice(0, 450).map((s) => db().collection('customProducts').doc(String(s)));
  const snaps = await db().getAll(...refs);
  const batch = db().batch(); let n = 0;
  snaps.forEach((s) => { if (s.exists && s.data().source === LM_SOURCE) { batch.update(s.ref, { pricing: clean }); n++; } });
  if (n) await batch.commit();
  invalidateCustomProductCache();
  const r = await repriceAll({ onlySkus: skus.map(String) });
  return { updated: n, ...r };
}

// ---- usage stats (credit spent on the supplier, revenue, profit) ----
export async function recordSale({ credits, revenueNrp, rate, refundNrp = 0, surchargeNrp = 0 }) {
  try {
    const cost = Math.round(toNum(credits) * toNum(rate) * 100) / 100;
    const inc = admin.firestore.FieldValue.increment;
    const patch = {
      keys: inc(1), credits: inc(Math.round(toNum(credits) * 10000) / 10000), revenueNrp: inc(revenueNrp),
      costNrp: inc(cost), profitNrp: inc(Math.round((revenueNrp - cost) * 100) / 100),
      refundsNrp: inc(refundNrp), surchargesNrp: inc(surchargeNrp), updatedAt: Date.now(),
    };
    await Promise.all([
      db().collection('lmStats').doc(dayKey()).set(patch, { merge: true }),
      db().collection('lmStats').doc('_total').set(patch, { merge: true }),
    ]);
  } catch (e) { console.error('[lm] stats write failed:', e?.message || e); }
}
export async function recordReset() {
  try {
    const inc = admin.firestore.FieldValue.increment;
    await Promise.all([
      db().collection('lmStats').doc(dayKey()).set({ resets: inc(1), updatedAt: Date.now() }, { merge: true }),
      db().collection('lmStats').doc('_total').set({ resets: inc(1), updatedAt: Date.now() }, { merge: true }),
    ]);
  } catch (e) { console.error('[lm] reset stats failed:', e?.message || e); }
}
export async function loadStats(days = 14) {
  const snap = await db().collection('lmStats').get();
  const all = {}; let total = {};
  snap.forEach((d) => { if (d.id === '_total') total = d.data(); else all[d.id] = d.data(); });
  const out = [];
  for (let i = 0; i < days; i++) {
    const k = dayKey(Date.now() - i * 86_400_000);
    out.push({ day: k, ...(all[k] || { keys: 0, credits: 0, revenueNrp: 0, costNrp: 0, profitNrp: 0, resets: 0 }) });
  }
  return { today: out[0], days: out, total };
}

// ---- orders that need a human (supplier timeout / unreadable answer after the user was charged) ----
export async function addPending(id, data) {
  await db().collection('lmPending').doc(id).set({ ...data, status: 'open', at: Date.now() });
}
export async function listPending() {
  const snap = await db().collection('lmPending').where('status', '==', 'open').get();
  return snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => b.at - a.at).slice(0, 100);
}
