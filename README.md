# Worli Dairy: daily milk subscriptions

One hosted app for the three roles of a morning milk business: **Consumer**, **Rider** and **Admin**. They share one Node backend and one SQLite database, so a skip in the consumer app drops the stop from the rider's route and the quantity from the admin demand sheet straight away.

- **Stack:** React + Vite (one installable web app / PWA for all three roles), Node 22+ with Express, and SQLite through the built-in `node:sqlite` module.
- **Payments:** Razorpay test mode. The server creates the order and verifies the signature (or the webhook) before it credits the wallet.
- **Time:** every date, the 8:00 PM cutoff and the 7:00 AM lockout are computed in IST on the server.

## Live demo

- **App, for all three roles:** https://worli-client.vercel.app. Sign in with a number from the table below. The admin and rider views open in the same app after sign-in.
- **API:** https://worli-backend.onrender.com (for example `/api/products`).

This is on Render's free plan, which has two effects:
- The API sleeps after 15 minutes idle, so the first request after that can take about 50 seconds.
- The API starts with a fresh seeded database after every restart.

## Logins

The OTP is a fixed mock: **1234** for every number.

| Role | Account state | Login (phone) | OTP |
|---|---|---|---|
| Consumer | Active subscription, wallet balance, a 7-day streak with its reward, 7 days of history | 9000000011 (Ananya Rao) | 1234 |
| Consumer | New account with an address and no subscription, eligible for "First week at ₹1" | 9000000040 (Rohan Mehta) | 1234 |
| Rider | Route assigned for today (10 stops) | 9000000101 (Ravi Kumar) | 1234 |
| Rider | Second route (10 stops) | 9000000102 (Suresh Naik) | 1234 |
| Admin | Full access | 9000000001 | 1234 |

Any other 10-digit number signs up as a new consumer. Razorpay test payments: card `4111 1111 1111 1111` (any future expiry, any CVV), or UPI `success@razorpay`.

**Testing the rider outside 5–7 AM:** the lockout is real, so after 7:00 AM IST every open stop is already closed as missed. Go to **Admin → Settings** and set the lockout to, for example, 23:59. That reopens today's missed stops. Set it back to 07:00 afterwards. The same page moves the 8:00 PM cutoff.

## Repositories

The code is in two repositories, and the same README is in both:

