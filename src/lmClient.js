// src by SKY CHEATS. Copy right SKY CHEATS
// LicenseManager reseller API client (https://licensemanager.shop/api/v1).
//
// SECURITY: the token lives ONLY in the backend environment (Render):
//     LM_API_TOKEN   64-char reseller token          (REQUIRED)
//     LM_BASE_URL    optional, default https://licensemanager.shop/api/v1
//     LM_RATE_PER_MIN optional, default 24  (LicenseManager allows 30/min + 1000/day per token)
// It is never sent to the browser, never logged, and is redacted from error text.
//
// Money safety: generate_key has no idempotency id, so it is NEVER retried blindly.
//   - HTTP 429 (rate limited) is the only automatic retry: the request was not processed.
//   - A timeout / network error / 5xx on generate_key is reported as charged:'maybe' so the caller can hold the
//     user's money and ask a human, instead of selling a second key or refunding a key that was really made.

const DEFAULT_BASE = 'https://licensemanager.shop/api/v1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clean = (v, n = 160) => String(v ?? '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);

export class LmError extends Error {
  // charged: 'no' = LicenseManager guarantees nothing was sold, 'maybe' = unknown (needs a human / key_history check)
  constructor(message, { status = 0, code = 'LM_ERROR', charged = 'no', detail = '' } = {}) {
    super(message);
    this.name = 'LmError';
    this.status = status;
    this.code = code;
    this.charged = charged;
    this.detail = detail; // raw supplier text for logs / admin only - never shown to users
  }
}

export const lmConfigured = () => !!process.env.LM_API_TOKEN;

