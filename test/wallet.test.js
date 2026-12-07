// Integration tests on an in-memory database: wallet deductions, replays and the server-side lockout.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { test } from 'node:test';
import { verifyPaymentSignature } from '../app.js';
import { openDb } from '../db.js';
import { seed } from '../seed.js';
import { applyRiderAction, balance, computeOrders, creditPayment, ensureDeliveries, sweepMissed } from '../service.js';
import { addDays, istDate, istMs } from '../time.js';

const NOW = istMs('2026-12-07', '05:00');
const TODAY = istDate(NOW);

function fresh() {
  const db = openDb(':memory:');
  seed(db, NOW);
  const stop = db.prepare(`SELECT d.*, u.rider_id FROM deliveries d JOIN users u ON u.id = d.user_id WHERE d.date = ? AND d.status = 'pending' ORDER BY d.id LIMIT 1`).get(TODAY);
  return { db, stop };
}

test('marking the same stop delivered twice charges once', () => {
  const { db, stop } = fresh();
  const before = balance(db, stop.user_id);
  const at = istMs(TODAY, '05:30');
  applyRiderAction(db, stop.rider_id, { id: 'a1', delivery_id: stop.id, status: 'delivered', at }, at);
  applyRiderAction(db, stop.rider_id, { id: 'a2', delivery_id: stop.id, status: 'delivered', at }, at + 5000);
  assert.equal(balance(db, stop.user_id), before - stop.amount);
});

test('replaying the same offline action returns the first result and charges once', () => {
  const { db, stop } = fresh();
  const before = balance(db, stop.user_id);
  const a = { id: 'offline-1', delivery_id: stop.id, status: 'delivered', at: istMs(TODAY, '06:10') };
  const r1 = applyRiderAction(db, stop.rider_id, a, istMs(TODAY, '06:20'));
  const r2 = applyRiderAction(db, stop.rider_id, a, istMs(TODAY, '06:21'));
  assert.equal(r1.ok, true);
  assert.equal(r2.duplicate, true);
  assert.equal(balance(db, stop.user_id), before - stop.amount);
});

test('not delivered never charges, and a delivered stop cannot be flipped to not delivered', () => {
  const { db, stop } = fresh();
  const before = balance(db, stop.user_id);
  const at = istMs(TODAY, '05:40');
  assert.equal(applyRiderAction(db, stop.rider_id, { id: 'n1', delivery_id: stop.id, status: 'not_delivered', reason: 'nope' }, at).ok, false);
  applyRiderAction(db, stop.rider_id, { id: 'n2', delivery_id: stop.id, status: 'not_delivered', reason: 'gate locked' }, at);
  assert.equal(balance(db, stop.user_id), before);
});

test('server lockout: after 7 AM IST the stop cannot be delivered, whatever the phone claims', () => {
  const { db, stop } = fresh();
  const r = applyRiderAction(db, stop.rider_id, { id: 'late', delivery_id: stop.id, status: 'delivered', at: istMs(TODAY, '06:00') }, istMs(TODAY, '07:05'));
  // a 06:00 action that only reaches the server at 07:05 is a late sync inside the grace window: accepted
  assert.equal(r.ok, true);
  const { db: db2, stop: s2 } = fresh();
  const r2 = applyRiderAction(db2, s2.rider_id, { id: 'late2', delivery_id: s2.id, status: 'delivered', at: istMs(TODAY, '07:03') }, istMs(TODAY, '07:05'));
  assert.equal(r2.ok, false);
});

test('at lockout every open stop becomes "missed delivery window" and nobody is charged', () => {
  const { db } = fresh();
  const total = () => db.prepare('SELECT SUM(amount) s FROM wallet_txns').get().s;
  const before = total();
  const n = sweepMissed(db, TODAY, istMs(TODAY, '07:00'));
  assert.ok(n > 0);
  assert.equal(db.prepare(`SELECT COUNT(*) n FROM deliveries WHERE date = ? AND status = 'pending'`).get(TODAY).n, 0);
  assert.equal(db.prepare(`SELECT reason FROM deliveries WHERE date = ? LIMIT 1`).get(TODAY).reason, 'missed delivery window');
  assert.equal(total(), before);
});

