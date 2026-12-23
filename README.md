# 🛍️ Urbix — Backend API

REST API for **Urbix**, an e-commerce platform. Built with **TypeScript, Express 5 + MySQL (MariaDB)**, it powers the Urbix storefront and the Urbix admin panel. It handles authentication with optional 2FA, role-based access control, product reviews, and payments through Razorpay (INR).

![Node.js](https://img.shields.io/badge/Node.js_20+-339933?style=for-the-badge&logo=nodedotjs&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=white)
![Express.js](https://img.shields.io/badge/Express_5-000000?style=for-the-badge&logo=express&logoColor=white)
![MySQL](https://img.shields.io/badge/MySQL%20%2F%20MariaDB-4479A1?style=for-the-badge&logo=mysql&logoColor=white)
![Razorpay](https://img.shields.io/badge/Razorpay-0C2451?style=for-the-badge&logo=razorpay&logoColor=white)

> Part of the Urbix platform: **urbix-backend** (this repo) · **urbix-frontend** (storefront) · **urbix-admin** (admin panel)

---

## 🧑‍💻 Tech Stack

Node.js 20+, TypeScript (strict), Express 5, MySQL/MariaDB + Drizzle ORM (mysql2), JWT, bcrypt, express-rate-limit, Nodemailer, otplib + qrcode (2FA), Razorpay.

---

## 📁 Project Structure

```
urbix-backend/
├── src/
│   ├── controllers/   # cart, category, order, payment, product, review, user
│   ├── db/            # MySQL pool, transactions, Drizzle schema (db/schema), MongoDB→MySQL copy (db/copy)
│   ├── domain/        # shared constants and types (order statuses, payment states, …)
│   ├── middlewares/   # auth, admin auth, RBAC/ACL, rate limiting, sanitiser, body schemas, payment verification
│   ├── repositories/  # reusable queries per area
│   ├── routes/        # /api/v1 routers
│   ├── services/      # payment lifecycle, Razorpay settlement, reconciliation & expiry jobs, job locks
│   ├── scripts/       # migrations, seeding and verification scripts
│   ├── types/         # shared types (auth claims, Express request extensions)
│   ├── utils/         # ApiError/ApiResponse, validation, inventory, gateways, mail, TOTP, 2FA crypto, pricing helpers
│   ├── app.ts
│   └── server.ts
├── dist/              # compiled output (npm run build, git-ignored)
├── nodemon.json
├── tsconfig.json
└── vercel.json
```

Request pipeline:

```
CORS → body parse (JSON / urlencoded, 16 KB) → cookie parser → NoSQL sanitiser → rate limits
     → JWT auth (role loaded from DB) → role / ownership checks → body validation → controllers
```

The sanitiser drops any object key that starts with `$` or contains `.`, at every depth, so request data can never smuggle operator-style keys into queries or JSON columns.

---

## 🔗 API Reference

Base URL: `/api/v1` (plus three root routes). Health check: `GET /` → `"Urbix eCommerce API is running..."`

### Authentication

Send the token in any of: a `token` header, `Authorization: Bearer <token>`, or a `token` cookie.

| Token | Issued by | Signed with | Lifetime |
| --- | --- | --- | --- |
| Buyer (storefront) | `/user/register`, `/user/login`, buyer 2FA login | `JWT_TOKEN_SECRET` | 7 days (`JWT_TOKEN_EXPIRE`) |
| Admin panel | `/user/admin`, admin 2FA login | `ADMIN_JWT_SECRET` | 24 h (`ADMIN_JWT_EXPIRE`) |

- The **role is read from the database on every request** (cached up to 15 s, `AUTH_CACHE_TTL_MS`), never trusted from the token. Deleted accounts are rejected.
- Tokens carry a version that is bumped on role change, password change, or reclaim of the super-admin email; older tokens stop working.
- `/user/logout` revokes the current token.
- When 2FA is enabled, login returns `{ requires2FA: true, tempToken }` (5 min); complete it with `/user/2fa/verify-login`.

### Access levels

| Level | Meaning |
| --- | --- |
| Public | No token |
| Buyer | Logged-in customers only (`role: user`); admins are refused. Cart, checkout and order placement |
| Logged in | Any valid token |
| Admin | Admin-panel accounts (`role: admin`) |

### Responses

```jsonc
// success
{ "statusCode": 200, "data": ..., "message": "...", "success": true, "pagination": { ... } }
// error
{ "statusCode": 400, "success": false, "message": "...", "data": {} }
```

- Validation failures return **400** with every problem in `message`, joined by `; `.
- `pagination` (on list endpoints): `{ total, page, limit, totalPages, hasNextPage }`. Pass `?page=` and `?limit=`.

| Paginated endpoint | Default `limit` | Max |
| --- | --- | --- |
| `/order/list` | 50 | 100 |
| `/order/userorders` | 20 | 50 |
| `/payment/list`, `/payment/admin/all` | 50 | 100 |
| `/review/admin/list` | 20 | 100 |
| `/review/product/:productId` | 10 | 50 |
| `/user/all` | 20 | 100 |
| `/product/list` with `?page` or `?paginate=true` | 20 | 100 |

`/product/list` without `page`/`paginate` returns at most `PRODUCT_LIST_MAX` (default 500) products, with `pagination` showing the real total.

### Rate limits

| Applies to | Limit |
| --- | --- |
| All `/api/*` routes and `POST /checkout` | 600 requests / 15 min per IP (`API_RATE_LIMIT`) |
| `/user/login`, `/user/admin` | 10 failed attempts / 15 min per account email **and** 200 / 15 min per IP. Browsers that have logged in to the account before get their own 10 / 15 min bucket (see below) |
| `/user/register` | 20 / hour per IP |
| `/user/password/forgot` | 5 / hour per email and 20 / hour per IP |
| `/user/password/reset` | 20 / 15 min per IP |
| `/user/2fa/verify-login`, `/user/2fa/disable` | 10 / 15 min per account |
| `/newsletter/*` | 30 / hour per IP |
| Checkout (`/checkout`, `/order/checkout`, `/order/razorpay`, `/payment/checkout`) | 20 / 15 min per account (`CHECKOUT_RATE_LIMIT`) |
| `/order/verifyRazorpay`, `/payment/verify` | 30 / 15 min per account (`PAYMENT_VERIFY_RATE_LIMIT`) |
| `POST /webhook` and the other webhook routes | Not rate limited (signature-verified; gateways retry deliveries) |

`RATE_LIMIT_STORE=mysql` (the default when `NODE_ENV=production`) keeps counters in MySQL so limits hold across every instance; `memory` counts per process.

**Login lockout and known devices.** A successful login, admin login or registration sets an httpOnly, signed `login_device` cookie (180 days, path `/api/v1/user`) tied to that account. Failed logins from a browser holding a valid cookie are counted per device, separately from failures from unknown devices. So someone who types wrong passwords for another person's email on purpose only locks out unknown devices; the owner can still log in from a browser they have used before. The cookie is only sent when the frontend calls the API with credentials (axios `withCredentials: true`, fetch `credentials: 'include'`); without that, every login uses the shared per-account limit.

### Routes (93 method + path combinations, including the health check)

**Root**

| Method | Path | Access | Description |
| --- | --- | --- | --- |
| GET | `/` | Public | Health check |
| POST | `/checkout` | Buyer | Checkout (same handler as `/api/v1/order/checkout`) |
| POST | `/webhook` | Razorpay signature | Razorpay webhook (same handler as `/api/v1/order/webhook`) |

**User** — `/api/v1/user`

| Method | Path | Access | Description |
| --- | --- | --- | --- |
| POST | `/register` | Public | Create buyer account (name, email, password; optional contact mobile) → buyer token. OTP verification is switched off for now |
| POST | `/login` | Public | Buyer login with email and password |
| POST | `/password/forgot` | Public | Email a password reset link (30 min, single use) |
| POST | `/password/reset` | Public (link token) | Set a new password; signs out all sessions |
| POST | `/admin` | Public | Admin login (env super admin or DB account) |
| POST | `/logout` | Logged in | Revoke the current token |
| POST | `/2fa/verify-login` | Public (temp token) | Finish a 2FA login with a TOTP or backup code |
| GET | `/2fa/status` | Logged in | 2FA state and remaining backup codes |
| POST | `/2fa/setup` | Logged in | Start 2FA setup (QR code) |
| POST | `/2fa/verify-setup` | Logged in | Confirm setup, returns backup codes once |
| POST | `/2fa/disable` | Logged in | Disable 2FA (password or code) |
| POST | `/2fa/regenerate-backup-codes` | Logged in | New backup codes (password or code) |
| GET | `/profile` | Logged in | Own profile (admins: `?id=` any user) |
| PUT | `/profile` | Logged in | Update own profile (`name`, `phone`) |
| POST | `/profile` | Logged in | Same as `PUT /profile` |
| GET | `/profile/:id` | Logged in | Profile by id (own, or any for admins) |
| PUT | `/profile/:id` | Logged in | Update profile by id (own, or any for admins) |
| POST | `/update-profile` | Logged in | Same as `PUT /profile` |
| GET | `/all` | Admin | List users (`?role=&search=`) |
| POST | `/create` | Admin | Create a user with any role |
| POST | `/update-user` | Admin | Update a user (`userId` in body) |
| POST | `/role` | Admin | Change a user's role (signs that user out) |
| POST | `/delete` | Admin | Delete a user (`userId` in body) |
| DELETE | `/:id` | Admin | Delete a user |

New passwords (sign-up, reset, admin-created accounts) must be 8–128 characters with an uppercase letter, a lowercase letter, a number and a special character, and no spaces. A weak one gets a 400 naming everything it is missing. Login doesn't check this, so older accounts can still sign in.

**Product** — `/api/v1/product`

| Method | Path | Access | Description |
| --- | --- | --- | --- |
| GET | `/list` | Public | Catalogue: `search` (text index), `category`, `minPrice`, `maxPrice`, `bestseller`, `sort`, pagination |
| POST | `/single` | Public | One product (`productId` in body) |
| POST | `/add` | Admin | Create product (`images`: list of image URLs, 1–10) |
| POST | `/update` | Admin | Update product |
| POST | `/discount` | Admin | Set discount 0–100 % |
| POST | `/remove` | Admin | Delete product |
| POST | `/delete` | Admin | Alias of `/remove` |
| GET | `/insights/:productId` | Admin | Sales, inventory and review insights |
| POST | `/insights` | Admin | Same, `productId` in body |

**Category** — `/api/v1/category`

| Method | Path | Access | Description |
| --- | --- | --- | --- |
| GET | `/` | Public | List (`?search=`) |
| GET | `/list` | Public | Alias of `GET /` |
| GET | `/:id` | Public | One category |
| POST | `/` | Admin | Create category |
| POST | `/add` | Admin | Alias of `POST /` |
| PUT | `/:id` | Admin | Update (renaming also updates products that use the old name) |
| PUT | `/update/:id` | Admin | Alias of `PUT /:id` |
| POST | `/update` | Admin | Update, `id` in body |
| DELETE | `/:id` | Admin | Delete (refused while products use it) |
| POST | `/delete` | Admin | Delete, `id` in body |

**Cart** — `/api/v1/cart` (Buyer only)

| Method | Path | Description |
| --- | --- | --- |
| POST | `/get` | Current cart |
| POST | `/add` | Add one unit (`itemId`, `size`) |
| POST | `/update` | Set quantity (`itemId`, `size`, `quantity`; 0 removes) |

**Order** — `/api/v1/order`

| Method | Path | Access | Description |
| --- | --- | --- | --- |
| POST | `/checkout` | Buyer | Create order + payment record (see Checkout) |
| POST | `/razorpay` | Buyer | Alias of `/checkout` |
| POST | `/verifyRazorpay` | Logged in (order owner) | Verify a Razorpay payment signature |
| GET | `/delivery` | Public | Delivery fee and free-delivery threshold (₹10, free from ₹499) |
| POST | `/webhook` | Gateway signature | Payment webhook |
| GET | `/userorders` | Logged in | Own order history (admins: `?userId=`) |
| POST | `/userorders` | Logged in | Same as GET |
| GET | `/list` | Admin | Orders (`?status=&paymentStatus=&search=&from=&to=`) |
| POST | `/list` | Admin | Same as GET |
| POST | `/status` | Admin | Change fulfilment status (see Order status) |
| GET | `/dashboard` | Admin | Sales metrics, latest six months of sales |
| POST | `/dashboard` | Admin | Same as GET |
| POST | `/delete` | Admin | Delete an order no money ever moved for (paid orders are kept: 409) |
| GET | `/maintenance/release-expired` | `Bearer CRON_SECRET` | Cancel expired unpaid online orders and release stock |
| POST | `/maintenance/release-expired` | `Bearer CRON_SECRET` | Same as GET |

**Payment** — `/api/v1/payment`

| Method | Path | Access | Description |
| --- | --- | --- | --- |
| POST | `/checkout` | Buyer | Same as `/order/checkout` |
| POST | `/verify` | Logged in (order owner) | Same as `/order/verifyRazorpay` |
| POST | `/webhook` | Gateway signature | Payment webhook |
| GET | `/list` | Admin | Payment ledger (`?status=&provider=&search=`) with summary stats |
| POST | `/list` | Admin | Same as GET |
| GET | `/admin/all` | Admin | Alias of `GET /list` |
| GET | `/order/:orderId` | Logged in | Payments for an order (owner or admin) |
| GET | `/:paymentId` | Logged in | One payment (owner or admin) |

**Review** — `/api/v1/review`

| Method | Path | Access | Description |
| --- | --- | --- | --- |
| GET | `/product/:productId` | Public | Approved reviews + rating breakdown |
| GET | `/my-review/:productId` | Logged in | Own review and whether you can review (verified purchase) |
| POST | `/add` | Logged in | Add or update a review (verified purchasers; goes to moderation) |
| POST | `/delete` | Logged in | Delete a review (author or admin) |
| DELETE | `/:id` | Logged in | Same as `POST /delete` |
| GET | `/admin/list` | Admin | Moderation queue (`?status=&search=&productId=`) |
| POST | `/admin/update-status` | Admin | Approve / reject / reset to pending |
| GET | `/mail-action` | Email token | Shows a confirmation page for an approve / reject link; changes nothing |
| POST | `/mail-action` | Email token | Applies the approve / reject (form on the confirmation page) |

Email moderation tokens are single-use, stored only as a hash, and expire after `REVIEW_LINK_TTL_DAYS` (default 7). The two-step page stops email link scanners from moderating reviews by opening the link.

**Newsletter** — `/api/v1/newsletter`

| Method | Path | Access | Description |
| --- | --- | --- | --- |
| POST | `/subscribe` | Public | Subscribe an email (repeat subscriptions are a no-op) |

### Checkout

`POST /checkout` (or `/order/checkout`, `/payment/checkout`), Buyer token:

```jsonc
{
  "items": [{ "productId": "<id>", "quantity": 1, "size": "M" }],   // 1–50 lines, quantity 1–99; "_id" also accepted
  "address": {                                                      // or "shippingAddress"
    "firstName": "Asha", "lastName": "", "email": "", "phone": "9876543210",
    "street": "...", "city": "...", "state": "...", "zipcode": "560001", "country": "India"
  },
  "paymentProvider": "Razorpay",   // optional; anything else is refused (400)
  "notes": ""
}
```

- Header `Idempotency-Key: <unique per attempt>` (or `idempotencyKey` in the body) makes retries safe: the same key from the same user returns the original order.
- Prices come only from the catalogue. Stock for every line is reserved atomically; if any line can't be covered, nothing is reserved.
- **Razorpay is the only payment method** (no COD, no Stripe). The customer picks UPI, card, netbanking or a wallet inside Razorpay Checkout.
- **Identifiers**: the server creates a Razorpay order first; its id (`order_…`) is the order's only reference (stored as `razorpayOrderId` on the order and the payment). The paying Razorpay payment id (`pay_…`) is stored as `razorpayPaymentId`. No order numbers or transaction ids are generated.
- The ordered lines are removed from the cart when payment succeeds (not for `keepCart: true` "Buy now" orders), and the order holds its stock until `paymentDeadline` (`ORDER_PAYMENT_TIMEOUT_MINUTES`, default 30). Unpaid orders past the deadline are cancelled and restocked.
- All money is in **INR**. Totals are computed in whole paise on the server.
- Response `data`: `id` (Razorpay order id), `amount` (paise), `currency` (`INR`), `key` (Razorpay key id): what Razorpay Checkout needs; plus `order` and `payment` (public fields only) and `paymentDeadline`.

### Order status

`POST /order/status` with `{ orderId, status, reason }`. `reason` (up to 200 characters) is required when `status` is `Cancelled` and is saved on the order as `cancellationReason`; it is ignored for other statuses. Accepted values: `Placed`, `Processing`, `Shipped`, `Delivered`, `Cancelled`.

An order is created as `Pending` (awaiting payment) at checkout and becomes `Placed` when the payment is captured. From there an admin can set it to Placed, Processing or Shipped (forward, or back to correct a mistake) or to Delivered; it can be cancelled at any stage before Delivered. Delivered and Cancelled are final.

| From | Allowed to |
| --- | --- |
| Pending (awaiting payment) | Cancelled (Placed happens automatically on payment; by hand only for older cash-on-delivery orders) |
| Placed | Processing, Cancelled |
| Processing | Shipped, Cancelled |
| Shipped | Delivered, Cancelled |
| Delivered | — (final) |
| Cancelled | — (final) |

- Paid orders can't be cancelled here. Refund them from the Razorpay dashboard first: once the `refund.processed` webhook marks the order `Refunded`, it can be cancelled (which restocks it).
- Unpaid online orders can only be cancelled.
- An older cash-on-delivery order (from before Razorpay-only checkout) is marked Paid when it is Delivered.
- Cancelling restocks the order exactly once. Paid orders can't be deleted.

### Payment verification

`POST /order/verifyRazorpay` needs `razorpay_order_id`, `razorpay_payment_id` and `razorpay_signature`. The payment is accepted only when:

1. the signature is valid: HMAC-SHA256 of `order_id|payment_id` with `RAZORPAY_KEY_SECRET`, compared in constant time. There is no fallback and no test bypass;
2. the Razorpay order is the one created for this checkout, and the caller owns it;
3. the payment, fetched from Razorpay, is for that order, in INR, for **exactly** the order total in paise, and is captured. An authorized payment is captured first.

Repeating the call is safe. If Razorpay can't be reached, the call returns 502 and the reconciliation job settles the payment later.

### Webhooks

Handled at `POST /webhook` (aliases `/api/v1/order/webhook`, `/api/v1/payment/webhook`). These routes are registered before any body parser and use `express.raw()`, so the signature (`RAZORPAY_WEBHOOK_SECRET`) is checked against the exact bytes received. A missing or invalid signature gets `400`; a missing secret gets `503`.

Events: `payment.authorized` (captured, then settled), `payment.captured`, `order.paid`, `payment.failed`, `refund.processed`.

Rules:

- A payment settles an order only if it is for that order's Razorpay order, in INR, for exactly the expected amount. Anything else is recorded as `rejected` and logged as an error; the order stays unpaid.
- `payment.failed` only records the failed attempt (see Payment attempts). The customer can retry on the same Razorpay order, so a failure for one attempt never fails the payment. The payment becomes `Failed` only when the order is cancelled or its payment window expires.
- A second captured payment on an order that is already paid is kept in `extraPaymentIds` and logged (`payment.duplicate_capture`): refund it from the Razorpay dashboard. Once fully refunded it moves to `refundedExtraPaymentIds`.
- `refund.processed` fetches the payment from Razorpay and stores the refunded total (`refundedPaise`, `amountRefunded`) on the payment record. A full refund marks the payment and the order `Refunded` (and clears `requiresRefund`); a partial one leaves them `Success` / `Paid`. Refunds are still issued from the Razorpay dashboard: there is no refund endpoint.
- **Audit log**: every signed event is stored in the `webhookevents` collection, permanently, with its status (`processed`, `ignored`, `rejected`, `failed`), outcome, attempts, last error and the ids and amount involved. The full payload is not stored, because it contains customer contact details. Rows are never deleted. If processing fails, the row is marked `failed`, the gateway gets a `5xx` and retries, and the retry takes over the same row. A delivery that arrives while the same event is still being processed gets `409`. A claim abandoned by a crash is taken over after 2 minutes.

### Payment attempts

A customer can try several times on one Razorpay order (a declined card, then UPI). Each payment record keeps:

- `attempts`: every Razorpay payment made on the order, numbered in the order they were made: `attempt`, `razorpayPaymentId`, `status` (`failed`, `authorized`, `captured`, …), `method`, `amountPaise`, `createdAt`, and for failures Razorpay's `errorCode`, `errorDescription`, `errorReason`, `errorSource`, `errorStep`
- `failedAttempts`: how many attempts failed
- `succeededOnAttempt`: which attempt paid the order (for example `3` = two failures, then success); `null` while unpaid
- `errorMessage`: while unpaid, why the latest attempt failed

Failures are recorded from the `payment.failed` webhook. When the order is paid (by verify, webhook or reconciliation), the full list is also fetched from Razorpay, so the history is complete even if a failure webhook was missed.

### Reconciliation and background jobs

Every 5 minutes (and from `/order/maintenance/release-expired` for Vercel Cron), two jobs run:

1. **Reconcile**: for Razorpay payments still open after 2 minutes (and less than 3 days old), ask Razorpay for the order's payments and settle any that are captured or authorized, with the same checks as verification. This catches payments whose verify call and webhook were both lost.
2. **Release expired**: cancel unpaid online orders past their payment window and restock them. Before cancelling a Razorpay order, Razorpay is asked whether it was paid. If it can't be reached, the order is left for the next run.

Each job takes a lease lock in MySQL (`job_locks` table), so with several instances only one runs a job at a time. Calls to Razorpay have a 15 s timeout and are retried with exponential backoff and jitter on network errors, 429 and 5xx.

### Logs

Payment code logs JSON lines (`{"ts","level","event",...}`) with fields such as `orderId`, `paymentId`, `razorpayOrderId`, `razorpayPaymentId`. `LOG_LEVEL` sets the level. Events to alert on: `payment.mismatch`, `payment.duplicate_capture`, `order.paid_after_admin_cancel`, `order.paid_after_cancel_out_of_stock`, `webhook.failed`, `job.failed`.

---

## 🔐 Security

- JWT authentication with server-side revocation (logout blacklist) and token versioning; roles always read from the database
- Role-based access control (buyer / admin) with ownership checks by user id
- Optional TOTP two-factor authentication: secrets encrypted with AES-256-GCM, backup codes stored as keyed hashes
- CORS restricted to the configured storefront and admin origins (plus `CORS_ORIGINS`); same-origin requests (the API's own pages) are always allowed
- Rate limiting on all API routes and checkout, stricter on credential endpoints, shareable across instances (see Rate limits)
- NoSQL-injection sanitising, per-route body validation, escaped user text in searches, 16 KB request body limit
- Server-side pricing — client-sent prices are never trusted
- Razorpay signature verification (timing-safe HMAC, no fallback) plus an exact amount/currency check against Razorpay; signed, idempotent, audited webhooks
- Payment responses expose public fields only (no gateway responses or internal keys)
- No file uploads: product and category images are stored as http(s) URLs (assets are hosted separately)

---

## ⚙️ Environment Variables

Copy `.env.example` to `.env` and fill it in — `.env` is git-ignored.

**Required** (the server refuses to start without them): `DATABASE_URL`, `JWT_TOKEN_SECRET`, `ADMIN_JWT_SECRET` (`MONGODB_URI` is needed only by `npm run db:copy` and `npm run check:ids` until the cutover)

**Recommended in production**

| Variable | Purpose |
| --- | --- |
| `FRONTEND_URL`, `ADMIN_URL` | Storefront and admin origins (CORS and email links) |
| `BACKEND_URL` | This API's public URL, used in review-moderation email links. Set it in production (the server logs a warning if it is missing); the confirmation page's form works without it |
| `TWO_FACTOR_ENCRYPTION_KEY` | Key for encrypting 2FA secrets and hashing backup codes. If unset, one is derived from `JWT_TOKEN_SECRET`. Existing plaintext values are upgraded at startup (and `npm run backfill`). Setting it later is safe: values written with the derived key are still read, and secrets are re-encrypted with the new key |
| `TWO_FACTOR_ENCRYPTION_KEY_PREVIOUS` | Comma-separated old values of `TWO_FACTOR_ENCRYPTION_KEY`, still accepted when reading. When you replace the key, move the old one here: secrets are re-encrypted with the new key at startup, but backup codes are one-way hashes, so keep the old key listed until users have regenerated their codes. If you rotate `JWT_TOKEN_SECRET` without a dedicated key, list `2fa:<old JWT_TOKEN_SECRET>` here |
| `CRON_SECRET` | Protects `/order/maintenance/release-expired` (needed on Vercel, where there is no background timer) |

**Optional**

| Variable | Default | Purpose |
| --- | --- | --- |
| `CORS_ORIGINS` | — | Extra allowed origins, comma separated |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | `admin@forever.com` / empty | Env super-admin login (disabled while `ADMIN_PASSWORD` is empty) |
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET` | — | Razorpay (INR only) |
| `ORDER_PAYMENT_TIMEOUT_MINUTES` | `30` (min 5) | How long an unpaid online order holds stock |
| `REVIEW_LINK_TTL_DAYS` | `7` | Lifetime of email moderation links |
| `JWT_TOKEN_EXPIRE` / `ADMIN_JWT_EXPIRE` | `7d` / `24h` | Token lifetimes |
| `AUTH_CACHE_TTL_MS` | `15000` | How long a user's role is cached per instance |
| `RATE_LIMIT_STORE` | `mysql` in production, else `memory` | Where rate-limit counters live |
| `API_RATE_LIMIT` | `600` | General requests per 15 min per IP |
| `CHECKOUT_RATE_LIMIT` / `PAYMENT_VERIFY_RATE_LIMIT` | `20` / `30` | Checkouts / payment verifications per 15 min per account |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` or `silent` |
| `PRODUCT_LIST_MAX` | `500` | Cap for unpaginated `/product/list` |
| `SMTP_*` or `GMAIL_USER` / `GMAIL_APP_PASSWORD` | — | Email (review notifications, password reset links). Required in production: without it every send fails (nothing goes to an Ethereal test inbox or the logs). In development, emails go to Ethereal or are printed to the console |
| `MAIL_FROM` | `GMAIL_USER` or `SMTP_USER` | Sender address for password reset emails |
| `FRONTEND_URL` | `http://localhost:5173` | Storefront address; reset emails link to `FRONTEND_URL/reset-password?token=…` |

All payments are in INR (there is no currency setting). There are no test switches for payments: use Razorpay's test-mode keys.

---

## 🛠️ Operational Notes

- **Transactions**: checkout, stock changes, rating recalculation and imports run in MySQL transactions with row locks (`SELECT … FOR UPDATE`); deadlocks are retried. Pending migrations in `drizzle/` are applied on startup.
- **Payment jobs**: long-lived servers (Render, `npm start`) reconcile payments and release expired online orders every 5 minutes; checkout also triggers them opportunistically. Job locks make this safe with several instances. On Vercel, schedule `/api/v1/order/maintenance/release-expired` with Vercel Cron and set `CRON_SECRET`.
- **Super-admin email is reserved**: nobody can register `ADMIN_EMAIL`. If a non-admin account already holds it, the first successful env-password admin login reclaims it (makes it admin, replaces the password, removes its 2FA and signs out its sessions).
- **Startup backfills**: each start runs idempotent backfills in the background: it encrypts or hashes plaintext 2FA secrets and backup codes, re-encrypts secrets still under an older key, and refreshes the product search columns after a `SEARCH_VERSION` change. Run `npm run backfill` to do it once by hand after a deploy.
- **Order deletion keeps money records**: `/order/delete` refuses orders that were paid or refunded, so payments stay on record.
- **After deploying this version**: review-moderation links in emails sent earlier stop working (tokens are now hashed); moderate those reviews from the admin panel. Existing sessions keep working.

---

## ▶️ Run Locally

Requires **Node.js 20+** and a MySQL 8 / MariaDB 10.6+ database (see [docs/DATABASE.md](docs/DATABASE.md)).

```bash
git clone https://github.com/anshgangwar786/urbix-backend.git
cd urbix-backend
cp .env.example .env   # then edit values
npm install
npm run dev            # http://localhost:4000 (runs the TypeScript directly via tsx)
```

### Scripts

| Script | Description |
| --- | --- |
| `npm run dev` | Start with nodemon + tsx (auto-reload, no build needed) |
| `npm run build` | Compile `src/` to `dist/` with `tsc` |
| `npm run typecheck` | Type-check without emitting |
| `npm start` | Start the compiled server (`dist/server.js`) — run `npm run build` first |
| `npm run backfill:category-emojis` | Add emojis to existing categories (after `npm run build`) |
| `npm run backfill` | Encrypt legacy 2FA data (after `npm run build`; also runs at startup) |
| `npm run seed:dummy-food` | Load the dummy food catalogue ([samples/dummy-food-products.csv](samples/dummy-food-products.csv), placeholder images, `DMY-` SKUs). `-- --dry-run` validates only, `-- --remove` deletes them again |
| `npm run seed:dummy-activity` | Add dummy shoppers (`@dummy.urbix.test`, password `Dummy@1234`), orders in every stage (`DMY-` order numbers, no Razorpay calls, stock untouched), payments and reviews over the current catalogue, then recalculate product ratings. `-- --users=150 --seed=3`, `-- --dry-run`, `-- --reset` replaces earlier dummy activity, `-- --remove` deletes it |
| `npm run catalog:generate` | Generate a large dummy catalogue (default 1200 products, `-- --count=5000 --seed=7`) as import-sized CSVs in `samples/generated/`. Load them with `npm run seed:dummy-food -- --file=samples/generated` |
| `npm run products:export` | Write every product to `exports/products-<date>.csv` (git-ignored) in the bulk-upload format. `-- --out=file.csv`, `-- --category="Drinks"` |
| `npm run products:import -- --file=x.csv` | Upload a CSV like `POST /product/bulk-upload`: rows with a `productId` update, others create. `--dry-run` to preview, `--create-categories` |

**MySQL (see [docs/DATABASE.md](docs/DATABASE.md))**

| Script | Description |
| --- | --- |
| `npm run db:generate -- --name <change>` | After editing `src/db/schema/`: write a migration to `drizzle/` (adds table options and the FULLTEXT index drizzle-kit can't write) |
| `npm run db:migrate` | Apply the migrations in `drizzle/` to `DATABASE_URL` |
| `npm run check:ids` | Read-only: check every MongoDB ID is unique within its future table and fits `CHAR(24)` |
| `npm run db:copy -- --dry-run` | Read and transform all store data from MongoDB, report problems, write nothing |
| `npm run db:copy -- --replace` | Copy the store data from MongoDB into `DATABASE_URL` (wipes the store tables first), then verify counts and totals. Refuses a non-local host unless you add `--remote <host>` |
| `npm run test:db` | Database tests against `TEST_DATABASE_URL` (a throwaway database per test file) |

Other one-off scripts in `src/scripts/` can be run directly with `npx tsx src/scripts/<name>.ts`.

---

## 🚢 Deployment

Deployed on **Render** as a Node web service (build `npm ci --include=dev && npm run build`, start `npm start`, health check `/`). `--include=dev` is needed because the TypeScript compiler is a dev dependency and `npm ci` skips those when `NODE_ENV=production`. It can also run on Vercel as a serverless function via [vercel.json](vercel.json).

Production checklist:

- `NODE_ENV=production` (hides internal error details, disables localhost CORS)
- Strong, distinct `JWT_TOKEN_SECRET` and `ADMIN_JWT_SECRET`
- `FRONTEND_URL` / `ADMIN_URL` set to the real deployed origins, and `BACKEND_URL` to this API's public URL
- The MySQL host allows remote connections from the app's IPs (Hostinger: Remote MySQL), `DATABASE_SSL` set as the host requires
- `RAZORPAY_KEY_ID` + `RAZORPAY_KEY_SECRET` (live keys) and `RAZORPAY_WEBHOOK_SECRET`; the webhook subscribed to `payment.authorized`, `payment.captured`, `payment.failed`, `order.paid`, `refund.processed` at `<BACKEND_URL>/webhook`
- Alerts on the error-level log events listed under Logs
- `TWO_FACTOR_ENCRYPTION_KEY` set, and `CRON_SECRET` + a Vercel Cron job if hosted on Vercel

---

## 👨‍💻 Author

**Ansh Gangwar** — Full-Stack Developer

🔗 GitHub: https://github.com/anshgangwar786<br>
🔗 LinkedIn: https://www.linkedin.com/in/ansh-gangwar/
