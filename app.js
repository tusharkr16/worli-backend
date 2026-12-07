import crypto from 'node:crypto';
import express from 'express';
import { setting, tx } from './db.js';
import { addDays, editableFrom, istDate, istHM, istMs, isLocked, lockMsFor } from './time.js';
import { introDiscount, MILESTONES, MISSED, NOT_DELIVERED_REASONS, SKIP_REASONS } from './rules.js';
import {
  activeOffers, applyRiderAction, balance, computeOrders, creditPayment, ensureDeliveries, introOfferFor, notify,
  post, rechargeQuote, sweepMissed, userStreak,
} from './service.js';

export const MOCK_OTP = '1234';
const PHONE = /^[6-9]\d{9}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const HM = /^([01]\d|2[0-3]):[0-5]\d$/;

class HttpError extends Error {
  constructor(status, message, extra) { super(message); this.status = status; this.extra = extra; }
}
const fail = (status, message, extra) => { throw new HttpError(status, message, extra); };
const rupees = (p) => `₹${(p / 100).toLocaleString('en-IN')}`;
const prettyDate = (d) => new Date(d + 'T00:00:00Z').toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });

export function createApp(db, { clock = () => Date.now(), razorpay = {} } = {}) {
  const app = express();
  const now = () => clock();
  const today = () => istDate(now());

  // Razorpay webhook needs the raw body for its signature, so it is mounted before express.json.
  app.post('/api/razorpay/webhook', express.raw({ type: '*/*' }), (req, res) => {
    const sig = req.get('x-razorpay-signature') || '';
    const expected = crypto.createHmac('sha256', razorpay.webhookSecret || '').update(req.body).digest('hex');
    if (!razorpay.webhookSecret || !safeEqual(sig, expected)) return res.status(400).json({ error: 'Bad signature' });
    const evt = JSON.parse(req.body.toString());
    const pay = evt.payload?.payment?.entity;
    if (['payment.captured', 'order.paid'].includes(evt.event) && pay?.order_id) creditPayment(db, pay.order_id, pay.id, now());
    res.json({ ok: true });
  });

  app.use(express.json({ limit: '2mb' }));
  const h = (fn) => (req, res, next) => { try { const r = fn(req, res); if (r !== undefined) res.json(r); } catch (e) { next(e); } };

  // ---------- Auth (mock OTP) ----------
  app.post('/api/auth/otp', h((req) => {
    if (!PHONE.test(req.body.phone || '')) fail(400, 'Enter a 10-digit mobile number');
    return { ok: true, hint: 'Demo build: the OTP is 1234' };
  }));
  app.post('/api/auth/verify', h((req) => {
    const { phone, otp } = req.body;
    if (!PHONE.test(phone || '')) fail(400, 'Enter a 10-digit mobile number');
    if (otp !== MOCK_OTP) fail(401, 'Wrong OTP');
    db.prepare('INSERT OR IGNORE INTO users (phone) VALUES (?)').run(phone);
    const user = db.prepare('SELECT id, role, name FROM users WHERE phone = ?').get(phone);
    const token = crypto.randomBytes(24).toString('hex');
    db.prepare('INSERT INTO sessions VALUES (?,?)').run(token, user.id);
    return { token, user };
  }));

  const auth = (...roles) => (req, res, next) => {
    const token = (req.get('authorization') || '').replace('Bearer ', '');
    const u = db.prepare('SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?').get(token);
    if (!u) return res.status(401).json({ error: 'Sign in again' });
    if (!roles.includes(u.role)) return res.status(403).json({ error: 'Not allowed' });
    req.user = u;
    next();
  };
  app.post('/api/auth/logout', auth('consumer', 'rider', 'admin'), h((req) => {
    db.prepare('DELETE FROM sessions WHERE token = ?').run((req.get('authorization') || '').replace('Bearer ', ''));
    return { ok: true };
  }));
  app.get('/api/time', (req, res) => res.json({ now: now() }));

  // ---------- Shared helpers ----------
  const products = () => db.prepare('SELECT * FROM products ORDER BY active DESC, category DESC, id').all();
  const cutoff = () => setting(db, 'cutoff');
  const lockout = () => setting(db, 'lockout');
  const product = (id) => db.prepare('SELECT * FROM products WHERE id = ? AND active = 1').get(id) || fail(400, 'Product not available');
  const subsOf = (userId) => db.prepare(`SELECT s.*, p.name, p.unit, p.price, p.image FROM subscriptions s JOIN products p ON p.id = s.product_id
    WHERE s.user_id = ? AND (s.end_date IS NULL OR s.end_date >= ?) ORDER BY s.id`).all(userId, today());
  const dailyCost = (userId) => {
    // average spend per calendar day over the next 14 days of the plan
    let sum = 0;
    const from = addDays(today(), 1);
    for (let i = 0; i < 14; i++) sum += computeOrders(db, addDays(from, i), userId).get(userId)?.amount || 0;
    return Math.round(sum / 14);
  };
  const orderFor = (userId, date) => {
    if (isLocked(date, cutoff(), now())) {
      ensureDeliveries(db, date, now());
      const d = db.prepare('SELECT * FROM deliveries WHERE user_id = ? AND date = ?').get(userId, date);
      return d ? { ...d, items: JSON.parse(d.items), locked: true } : { items: [], amount: 0, locked: true };
    }
    const o = computeOrders(db, date, userId).get(userId);
    return { items: o?.items || [], amount: o?.amount || 0, locked: false };
  };
  // Estimated offer saving for an order, so the customer sees the price they will actually pay.
  const withSaving = (userId, o, date) => {
    const offer = o.items.length ? introOfferFor(db, userId, date) : null;
    return { ...o, saving: offer ? Math.min(o.amount, introDiscount(offer, o.items)) : 0, offer: offer?.name || null };
  };
  const changeWindow = () => {
    const from = editableFrom(cutoff(), now());
    const tomorrow = addDays(today(), 1);
    const passed = from !== tomorrow;
    return {
      editableFrom: from, tomorrow, cutoff: cutoff(), cutoffPassed: passed, lockAt: lockMsFor(passed ? from : tomorrow, cutoff()),
      message: passed
        ? `It's past the ${cutoff()} cutoff, so tomorrow's order is already packed. Changes now apply from ${prettyDate(from)}.`
        : `Changes lock at ${cutoff()} tonight.`,
    };
  };
  const mustBeEditable = (date) => {
    const w = changeWindow();
    if (!DATE.test(date || '')) fail(400, 'Pick a date');
    if (date < w.editableFrom) fail(409, w.message, { editableFrom: w.editableFrom });
  };

  // ---------- Consumer ----------
  const C = auth('consumer');
  // Public: the home page shows the catalogue and live offers before anyone signs in.
  app.get('/api/products', h(() => products().filter((p) => p.active)));
  app.get('/api/offers', h(() => activeOffers(db).filter((o) => (!o.starts || o.starts <= today()) && (!o.ends || o.ends >= today()))
    .map(({ id, name, type, value, min_amount, description }) => ({ id, name, type, value, min_amount, description }))));

  app.get('/api/me', C, h((req) => {
    const u = req.user;
    const bal = balance(db, u.id);
    const perDay = dailyCost(u.id);
    const w = changeWindow();
    const s = userStreak(db, u.id);
    const won = new Set(db.prepare('SELECT milestone FROM rewards WHERE user_id = ?').all(u.id).map((r) => r.milestone));
    const bottles = db.prepare(`SELECT COALESCE(SUM(j.value ->> 'qty'),0) n FROM deliveries d, json_each(d.items) j
      WHERE d.user_id = ? AND d.status = 'delivered' AND (j.value ->> 'returnable') = 1`).get(u.id).n
      - db.prepare('SELECT COALESCE(SUM(bottles_collected),0) n FROM deliveries WHERE user_id = ?').get(u.id).n;
    const intro = introOfferFor(db, u.id, w.editableFrom);
    return {
      user: { id: u.id, phone: u.phone, name: u.name, address: u.address, area: u.area, instructions: u.instructions },
      balance: bal, dailyCost: perDay, daysLeft: perDay ? Math.floor(bal / perDay) : null,
      lowBalance: perDay > 0 && bal < perDay * 2,
      ...w,
      tomorrowOrder: withSaving(u.id, orderFor(u.id, w.tomorrow), w.tomorrow),
      nextEditableOrder: w.cutoffPassed ? orderFor(u.id, w.editableFrom) : null,
      subscriptions: subsOf(u.id),
      pauses: db.prepare('SELECT * FROM pauses WHERE user_id = ? AND to_date >= ? ORDER BY from_date').all(u.id, today()),
      skipReasons: SKIP_REASONS,
      streak: s,
      milestones: MILESTONES.map((m) => ({ days: m.days, label: m.label, won: won.has(m.days), reward: m.reward.type === 'credit' ? `${rupees(m.reward.amount)} credit` : 'Free mango smoothie' })),
      bottlesDue: Math.max(0, bottles),
      unread: db.prepare('SELECT COUNT(*) n FROM notifications WHERE user_id = ? AND read = 0').get(u.id).n,
      introOffer: intro && { name: intro.name, price: intro.value, description: intro.description },
      now: now(),
    };
  }));

  app.put('/api/me', C, h((req) => {
    const { name, address, area, instructions } = req.body;
    if (!name?.trim() || !address?.trim()) fail(400, 'Name and address are needed for delivery');
    db.prepare('UPDATE users SET name=?, address=?, area=?, instructions=? WHERE id=?')
      .run(name.trim().slice(0, 60), address.trim().slice(0, 200), (area || '').slice(0, 40), (instructions || '').slice(0, 200), req.user.id);
    return { ok: true, message: 'Saved' };
  }));

  app.post('/api/subscriptions', C, h((req) => {
    const { product_id, qty, frequency, weekdays, start_date } = req.body;
    product(product_id);
    if (!(Number.isInteger(qty) && qty >= 1 && qty <= 10)) fail(400, 'Quantity must be 1 to 10');
    if (!['daily', 'alternate', 'weekdays'].includes(frequency)) fail(400, 'Pick how often');
    if (frequency === 'weekdays' && !/^[0-6](,[0-6])*$/.test(weekdays || '')) fail(400, 'Pick at least one weekday');
    mustBeEditable(start_date);
    if (!req.user.address) fail(400, 'Add your delivery address first');
    db.prepare('INSERT INTO subscriptions (user_id, product_id, qty, frequency, weekdays, start_date, anchor_date) VALUES (?,?,?,?,?,?,?)')
      .run(req.user.id, product_id, qty, frequency, frequency === 'weekdays' ? weekdays : null, start_date, start_date);
    return { ok: true, message: `Starts ${prettyDate(start_date)}` };
  }));

  // Quantity change or stop: the current row ends the day before the change takes effect, a new row starts then.
  const ownSub = (req) => db.prepare('SELECT * FROM subscriptions WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id) || fail(404, 'Subscription not found');
  app.put('/api/subscriptions/:id', C, h((req) => {
    const s = ownSub(req);
    const { qty } = req.body;
    if (!(Number.isInteger(qty) && qty >= 1 && qty <= 10)) fail(400, 'Quantity must be 1 to 10');
    const w = changeWindow();
    tx(db, () => {
      if (s.start_date >= w.editableFrom) return db.prepare('UPDATE subscriptions SET qty = ? WHERE id = ?').run(qty, s.id);
      db.prepare('UPDATE subscriptions SET end_date = ? WHERE id = ?').run(addDays(w.editableFrom, -1), s.id);
      db.prepare('INSERT INTO subscriptions (user_id, product_id, qty, frequency, weekdays, start_date, end_date, anchor_date) VALUES (?,?,?,?,?,?,?,?)')
        .run(s.user_id, s.product_id, qty, s.frequency, s.weekdays, w.editableFrom, s.end_date, s.anchor_date || s.start_date);
    });
    return { ok: true, message: `New quantity from ${prettyDate(w.editableFrom)}${w.cutoffPassed ? ' (tomorrow is already locked)' : ''}` };
  }));
  app.delete('/api/subscriptions/:id', C, h((req) => {
    const s = ownSub(req);
    const w = changeWindow();
    if (s.start_date >= w.editableFrom) db.prepare('DELETE FROM subscriptions WHERE id = ?').run(s.id);
    else db.prepare('UPDATE subscriptions SET end_date = ? WHERE id = ?').run(addDays(w.editableFrom, -1), s.id);
    return { ok: true, message: `Stopped from ${prettyDate(w.editableFrom)}` };
  }));

  // Skip a day = a pause of one day. Vacation = a range.
  app.post('/api/pauses', C, h((req) => {
    const { from, to = from, reason } = req.body;
    mustBeEditable(from);
    if (!SKIP_REASONS.includes(reason)) fail(400, 'Pick a reason');
    if (!DATE.test(to) || to < from) fail(400, 'End date must be after start date');
    if (to > addDays(from, 90)) fail(400, 'Pauses can be up to 90 days');
    db.prepare('INSERT INTO pauses (user_id, from_date, to_date, reason) VALUES (?,?,?,?)').run(req.user.id, from, to, reason);
    return { ok: true, message: from === to ? `Skipped ${prettyDate(from)}` : `Paused ${prettyDate(from)} to ${prettyDate(to)}` };
  }));
  app.delete('/api/pauses/:id', C, h((req) => {
    const p = db.prepare('SELECT * FROM pauses WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id) || fail(404, 'Not found');
    const from = editableFrom(cutoff(), now());
    if (p.to_date < from) fail(409, 'This pause is already locked in');
    if (p.from_date >= from) db.prepare('DELETE FROM pauses WHERE id = ?').run(p.id);
    else db.prepare('UPDATE pauses SET to_date = ? WHERE id = ?').run(addDays(from, -1), p.id);
    return { ok: true, message: 'Deliveries resume as planned' };
  }));

  app.post('/api/addons', C, h((req) => {
    const { product_id, qty } = req.body;
    product(product_id);
    if (!(Number.isInteger(qty) && qty >= 1 && qty <= 10)) fail(400, 'Quantity must be 1 to 10');
    const w = changeWindow();
    if (db.prepare('SELECT 1 FROM pauses WHERE user_id = ? AND ? BETWEEN from_date AND to_date').get(req.user.id, w.editableFrom)) fail(409, `Deliveries are paused on ${prettyDate(w.editableFrom)}`);
    db.prepare('INSERT INTO addons (user_id, product_id, qty, date) VALUES (?,?,?,?)').run(req.user.id, product_id, qty, w.editableFrom);
    return { ok: true, message: w.cutoffPassed ? `Tomorrow is locked, so this comes on ${prettyDate(w.editableFrom)}` : `Added to tomorrow's delivery` };
  }));
  app.delete('/api/addons/:id', C, h((req) => {
    const a = db.prepare('SELECT * FROM addons WHERE id = ? AND user_id = ? AND free = 0').get(req.params.id, req.user.id) || fail(404, 'Not found');
    mustBeEditable(a.date);
    db.prepare('DELETE FROM addons WHERE id = ?').run(a.id);
    return { ok: true };
  }));

  app.get('/api/calendar', C, h((req) => {
    const month = /^\d{4}-\d{2}$/.test(req.query.month || '') ? req.query.month : today().slice(0, 7);
    const t = today();
    ensureDeliveries(db, t, now());
    sweepMissed(db, t, now());
    const rows = Object.fromEntries(db.prepare(`SELECT date, status, reason, amount FROM deliveries WHERE user_id = ? AND date LIKE ?`).all(req.user.id, month + '%').map((r) => [r.date, r]));
    const pauses = db.prepare('SELECT * FROM pauses WHERE user_id = ?').all(req.user.id);
    const days = [];
    for (let d = month + '-01'; d.startsWith(month); d = addDays(d, 1)) {
      const r = rows[d];
      let status = r?.status === 'payment_failed' ? 'not_delivered' : r?.status;
      const pause = pauses.find((p) => d >= p.from_date && d <= p.to_date);
      if (!status && pause) status = 'skipped';
      if (!status && d > t && computeOrders(db, d, req.user.id).has(req.user.id)) status = 'scheduled';
      if (status === 'pending') status = 'scheduled';
      days.push({ date: d, status: status || null, reason: r?.reason || (status === 'skipped' && pause?.reason) || null });
    }
    return { month, today: t, days };
  }));

  app.get('/api/wallet', C, h((req) => ({
    balance: balance(db, req.user.id),
    txns: db.prepare('SELECT id, amount, type, note, saving, reason, created_at FROM wallet_txns WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT 300').all(req.user.id),
    offers: activeOffers(db).filter((o) => !o.ends || o.ends >= today()).map(({ id, name, type, value, min_amount, description }) => ({ id, name, type, value, min_amount, description })),
    razorpayKey: razorpay.keyId || null,
  })));
  app.get('/api/wallet/quote', C, h((req) => {
    const amount = Math.round(Number(req.query.amount) * 100);
    const q = rechargeQuote(db, req.user.id, amount, today());
    return { amount, bonus: q.bonus, offer: q.offer && { id: q.offer.id, name: q.offer.name } };
  }));
  app.post('/api/wallet/order', C, async (req, res, next) => {
    try {
      const amount = Math.round(Number(req.body.amount) * 100);
      if (!(amount >= 100 * 100 && amount <= 50000 * 100)) fail(400, 'Recharge between ₹100 and ₹50,000');
      if (!razorpay.keyId || !razorpay.keySecret) fail(503, 'Payments are not configured on this server');
      const q = rechargeQuote(db, req.user.id, amount, today());
      const r = await fetch('https://api.razorpay.com/v1/orders', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Basic ' + Buffer.from(`${razorpay.keyId}:${razorpay.keySecret}`).toString('base64') },
        body: JSON.stringify({ amount, currency: 'INR', receipt: `w${req.user.id}-${now()}`, notes: { user_id: String(req.user.id) } }),
      });
      const order = await r.json();
      if (!r.ok) fail(502, order.error?.description || 'Could not start payment');
      db.prepare('INSERT INTO payments (order_id, user_id, amount, offer_id, bonus, created_at) VALUES (?,?,?,?,?,?)')
        .run(order.id, req.user.id, amount, q.offer?.id ?? null, q.bonus, now());
      res.json({ orderId: order.id, amount, bonus: q.bonus, offer: q.offer?.name || null, keyId: razorpay.keyId, phone: req.user.phone, name: req.user.name });
    } catch (e) { next(e); }
  });
  app.post('/api/wallet/verify', C, h((req) => {
    const { razorpay_order_id: o, razorpay_payment_id: p, razorpay_signature: sig } = req.body;
    const pay = db.prepare('SELECT * FROM payments WHERE order_id = ? AND user_id = ?').get(o, req.user.id) || fail(404, 'Unknown order');
    if (!verifyPaymentSignature(o, p, sig, razorpay.keySecret)) fail(400, 'Payment signature did not match');
    const r = creditPayment(db, pay.order_id, p, now());
    return { ...r, balance: balance(db, req.user.id) };
  }));

  app.get('/api/notifications', C, h((req) => {
    const list = db.prepare('SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT 50').all(req.user.id);
    db.prepare('UPDATE notifications SET read = 1 WHERE user_id = ?').run(req.user.id);
    return list;
  }));

  app.get('/api/complaints', C, h((req) => db.prepare('SELECT id, date, kind, note, status, refund, created_at FROM complaints WHERE user_id = ? ORDER BY id DESC').all(req.user.id)));
  app.post('/api/complaints', C, h((req) => {
    const { date, kind, note, photo } = req.body;
    if (!['spoilt', 'leaked', 'missed'].includes(kind)) fail(400, 'Pick what went wrong');
    if (!DATE.test(date || '') || date > today()) fail(400, 'Pick the delivery date');
    if (photo && (!/^data:image\/(jpeg|png|webp);base64,/.test(photo) || photo.length > 600000)) fail(400, 'Photo too large');
    db.prepare('INSERT INTO complaints (user_id, date, kind, note, photo, created_at) VALUES (?,?,?,?,?,?)').run(req.user.id, date, kind, (note || '').slice(0, 300), photo || null, now());
    return { ok: true, message: 'We will look into it today' };
  }));

  // ---------- Rider ----------
  const R = auth('rider');
  app.get('/api/rider/route', R, h((req) => {
    const t = today();
    const tomorrow = req.query.day === 'tomorrow';
    const date = tomorrow ? addDays(t, 1) : t;
    let stops;
    if (tomorrow && !isLocked(date, cutoff(), now())) {
      // Preview of tomorrow before cutoff: live from subscriptions, so a skip disappears immediately.
      const orders = computeOrders(db, date);
      stops = db.prepare(`SELECT id user_id, name, phone, address, area, lat, lng, instructions, stop_order FROM users WHERE rider_id = ? AND role = 'consumer' ORDER BY stop_order, id`).all(req.user.id)
        .filter((u) => orders.has(u.user_id)).map((u) => ({ ...u, id: null, status: 'planned', items: orders.get(u.user_id).items }));
    } else {
      ensureDeliveries(db, date, now());
      if (!tomorrow) {
        sweepMissed(db, date, now());
        db.prepare('INSERT OR IGNORE INTO route_fetches VALUES (?,?,?)').run(req.user.id, date, now());
      }
      stops = db.prepare(`SELECT d.id, d.user_id, d.status, d.reason, d.items, d.marked_at, d.bottles_collected, u.name, u.phone, u.address, u.area, u.lat, u.lng, u.instructions, u.stop_order
        FROM deliveries d JOIN users u ON u.id = d.user_id WHERE u.rider_id = ? AND d.date = ? AND d.status != 'payment_failed' ORDER BY u.stop_order, u.id`)
        .all(req.user.id, date).map((s) => ({ ...s, items: JSON.parse(s.items) }));
    }
    const load = {};
    for (const s of stops) for (const i of s.items) {
      const k = `${i.name} ${i.unit}`;
      load[k] = (load[k] || 0) + i.qty;
    }
    return { date, day: tomorrow ? 'tomorrow' : 'today', now: now(), lockoutAt: istMs(t, lockout()), lockout: lockout(), cutoff: cutoff(), stops, load, reasons: NOT_DELIVERED_REASONS, rider: { name: req.user.name } };
  }));
  // Online taps and offline replays both come through here, as a batch of client-id'd actions.
  app.post('/api/rider/sync', R, h((req) => {
    const actions = Array.isArray(req.body.actions) ? req.body.actions.slice(0, 200) : fail(400, 'No actions');
    return { results: actions.map((a) => ({ id: a.id, ...(a.id ? applyRiderAction(db, req.user.id, a, now()) : { ok: false, error: 'Missing id' }) })), now: now() };
  }));

  // ---------- Admin ----------
  const A = auth('admin');
  app.get('/api/admin/overview', A, h(() => {
    const t = today();
    ensureDeliveries(db, t, now());
    sweepMissed(db, t, now());
    const routes = db.prepare(`SELECT r.id, r.name, r.phone,
        SUM(d.status = 'delivered') delivered, SUM(d.status = 'pending') pending, SUM(d.status = 'not_delivered') not_delivered,
        MAX(CASE WHEN d.status != 'pending' THEN d.marked_at END) last_update
      FROM users r LEFT JOIN users c ON c.rider_id = r.id LEFT JOIN deliveries d ON d.user_id = c.id AND d.date = ? AND d.status != 'payment_failed'
      WHERE r.role = 'rider' GROUP BY r.id ORDER BY r.name`).all(t);
    const unassigned = db.prepare(`SELECT COUNT(*) n FROM deliveries d JOIN users c ON c.id = d.user_id WHERE d.date = ? AND c.rider_id IS NULL AND d.status != 'payment_failed'`).get(t).n;
    const week = db.prepare(`SELECT date, SUM(status='delivered') delivered, SUM(status='not_delivered') missed, SUM(status='payment_failed') failed, COUNT(*) total
      FROM deliveries WHERE date BETWEEN ? AND ? GROUP BY date ORDER BY date`).all(addDays(t, -6), t);
    const revenue = db.prepare(`SELECT COALESCE(-SUM(amount),0) r FROM wallet_txns WHERE type = 'delivery' AND created_at >= ?`).get(istMs(t, '00:00')).r;
    const low = db.prepare(`SELECT COUNT(*) n FROM users WHERE role = 'consumer' AND id IN (SELECT user_id FROM subscriptions WHERE end_date IS NULL OR end_date >= ?)`).get(t).n;
    return { today: t, now: now(), lockout: lockout(), cutoff: cutoff(), lockoutAt: istMs(t, lockout()), routes, unassigned, week, revenue, activeSubscribers: low };
  }));

  app.get('/api/admin/products', A, h(() => products()));
  const productBody = (b) => {
    if (!b.name?.trim() || !b.unit?.trim()) fail(400, 'Name and unit are required');
    const price = Math.round(Number(b.price) * 100);
    if (!(price > 0 && price < 1e7)) fail(400, 'Price must be above ₹0');
    return [b.name.trim(), b.unit.trim(), price, b.category === 'milk' ? 'milk' : 'dairy', b.image || null, b.returnable ? 1 : 0, b.active === false ? 0 : 1];
  };
  app.post('/api/admin/products', A, h((req) => {
    db.prepare('INSERT INTO products (name, unit, price, category, image, returnable, active) VALUES (?,?,?,?,?,?,?)').run(...productBody(req.body));
    return { ok: true, message: 'Product added' };
  }));
  app.put('/api/admin/products/:id', A, h((req) => {
    db.prepare('UPDATE products SET name=?, unit=?, price=?, category=?, image=?, returnable=?, active=? WHERE id=?').run(...productBody(req.body), req.params.id);
    return { ok: true, message: 'Product saved' };
  }));

  app.get('/api/admin/customers', A, h(() => {
    const t = today();
    const subs = db.prepare(`SELECT s.user_id, s.qty, s.frequency, s.weekdays, p.name, p.unit FROM subscriptions s JOIN products p ON p.id = s.product_id WHERE s.end_date IS NULL OR s.end_date >= ?`).all(t);
    return db.prepare(`SELECT u.id, u.name, u.phone, u.address, u.area, u.rider_id, u.stop_order, r.name rider_name,
        (SELECT COALESCE(SUM(amount),0) FROM wallet_txns w WHERE w.user_id = u.id) balance,
        (SELECT COALESCE(p.reason, 'no reason') FROM pauses p WHERE p.user_id = u.id AND ? BETWEEN p.from_date AND p.to_date) paused
      FROM users u LEFT JOIN users r ON r.id = u.rider_id WHERE u.role = 'consumer' ORDER BY u.name IS NULL, u.name`).all(addDays(t, 1))
      .map((c) => ({ ...c, subscriptions: subs.filter((s) => s.user_id === c.id) }));
  }));
  app.post('/api/admin/customers/:id/wallet', A, h((req) => {
    const amount = Math.round(Number(req.body.amount) * 100);
    const reason = (req.body.reason || '').trim();
    if (!amount || Math.abs(amount) > 1e7) fail(400, 'Enter an amount');
    if (reason.length < 3) fail(400, 'A reason is required');
    const c = db.prepare(`SELECT id FROM users WHERE id = ? AND role = 'consumer'`).get(req.params.id) || fail(404, 'Customer not found');
    post(db, { userId: c.id, amount, type: 'admin', note: amount > 0 ? 'Credit from Worli Dairy' : 'Adjustment by Worli Dairy', reason, ref: `admin:${crypto.randomUUID()}`, now: now() });
    notify(db, c.id, `${amount > 0 ? rupees(amount) + ' credited to' : rupees(-amount) + ' debited from'} your wallet: ${reason}`, now());
    return { ok: true, balance: balance(db, c.id), message: 'Wallet updated' };
  }));
  app.put('/api/admin/customers/:id/route', A, h((req) => {
    const riderId = req.body.rider_id ? Number(req.body.rider_id) : null;
    if (riderId && !db.prepare(`SELECT 1 FROM users WHERE id = ? AND role = 'rider'`).get(riderId)) fail(400, 'Unknown rider');
    const order = riderId ? (Number(req.body.stop_order) || (db.prepare('SELECT COALESCE(MAX(stop_order),0) + 1 n FROM users WHERE rider_id = ?').get(riderId).n)) : null;
    db.prepare(`UPDATE users SET rider_id = ?, stop_order = ? WHERE id = ? AND role = 'consumer'`).run(riderId, order, req.params.id);
    return { ok: true };
  }));

  app.get('/api/admin/riders', A, h(() => db.prepare(`SELECT r.id, r.name, r.phone, (SELECT COUNT(*) FROM users c WHERE c.rider_id = r.id) customers FROM users r WHERE r.role = 'rider' ORDER BY r.name`).all()));
  app.post('/api/admin/riders', A, h((req) => {
    const { name, phone } = req.body;
    if (!name?.trim() || !PHONE.test(phone || '')) fail(400, 'Name and a 10-digit phone are required');
    const existing = db.prepare('SELECT role FROM users WHERE phone = ?').get(phone);
    if (existing && existing.role !== 'rider') fail(409, 'That number belongs to a customer or admin');
    db.prepare(`INSERT INTO users (phone, role, name) VALUES (?, 'rider', ?) ON CONFLICT(phone) DO UPDATE SET name = excluded.name`).run(phone, name.trim());
    return { ok: true, message: `${name.trim()} can sign in with ${phone}` };
  }));

  app.get('/api/admin/demand', A, (req, res, next) => {
    try {
      const date = DATE.test(req.query.date || '') ? req.query.date : addDays(today(), 1);
      const locked = ensureDeliveries(db, date, now());
      const orders = locked
        ? db.prepare(`SELECT user_id, items FROM deliveries WHERE date = ? AND status != 'payment_failed'`).all(date).map((d) => ({ user_id: d.user_id, items: JSON.parse(d.items) }))
        : [...computeOrders(db, date).values()];
      const rows = {};
      for (const o of orders) for (const i of o.items) {
        const r = (rows[i.product_id] ||= { product_id: i.product_id, name: i.name, unit: i.unit, qty: 0, customers: new Set() });
        r.qty += i.qty;
        r.customers.add(o.user_id);
      }
      const list = Object.values(rows).map((r) => ({ ...r, customers: r.customers.size })).sort((a, b) => b.qty - a.qty);
      const failed = locked ? db.prepare(`SELECT COUNT(*) n FROM deliveries WHERE date = ? AND status = 'payment_failed'`).get(date).n : 0;
      if (req.query.format === 'csv') {
        res.type('text/csv').attachment(`demand-${date}.csv`);
        return res.send(['product,unit,quantity,customers', ...list.map((r) => `"${r.name}",${r.unit},${r.qty},${r.customers}`)].join('\n'));
      }
      res.json({ date, locked, lockAt: lockMsFor(date, cutoff()), cutoff: cutoff(), rows: list, orders: orders.length, failed });
    } catch (e) { next(e); }
  });

  app.get('/api/admin/settings', A, h(() => ({ cutoff: cutoff(), lockout: lockout(), now: now(), istTime: istHM(now()) })));
  app.put('/api/admin/settings', A, h((req) => {
    const { cutoff: c, lockout: l } = req.body;
    if (!HM.test(c || '') || !HM.test(l || '')) fail(400, 'Use 24-hour HH:MM');
    tx(db, () => {
      db.prepare(`UPDATE settings SET value = ? WHERE key = 'cutoff'`).run(c);
      db.prepare(`UPDATE settings SET value = ? WHERE key = 'lockout'`).run(l);
      // Moving the lockout later reopens today's stops that were auto-closed only because of the old lockout.
      if (now() < istMs(today(), l)) db.prepare(`UPDATE deliveries SET status = 'pending', reason = NULL, marked_at = NULL WHERE date = ? AND status = 'not_delivered' AND reason = ?`).run(today(), MISSED);
    });
    return { ok: true, message: `Cutoff ${c}, lockout ${l} (IST)` };
  }));

  const offerBody = (b) => {
    if (!b.name?.trim() || !['recharge_bonus', 'intro_price'].includes(b.type)) fail(400, 'Name and type are required');
    const value = Math.round(Number(b.value) * 100);
    if (!(value >= 0)) fail(400, 'Value is required');
    const limit = Number(b.usage_limit);
    if (!(Number.isInteger(limit) && limit >= 1)) fail(400, 'Usage limit must be at least 1');
    if (b.starts && b.ends && b.ends < b.starts) fail(400, 'End date is before start date');
    return [b.name.trim(), b.type, value, Math.round(Number(b.min_amount || 0) * 100), b.eligibility === 'new' ? 'new' : 'all', b.starts || null, b.ends || null, limit, b.active === false ? 0 : 1, (b.description || '').slice(0, 140)];
  };
  app.get('/api/admin/offers', A, h(() => db.prepare(`SELECT o.*, COUNT(DISTINCT r.user_id) customers, COUNT(r.id) uses, COALESCE(SUM(r.discount),0) discount
    FROM offers o LEFT JOIN redemptions r ON r.offer_id = o.id GROUP BY o.id ORDER BY o.active DESC, o.id DESC`).all()));
  app.post('/api/admin/offers', A, h((req) => {
    db.prepare('INSERT INTO offers (name, type, value, min_amount, eligibility, starts, ends, usage_limit, active, description) VALUES (?,?,?,?,?,?,?,?,?,?)').run(...offerBody(req.body));
    return { ok: true, message: 'Offer created' };
  }));
  app.put('/api/admin/offers/:id', A, h((req) => {
    db.prepare('UPDATE offers SET name=?, type=?, value=?, min_amount=?, eligibility=?, starts=?, ends=?, usage_limit=?, active=?, description=? WHERE id=?').run(...offerBody(req.body), req.params.id);
    return { ok: true, message: 'Offer saved' };
  }));

  app.get('/api/admin/complaints', A, h(() => db.prepare(`SELECT c.*, u.name, u.phone FROM complaints c JOIN users u ON u.id = c.user_id ORDER BY c.status = 'resolved', c.id DESC`).all()));
  app.post('/api/admin/complaints/:id/resolve', A, h((req) => {
    const c = db.prepare(`SELECT * FROM complaints WHERE id = ? AND status = 'open'`).get(req.params.id) || fail(404, 'Already resolved');
    const refund = Math.round(Number(req.body.refund || 0) * 100);
    if (refund < 0 || refund > 500000) fail(400, 'Refund must be between ₹0 and ₹5,000');
    tx(db, () => {
      db.prepare(`UPDATE complaints SET status = 'resolved', refund = ? WHERE id = ?`).run(refund, c.id);
      if (refund) post(db, { userId: c.user_id, amount: refund, type: 'refund', note: `Refund for ${c.kind} on ${c.date}`, ref: `complaint:${c.id}`, now: now() });
      notify(db, c.user_id, refund ? `Your complaint is resolved. ${rupees(refund)} refunded to your wallet.` : 'Your complaint is resolved.', now());
    });
    return { ok: true, message: 'Complaint resolved' };
  }));

  app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));
  app.use((err, req, res, next) => {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message, ...err.extra });
    console.error(err);
    res.status(500).json({ error: 'Something went wrong' });
  });
  return app;
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

export function verifyPaymentSignature(orderId, paymentId, signature, secret) {
  if (!secret || !orderId || !paymentId || !signature) return false;
  return safeEqual(signature, crypto.createHmac('sha256', secret).update(`${orderId}|${paymentId}`).digest('hex'));
}
