// Dummy data only: names, phones and addresses are made up. Dates are relative to "now" so the
// demo always has 7 days of history and a route for today.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.js';
import { applyRiderAction, ensureDeliveries, post } from './service.js';
import { addDays, istDate, istMs } from './time.js';

const PRODUCTS = [
  ['milk-500', 'Desi A2 Cow Milk', '500 ml', 6000, 'milk', '/img/milk.webp', 1],
  ['milk-1l', 'Desi A2 Cow Milk', '1 L', 11000, 'milk', '/img/milk-1l.webp', 1],
  ['pasture-500', 'Pasture-fed A2 Milk', '500 ml', 7500, 'milk', '/img/pasture.webp', 1],
  ['paneer', 'A2 Buffalo Paneer', '200 g', 15000, 'dairy', '/img/paneer.webp', 0],
  ['butter', 'A2 Bilona White Butter', '100 g', 15000, 'dairy', '/img/butter.webp', 0],
  ['ghee', 'A2 Bilona Desi Ghee', '400 ml', 84000, 'dairy', '/img/ghee.webp', 0],
  ['smoothie-mango', 'Mango Yogurt Smoothie', '200 ml', 7000, 'dairy', '/img/mango.webp', 1],
  ['smoothie-blueberry', 'Blueberry Yogurt Smoothie', '200 ml', 7000, 'dairy', '/img/blueberry.webp', 1],
  ['smoothie-gud', 'Gud Elaichi Yogurt Smoothie', '200 ml', 7000, 'dairy', '/img/gudelaichi.webp', 1],
  ['smoothie-kbk', 'Kesar Badam Kishmish Smoothie', '200 ml', 8000, 'dairy', '/img/kbk.webp', 1],
];

const AREAS = [
  ['HSR Layout', 12.9116, 77.6474], ['Koramangala', 12.9352, 77.6245], ['BTM Layout', 12.9166, 77.6101], ['Bellandur', 12.9304, 77.6784],
];
const NAMES = ['Ananya Rao', 'Vikram Shetty', 'Priya Nair', 'Arjun Reddy', 'Meera Iyer', 'Karthik Gowda', 'Sneha Kulkarni', 'Rahul Menon',
  'Divya Hegde', 'Aditya Joshi', 'Kavya Murthy', 'Nikhil Bhat', 'Pooja Pai', 'Sandeep Rao', 'Lakshmi Prasad', 'Farhan Ali',
  'Neha Kamath', 'Siddharth Jain', 'Ritu Sharma', 'Manoj Kumar'];
const INSTRUCTIONS = ['Ring the bell', 'Leave at the door', 'Hang the bag on the gate', 'Hand to security', 'Leave at the door, do not ring', ''];

