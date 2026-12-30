// src by SKY CHEATS. Copy right SKY CHEATS
// Supplier catalogue (LicenseManager, TMPanel, ...): one-click fetch of every product, grouped (same product, different
// duration / id), import into the store, smart re-pricing, usage stats and the "needs a human" pending list.
// Provider specifics live in src/providers.js - everything here is provider-neutral.
import admin from 'firebase-admin';
import { db } from './firebase.js';
import { loadSettings, tierPrices, costNrp, cleanPcts, toNum, rateFor } from './lmPricing.js';
import { invalidateCustomProductCache, invalidateMaintenanceCache } from './sky_storage_product.js';
import { PROVIDERS, SUPPLIER_SOURCES, skuFor } from './providers.js';

export { skuFor };
export const LM_SOURCE = 'licensemanager'; // kept for old imports
const VALID_TAGS = ['NONROOT', 'ROOT', 'IOS', 'PC'];
const slug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'product';
export const dayKey = (ms = Date.now()) => new Date(ms + 5.75 * 3600_000).toISOString().slice(0, 10); // Nepal date
const getProvider = (id) => { const p = PROVIDERS[id]; if (!p) throw Object.assign(new Error('Unknown supplier'), { status: 400 }); return p; };

async function importedMap(providerId = null) {
  const q = db().collection('customProducts');
  const snap = await (providerId ? q.where('source', '==', providerId) : q.where('source', 'in', SUPPLIER_SOURCES)).get();
  const map = new Map();
  snap.forEach((d) => map.set(d.id, { sku: d.id, ...d.data() }));
  return map;
}

// ONE-CLICK FETCH for one supplier: every product, grouped.
export async function fetchGrouped({ provider = 'licensemanager', force = false } = {}) {
  const P = getProvider(provider);
  const [items, settings, have] = await Promise.all([P.items({ maxAgeMs: force ? 0 : 60_000 }), loadSettings(), importedMap(provider)]);
  const rate = rateFor(settings, provider);
  const byKey = new Map();
  for (const it of items) {
    if (!it.id || !it.type || !(it.credit > 0)) continue;
    if (!byKey.has(it.groupKey)) byKey.set(it.groupKey, { type: it.type, key: `${provider}:${it.groupKey}`, items: [] });
    byKey.get(it.groupKey).items.push(it);
  }
  const groups = [...byKey.values()].map((g) => {
    g.items.sort((a, b) => a.hours - b.hours || a.credit - b.credit);
    const rows = g.items.map((it) => {
      const sku = skuFor(provider, it.id);
      const mine = have.get(sku);
      const pcts = mine?.pricing || settings.defaults;
      const t = tierPrices(it.credit, rate, pcts);
      return { ...it, costNrp: costNrp(it.credit, rate), prices: { user: t.price, reseller: t.priceReseller, pro: t.priceProReseller },
        imported: !!mine, auto: mine ? mine.autoPrice !== false : null, sku, listed: mine ? { user: mine.price, reseller: mine.priceReseller, pro: mine.priceProReseller } : null };
    });
    return {
      type: g.type, key: g.key, label: g.type.replace(/[_-]+/g, ' ').toUpperCase(), items: rows,
      importedCount: rows.filter((i) => i.imported).length, autoOffCount: rows.filter((i) => i.imported && i.auto === false).length,
      listText: rows.map((i) => `${g.type} = id${i.id}`).join(', '),   // test1 = id43, test1 = id4778 ...
    };
  }).sort((a, b) => a.type.localeCompare(b.type));
  const present = new Set(items.map((p) => skuFor(provider, p.id)));
  const missing = [...have.values()].filter((m) => !present.has(m.sku)).map((m) => ({ sku: m.sku, name: m.name }));
  return { provider, providerLabel: P.label, unit: P.unit, rate, groups, total: groups.reduce((n, g) => n + g.items.length, 0), settings, missing };
}

