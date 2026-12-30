// src by SKY CHEATS. Copy right SKY CHEATS
// Pricing for LicenseManager products.   credit cost  x  rate (NRP per 1 credit)  x  (1 + profit%)  = selling price (whole NRP)
//
//   example: cost 1 credit, rate 50 NRP/credit, user profit 100%  ->  1 x 50 x 2.00 = 100 NRP
//
// Settings live in Firestore settings/lmPricing, so the owner can change the rate or any profit % at any time
// from the admin panel (no redeploy).
import { db } from './firebase.js';

export const DEFAULT_SETTINGS = {
  rate: 50,                                   // LicenseManager: 1 credit = 50 NRP   (edit any time)
  rates: { tmpanel: 140 },                    // other suppliers: NRP per 1 unit of their currency (TMPanel: 1 USD = 140 NRP)
  defaults: { user: 30, reseller: 15, pro: 8 }, // default profit % per tier
  autoPrice: true,            // GLOBAL switch: false = no product price is ever changed automatically (customers pay the listed price)
  allowSurcharge: true,       // true: if the supplier price went UP, charge the new higher price. false: never charge more than the listed price
  resetPriceNrp: 0,           // NRP charged for one successful key reset (0 = free)
  resetPerUserDaily: 3,       // max resets per user per day
  resetRequireOwnership: true // a user may only reset keys that appear in their own purchase history
};

const r4 = (x) => Math.round(Number(x) * 1e4) / 1e4;
// NRP per 1 supplier unit for a provider id (licensemanager uses the original `rate` field)
export const rateFor = (settings, providerId) => (providerId === 'licensemanager' ? settings.rate : Number(settings.rates?.[providerId]) || DEFAULT_SETTINGS.rates[providerId] || settings.rate);
export const toNum = (v) => { const n = Number(v); return Number.isFinite(n) ? n : NaN; };

export const costNrp = (credit, rate) => r4(toNum(credit) * toNum(rate));

// cost credit + rate + profit% -> whole NRP, rounded UP so the margin is never lost; never below 1.
export function sellPrice(credit, rate, pct) {
  const base = costNrp(credit, rate) * (1 + toNum(pct) / 100);
  return Math.max(1, Math.ceil(r4(base) - 1e-9));
}

// -> { price, priceReseller, priceProReseller }  (reseller <= user, pro <= reseller, same rule as the store)
export function tierPrices(credit, rate, pcts) {
  const price = sellPrice(credit, rate, pcts.user);
  const priceReseller = Math.min(price, sellPrice(credit, rate, pcts.reseller));
  const priceProReseller = Math.min(priceReseller, sellPrice(credit, rate, pcts.pro));
  return { price, priceReseller, priceProReseller };
}
export const roleOf = (role) => (role === 'pro_reseller' ? 'priceProReseller' : role === 'reseller' ? 'priceReseller' : 'price');

const okPct = (v) => Number.isFinite(v) && v >= 0 && v <= 1000;
export function cleanPcts(input = {}, fallback = DEFAULT_SETTINGS.defaults) {
  const pick = (v, d) => (v === undefined || v === null || v === '' ? d : toNum(v));
  const out = { user: pick(input.user, fallback.user), reseller: pick(input.reseller, fallback.reseller), pro: pick(input.pro, fallback.pro) };
  return okPct(out.user) && okPct(out.reseller) && okPct(out.pro) ? out : null;
}

let cache = { at: 0, v: null };
export function invalidateSettings() { cache = { at: 0, v: null }; }
export async function loadSettings() {
  if (cache.v && Date.now() - cache.at < 15_000) return cache.v;
  let stored = {};
  try { const s = await db().collection('settings').doc('lmPricing').get(); stored = s.exists ? s.data() : {}; }
  catch (e) { if (cache.v) return cache.v; throw e; }
  const v = {
    ...DEFAULT_SETTINGS, ...stored,
    defaults: cleanPcts(stored.defaults || {}) || DEFAULT_SETTINGS.defaults,
    rates: { ...DEFAULT_SETTINGS.rates, ...(stored.rates || {}) },
  };
  cache = { at: Date.now(), v };
  return v;
}

// Validate + save a partial update. Returns { settings } or { error }.
export async function saveSettings(patch = {}) {
  const cur = await loadSettings();
  const next = { ...cur };
  if (patch.rate !== undefined) {
    const n = toNum(patch.rate);
    if (!(n > 0 && n <= 1_000_000)) return { error: 'Rate (NRP per 1 credit) must be a positive number' };
    next.rate = r4(n);
  }
  if (patch.rates !== undefined && patch.rates && typeof patch.rates === 'object') {
    next.rates = { ...cur.rates };
    for (const [k, v] of Object.entries(patch.rates)) {
      if (!Object.keys(DEFAULT_SETTINGS.rates).includes(k)) continue;
      const n = toNum(v);
      if (!(n > 0 && n <= 1_000_000)) return { error: `Rate for ${k} must be a positive number` };
      next.rates[k] = r4(n);
    }
  }
  if (patch.defaults !== undefined) {
    const p = cleanPcts(patch.defaults, cur.defaults);
    if (!p) return { error: 'Profit % must be between 0 and 1000' };
    next.defaults = p;
  }
  if (patch.autoPrice !== undefined) next.autoPrice = !!patch.autoPrice;
  if (patch.allowSurcharge !== undefined) next.allowSurcharge = !!patch.allowSurcharge;
  if (patch.resetRequireOwnership !== undefined) next.resetRequireOwnership = !!patch.resetRequireOwnership;
  if (patch.resetPriceNrp !== undefined) {
    const n = Math.floor(toNum(patch.resetPriceNrp));
    if (!(n >= 0 && n <= 100000)) return { error: 'Reset price must be 0 or more' };
    next.resetPriceNrp = n;
  }
  if (patch.resetPerUserDaily !== undefined) {
    const n = Math.floor(toNum(patch.resetPerUserDaily));
    if (!(n >= 0 && n <= 1000)) return { error: 'Resets per user per day must be 0-1000' };
    next.resetPerUserDaily = n;
  }
  await db().collection('settings').doc('lmPricing').set({ ...next, updatedAt: Date.now() });
  invalidateSettings();
  return { settings: next };
}