- **[worli-client](https://github.com/tusharkr16/worli-client):** the React + Vite web app for all three roles (`web/` below).
- **[worli-backend](https://github.com/tusharkr16/worli-backend):** the Node + Express API, the SQLite database, the rules and the tests (`server/` below).

## Run it locally

Clone both repositories side by side, then:

```bash
# Backend: http://localhost:8080
cd worli-backend
npm install
cp .env.example .env       # add Razorpay TEST keys
npm run seed               # fresh database with dummy data relative to today
npm start
npm test                   # 19 tests: cutoff, lockout, wallet idempotency, offers, Razorpay

# Client: http://localhost:5173 (Vite proxies /api to port 8080)
cd ../worli-client
npm install
npm run dev
```

## Deploy

- **Backend** (Render, Railway or Fly.io): run `npm install`, then `npm start`. Set these variables:
  - `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET` (test mode), plus optional `RAZORPAY_WEBHOOK_SECRET`;
  - `CORS_ORIGIN`: the client's URL;
  - `DB_PATH`: a file on a **persistent volume**, for example `/data/worli.db`.

  The server seeds itself on first boot if the database is empty. For the webhook, point Razorpay test mode at `https://<backend>/api/razorpay/webhook` with the `payment.captured` event.
- **Client** (Vercel, Netlify or any static host): run `npm run build` and publish `dist/`. Set `VITE_API_URL` to the backend's URL at build time.

## Architecture

```
web/src/main.jsx      public home when signed out, otherwise the app for the user's role
web/src/landing.jsx   public home: area picker, search, offer banner, categories, all products, OTP sign-in sheet
web/src/consumer.jsx  home (tomorrow + cutoff), products, calendar, wallet, account
web/src/rider.jsx     route, load sheet, offline queue
web/src/admin.jsx     today, demand, customers, riders, products, offers, complaints, settings
web/public/sw.js      caches the app shell so the rider app opens without network

server/time.js        IST helpers: cutoff, lock, editable-from
server/rules.js       pure rules: schedules, lockout judgement, offers, streak, milestones
server/service.js     database operations: orders, locking, charging, sync, payments
server/app.js         HTTP API for all three roles
server/seed.js        dummy data: 10 products, 21 customers, 2 riders, 7 days of history
```

**Browse first, sign in to order.** Signed-out visitors land on a public home with every product, categories, search and the live offers (`GET /api/products` and `/api/offers` are public). Tapping a product opens the OTP sheet, and after sign-in the app opens that product straight away. The consumer app is mobile-first with a bottom tab bar. From 960px wide it switches to a desktop layout with a top nav, a wallet chip, and two columns (tomorrow and products on the left, wallet, streak and plan on the right).

**One source of truth.** Subscriptions, pauses (a skip is a one-day pause) and add-ons are the only inputs. Before cutoff, tomorrow's orders, the rider's "Tomorrow" tab and the demand sheet are computed live from them. At cutoff the day is **locked**: `ensureDeliveries` writes one `deliveries` row per home, exactly once (`locked_dates` + `UNIQUE(user_id, date)`). After that the demand sheet and the route read those rows, so nothing can drift.

**Money.** There is no balance column. The balance is `SUM(wallet_txns.amount)`, and every line has a `UNIQUE ref`, such as `delivery:<id>`, `rzp:<order_id>`, `bonus:<order_id>` or `reward:<user>:<days>`. Charging a delivery twice, replaying an offline action, or getting the Razorpay callback and the webhook both tries to insert the same ref, and the second insert is ignored. Money is stored in paise.

**Offline rider.** Each tap becomes `{ id: uuid, delivery_id, status, at, lat, lng, photo, bottles }`. It goes into a queue in `localStorage` and shows on screen at once. The queue is sent to `/api/rider/sync` on every tap, on the browser's `online` event and every 15 seconds. The server stores every action id in `rider_actions`, so a resend after a lost response returns the first result and changes nothing. The route is cached on the phone, and the service worker caches the app shell.

**Lockout on the server.** `judgeDelivered` in `server/rules.js` decides each "Delivered". An open stop is closed as `missed delivery window` with no charge by a sweep that runs every minute, and again whenever a route, the calendar or the overview is read.

**Offers and rewards** are calculated only on the server: when an order is created (to show the bonus before payment), again when the payment is credited (so two open orders can't both take a once-only bonus), and at delivery for the intro price. Usage is counted in `redemptions`, and milestones use `PRIMARY KEY (user_id, milestone)`, so a reward can't be earned twice.

## Assumptions

- **Prepaid only.** At cutoff, an order the wallet can't cover is not packed (`payment_failed`). The customer is told, and it breaks the streak.
- **Charging happens at delivery, not at lock.** Not delivered or missed means not charged.
- **A delivered stop can't be undone by the rider.** That goes through a complaint and a refund, so money only moves through the audited paths.
- **Skips ask for dates and a reason** (travelling, have enough at home, unwell, guests or family away, other). A one-day skip and a holiday use the same sheet and the same `pauses` row. The reason is required by the server, shown to admin on the customer list, and kept for the demand forecast in question 4.
- **Changes after cutoff** (skip, pause, quantity, add-on, new plan) start on the day after tomorrow. The app says so before and after the change.
- **One-time add-ons** go to the first editable day: tomorrow before cutoff, the day after once it has passed.
- **Customers are assigned to a rider with a stop number.** The route is sorted by that number, and admin changes the order.
- **Prices and product names** follow worlidairy.com, and the product photos and logo come from there. The prices are dummy values for the demo.

### Vacation and the streak

A streak counts **consecutive scheduled deliveries that arrived**. A paused or skipped day is **neutral**: it neither adds to the streak nor breaks it. A customer who tells us in advance is the behaviour we want, because it lets us procure less and waste less, so it shouldn't cost them their streak. A rider's miss (gate locked, missed window) is also neutral, because the customer did nothing wrong. Only a **failed payment** breaks it, since paying on time is what the streak exists to reward. This means alternate-day and weekday plans build streaks too.

## Where AI was used

I built this with Claude Code (Anthropic) as a pair programmer. It wrote most of the first drafts of the server, the React screens, the tests and this README, using my decisions on scope and the business rules. I reviewed, ran and tested each part in the browser (consumer, rider offline replay, admin) and fixed what I found, for example an intro offer that applied to seeded history, and a GPS wait that slowed the rider's tap. The UI followed the "unslop" design guidelines: quiet warm neutrals, Worli navy as the only accent, and real product photos as the colour.

---

## Business questions

**1. A customer taps "skip tomorrow" at 8:05 PM, 5 minutes after cutoff.**
The app doesn't skip silently or pretend it worked. It opens a sheet that says tomorrow's order is already packed and on the rider's route, and offers to skip the next editable day instead (shown by name, for example "Skip Wed 9"). The server enforces the same rule: a pause starting tomorrow is rejected with a 409 and the date it could start from. The cutoff exists so the dairy procures exact quantities. Accepting late skips makes the demand sheet wrong for everyone and turns a bottle into waste. Being clear keeps trust: the customer knows they'll get milk tomorrow and won't be charged for a delivery they believe they cancelled. A good next step is a "leave it at the door, we'll credit it if you don't want it" policy for regulars.

**2. A rider marks a stop Not delivered.**
Wallet: nothing is charged. A delivery is only charged when it's marked Delivered, so there's nothing to refund and no refund delay. The reason is recorded (customer unavailable, gate locked, address not found). Unsold milk: it's on the rider's van, still cold. It goes back to the hub against the rider's load sheet and is sold the same day through a walk-in or B2B channel (a café or a sweet shop), or turned into curd or paneer. It's never re-sent the next day. Notifications: the customer gets an immediate message with the reason and "you were not charged", and the address-not-found and gate-locked cases prompt them to update their delivery instructions. Repeat failures at one address appear in admin so ops can call the customer.

**3. Delivered offline at 6:55 AM, synced at 7:20 AM.**
The phone sends its clock **corrected by the offset to server time** measured at its last successful sync, not the raw device time. The server accepts that claimed time only if it is plausible: no later than when the server received the sync, and no earlier than when this rider downloaded today's route (both server clocks). If the claim is impossible, the server uses the receive time, which is after 7:00, so the delivery is rejected. A plausible 6:55 claim synced at 7:20 is accepted, flagged `late_sync`, and charged, as long as it arrives within a 3-hour grace window. If the 7:00 sweep had already closed the stop as missed, the late sync reopens and charges it exactly once. Flagged late syncs, GPS and the optional photo give ops an audit trail for riders who abuse it.

**4. Estimating tomorrow's demand beyond the sum of subscriptions.**
Subscriptions are the base. On top of that, the forecast would add: confirmed new sign-ups starting tomorrow, plus a trial-to-paid rate for this week's trials. It would remove known vacations (already exact) and a learned skip rate by weekday (Sunday skips run higher than Tuesday ones). Add-ons are seasonal and promo-driven, so forecast them from the same weekday last 4 weeks. Festivals: keep a calendar (Diwali, Ganesh Chaturthi, Pongal, Eid) with last year's uplift per product. Ghee, paneer and curd spike while milk can dip as families travel. Low-balance customers are a risk: if a wallet can't cover tomorrow, expect a share of those orders to fail. Then add a buffer sized to the forecast error (for example the 90th percentile of the last 30 days' miss), not a flat 5%. Track forecast against actual daily.

**5. Which feature reduces wastage most?**
The **8:00 PM cutoff with a locked demand sheet**. The dairy procures and packs exactly what's on that sheet, and after cutoff no change can make it wrong. Everything else feeds it. The skip and vacation flows make customers tell us before cutoff instead of leaving milk outside an empty flat. The neutral-pause streak rule means telling us costs nothing. The prepaid check at lock stops packing orders that won't be paid. Lockout with no charge sends a missed bottle back to the hub cold rather than leaving it on a doorstep at 9 AM.

**6. The one metric at the top of the admin home screen.**
**Delivered before lockout, as a % of today's homes.** It's on the overview with the delivered / pending / not-delivered split per route, updating live. Between 5 and 7 AM it's the only number ops can still act on: a route at 40% with 20 minutes left needs a call now. It also shows most of what matters in one place. A low rate means unhappy customers, milk going back to the hub (waste), and revenue not charged. Over weeks it shows which routes and riders need fixing. Revenue and demand matter, but they're planning numbers for the evening, not the morning.

**7. The offer or mechanic that does most for retention, and stopping abuse.**
The **delivery streak with milestone rewards** (₹25 at 7 days, a free smoothie at 30, ₹150 at 90). It rewards what makes the business work, paying on time and staying subscribed, and it's never broken by a vacation, so customers don't churn out of frustration. The reward comes late enough that it pays for itself. Against abuse: rewards are wallet credit or product, never cash out; streaks count delivered, paid orders, so a fake account can't earn one without paying for real milk. Each milestone is unique per account at the database level. For the "First week at ₹1" offer, which is the real target for multi-accounting: it's limited to new customers and 7 deliveries, and checked at charge time. Next I'd tie it to the delivery address and device as well as the phone, because a flat that already took the offer shouldn't get it again.

**8. What I cut, and what I'd build next.**
Cut: a native Android APK. The app is a mobile-first installable PWA, which covers the offline rider needs, and it can be wrapped with Capacitor for an APK in about a day. Also cut: real SMS OTP and push notifications (notifications are in-app only), cash on delivery, rider reordering on the phone (admin sets the order), referrals, Silver/Gold levels, scratch cards, and route optimisation. With one more week: an APK through Capacitor with background sync, push notifications for delivered, low balance and the cutoff reminder at 7 PM, referral credit after the friend's first paid delivery, address and device based offer abuse checks, auto-recharge through UPI AutoPay, and a demand forecast from the answer to question 4 shown next to the locked sheet.
