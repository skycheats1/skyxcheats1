// src by SKY CHEATS. Copy right SKY CHEATS
// Smart-price purchase of a LicenseManager key.
//
//   1. read the supplier's CURRENT credit cost, work out the price for this buyer's role:  credit x rate x (1 + profit%)
//   2. hold that amount from the buyer (one atomic transaction, balance never negative, adminLog entry)
//   3. buy the key from LicenseManager (NO external call inside a Firestore transaction)
//   4. true-up with what the supplier REALLY charged (amount_charged):
//        cheaper  -> refund the difference   (listed 200, real 100  -> 100 back)
//        dearer   -> take the difference too (only if allowSurcharge, and never below 0 balance)
//   5. update the store's price list to the new price, and record credit usage
//
// If the supplier times out / answers garbage AFTER the buy was sent we cannot know if a key was made, so the
// user's money stays held, the order goes to lmPending and the owner gets a Telegram alert. We never sell twice.
import admin from 'firebase-admin';
import { db } from './firebase.js';
import { LmError } from './lmClient.js';
import { loadSettings, tierPrices, roleOf, rateFor } from './lmPricing.js';
import { recordSale, addPending } from './lmCatalog.js';
import { providerOf } from './providers.js';
import { invalidateCustomProductCache } from './sky_storage_product.js';
import { telegramNotify, telegramFormat } from './telegram.js';

export class LmSaleError extends Error {
  constructor(message, { held = false } = {}) { super(message); this.name = 'LmSaleError'; this.held = held; }
}
const nowIso = () => new Date().toISOString();

// Atomic balance change with an adminLog entry (RULES.md #1). mode 'exact' fails if balance is too low,
// mode 'clamp' takes what is there (never negative) and returns how much it really took.
async function adjust(userRef, delta, note, mode = 'exact') {
  return db().runTransaction(async (tx) => {
    const snap = await tx.get(userRef);
    const cur = snap.exists ? Number(snap.data().balance || 0) : 0;
    let d = delta;
    if (cur + d < 0) {
      if (mode === 'clamp') d = -cur;
      else throw new LmSaleError('Please top up first then trying 🙏');
    }
    if (d === 0) return { before: cur, after: cur, applied: 0 };
    const log = snap.exists ? (snap.data().adminLog || []) : [];
    log.push({ delta: d, note, resultingBalance: cur + d, at: nowIso() });
    tx.set(userRef, { balance: cur + d, adminLog: log }, { merge: true });
    return { before: cur, after: cur + d, applied: d };
  });
}

const ownerAlert = (title, fields) => telegramNotify(telegramFormat(title, fields), 'purchase').catch(() => {});

/**
 * Sell one key of an imported LicenseManager product.
 *   product  customProducts doc (already role-priced: product.price = listed price for this role)
 * Returns { key, finalPrice, listedPrice, currentBalance, newBalance }
 */