export function seed(db, now = Date.now()) {
  const today = istDate(now);
  const ins = (sql, ...a) => db.prepare(sql).run(...a).lastInsertRowid;
  for (const p of PRODUCTS) ins('INSERT INTO products (slug, name, unit, price, category, image, returnable) VALUES (?,?,?,?,?,?,?)', ...p);
  const pid = Object.fromEntries(db.prepare('SELECT slug, id FROM products').all().map((r) => [r.slug, r.id]));

  ins(`INSERT INTO users (phone, role, name) VALUES ('9000000001','admin','Worli Ops')`);
  const riders = [ins(`INSERT INTO users (phone, role, name) VALUES ('9000000101','rider','Ravi Kumar')`), ins(`INSERT INTO users (phone, role, name) VALUES ('9000000102','rider','Suresh Naik')`)];

  ins(`INSERT INTO offers (name, type, value, min_amount, eligibility, starts, ends, usage_limit, description) VALUES (?,?,?,?,?,?,?,?,?)`,
    '₹100 bonus on ₹2,000', 'recharge_bonus', 10000, 200000, 'all', addDays(today, -30), addDays(today, 60), 1, 'Recharge ₹2,000 or more and get ₹100 extra, once');
  ins(`INSERT INTO offers (name, type, value, min_amount, eligibility, starts, ends, usage_limit, description) VALUES (?,?,?,?,?,?,?,?,?)`,
    '₹350 bonus on ₹5,000', 'recharge_bonus', 35000, 500000, 'all', addDays(today, -30), addDays(today, 60), 2, 'Recharge ₹5,000 or more and get ₹350 extra, twice');

  const start = addDays(today, -30);
  const users = NAMES.map((name, i) => {
    const [area, lat, lng] = AREAS[i % AREAS.length];
    const id = ins(`INSERT INTO users (phone, role, name, address, area, lat, lng, instructions, rider_id, stop_order, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      `90000000${11 + i}`, 'consumer', name, `${12 + i * 7}, ${['2nd', '5th', '9th', '14th'][i % 4]} Cross, ${area}`, area,
      lat + ((i * 37) % 19) / 4000, lng + ((i * 53) % 23) / 4000, INSTRUCTIONS[i % INSTRUCTIONS.length], riders[i < 10 ? 0 : 1], (i % 10) + 1,
      new Date(istMs(start, '09:00')).toISOString().replace('T', ' ').slice(0, 19));
    const sub = (slug, qty, frequency, weekdays = null) =>
      ins('INSERT INTO subscriptions (user_id, product_id, qty, frequency, weekdays, start_date, anchor_date) VALUES (?,?,?,?,?,?,?)', id, pid[slug], qty, frequency, weekdays, start, start);
    sub(['milk-500', 'milk-1l', 'pasture-500'][i % 3], 1 + (i % 2), i % 7 === 3 ? 'alternate' : 'daily');
    if (i % 3 === 0) sub('smoothie-mango', 1, 'weekdays', '1,3,5');
    if (i % 5 === 1) sub('paneer', 1, 'weekdays', '0,6');
    // One customer is nearly out of money, so the low-balance warning and a failed payment show up.
    const topUp = i === 18 ? 30000 : 300000;
    post(db, { userId: id, amount: topUp, type: 'recharge', note: 'Wallet recharge · Razorpay', ref: `seed-recharge:${id}`, now: istMs(addDays(today, -9), '19:30') });
    return id;
  });
  // Ananya (the demo account) also has an alternate-day smoothie and a vacation coming up.
  ins('INSERT INTO pauses (user_id, from_date, to_date, reason) VALUES (?,?,?,?)', users[0], addDays(today, 6), addDays(today, 8), 'Travelling');
  // Meera was on holiday mid-week.
  ins('INSERT INTO pauses (user_id, from_date, to_date, reason) VALUES (?,?,?,?)', users[4], addDays(today, -4), addDays(today, -2), 'Guests or family away');

  // A brand-new customer with an address and no subscription yet.
  ins(`INSERT INTO users (phone, role, name, address, area, lat, lng, instructions) VALUES ('9000000040','consumer','Rohan Mehta','7, 1st Main, HSR Layout','HSR Layout',12.9121,77.6446,'Ring the bell')`);

  // Seven mornings of history, delivered through the same code path the rider app uses.
  for (let back = 7; back >= 1; back--) {
    const date = addDays(today, -back);
    ensureDeliveries(db, date, istMs(addDays(date, -1), '20:05'));
    const stops = db.prepare(`SELECT d.id, d.user_id, u.rider_id, u.stop_order FROM deliveries d JOIN users u ON u.id = d.user_id WHERE d.date = ? AND d.status = 'pending' ORDER BY u.rider_id, u.stop_order`).all(date);
    stops.forEach((s, k) => {
      const at = istMs(date, '05:10') + k * 6 * 60000;
      const miss = s.user_id !== users[0] && (s.user_id * 7 + back) % 13 === 0;
      applyRiderAction(db, s.rider_id, {
        id: `seed-${date}-${s.id}`, delivery_id: s.id, at,
        status: miss ? 'not_delivered' : 'delivered', reason: miss ? ['customer unavailable', 'gate locked'][back % 2] : undefined,
        lat: 12.92, lng: 77.63, bottles: miss ? 0 : 1,
      }, at + 1000);
    });
    if (back === 3) db.prepare(`INSERT INTO complaints (user_id, date, kind, note, created_at) VALUES (?,?,?,?,?)`).run(users[6], date, 'leaked', 'Bottle cap was loose, half the milk leaked into the bag', istMs(date, '07:40'));
  }
  // The intro offer launches today, after the seeded customers' history (they joined a month ago at full price).
  ins(`INSERT INTO offers (name, type, value, min_amount, eligibility, starts, ends, usage_limit, description) VALUES (?,?,?,?,?,?,?,?,?)`,
    'First week at ₹1', 'intro_price', 100, 0, 'new', today, addDays(today, 60), 7, 'Your first 7 deliveries of milk cost ₹1 a bottle');
  db.prepare('UPDATE notifications SET read = 1').run();
  ensureDeliveries(db, today, now);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const file = process.env.DB_PATH || 'worli.db';
  for (const f of [file, file + '-wal', file + '-shm']) fs.rmSync(f, { force: true });
  seed(openDb(file));
  console.log(`Seeded ${file}`);
}
