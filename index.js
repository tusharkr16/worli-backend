import path from 'node:path';
import express from 'express';
import { createApp } from './app.js';
import { openDb } from './db.js';
import { seed } from './seed.js';
import { ensureDeliveries, sweepMissed } from './service.js';
import { addDays, istDate } from './time.js';

const db = openDb();
if (!db.prepare('SELECT 1 FROM users LIMIT 1').get()) seed(db);

const app = createApp(db, {
  razorpay: { keyId: process.env.RAZORPAY_KEY_ID, keySecret: process.env.RAZORPAY_KEY_SECRET, webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET },
});

// The web app (consumer, rider and admin) is served from the same origin as the API.
const dist = path.resolve(import.meta.dirname, '../web/dist');
app.use(express.static(dist, { index: false, maxAge: '1h' }));
app.get(/^(?!\/api).*/, (req, res) => res.sendFile(path.join(dist, 'index.html')));

// Lock tomorrow at cutoff and close missed stops at lockout even if nobody opens the app.
setInterval(() => {
  const today = istDate();
  ensureDeliveries(db, today);
  ensureDeliveries(db, addDays(today, 1));
  sweepMissed(db, today);
}, 60_000).unref();

const port = process.env.PORT || 8080;
app.listen(port, () => console.log(`Worli Dairy on http://localhost:${port}`));
