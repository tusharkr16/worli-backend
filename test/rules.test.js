import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bestRechargeBonus, introDiscount, isScheduled, judgeDelivered, streak } from '../rules.js';
import { editableFrom, isLocked, istDate, istMs } from '../time.js';

test('order cutoff: tomorrow is editable until 8 PM IST, then changes move to the day after', () => {
  assert.equal(editableFrom('20:00', istMs('2026-12-07', '19:59')), '2026-12-08');
  assert.equal(editableFrom('20:00', istMs('2026-12-07', '20:00')), '2026-12-09');
  assert.equal(editableFrom('20:00', istMs('2026-12-07', '20:05')), '2026-12-09');
  assert.equal(isLocked('2026-12-08', '20:00', istMs('2026-12-07', '20:04')), true);
  assert.equal(isLocked('2026-12-08', '20:00', istMs('2026-12-07', '19:00')), false);
});

test('cutoff runs on IST whatever the server time zone: 14:35 UTC is 20:05 IST', () => {
  const now = Date.parse('2026-12-07T14:35:00Z');
  assert.equal(istDate(now), '2026-12-07');
  assert.equal(editableFrom('20:00', now), '2026-12-09');
  // 23:00 UTC on the 7th is already the 8th in India
  assert.equal(istDate(Date.parse('2026-12-07T23:00:00Z')), '2026-12-08');
});

test('cutoff is configurable', () => {
  assert.equal(editableFrom('22:00', istMs('2026-12-07', '21:00')), '2026-12-08');
});

const lockoutMs = istMs('2026-12-08', '07:00');
const fetchedAt = istMs('2026-12-08', '04:45');

test('rider lockout: delivered before 7 AM is accepted, after is refused', () => {
  assert.equal(judgeDelivered({ claimedAt: istMs('2026-12-08', '06:40'), fetchedAt, receivedAt: istMs('2026-12-08', '06:40'), lockoutMs }).ok, true);
  assert.equal(judgeDelivered({ claimedAt: istMs('2026-12-08', '07:01'), fetchedAt, receivedAt: istMs('2026-12-08', '07:01'), lockoutMs }).ok, false);
});

test('rider lockout: offline at 6:55, synced at 7:20 is accepted and flagged late', () => {
  const r = judgeDelivered({ claimedAt: istMs('2026-12-08', '06:55'), fetchedAt, receivedAt: istMs('2026-12-08', '07:20'), lockoutMs });
  assert.deepEqual([r.ok, r.late], [true, true]);
});

test('rider lockout: a phone clock set back cannot sneak a delivery in', () => {
  // claims 06:30 but the route was only downloaded at 07:10: impossible, so server time (07:15) is used
  const r = judgeDelivered({ claimedAt: istMs('2026-12-08', '06:30'), fetchedAt: istMs('2026-12-08', '07:10'), receivedAt: istMs('2026-12-08', '07:15'), lockoutMs });
  assert.equal(r.ok, false);
  // claims a time in the future: also impossible
  assert.equal(judgeDelivered({ claimedAt: istMs('2026-12-08', '09:00'), fetchedAt, receivedAt: istMs('2026-12-08', '07:30'), lockoutMs }).ok, false);
  // a sync many hours later is refused even with a plausible claim
  assert.equal(judgeDelivered({ claimedAt: istMs('2026-12-08', '06:50'), fetchedAt, receivedAt: istMs('2026-12-08', '15:00'), lockoutMs }).ok, false);
});

test('schedules: daily, alternate days, chosen weekdays', () => {
  const base = { start_date: '2026-12-01', end_date: null };
  assert.equal(isScheduled({ ...base, frequency: 'daily' }, '2026-11-30'), false);
  assert.equal(isScheduled({ ...base, frequency: 'alternate' }, '2026-12-03'), true);
  assert.equal(isScheduled({ ...base, frequency: 'alternate' }, '2026-12-04'), false);
  // 2026-12-07 is a Monday
  assert.equal(isScheduled({ ...base, frequency: 'weekdays', weekdays: '1,3' }, '2026-12-07'), true);
  assert.equal(isScheduled({ ...base, frequency: 'weekdays', weekdays: '1,3' }, '2026-12-08'), false);
  // alternate keeps its rhythm after a quantity change splits the row
  assert.equal(isScheduled({ start_date: '2026-12-04', anchor_date: '2026-12-01', frequency: 'alternate' }, '2026-12-05'), true);
});

const offers = [
  { id: 1, type: 'recharge_bonus', value: 10000, min_amount: 200000, usage_limit: 1, eligibility: 'all', active: 1, starts: '2026-12-01', ends: '2026-12-31' },
  { id: 2, type: 'recharge_bonus', value: 35000, min_amount: 500000, usage_limit: 2, eligibility: 'all', active: 1 },
  { id: 3, type: 'recharge_bonus', value: 99900, min_amount: 0, usage_limit: 1, eligibility: 'all', active: 0 },
];

test('offers: best eligible recharge bonus wins', () => {
  assert.equal(bestRechargeBonus(offers, 200000, {}, '2026-12-07', false).bonus, 10000);
  assert.equal(bestRechargeBonus(offers, 500000, {}, '2026-12-07', false).bonus, 35000);
  assert.equal(bestRechargeBonus(offers, 199900, {}, '2026-12-07', false).bonus, 0);
});

test('offers: usage limit, dates and switched-off offers are respected', () => {
  assert.equal(bestRechargeBonus(offers, 200000, { 1: 1 }, '2026-12-07', false).bonus, 0);
  assert.equal(bestRechargeBonus(offers, 500000, { 2: 2 }, '2026-12-07', false).bonus, 10000);
  assert.equal(bestRechargeBonus(offers, 200000, {}, '2027-01-02', false).bonus, 0);
});

test('offers: intro price discounts milk only', () => {
  const items = [
    { category: 'milk', price: 6000, qty: 2 },
    { category: 'dairy', price: 7000, qty: 1 },
  ];
  assert.equal(introDiscount({ value: 100 }, items), (6000 - 100) * 2);
});

test('streak: vacation and rider misses are neutral, failed payment breaks it', () => {
  assert.equal(streak([{ status: 'delivered' }, { status: 'not_delivered' }, { status: 'delivered' }]), 2);
  assert.equal(streak([{ status: 'delivered' }, { status: 'payment_failed' }, { status: 'delivered' }]), 1);
  assert.equal(streak([{ status: 'pending' }, { status: 'delivered' }]), 1);
});