// ---- our own throttle so we never trip the 30/min token limit (sliding window, in this process) ----
const stamps = [];
const perMin = () => Math.max(1, Math.min(30, Number(process.env.LM_RATE_PER_MIN) || 24));
export const lmRateInfo = () => {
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

const USER_MSG = {
  401: 'Supplier connection error. Please try again later.',
  402: 'This product is temporarily unavailable. Please try again later.',
  403: 'Supplier connection error. Please try again later.',
  404: 'This product is temporarily unavailable. Please try again later.',
  409: 'This product is out of stock or under maintenance. Please try again later.',
  423: 'This product is temporarily unavailable. Please try again later.',
  429: 'Supplier is busy (too many requests). Please try again in a minute.',
};

async function call(endpoint, params = {}, { method = 'GET', timeoutMs = 30_000, retried = false } = {}) {
  const token = process.env.LM_API_TOKEN;
  if (!token) throw new LmError('Supplier is not configured.', { code: 'NOT_CONFIGURED', charged: 'no', detail: 'LM_API_TOKEN missing' });
  const base = (process.env.LM_BASE_URL || DEFAULT_BASE).replace(/\/+$/, '');
  let target = `${base}/${endpoint}`;
  const headers = { 'X-API-Token': token, Accept: 'application/json', 'User-Agent': 'SkyBackend/1.0' };
  let body;
  const form = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') form.append(k, String(v));
  if (method === 'GET') { const qs = form.toString(); if (qs) target += `?${qs}`; }
  else { body = form.toString(); headers['Content-Type'] = 'application/x-www-form-urlencoded'; }

  await throttle();
  let res;
  try {
    res = await fetch(target, { method, headers, body, signal: AbortSignal.timeout(timeoutMs), redirect: 'follow' });
  } catch (e) {
    const timedOut = e?.name === 'TimeoutError' || e?.name === 'AbortError';
    throw new LmError(timedOut ? 'Supplier is slow to answer. Please try again.' : 'Could not reach the supplier. Please try again.',
      { code: timedOut ? 'TIMEOUT' : 'NETWORK', charged: method === 'POST' ? 'maybe' : 'no', detail: e?.message || String(e) });
  }
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch (_) { /* not JSON */ }
  const status = res.status;
  const upMsg = clean(data?.error || data?.message || (/^\s*</.test(text) ? '' : text));

  if (status === 429 && !retried) {
    const wait = Math.min(30, Math.max(1, parseInt(res.headers.get('retry-after') || '20', 10) || 20));
    console.error(`[LM] 429 on ${endpoint}, waiting ${wait}s then retrying once`);
    await sleep(wait * 1000);
    return call(endpoint, params, { method, timeoutMs, retried: true });
  }
  if (!res.ok || !data || data.success === false) {
    if (status >= 500 || (!data && res.ok)) {
      throw new LmError('Supplier server is temporarily unavailable. Please try again later.',
        { status, code: `HTTP_${status || 'BAD'}`, charged: method === 'POST' ? 'maybe' : 'no', detail: upMsg });
    }
    const low = upMsg.toLowerCase();
    const code = status === 401 ? 'AUTH' : status === 403 ? (low.includes('ip') ? 'IP_BLOCKED' : 'FORBIDDEN')
      : status === 423 ? 'KEY_CAP' : status === 429 ? 'RATE_LIMIT' : /balance|insufficient|credit/.test(low) ? 'INSUFFICIENT_BALANCE'
      : /stock/.test(low) ? 'OUT_OF_STOCK' : 'REJECTED';
    throw new LmError(USER_MSG[status] || (code === 'INSUFFICIENT_BALANCE' ? USER_MSG[402] : 'The supplier refused this request.'),
      { status, code, charged: 'no', detail: upMsg });
  }
  return data;
}

// ---- products are cached so a busy store never burns the 30/min limit ----
let prodCache = { at: 0, data: null };
export async function lmProducts({ maxAgeMs = 60_000 } = {}) {
  if (prodCache.data && Date.now() - prodCache.at < maxAgeMs) return prodCache.data;
  try {
    const r = await call('products.php');
    const list = Array.isArray(r.products) ? r.products : [];
    prodCache = { at: Date.now(), data: list };
    return list;
  } catch (e) {
    if (prodCache.data) { console.error('[LM] products refresh failed, serving stale copy:', e.code); return prodCache.data; }
    throw e;
  }
}
export const lmProductsCachedAt = () => prodCache.at;

export const lmBalance = () => call('balance.php');
export const lmKeyHistory = (limit = 20) => call('key_history.php', { limit: Math.max(1, Math.min(100, Number(limit) || 20)) });

let resetCache = { at: 0, data: null };
export async function lmResetApis() {
  if (resetCache.data && Date.now() - resetCache.at < 5 * 60_000) return resetCache.data;
  const r = await call('reset_apis.php');
  const list = Array.isArray(r.reset_apis) ? r.reset_apis : [];
  resetCache = { at: Date.now(), data: list };
  return list;
}

// Buy ONE key (quantity is fixed to 1 for the store). Never auto-retried except on HTTP 429.
export async function lmGenerate({ productId, androidId = null, apiVersion = null }) {
  const r = await call('generate_key.php', {
    product_id: productId, quantity: 1,
    ...(androidId ? { android_id: androidId } : {}),
    ...(apiVersion ? { api_version: apiVersion } : {}),
  }, { method: 'POST', timeoutMs: 60_000 });
  const first = Array.isArray(r.keys) ? r.keys[0] : null;
  const key = first && typeof first === 'object' ? (first.key ?? first.license ?? first.value) : first;
  if (!key) {
    throw new LmError('Supplier did not return a key. Please contact support.', { code: 'NO_KEY', charged: 'maybe', detail: clean(JSON.stringify(r).replace(/"key"\s*:\s*"[^"]*"/g, '"key":"***"'), 200) });
  }
  return { key: String(key).trim(), amountCharged: Number(r.amount_charged), currency: r.currency || 'credit', newBalance: Number(r.new_balance) };
}

// Reset a key / HWID. `extra` is passed through (e.g. password for BRMOD) - only simple string fields.
export async function lmResetKey({ apiId, key, extra = {} }) {
  const safe = {};
  for (const [k, v] of Object.entries(extra)) if (/^[a-z_]{1,30}$/.test(k) && typeof v === 'string' && v.length <= 200) safe[k] = v;
  const r = await call('reset_key.php', { api_id: apiId, key, ...safe }, { method: 'GET' });
  return { resetsUsed: r.resets_used ?? null, message: clean(r.message || '', 120) };
}

export const _clean = clean;