export async function sellLmKey({ userRef, uid, sku, product, role, androidId, requestId, onStep = () => {} }) {
  const lmId = String(product?.lm?.productId || '');
  const P = providerOf(product?.source);
  if (!P || !lmId) throw new LmSaleError('Unknown product');
  if (product?.lm?.missing) throw new LmSaleError('This product is temporarily unavailable. Please try again later.');
  if (product.requiresAndroidId && !androidId) throw new LmSaleError('Android ID is required for this product');

  const settings = await loadSettings();
  const rate = rateFor(settings, P.id);
  const listedPrice = Number(product.price); // already for this role
  const field = roleOf(role);

  onStep(30, 'Checking live price...');
  let live;
  try {
    const list = await P.items({ maxAgeMs: 15_000 });
    live = list.find((p) => String(p.id) === lmId) || null;
  } catch (e) {
    if (e instanceof LmError) throw new LmSaleError(e.message);
    throw e;
  }
  if (!live || !live.inStock) throw new LmSaleError('This product is out of stock or under maintenance. Please try again later.');

  const pcts = product.pricing || settings.defaults;
  // AUTO PRICE OFF (global or this product): the customer pays exactly the listed price, nothing is refunded / surcharged / re-priced.
  const auto = settings.autoPrice !== false && product.autoPrice !== false;
  const quote = (credit) => {
    if (!auto) return listedPrice;
    const t = tierPrices(credit, rate, pcts)[field];
    return settings.allowSurcharge ? t : Math.min(t, listedPrice);
  };
  const holdPrice = quote(live.credit);

  // STEP 1 - hold the money.
  onStep(45, 'Reserving your balance...');
  const held = await adjust(userRef, -holdPrice, `Key purchase hold: ${product.name} (${requestId})`);

  // STEP 2 - buy from the supplier (outside any transaction).
  onStep(65, 'Generating your key...');
  let got;
  try {
    got = await P.generate({ productId: lmId, androidId: product.requiresAndroidId ? androidId : null, expectedCost: live.credit });
  } catch (e) {
    if (e instanceof LmError && e.charged === 'no') {
      await adjust(userRef, holdPrice, `Key purchase refund (supplier refused): ${product.name} (${requestId})`, 'clamp');
      ownerAlert(`${P.label} refused order (user refunded)`, { product: product.name, price: holdPrice, uid, status: 'failed', others: `${e.code} ${e.detail || ''} request_id ${requestId}` });
      throw new LmSaleError(e.message);
    }
    // charged: 'maybe' -> keep the hold, hand it to a human.
    await addPending(requestId, { provider: P.id, uid, sku, product: product.name, held: holdPrice, lmProductId: lmId, reason: `${e?.code || 'ERROR'} ${e?.detail || e?.message || ''}`.slice(0, 300) })
      .catch((er) => console.error('[lm] pending write failed:', er?.message));
    ownerAlert(`${P.label.toUpperCase()} ORDER NEEDS CHECK (money held)`, { product: product.name, price: holdPrice, uid, status: 'failed', others: `${e?.code} ${e?.detail || ''} request_id ${requestId} - check the order history on the supplier site, then refund or deliver from the admin panel` });
    throw new LmSaleError('Your order is being verified. Your balance is held and support will deliver the key or refund you shortly.', { held: true });
  }

  // STEP 3 - true-up with the real supplier charge.
  onStep(85, 'Finalizing price...');
  // use what the supplier REALLY charged, but ignore a missing / absurd number (10x off the quote) and fall back to the quote
  const okCharged = Number.isFinite(got.amountCharged) && got.amountCharged > 0 && got.amountCharged >= live.credit / 10 && got.amountCharged <= live.credit * 10;
  const realCredit = okCharged ? got.amountCharged : live.credit;
  const finalPrice = quote(realCredit);
  const diff = holdPrice - finalPrice; // >0 refund, <0 extra
  let current = held.after; let refund = 0; let extra = 0;
  try {
    if (diff > 0) { const r = await adjust(userRef, diff, `Price drop refund: ${product.name} (${requestId})`, 'clamp'); current = r.after; refund = diff; }
    else if (diff < 0) { const r = await adjust(userRef, diff, `Price rise surcharge: ${product.name} (${requestId})`, 'clamp'); current = r.after; extra = -r.applied; }
  } catch (e) { console.error('[lm] true-up failed:', e?.message || e); }
  const paid = holdPrice - refund + extra;

  // STEP 4 - keep the store price list in step with the supplier (best effort, only when auto price is ON).
  if (auto) try {
    const t = tierPrices(realCredit, rate, pcts);
    const cur = Number(product.lm?.costCredit);
    if (cur !== realCredit || t.price !== product.price || t.priceReseller !== product.priceReseller || t.priceProReseller !== product.priceProReseller) {
      await db().collection('customProducts').doc(sku).update({
        price: t.price, priceReseller: t.priceReseller, priceProReseller: t.priceProReseller,
        'lm.costCredit': realCredit, 'lm.syncedAt': Date.now(),
      });
      invalidateCustomProductCache();
    }
  } catch (e) { console.error('[lm] price list update failed:', e?.message || e); }

  recordSale({ provider: P.id, credits: realCredit, revenueNrp: paid, rate, refundNrp: refund, surchargeNrp: extra });
  if (refund || extra) ownerAlert(refund ? 'Smart price: refunded difference' : 'Smart price: charged extra', {
    product: product.name, price: paid, uid, status: 'success', others: `listed ${listedPrice}, held ${holdPrice}, real ${paid}, supplier cost ${realCredit} ${P.unit} @ ${rate} NRP/${P.unit}` });

  return { key: got.key, finalPrice: paid, listedPrice, currentBalance: held.before, newBalance: current, refund, extra };
}

// Owner action for lmPending orders: give the money back (or mark delivered by hand).
export async function resolvePending(id, action) {
  const ref = db().collection('lmPending').doc(String(id));
  const snap = await ref.get();
  if (!snap.exists || snap.data().status !== 'open') return { error: 'Order not found or already resolved' };
  const p = snap.data();
  if (action === 'refund') {
    await adjust(db().collection('users').doc(p.uid), Number(p.held), `Refund of held order ${id}`, 'clamp');
  }
  await ref.set({ status: action === 'refund' ? 'refunded' : 'delivered', resolvedAt: Date.now() }, { merge: true });
  return { ok: true, uid: p.uid, refunded: action === 'refund' ? Number(p.held) : 0 };
}
