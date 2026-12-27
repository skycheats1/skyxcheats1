// src by SKY CHEATS. Copy right SKY CHEATS
// TMPanel reseller API client (https://tmpanel.shop/api.php) - second supplier next to LicenseManager.
//
// SECURITY: the key lives ONLY in the backend environment (Render):
//     TM_API_KEY       reseller API key (starts with ezs_...)      (REQUIRED)
//     TM_BASE_URL      optional, default https://tmpanel.shop/api.php
//     TM_RATE_PER_MIN  optional, default 24 (our own throttle)
// Never sent to the browser, never logged, redacted from error text.
//
// Money safety is the same as lmClient: generate_key is NEVER retried blindly. A timeout / 5xx / unreadable answer
// on the buy is charged:'maybe' so the caller holds the user's money for the owner instead of selling twice.
import { LmError, _clean as clean } from './lmClient.js';

const DEFAULT_BASE = 'https://tmpanel.shop/api.php';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const tmConfigured = () => !!process.env.TM_API_KEY;

const stamps = [];
const perMin = () => Math.max(1, Math.min(60, Number(process.env.TM_RATE_PER_MIN) || 24));
export const tmRateInfo = () => {
  const now = Date.now();
  while (stamps.length && now - stamps[0] > 60_000) stamps.shift();
  return { usedLastMinute: stamps.length, perMinute: perMin() };
};
async function throttle(maxWaitMs = 25_000) {
  const start = Date.now();
  for (;;) {
    const now = Date.now();
    while (stamps.length && now - stamps[0] > 60_000) stamps.shift();
    if (stamps.length < perMin()) { stamps.push(now); return; }
    const wait = 60_000 - (now - stamps[0]) + 50;
    if (Date.now() - start + wait > maxWaitMs) throw new LmError('Supplier is busy. Please try again in a minute.', { status: 429, code: 'RATE_LIMIT', charged: 'no' });
    await sleep(Math.min(wait, 2000));
  }
}

// ---- text helpers: supplier names carry emoji ("1 DAY ULTRA BOX 🎁") ----
export const stripEmoji = (s) => String(s ?? '').replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}\u{1F3FB}-\u{1F3FF}]/gu, ' ').replace(/\s+/g, ' ').trim();
const UNIT_H = { h: 1, hr: 1, hrs: 1, hour: 1, hours: 1, d: 24, day: 24, days: 24, w: 168, week: 168, weeks: 168, m: 720, mo: 720, month: 720, months: 720 };
export function parseDuration(text) {
  const t = stripEmoji(text);
  const m = t.match(/(\d+(?:\.\d+)?)\s*(hours?|hrs?|h|days?|d|weeks?|w|months?|mo)\b/i);
  const hours = m ? Number(m[1]) * (UNIT_H[m[2].toLowerCase()] || 0) : 0;
  return { label: t || String(text ?? ''), hours };
}
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : NaN; };

// Reseller cost of a plan in USD (major units). Handles price_reseller / reseller_rate / price, or *_minor (cents).
export function planCost(p) {
  for (const v of [p.price_reseller, p.reseller_price, p.reseller_rate, p.price]) { const n = num(v); if (n > 0) return n; }
  for (const v of [p.price_reseller_minor, p.reseller_price_minor, p.unit_price_minor, p.price_minor]) { const n = num(v); if (n > 0) return n / 100; }
  return NaN;
}

