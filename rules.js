// Pure business rules: no database, no clock. Unit tested in test/rules.test.js.
import { daysBetween, weekday } from './time.js';

export const SKIP_REASONS = ['Travelling', 'Have enough at home', 'Unwell', 'Guests or family away', 'Other'];
export const NOT_DELIVERED_REASONS = ['customer unavailable', 'gate locked', 'address not found'];
export const MISSED = 'missed delivery window';
export const LATE_SYNC_GRACE_MS = 3 * 3600e3;

export function isScheduled(sub, date) {
  if (date < sub.start_date || (sub.end_date && date > sub.end_date)) return false;
  if (sub.frequency === 'daily') return true;
  if (sub.frequency === 'alternate') return daysBetween(sub.anchor_date || sub.start_date, date) % 2 === 0;
  return String(sub.weekdays || '').split(',').map(Number).includes(weekday(date));
}

/**
 * Should a "Delivered" action be accepted, and at what time do we believe it happened?
 * claimedAt: device time corrected by the offset to server time the app measured at its last sync.
 * fetchedAt: when the server handed this rider today's route (server clock, trusted).
 * receivedAt: when the server got the action (server clock, trusted).
 * A claimed time outside [fetchedAt, receivedAt] is impossible, so we fall back to receivedAt.
 */
export function judgeDelivered({ claimedAt, fetchedAt, receivedAt, lockoutMs, graceMs = LATE_SYNC_GRACE_MS }) {
  const plausible = Number.isFinite(claimedAt) && claimedAt <= receivedAt && (!fetchedAt || claimedAt >= fetchedAt);
  const at = plausible ? claimedAt : receivedAt;
  if (at >= lockoutMs) return { ok: false, at, error: 'Delivery window closed at lockout' };
  if (receivedAt - lockoutMs > graceMs) return { ok: false, at, error: 'Synced too long after lockout' };
  return { ok: true, at, late: receivedAt >= lockoutMs };
}

const inWindow = (o, date) => o.active && (!o.starts || date >= o.starts) && (!o.ends || date <= o.ends);

// Best recharge bonus for an amount (paise). used: { [offerId]: times this customer used it }.
export function bestRechargeBonus(offers, amount, used, date, isNew) {
  let best = null;
  for (const o of offers) {
    if (o.type !== 'recharge_bonus' || !inWindow(o, date) || amount < o.min_amount) continue;
    if ((used[o.id] || 0) >= o.usage_limit || (o.eligibility === 'new' && !isNew)) continue;
    if (!best || o.value > best.value) best = o;
  }
  return best ? { offer: best, bonus: best.value } : { offer: null, bonus: 0 };
}

// Intro price: milk units cost `offer.value` paise each instead of list price. Returns paise saved.
export function introDiscount(offer, items) {
  return items
    .filter((i) => i.category === 'milk')
    .reduce((s, i) => s + Math.max(0, i.price - offer.value) * i.qty, 0);
}

export function pickIntroOffer(offers, used, date, isNew) {
  return offers.find((o) => o.type === 'intro_price' && inWindow(o, date) && (used[o.id] || 0) < o.usage_limit && (o.eligibility !== 'new' || isNew)) || null;
}

/**
 * Streak = consecutive scheduled delivery days that ended delivered, newest first.
 * Delivered: +1. Payment failed: breaks it. Not delivered by the rider, paused or skipped days: neutral,
 * because the customer did nothing wrong (see README for the vacation decision).
 */
export function streak(rowsNewestFirst) {
  let n = 0;
  for (const r of rowsNewestFirst) {
    if (r.status === 'delivered') n++;
    else if (r.status === 'payment_failed') break;
  }
  return n;
}

export const MILESTONES = [
  { days: 7, label: 'First week', reward: { type: 'credit', amount: 2500 } },
  { days: 30, label: 'One month', reward: { type: 'addon', productSlug: 'smoothie-mango' } },
  { days: 90, label: 'Ninety mornings', reward: { type: 'credit', amount: 15000 } },
];
