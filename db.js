import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY, phone TEXT UNIQUE NOT NULL, role TEXT NOT NULL DEFAULT 'consumer',
  name TEXT, address TEXT, area TEXT, lat REAL, lng REAL, instructions TEXT,
  rider_id INTEGER REFERENCES users(id), stop_order INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id));
CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY, slug TEXT UNIQUE, name TEXT NOT NULL, unit TEXT NOT NULL, price INTEGER NOT NULL,
  category TEXT NOT NULL DEFAULT 'dairy', image TEXT, returnable INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS subscriptions (
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), product_id INTEGER NOT NULL REFERENCES products(id),
  qty INTEGER NOT NULL CHECK (qty > 0), frequency TEXT NOT NULL CHECK (frequency IN ('daily','alternate','weekdays')),
  weekdays TEXT, start_date TEXT NOT NULL, end_date TEXT, anchor_date TEXT);
CREATE TABLE IF NOT EXISTS pauses (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), from_date TEXT NOT NULL, to_date TEXT NOT NULL, reason TEXT);
CREATE TABLE IF NOT EXISTS addons (
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), product_id INTEGER NOT NULL REFERENCES products(id),
  qty INTEGER NOT NULL CHECK (qty > 0), date TEXT NOT NULL, free INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS locked_dates (date TEXT PRIMARY KEY, locked_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS deliveries (
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), date TEXT NOT NULL,
  items TEXT NOT NULL, amount INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','delivered','not_delivered','payment_failed')),
  reason TEXT, photo TEXT, lat REAL, lng REAL, marked_at INTEGER, late_sync INTEGER NOT NULL DEFAULT 0,
  bottles_collected INTEGER NOT NULL DEFAULT 0, UNIQUE (user_id, date));
CREATE TABLE IF NOT EXISTS route_fetches (rider_id INTEGER NOT NULL, date TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (rider_id, date));
CREATE TABLE IF NOT EXISTS rider_actions (id TEXT PRIMARY KEY, rider_id INTEGER NOT NULL, result TEXT NOT NULL, received_at INTEGER NOT NULL);
-- Balance is always SUM(amount); ref is UNIQUE so the same delivery, payment or reward can never post twice.
CREATE TABLE IF NOT EXISTS wallet_txns (
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), amount INTEGER NOT NULL,
  type TEXT NOT NULL, note TEXT, saving INTEGER NOT NULL DEFAULT 0, ref TEXT UNIQUE, reason TEXT,
  created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS payments (
  order_id TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), amount INTEGER NOT NULL,
  offer_id INTEGER, bonus INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'created', payment_id TEXT, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS offers (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL CHECK (type IN ('recharge_bonus','intro_price')),
  value INTEGER NOT NULL, min_amount INTEGER NOT NULL DEFAULT 0, eligibility TEXT NOT NULL DEFAULT 'all',
  starts TEXT, ends TEXT, usage_limit INTEGER NOT NULL DEFAULT 1, active INTEGER NOT NULL DEFAULT 1, description TEXT);
CREATE TABLE IF NOT EXISTS redemptions (
  id INTEGER PRIMARY KEY, offer_id INTEGER NOT NULL REFERENCES offers(id), user_id INTEGER NOT NULL REFERENCES users(id),
  ref TEXT UNIQUE NOT NULL, discount INTEGER NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS rewards (user_id INTEGER NOT NULL, milestone INTEGER NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (user_id, milestone));
CREATE TABLE IF NOT EXISTS notifications (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL, read INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS complaints (
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), date TEXT NOT NULL, kind TEXT NOT NULL,
  note TEXT, photo TEXT, status TEXT NOT NULL DEFAULT 'open', refund INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
`;

export function openDb(path = process.env.DB_PATH || 'worli.db') {
  const db = new DatabaseSync(path);
  db.exec(SCHEMA);
  // Databases made before skip reasons existed.
  if (!db.prepare('SELECT 1 FROM pragma_table_info(\'pauses\') WHERE name = \'reason\'').get()) db.exec('ALTER TABLE pauses ADD COLUMN reason TEXT');
  db.exec(`INSERT OR IGNORE INTO settings VALUES ('cutoff','20:00'), ('lockout','07:00')`);
  return db;
}

export function tx(db, fn) {
  if (db.isTransaction) return fn(); // nested call joins the outer transaction
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export const setting = (db, key) => db.prepare('SELECT value FROM settings WHERE key = ?').get(key).value;