// Import the chosen ids as store products. Idempotent: an id that is already imported is skipped, never duplicated.
//   groups: [{ type, row, image, tags:[], ids:[..], pcts? }]
export async function importGroups(provider, input) {
  const P = getProvider(provider);
  if (!Array.isArray(input) || !input.length) return { error: 'Select at least one product' };
  const [items, settings, have] = await Promise.all([P.items({ maxAgeMs: 0 }), loadSettings(), importedMap(provider)]);
  const rate = rateFor(settings, provider);
  const live = new Map(items.map((p) => [String(p.id), p]));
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
      const sku = skuFor(provider, id);
      if (!it) { skipped.push({ id, reason: 'not in supplier list any more' }); continue; }
      if (have.has(sku)) { skipped.push({ id, reason: 'already imported' }); continue; }
      const t = tierPrices(it.credit, rate, pcts);
      const doc = {
        pid: slug(it.type), row, name: `${row} ${it.label}`.slice(0, 160), duration: it.label,
        price: t.price, priceReseller: t.priceReseller, priceProReseller: t.priceProReseller,
        image, tags, createdAt: Date.now(), source: provider,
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

// Re-price every imported product (all suppliers, or one) from the supplier's CURRENT cost, the current rate and each product's own profit %.
export async function repriceAll({ onlySkus = null, provider = null } = {}) {
  const settings = await loadSettings();
  const have = await importedMap(provider);
  const liveBy = {}; const errors = [];
  for (const pid of new Set([...have.values()].map((d) => d.source))) {
    try { liveBy[pid] = new Map((await getProvider(pid).items({ maxAgeMs: 0 })).map((p) => [String(p.id), p])); }
    catch (e) { errors.push(`${pid}: ${e?.code || e?.message || 'failed'}`); } // supplier down -> leave its prices alone, never flag as missing
  }
  const changes = []; let checked = 0; let missing = 0; let skippedOff = 0;
  let batch = db().batch(); let ops = 0;
  const flush = async () => { if (ops) { await batch.commit(); batch = db().batch(); ops = 0; } };
  for (const [sku, d] of have) {
    if (onlySkus && !onlySkus.includes(sku)) continue;
    const live = liveBy[d.source]; if (!live) continue;
    checked++;
    const it = live.get(String(d.lm?.productId));
    const ref = db().collection('customProducts').doc(sku);
    if (!it) { if (!d.lm?.missing) { batch.update(ref, { 'lm.missing': true }); ops++; } missing++; continue; }
    // AUTO PRICE OFF (global switch, or this product's own switch): never touch the price
    if (settings.autoPrice === false || d.autoPrice === false) { skippedOff++; continue; }
    const t = tierPrices(it.credit, rateFor(settings, d.source), d.pricing || settings.defaults);
    const same = t.price === d.price && t.priceReseller === d.priceReseller && t.priceProReseller === d.priceProReseller
      && Number(d.lm?.costCredit) === it.credit && !d.lm?.missing;
    if (same) continue;
    batch.update(ref, { price: t.price, priceReseller: t.priceReseller, priceProReseller: t.priceProReseller,
      'lm.costCredit': it.credit, 'lm.syncedAt': Date.now(), 'lm.missing': false });
    ops++;
    changes.push({ sku, name: d.name, oldPrice: d.price, newPrice: t.price, costCredit: it.credit, unit: PROVIDERS[d.source].unit });
    if (ops >= 450) await flush();
  }
  await flush();
  if (changes.length || missing) { invalidateCustomProductCache(); invalidateMaintenanceCache(); }
  return { checked, changed: changes.length, missing, skippedOff, globalOff: settings.autoPrice === false, errors, changes: changes.slice(0, 200) };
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
  snaps.forEach((s) => { if (s.exists && SUPPLIER_SOURCES.includes(s.data().source)) { batch.update(s.ref, { pricing: clean }); n++; } });
  if (n) await batch.commit();
  invalidateCustomProductCache();
  const r = await repriceAll({ onlySkus: skus.map(String) });
  return { updated: n, ...r };
}

// Turn auto price ON / OFF for some imported products. Turning it ON re-prices them right away.
export async function setAutoPrice({ skus, enabled }) {
  if (!Array.isArray(skus) || !skus.length) return { error: 'No products selected' };
  const refs = skus.slice(0, 450).map((s) => db().collection('customProducts').doc(String(s)));
  const snaps = await db().getAll(...refs);
  const batch = db().batch(); let n = 0;
  snaps.forEach((s) => { if (s.exists && SUPPLIER_SOURCES.includes(s.data().source)) { batch.update(s.ref, { autoPrice: !!enabled }); n++; } });
  if (n) await batch.commit();
  invalidateCustomProductCache();
  const r = enabled ? await repriceAll({ onlySkus: skus.map(String) }) : { changed: 0 };
  return { updated: n, enabled: !!enabled, changed: r.changed || 0 };
}

// ---- usage stats. Top level = NRP money (comparable across suppliers); providers.<id> = native currency spent ----
export async function recordSale({ provider = 'licensemanager', credits, revenueNrp, rate, refundNrp = 0, surchargeNrp = 0 }) {
  try {
    const cost = Math.round(toNum(credits) * toNum(rate) * 100) / 100;
    const spent = Math.round(toNum(credits) * 10000) / 10000;
    const inc = admin.firestore.FieldValue.increment;
    const patch = {
      keys: inc(1), revenueNrp: inc(revenueNrp), costNrp: inc(cost), profitNrp: inc(Math.round((revenueNrp - cost) * 100) / 100),
      refundsNrp: inc(refundNrp), surchargesNrp: inc(surchargeNrp), updatedAt: Date.now(),
      ...(provider === 'licensemanager' ? { credits: inc(spent) } : {}),
      providers: { [provider]: { keys: inc(1), spent: inc(spent), costNrp: inc(cost) } },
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