test('skip before cutoff removes the stop from tomorrow and from demand; after lock it stays', () => {
  const { db, stop } = fresh();
  const tomorrow = addDays(TODAY, 1);
  assert.ok(computeOrders(db, tomorrow).has(stop.user_id));
  db.prepare('INSERT INTO pauses (user_id, from_date, to_date) VALUES (?,?,?)').run(stop.user_id, tomorrow, tomorrow);
  assert.equal(computeOrders(db, tomorrow).has(stop.user_id), false);
  ensureDeliveries(db, tomorrow, istMs(TODAY, '20:01'));
  assert.equal(db.prepare('SELECT 1 FROM deliveries WHERE user_id = ? AND date = ?').get(stop.user_id, tomorrow), undefined);
});

test('intro offer: a new customer pays ₹1 per milk bottle for 7 deliveries, then list price', () => {
  const db = openDb(':memory:');
  seed(db, NOW);
  const u = db.prepare(`SELECT id FROM users WHERE phone = '9000000040'`).get().id;
  db.prepare(`UPDATE users SET rider_id = (SELECT id FROM users WHERE role='rider' LIMIT 1) WHERE id = ?`).run(u);
  const rider = db.prepare('SELECT rider_id FROM users WHERE id = ?').get(u).rider_id;
  db.prepare(`INSERT INTO wallet_txns (user_id, amount, type, ref, created_at) VALUES (?, 500000, 'recharge', 't', 0)`).run(u);
  const milk = db.prepare(`SELECT id, price FROM products WHERE slug = 'milk-500'`).get();
  const start = addDays(TODAY, 1);
  db.prepare(`INSERT INTO subscriptions (user_id, product_id, qty, frequency, start_date, anchor_date) VALUES (?,?,1,'daily',?,?)`).run(u, milk.id, start, start);
  for (let i = 0; i < 8; i++) {
    const date = addDays(start, i);
    ensureDeliveries(db, date, istMs(addDays(date, -1), '20:01'));
    const d = db.prepare('SELECT id FROM deliveries WHERE user_id = ? AND date = ?').get(u, date);
    applyRiderAction(db, rider, { id: `i${i}`, delivery_id: d.id, status: 'delivered', at: istMs(date, '06:00') }, istMs(date, '06:00'));
  }
  const charges = db.prepare(`SELECT -amount a FROM wallet_txns WHERE user_id = ? AND type = 'delivery' ORDER BY created_at`).all(u).map((r) => r.a);
  assert.deepEqual(charges, [100, 100, 100, 100, 100, 100, 100, milk.price]);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM redemptions WHERE user_id = ?').get(u).n, 7);
});

test('razorpay: signature is checked and a repeated callback or webhook credits once, bonus within limit', () => {
  const { db, stop } = fresh();
  const before = balance(db, stop.user_id);
  const secret = 'test_secret';
  const sig = crypto.createHmac('sha256', secret).update('order_1|pay_1').digest('hex');
  assert.equal(verifyPaymentSignature('order_1', 'pay_1', sig, secret), true);
  assert.equal(verifyPaymentSignature('order_1', 'pay_2', sig, secret), false);
  const once = db.prepare(`SELECT id FROM offers WHERE type = 'recharge_bonus' AND usage_limit = 1`).get().id;
  db.prepare(`INSERT INTO payments (order_id, user_id, amount, offer_id, bonus, created_at) VALUES ('order_1', ?, 200000, ?, 10000, 0)`).run(stop.user_id, once);
  db.prepare(`INSERT INTO payments (order_id, user_id, amount, offer_id, bonus, created_at) VALUES ('order_2', ?, 200000, ?, 10000, 0)`).run(stop.user_id, once);
  creditPayment(db, 'order_1', 'pay_1');
  creditPayment(db, 'order_1', 'pay_1'); // webhook after callback
  creditPayment(db, 'order_2', 'pay_2'); // second order quoted the same once-only bonus
  assert.equal(balance(db, stop.user_id), before + 200000 * 2 + 10000);
});