async function call(params, { method = 'GET', timeoutMs = 30_000, retried = false } = {}) {
  const key = process.env.TM_API_KEY;
  if (!key) throw new LmError('Supplier is not configured.', { code: 'NOT_CONFIGURED', charged: 'no', detail: 'TM_API_KEY missing' });
  const base = (process.env.TM_BASE_URL || DEFAULT_BASE).replace(/\/+$/, '');
  const headers = { Authorization: `Bearer ${key}`, Accept: 'application/json', 'User-Agent': 'SkyBackend/1.0' };
  let target = base; let body;
  if (method === 'GET') target += `?${new URLSearchParams(params).toString()}`;
  else { body = JSON.stringify(params); headers['Content-Type'] = 'application/json'; }

  await throttle();
  let res;
  try { res = await fetch(target, { method, headers, body, signal: AbortSignal.timeout(timeoutMs), redirect: 'follow' }); }
  catch (e) {
    const timedOut = e?.name === 'TimeoutError' || e?.name === 'AbortError';
    throw new LmError(timedOut ? 'Supplier is slow to answer. Please try again.' : 'Could not reach the supplier. Please try again.',
      { code: timedOut ? 'TIMEOUT' : 'NETWORK', charged: method === 'POST' ? 'maybe' : 'no', detail: e?.message || String(e) });
  }
  const text = await res.text();
  let data = null; try { data = JSON.parse(text); } catch (_) { /* not JSON */ }
  const status = res.status;
  const upMsg = clean(data?.error || data?.message || (/^\s*</.test(text) ? '' : text));

  if (status === 429 && !retried) {
    const wait = Math.min(30, Math.max(1, parseInt(res.headers.get('retry-after') || '20', 10) || 20));
    await sleep(wait * 1000);
    return call(params, { method, timeoutMs, retried: true });
  }
  if (!res.ok || !data || data.ok !== true) {
    if (status >= 500 || (!data && res.ok)) {
      throw new LmError('Supplier server is temporarily unavailable. Please try again later.',
        { status, code: `HTTP_${status || 'BAD'}`, charged: method === 'POST' ? 'maybe' : 'no', detail: upMsg });
    }
    const low = upMsg.toLowerCase();
    const code = status === 401 ? 'AUTH' : status === 403 ? (low.includes('ip') ? 'IP_BLOCKED' : 'FORBIDDEN') : status === 429 ? 'RATE_LIMIT'
      : /balance|insufficient|wallet|fund/.test(low) ? 'INSUFFICIENT_BALANCE' : /stock/.test(low) ? 'OUT_OF_STOCK' : 'REJECTED';
    const user = code === 'OUT_OF_STOCK' ? 'This product is out of stock. Please try again later.'
      : code === 'RATE_LIMIT' ? 'Supplier is busy (too many requests). Please try again in a minute.'
      : code === 'AUTH' || code === 'FORBIDDEN' || code === 'IP_BLOCKED' ? 'Supplier connection error. Please try again later.'
      : 'This product is temporarily unavailable. Please try again later.';
    throw new LmError(user, { status, code, charged: 'no', detail: upMsg });
  }
  return data;
}

// ---- plans are cached so a busy store never hammers the supplier ----
let planCache = { at: 0, data: null };
export async function tmPlans({ maxAgeMs = 60_000 } = {}) {
  if (planCache.data && Date.now() - planCache.at < maxAgeMs) return planCache.data;
  try {
    const r = await call({ action: 'plans' });
    const list = Array.isArray(r.data) ? r.data : Array.isArray(r.data?.plans) ? r.data.plans : [];
    planCache = { at: Date.now(), data: list };
    return list;
  } catch (e) {
    if (planCache.data) { console.error('[TM] plans refresh failed, serving stale copy:', e.code); return planCache.data; }
    throw e;
  }
}

// Normalised plan list (same shape the catalogue code uses for every provider).
export async function tmItems({ maxAgeMs = 60_000 } = {}) {
  const out = [];
  for (const p of await tmPlans({ maxAgeMs })) {
    const id = String(p.plan_id ?? p.id ?? '');
    const cost = planCost(p);
    const name = stripEmoji(p.product_name ?? p.name ?? '');
    if (!id || !name || !(cost > 0)) continue;
    const d = parseDuration(p.duration);
    const stock = p.stock_available ?? p.stock ?? null;
    const pid = p.product_id ?? p.pid ?? '';
    out.push({
      id, type: name, groupKey: `${name.toLowerCase()}${pid !== '' ? `#${pid}` : ''}`,
      validity: d.hours, unit: 'hours', label: d.label, hours: d.hours,
      credit: cost, currency: 'USD', apiMode: '', needsAndroidId: false,
      stock: stock === null ? null : String(stock), inStock: stock === null ? true : Number(stock) > 0,
    });
  }
  return out;
}

export async function tmBalance() {
  const r = await call({ action: 'dashboard' });
  const d = r.data || {};
  const minor = num(d.wallet_balance_minor);
  const bal = Number.isFinite(minor) ? minor / 100 : num(d.wallet_balance);
  return { username: 'TMPanel', balance: bal, currency: 'USD' };
}

// Buy ONE key. `expectedCost` (USD) is only used to sanity-check the price the supplier reports back.
export async function tmGenerate({ productId, expectedCost = NaN }) {
  const r = await call({ action: 'generate_key', plan_id: Number(productId), quantity: 1 }, { method: 'POST', timeoutMs: 60_000 });
  const d = r.data || {};
  const first = Array.isArray(d.keys) ? d.keys[0] : null;
  const key = first && typeof first === 'object' ? (first.key ?? first.license ?? first.value) : first;
  if (!key) throw new LmError('Supplier did not return a key. Please contact support.', { code: 'NO_KEY', charged: 'maybe', detail: 'ok:true but no keys in answer' });
  // price actually charged: *_minor = cents, else amount_deducted (major units)
  const tot = num(d.total_price_minor); const ded = num(d.amount_deducted);
  let charged = Number.isFinite(tot) ? tot / 100 : ded;
  if (Number.isFinite(expectedCost) && Number.isFinite(charged) && (charged < expectedCost / 10 || charged > expectedCost * 10)) charged = NaN; // implausible -> ignore
  const nb = num(d.wallet_balance_minor); const nbMajor = Number.isFinite(nb) ? nb / 100 : num(d.new_balance);
  return { key: String(key).trim(), amountCharged: charged, currency: 'USD', newBalance: nbMajor };
}
