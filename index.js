import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { createApp } from './app.js';
import { openDb } from './db.js';
import { seed } from './seed.js';
import { ensureDeliveries, sweepMissed } from './service.js';
import { addDays, istDate } from './time.js';

const db = openDb();
if (!db.prepare('SELECT 1 FROM users LIMIT 1').get()) seed(db);

const api = createApp(db, {
  razorpay: { keyId: process.env.RAZORPAY_KEY_ID, keySecret: process.env.RAZORPAY_KEY_SECRET, webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET },
});

// The web app is deployed separately (worli-client), so allow it to call the API.
// Auth is a bearer token, not a cookie, so a wildcard origin leaks nothing.
const app = express();
const origins = (process.env.CORS_ORIGIN || '*').split(',').map((o) => o.trim());
app.use('/api', (req, res, next) => {
  const o = req.headers.origin;
  if (o && (origins.includes('*') || origins.includes(o))) {
    res.set({ 'access-control-allow-origin': o, vary: 'Origin', 'access-control-allow-headers': 'content-type, authorization', 'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE' });
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
app.use(api);

// If a built web app sits next to the server (one-folder setup), serve it from the same origin too.
const dist = path.resolve(import.meta.dirname, process.env.WEB_DIST || '../web/dist');
if (fs.existsSync(dist)) {
  app.use(express.static(dist, { index: false, maxAge: '1h' }));
  app.get(/^(?!\/api).*/, (req, res) => res.sendFile(path.join(dist, 'index.html')));
}

// Lock tomorrow at cutoff and close missed stops at lockout even if nobody opens the app.
setInterval(() => {
  const today = istDate();
  ensureDeliveries(db, today);
  ensureDeliveries(db, addDays(today, 1));
  sweepMissed(db, today);
}, 60_000).unref();

const port = process.env.PORT || 8080;
app.listen(port, () => console.log(`Worli Dairy on http://localhost:${port}`));
