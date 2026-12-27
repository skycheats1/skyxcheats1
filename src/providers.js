// src by SKY CHEATS. Copy right SKY CHEATS
// Supplier registry. Every API supplier exposes the same 4 things, so the catalogue, import, smart-price and
// purchase code is written ONCE and works for all of them:
//     items()     -> normalised product list      generate()  -> buy one key
//     balance()   -> supplier wallet               configured() / rate info
// To add another supplier later: write a client with items/generate/balance and add one entry below.
import { lmProducts, lmGenerate, lmBalance, lmConfigured, lmRateInfo } from './lmClient.js';
import { tmItems, tmGenerate, tmBalance, tmConfigured, tmRateInfo } from './tmClient.js';

const toNum = (v) => { const n = Number(v); return Number.isFinite(n) ? n : NaN; };

export function normalizeLm(p) {
  const n = toNum(p.validity_days ?? p.validity);
  const unit = p.validity_unit === 'hours' || p.is_balamod ? 'hours' : 'days';
  const word = unit === 'hours' ? 'Hour' : 'Day';
  const mode = String(p.api_version_mode || '');
  const type = String(p.type || '').trim();
  return {
    id: String(p.id), type, groupKey: type.toLowerCase(), apiName: String(p.name || '').trim(),
    validity: n, unit, label: Number.isFinite(n) ? `${n} ${word}${n === 1 ? '' : 's'}` : String(p.validity_days ?? ''),
    hours: Number.isFinite(n) ? (unit === 'hours' ? n : n * 24) : 0,
    credit: toNum(p.price), currency: p.currency || 'credit',
    apiMode: mode, needsAndroidId: mode === 'v1',
    stock: p.stock_display ?? null, inStock: p.in_stock !== false,
  };
}

export const PROVIDERS = {
  licensemanager: {
    id: 'licensemanager', label: 'LicenseManager', prefix: 'lm_', unit: 'credit',
    configured: lmConfigured, rateInfo: lmRateInfo,
    items: async ({ maxAgeMs = 60_000 } = {}) => (await lmProducts({ maxAgeMs })).map(normalizeLm),
    generate: ({ productId, androidId }) => lmGenerate({ productId, androidId }),
    balance: async () => { const b = await lmBalance(); return { username: b.username, balance: Number(b.balance), currency: b.currency || 'credit' }; },
  },
  tmpanel: {
    id: 'tmpanel', label: 'TMPanel', prefix: 'tm_', unit: 'USD',
    configured: tmConfigured, rateInfo: tmRateInfo,
    items: ({ maxAgeMs = 60_000 } = {}) => tmItems({ maxAgeMs }),
    generate: ({ productId, expectedCost }) => tmGenerate({ productId, expectedCost }),
    balance: tmBalance,
  },
};
export const SUPPLIER_SOURCES = Object.keys(PROVIDERS);
export const providerOf = (source) => PROVIDERS[source] || null;
export const isSupplierSource = (source) => SUPPLIER_SOURCES.includes(source);
export const skuFor = (providerId, id) => `${PROVIDERS[providerId].prefix}${String(id).replace(/[^A-Za-z0-9]/g, '')}`;
