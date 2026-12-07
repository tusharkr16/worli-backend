// Business operations that touch the database. Every function takes `now` so tests can move the clock.
import { setting, tx } from './db.js';
import { addDays, istDate, istMs, isLocked } from './time.js';
import {
  bestRechargeBonus, introDiscount, isScheduled, judgeDelivered, MILESTONES, MISSED,
  NOT_DELIVERED_REASONS, pickIntroOffer, streak,
} from './rules.js';

export const balance = (db, userId) =>
  db.prepare('SELECT COALESCE(SUM(amount),0) b FROM wallet_txns WHERE user_id = ?').get(userId).b;

export const notify = (db, userId, text, now = Date.now()) =>
  db.prepare('INSERT INTO notifications (user_id, text, created_at) VALUES (?,?,?)').run(userId, text, now);

// Post a wallet line once. Returns false if this ref was already posted.
export function post(db, { userId, amount, type, note, saving = 0, ref, reason = null, now = Date.now() }) {
  const r = db.prepare('INSERT OR IGNORE INTO wallet_txns (user_id, amount, type, note, saving, ref, reason, created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(userId, amount, type, note, saving, ref, reason, now);
  return r.changes === 1;
}

// What each customer should get on `date`, computed live from subscriptions, pauses and add-ons.
export function computeOrders(db, date, onlyUserId = null) {
  const paused = new Set(db.prepare('SELECT user_id FROM pauses WHERE ? BETWEEN from_date AND to_date').all(date).map((r) => r.user_id));
  const subs = db.prepare(`SELECT s.*, p.name, p.unit, p.price, p.category, p.returnable, p.image FROM subscriptions s
    JOIN products p ON p.id = s.product_id JOIN users u ON u.id = s.user_id
    WHERE p.active = 1 AND u.role = 'consumer' AND s.start_date <= ? AND (s.end_date IS NULL OR s.end_date >= ?) ${onlyUserId ? 'AND s.user_id = ' + Number(onlyUserId) : ''}`).all(date, date);
  const addons = db.prepare(`SELECT a.*, p.name, p.unit, p.price, p.category, p.returnable, p.image FROM addons a
    JOIN products p ON p.id = a.product_id WHERE a.date = ? AND p.active = 1 ${onlyUserId ? 'AND a.user_id = ' + Number(onlyUserId) : ''}`).all(date);
  const orders = new Map();
  const add = (userId, row, qty, price, extra) => {
    if (paused.has(userId)) return;
    const o = orders.get(userId) || { user_id: userId, items: [], amount: 0 };
    o.items.push({ product_id: row.product_id, name: row.name, unit: row.unit, qty, price, category: row.category, returnable: row.returnable, image: row.image, ...extra });
    o.amount += price * qty;
    orders.set(userId, o);
  };
  for (const s of subs) if (isScheduled(s, date)) add(s.user_id, s, s.qty, s.price, { sub_id: s.id });
  for (const a of addons) add(a.user_id, a, a.qty, a.free ? 0 : a.price, { addon: true, free: !!a.free });
  return orders;
}

// Freeze `date`'s orders into deliveries once its cutoff has passed. Safe to call any number of times.
export function ensureDeliveries(db, date, now = Date.now()) {
  if (!isLocked(date, setting(db, 'cutoff'), now)) return false;
  if (db.prepare('SELECT 1 FROM locked_dates WHERE date = ?').get(date)) return true;
  tx(db, () => {
    if (db.prepare('INSERT OR IGNORE INTO locked_dates VALUES (?,?)').run(date, now).changes === 0) return;
    const ins = db.prepare('INSERT OR IGNORE INTO deliveries (user_id, date, items, amount, status, reason) VALUES (?,?,?,?,?,?)');
    for (const o of computeOrders(db, date).values()) {
      // Prepaid: an order the wallet cannot cover is not packed. This is the "failed payment" that breaks a streak.
      const short = balance(db, o.user_id) < o.amount;
      ins.run(o.user_id, date, JSON.stringify(o.items), o.amount, short ? 'payment_failed' : 'pending', short ? 'low wallet balance' : null);
      if (short) notify(db, o.user_id, `Not enough wallet balance for ${date}. Recharge to restart deliveries.`, now);
    }
  });
  return true;
}

// After lockout every open stop becomes Not delivered. Nobody is charged for these.
export function sweepMissed(db, date, now = Date.now()) {
  if (now < istMs(date, setting(db, 'lockout'))) return 0;
  const open = db.prepare(`SELECT id, user_id FROM deliveries WHERE date = ? AND status = 'pending'`).all(date);
  if (!open.length) return 0;
  tx(db, () => {
    const upd = db.prepare(`UPDATE deliveries SET status = 'not_delivered', reason = ?, marked_at = ? WHERE id = ? AND status = 'pending'`);
    for (const d of open) {
      upd.run(MISSED, now, d.id);
      notify(db, d.user_id, `We missed your delivery window on ${date}. You were not charged.`, now);
    }
  });
  return open.length;
}

export function deliveryRows(db, userId) {
  return db.prepare('SELECT date, status FROM deliveries WHERE user_id = ? ORDER BY date DESC').all(userId);
}

export const userStreak = (db, userId) => streak(deliveryRows(db, userId));

const offerUse = (db, userId) => Object.fromEntries(
  db.prepare('SELECT offer_id, COUNT(*) n FROM redemptions WHERE user_id = ? GROUP BY offer_id').all(userId).map((r) => [r.offer_id, r.n]));

// "New" = has never paid full price for a delivery.
export const isNewCustomer = (db, userId) =>
  !db.prepare(`SELECT 1 FROM wallet_txns WHERE user_id = ? AND type = 'delivery' AND saving = 0 LIMIT 1`).get(userId);

export const activeOffers = (db) => db.prepare('SELECT * FROM offers WHERE active = 1').all();

export function introOfferFor(db, userId, date) {
  return pickIntroOffer(activeOffers(db), offerUse(db, userId), date, isNewCustomer(db, userId));
}

export function rechargeQuote(db, userId, amount, date) {
  return bestRechargeBonus(activeOffers(db), amount, offerUse(db, userId), date, isNewCustomer(db, userId));
}

// Charge a delivered order. The wallet ref makes a second call a no-op.
function charge(db, d, now) {
  const items = JSON.parse(d.items);
  const offer = introOfferFor(db, d.user_id, d.date);
  const saving = offer ? Math.min(d.amount, introDiscount(offer, items)) : 0;
  const ref = `delivery:${d.id}`;
  const note = `${items.map((i) => `${i.qty} × ${i.name}`).join(', ')}` + (saving ? ` · ${offer.name}` : '');
  if (!post(db, { userId: d.user_id, amount: -(d.amount - saving), type: 'delivery', note, saving, ref, now })) return;
  if (saving) db.prepare('INSERT OR IGNORE INTO redemptions (offer_id, user_id, ref, discount, created_at) VALUES (?,?,?,?,?)').run(offer.id, d.user_id, ref, saving, now);
  grantMilestones(db, d.user_id, now);
}

export function grantMilestones(db, userId, now = Date.now()) {
  const s = userStreak(db, userId);
  for (const m of MILESTONES) {
    if (s < m.days) continue;
    // PRIMARY KEY (user_id, milestone): the same reward can never be granted twice, even after a broken streak.
    if (db.prepare('INSERT OR IGNORE INTO rewards VALUES (?,?,?)').run(userId, m.days, now).changes === 0) continue;
    if (m.reward.type === 'credit') {
      post(db, { userId, amount: m.reward.amount, type: 'reward', note: `${m.days}-day streak reward`, ref: `reward:${userId}:${m.days}`, now });
    } else {
      const p = db.prepare('SELECT id, name FROM products WHERE slug = ?').get(m.reward.productSlug);
      const date = addDays(istDate(now), isLocked(addDays(istDate(now), 1), setting(db, 'cutoff'), now) ? 2 : 1);
      if (p) db.prepare('INSERT INTO addons (user_id, product_id, qty, date, free) VALUES (?,?,1,?,1)').run(userId, p.id, date);
    }
    notify(db, userId, `${m.days}-day streak. ${m.reward.type === 'credit' ? `₹${m.reward.amount / 100} added to your wallet` : 'A free smoothie comes with your next delivery'}.`, now);
  }
}

/**
 * Apply one rider action. Used by both the online path and the offline sync path; the action id
 * (generated on the phone) is stored, so replaying the same action returns the first result.
 */
export function applyRiderAction(db, riderId, a, now = Date.now()) {
  const seen = db.prepare('SELECT result FROM rider_actions WHERE id = ?').get(String(a.id));
  if (seen) return { ...JSON.parse(seen.result), duplicate: true };
  const result = tx(db, () => {
    const r = markDelivery(db, riderId, a, now);
    db.prepare('INSERT INTO rider_actions VALUES (?,?,?,?)').run(String(a.id), riderId, JSON.stringify(r), now);
    return r;
  });
  return result;
}

function markDelivery(db, riderId, a, now) {
  const d = db.prepare(`SELECT d.*, u.rider_id, u.name FROM deliveries d JOIN users u ON u.id = d.user_id WHERE d.id = ?`).get(a.delivery_id);
  if (!d || d.rider_id !== riderId) return { ok: false, error: 'Stop not on your route' };
  const lockoutMs = istMs(d.date, setting(db, 'lockout'));
  const bottles = Math.max(0, Math.min(20, Number(a.bottles) || 0));

  if (a.status === 'delivered') {
    if (d.status === 'delivered') return { ok: true, status: 'delivered' };
    if (d.status === 'payment_failed') return { ok: false, error: 'Order was not packed (wallet)' };
    const fetched = db.prepare('SELECT at FROM route_fetches WHERE rider_id = ? AND date = ?').get(riderId, d.date);
    const v = judgeDelivered({ claimedAt: Number(a.at), fetchedAt: fetched?.at, receivedAt: now, lockoutMs });
    if (!v.ok) {
      sweepMissed(db, d.date, now);
      return { ok: false, error: v.error, status: db.prepare('SELECT status FROM deliveries WHERE id = ?').get(d.id).status };
    }
    db.prepare(`UPDATE deliveries SET status='delivered', reason=NULL, photo=?, lat=?, lng=?, marked_at=?, late_sync=?, bottles_collected=? WHERE id=?`)
      .run(a.photo || null, a.lat ?? null, a.lng ?? null, v.at, v.late ? 1 : 0, bottles, d.id);
    charge(db, { ...d, status: 'delivered' }, now);
    const t = new Date(v.at + 330 * 60000).toISOString().slice(11, 16);
    notify(db, d.user_id, `Delivered at ${t}. ${JSON.parse(d.items).map((i) => `${i.qty} × ${i.name}`).join(', ')}.`, now);
    return { ok: true, status: 'delivered', late: !!v.late };
  }

  if (a.status === 'not_delivered') {
    if (!NOT_DELIVERED_REASONS.includes(a.reason)) return { ok: false, error: 'Pick a reason' };
    if (d.status === 'delivered') return { ok: false, error: 'Already delivered and charged', status: 'delivered' };
    if (d.status !== 'pending') return { ok: true, status: d.status };
    db.prepare(`UPDATE deliveries SET status='not_delivered', reason=?, lat=?, lng=?, marked_at=?, bottles_collected=? WHERE id=?`)
      .run(a.reason, a.lat ?? null, a.lng ?? null, now, bottles, d.id);
    notify(db, d.user_id, `We couldn't deliver today (${a.reason}). You were not charged.`, now);
    return { ok: true, status: 'not_delivered' };
  }
  return { ok: false, error: 'Unknown action' };
}

// Credit a Razorpay payment exactly once, whichever of verify-callback or webhook arrives first.
export function creditPayment(db, orderId, paymentId, now = Date.now()) {
  return tx(db, () => {
    const p = db.prepare('SELECT * FROM payments WHERE order_id = ?').get(orderId);
    if (!p) return { ok: false, error: 'Unknown order' };
    const upd = db.prepare(`UPDATE payments SET status='paid', payment_id=? WHERE order_id=? AND status='created'`).run(paymentId, orderId);
    if (upd.changes === 0) return { ok: true, already: true };
    post(db, { userId: p.user_id, amount: p.amount, type: 'recharge', note: 'Wallet recharge · Razorpay', ref: `rzp:${orderId}`, now });
    if (p.offer_id) {
      // Re-check the usage limit at credit time: two open orders must not both get a once-only bonus.
      const o = db.prepare('SELECT * FROM offers WHERE id = ?').get(p.offer_id);
      const used = db.prepare('SELECT COUNT(*) n FROM redemptions WHERE offer_id = ? AND user_id = ?').get(p.offer_id, p.user_id).n;
      if (o && used < o.usage_limit) {
        db.prepare('INSERT INTO redemptions (offer_id, user_id, ref, discount, created_at) VALUES (?,?,?,?,?)').run(o.id, p.user_id, `rzp:${orderId}`, p.bonus, now);
        post(db, { userId: p.user_id, amount: p.bonus, type: 'offer', note: o.name, saving: p.bonus, ref: `bonus:${orderId}`, now });
      }
    }
    notify(db, p.user_id, `₹${p.amount / 100} added to your wallet${p.offer_id ? ' with offer bonus' : ''}.`, now);
    return { ok: true };
  });
}
