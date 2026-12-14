# System Design & Performance Review: Urbix e-commerce

*Review date: 2026-12-12 · Revision 2 (replaces the 2026-12-11 draft) · Scope: `forever-backend` (Express API), `urbix-frontend` (Next.js storefront), `forever-admin` (Next.js admin) · Read-only review: no code was changed.*

**How this was produced.**
- **First pass (2026-12-11).** Every backend file in `src/` was read, and the two Next.js apps were mapped for data fetching, auth and checkout.
- **This pass.** No source file in any of the three repos has changed since the first pass (checked by modification time). The first pass's findings were re-checked against the current code:
  - Read again in full, line by line: all payment, auth, rate-limit and inventory code (`app.ts`, `server.ts`, `db/MongoDB.ts`, `middlewares/{auth,adminAuth,rateLimiter,paymentVerification,error}.ts`, `controllers/order.controller.ts`, `controllers/webhook.controller.ts`, `services/{paymentLifecycle,razorpay,paymentJobs,jobLock}.ts`, `utils/{inventory,tokenBlacklist,authCache,mongoRateLimitStore}.ts`).
  - Read again in part: the list and update code in `product.controller.ts`, and the model indexes.
  - Every other citation was spot-checked with `grep` or `sed`.
- **Changes in this revision:**
  - Seven admin and storefront file paths were corrected.
  - Findings are renumbered in severity order.
  - Five findings are new: F25, F28, F29, F30, F31.
  - F1 and F9 gained new evidence.
- **Checks run.** `npm test` passes 65/65. `tsc --noEmit` is clean.
- **Not run: `EXPLAIN`.** The only database configured is MongoDB Atlas `cluster0` (`.env`), and its database name `ecommerceDB` is hardcoded (`src/constant.ts`). Nothing shows that this database is dev-only, so no queries were run against it, and `mongosh` is not installed. The index analysis below is reasoned from the schemas. §6 lists the `explain()` commands to run against a dev copy.

Paths without a prefix are in `forever-backend`. Paths starting `storefront:` are in `../urbix-frontend`, and paths starting `admin:` are in `../forever-admin`.

---

## 1. Architecture map

### 1.1 Apps and how they talk

| App | Stack | How it reaches the API | Auth transport |
|---|---|---|---|
| **API** `forever-backend` | Node ≥20, Express 5.2, TypeScript (strict), Mongoose 9, MongoDB Atlas | n/a | JWT in a `token` or `Authorization` header, or a `token` cookie (`src/utils/tokenBlacklist.ts:10-24`) |
| **Storefront** `urbix-frontend` | Next 16, React 19, Cache Components (`"use cache"`) | **Server-side.** Server Components and Server Actions call `NEXT_PUBLIC_API_URL`. Only login and register are called from the browser. | httpOnly `urbix_token` cookie on the Next domain. The Next server forwards it as a `token` header (`storefront: src/lib/buyer-api.ts:31-41`). |
| **Admin** `forever-admin` | Next 15, every page is `'use client'`, axios | The browser calls the API directly via `NEXT_PUBLIC_BACKEND_URL` | JWT in **`localStorage`** (`admin: src/components/Login.tsx:66,106`), sent as a `token` header |

In both Next.js repos, all real application code is **uncommitted**: the only commit is the create-next-app template. The admin repo also holds three `_backup_before_*_src` copies of its source. This is a delivery risk rather than a design finding.

### 1.2 Runtime & infrastructure

| Concern | What exists |
|---|---|
| Hosting | Render web service, long-lived (`README.md:446`). `vercel.json` also allows serverless. Multiple instances are supported (see statelessness below). |
| Database | MongoDB Atlas via Mongoose. Only `serverSelectionTimeoutMS: 5000` is set (`src/db/MongoDB.ts:24-26`). Transactions are used when available (`order.controller.ts:189-210`, `inventory.ts:231-247`). |
| Cache | **None**: no Redis, and no HTTP `Cache-Control` on catalog routes. The only cache is a 15 s in-process user/role cache (`src/utils/authCache.ts`). The storefront caches public reads for "minutes" with `"use cache"` and `cacheTag("catalog")` (`storefront: src/lib/catalog-api.ts:35-37`). |
| Queue | **None.** Background work is one `setInterval` every 5 minutes running two jobs, each guarded by a MongoDB lease lock (`src/server.ts:53-55`, `src/services/jobLock.ts`). |
| File storage | Admin uploads go to multer **memory** storage, then over FTP(S) to Hostinger (`src/routes/upload.routes.ts:13-16`, `src/utils/mediaStorage.ts:67-104`). Nothing is written to local disk. |
| Email | Nodemailer, used only for password reset, OTP (disabled) and review moderation. **No order or payment notifications.** |
| Logging | A structured JSON logger (`src/utils/logger.ts`) in the payment paths, `console.*` elsewhere. No request IDs. |
| Tests | `node:test`, 65 unit tests of pure functions (money, HMAC, retry, attempts, variants, password policy). **No database or integration tests.** |
| Security middleware | CORS allow-list (`src/app.ts:44-59`), body limits of 16 kb (100 kb for product forms), a NoSQL key sanitizer (`src/middlewares/validator.middleware.ts`), rate limits stored in MongoDB. **No helmet, no compression.** |

**Statelessness: good.**
- Sessions are JWTs.
- Rate-limit counters, job locks and webhook de-duplication all live in MongoDB.
- Uploads go to FTP.
- The only per-instance state is the 15 s auth cache (documented and bounded) and the throttle timestamp in `maybeRunPaymentJobs`.

The API can run as N instances behind a load balancer.

### 1.3 API routes

All routes are under `/api/v1` unless noted. Auth codes: `user` = `authUser`; `admin` = `adminAuth` (role read from the database); `buyer` = `user` and not an admin.

| Method | Path | Auth | Controller | Main DB work |
|---|---|---|---|---|
| POST | `/webhook` (+ `/order/webhook`, `/payment/webhook`) | HMAC | `paymentWebhook` | Insert or claim a `WebhookEvent`, `Payment.findOne`, settle (§1.6) |
| POST | `/checkout` (root), `/order/checkout`, `/order/razorpay`, `/payment/checkout` | buyer | `checkout` | `Product.find($in)`, Razorpay `orders.create`, then in a transaction: `Product.updateOne`×N, `Order.create`, `Payment.create` |
| POST | `/order/verifyRazorpay`, `/payment/verify` | user | `verifyRazorpayPayment` → `verifyRazorpay` | `Payment.findOne`, `Order.findById`, Razorpay `payments.fetch`, conditional updates |
| GET | `/order/delivery` | public | `deliveryPolicy` | none |
| GET/POST | `/order/userorders` | user | `userOrders` | `countDocuments` + `find`, populating payments and products |
| GET/POST | `/order/list` | admin | `allOrders` | Same, over all orders |
| POST | `/order/status` | admin | `updateStatus` | `findById`, then a conditional `findOneAndUpdate` |
| POST | `/order/delete` | admin | `deleteOrder` | Restock, `deleteMany` on payments, `deleteOne` |
| GET/POST | `/order/dashboard` | admin | `getDashboardStats` | Four aggregations over **all** orders and payments |
| GET/POST | `/order/maintenance/release-expired` | `Bearer CRON_SECRET` | `releaseExpiredOrders` | Payment jobs |
| GET | `/product/list` | public | `listProducts` | `countDocuments` (twice for a search) + `find` with no projection |
| POST | `/product/single` | public | `singleProduct` | `findById` |
| POST | `/product/add`, `/product/update`, `/product/discount`, `/product/remove`, `/product/delete` | admin | product controller | SKU check with `find`, `create` or `save`, hard delete |
| GET/POST | `/product/insights[/:productId]` | admin | `getProductInsights` | One aggregation (`$lookup` per order) + two review queries |
| POST | `/upload/images` | admin | inline | FTP upload |
| GET/POST/PUT/DELETE | `/category`, `/category/:id` (+ aliases `/list`, `/add`, `/update`, `/delete`) | public read, admin write | category controller | Unbounded `find`; `updateMany` on products when a category is renamed |
| POST | `/cart/get`, `/cart/add`, `/cart/update` | buyer | cart controller | `Product.findById`; read and update `User.cartData` |
| GET | `/review/product/:productId` | public | `getProductReviews` | `find` with skip/limit + an aggregation |
| GET | `/review/my-review/:productId` | user | `getUserReview` | `findOne` |
| POST | `/review/add`, `/review/delete`; DELETE `/review/:id` | user | review controller | |
| GET/POST | `/review/mail-action` | token in the link | review controller | |
| GET/POST | `/review/admin/list`, `/review/admin/update-status` | admin | review controller | 5 × `countDocuments` + `find` (`review.controller.ts:312-316`) |
| GET | `/payment/list`, `/payment/admin/all` | admin | `getAllPayments` | `countDocuments` + `find` + populate + an aggregation |
| GET | `/payment/order/:orderId`, `/payment/:paymentId` | user (owner or admin) | payment controller | |
| POST | `/user/register`, `/user/login`, `/user/admin`, `/user/logout`, `/user/password/*`, `/user/2fa/*` | public or user | user controller | |
| GET/PUT/POST | `/user/profile[/:id]`, `/user/update-profile` | user (owner or admin) | | |
| GET/POST | `/user/wishlist*`, `/user/addresses*` | buyer | account controller | |
| GET/POST/DELETE | `/user/all`, `/user/create`, `/user/update-user`, `/user/role`, `/user/delete`, `/user/:id` | admin | | `/user/all`: unanchored regex on name and email |
| GET, PUT | `/content/:key` | public read, admin write | content controller | |
| POST | `/newsletter/subscribe` | public | inline | upsert |
| GET | `/` | public | health text, with no database check | |

### 1.4 Data model

| Entity | Storage | Key relations | Indexes |
|---|---|---|---|
| **Product** | `products` | `category` is a **string** (the category name), not a reference. Variants, attributes and `sizeStock` are embedded. | Single-field: `name`, `price`, `category`, `stock`, `bestseller`, `date`. Also: `date:-1` (a duplicate), text(`name,description,category`), `{category,price}`, `{attributes.name,attributes.values}`, `{variants.sku}` (`src/models/product.model.ts:135-184`) |
| **Variant** | Embedded in Product (`variants[]`) | The label is the option values joined by `" / "` | Via `variants.sku` |
| **Inventory** | Fields on Product: `stock`, `sizeStock` (a Map), `variants[].stock` | No separate collection and no reservation table: the unpaid orders themselves are the reservations | none |
| **Category** | `categories` | Products refer to it by name or slug | `slug`, `name` (`category.model.ts:27,35`) |
| **Cart** | `User.cartData` (`{ productId: { label: qty } }`) | On the user document | none |
| **Order** | `orders` | `userId` → User. `items[].productId` → Product. Each line keeps a snapshot of price, name and image. | `{userId,createdAt}`, `{fulfillmentStatus,createdAt}`, `{paymentStatus,createdAt}`, `items.productId`, `razorpayOrderId` **unique**, `idempotencyKey` **unique sparse**, partial `{reservationExpiresAt}` (`order.model.ts:331-340`). **None on `shippingAddress.email` or `shippingAddress.phone`.** |
| **Payment** | `payments` (one per Razorpay order) | `orderId`, `userId`; `attempts[]` holds the history | `razorpayOrderId` **unique**, `razorpayPaymentId` (**not** unique), `{status,lastReconciledAt}`, and others (`payment.model.ts:206-213`) |
| **WebhookEvent** | `webhookevents` (a permanent audit log) | `paymentRecordId`, `orderId` | `{provider,eventId}` **unique** |
| **User** | `users` | Wishlist (references), addresses, `cartData`, 2FA | `email` unique partial, `mobile` unique partial |
| Others | Review, TokenBlacklist (TTL), RateLimitHit (TTL), JobLock, Otp, PasswordReset, SiteContent, Newsletter | | |

### 1.5 Where the Next.js apps fetch data

**Storefront.** Server Components. Public reads are cached with `cacheLife("minutes")`; signed-in reads use `no-store`.

| Page | Rendering | Backend calls |
|---|---|---|
| `/` | Server Component, cached | `GET /product/list?bestseller=true&page=1&limit=12&sort=newest`, `GET /product/list?page=1&limit=10&sort=newest` |
| Layout header | Cached | `GET /category?root=true`, `GET /user/profile` |
| `/products` | Server, with Suspense | `GET /product/list?page=N&limit=9&sort=…`, **plus two price-bound queries and one count query per category**, plus `/content/product-listing` and `/product/facets` (**404: not implemented**) (`storefront: src/lib/catalog-api.ts:49-94,219-231`) |
| `/products/[id]` | `generateStaticParams` for the 20 newest, others on demand, cached | `POST /product/single`, `GET /review/product/:id`, a related-products list; `GET /review/my-review/:id` (`no-store`) |
| `/brands` | Server | `GET /category?root=true`, then **one `/product/list` per category** (`catalog-api.ts:239-253`), and `/content/brands` (**the backend has no validator for this key, so it returns 404**) |
| `/cart`, `/checkout` | Server + a client form | `POST /cart/get`, `/cart/update`, `/order/delivery`, `/user/profile`, `/order/userorders`, `/user/addresses` |
| `/checkout/success`, `/account/orders/[n]` | Server, `no-store` | `GET /order/userorders?limit=50`, then finds the order by searching that list (`storefront: src/lib/order-api.ts:67-77`). This fails for orders older than the latest 50. |
| `/account/*` | Server, `no-store` | Profile, orders, addresses, wishlist |
| Header search | n/a | The form submits to **`/search`, which does not exist** (`storefront: src/components/layout/SiteHeader.tsx:48-57`; there is no `src/app/search`) |

**Admin.** Every page fetches client-side with `useEffect` + axios, with no caching.
- The dashboard pulls **up to 1,000 orders in 10 requests, and up to 500 full products** (`admin: src/app/dashboard/page.tsx:72-99`).
- `/list` and `/categories` call `GET /product/list` with no parameters, which triggers the 500-product legacy mode.
- `/list/edit/[id]` loads the whole 500-product list and searches it for the product being edited (`admin: src/app/list/edit/[id]/page.tsx:170-185`).

### 1.6 Request + checkout flow

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser
    participant N as Next.js storefront (server)
    participant A as Express API
    participant DB as MongoDB
    participant R as Razorpay

    B->>N: Pay (Server Action placeOrder, Idempotency-Key)
    N->>A: POST /api/v1/order/checkout {items[productId,size,qty], address}
    Note over A: apiLimiter (keyed on IP = the Next server's IP!) → authUser (blacklist + user lookup) → checkoutLimiter (per user) → schema
    A->>DB: Order.findOne(idempotencyKey): replay if found
    A->>DB: Product.find(ids): prices from DB, totals in paise
    A->>R: orders.create(amount paise, INR, receipt=orderId) (retry ×2, 15 s timeout)
    A->>DB: TXN: conditional $inc stock per product · Order(Pending/Unpaid, reservationExpiresAt +30m) · Payment(Initiated)
    A-->>N: {razorpay order id, amount, key}
    N-->>B: open Razorpay Checkout
    B->>R: pay
    R-->>B: {razorpay_order_id, payment_id, signature}
    B->>N: Server Action verifyRazorpayPayment
    N->>A: POST /order/verifyRazorpay
    A->>A: HMAC(order_id|payment_id) timingSafeEqual, ownership check
    A->>R: payments.fetch → amount/currency/order match → capture if authorized
    A->>DB: Payment Initiated→Success (conditional), THEN Order Pending→Placed/Paid (conditional, separate write) · clear cart lines
    R--)A: webhook payment.captured / order.paid / payment.failed / refund.processed (raw body HMAC)
    A->>DB: WebhookEvent claim (unique eventId) → same settle path (idempotent)
    loop every 5 min (lease lock)
        A->>R: reconcile Initiated/Failed payments (2 min to 3 days old)
        A->>DB: cancel expired unpaid orders (after asking Razorpay) and release stock once
    end
    Note over A: No notification step: no confirmation email/SMS is sent on payment
```

---

## 2. Scorecard

| Area | Rating | Reason |
|---|---|---|
| API architecture | **Needs work** | Consistent response envelope and central error handling. But business logic lives in controllers of 800–1,000 lines, reads are exposed as POST, there are many alias routes, and there are no request IDs and no helmet. |
| Product APIs & pagination | **Needs work** | Offset pagination with no sort tiebreaker. Full documents returned (no projection, not `lean`). An unpaginated 500-item default that the admin depends on. A count on every request, unindexed regex search, and no HTTP caching. |
| Transactions (Razorpay) | **Good** | Server-side prices in paise, HMAC checked with a constant-time compare, raw-body webhooks, unique event de-duplication, conditional state transitions, atomic stock decrement, plus reconciliation and expiry jobs. Gaps: refunds owed are only logged, there are no notifications, and there are no integration tests. |
| Security | **Needs work** | The admin API accepts storefront-signed tokens. Admin 2FA is optional. The admin JWT is in `localStorage`. The token blacklist and every rate limit fail open. The README says Atlas is open to `0.0.0.0/0`. |
| Reliability | **Needs work** | Good retries and timeouts on gateway calls, and good job locks. But there is no graceful shutdown, no DB query timeout, and the health check doesn't touch the DB. An admin edit can also overwrite live stock. |
| Performance | **Critical** | The per-IP API rate limit is effectively one global limit, shared by all storefront traffic through one MongoDB document. Every storefront API call comes from the Next.js server. Catalog endpoints also over-fetch. |

---

## 3. Findings

Severity:
- **Critical**: breaks money or security, or takes the site down at modest load.
- **High**: data integrity, or a serious problem at growth scale.
- **Medium**: will hurt at scale, or a defence-in-depth gap.
- **Low**: hygiene.

Rows are in severity order. *New* marks findings added in this revision.

| ID | Sev | Area | File:line | Problem | Impact (what breaks, at what scale) | Recommended fix |
|---|---|---|---|---|---|---|
| F1 | **Critical** | Performance / availability | `src/app.ts:91`, `src/middlewares/rateLimiter.middleware.ts:48-57`, `src/utils/mongoRateLimitStore.ts:35-49`; `storefront: src/lib/buyer-api.ts:30-58`, `src/app/actions/checkout.ts` | `apiLimiter` (600 requests / 15 min) is keyed on `req.ip` and runs before auth. Every storefront request reaches the API from the **Next.js server** (Server Components, plus Server Actions for cart, checkout and verify), so all shoppers share the Next server's egress IP(s). With the Mongo store (the production default), every one of those requests also runs a `findOneAndUpdate` on **the same `api:<ip>` document**. | About 0.67 requests/s for the whole storefront. A few dozen concurrent shoppers, or a burst of cache misses on `/products`, causes 429s on cart, checkout **and payment verify**. A failed verify is recovered later by the webhook or the reconcile job, but the shopper sees an error. Below the limit, the single hot counter document serialises writes and adds latency to every storefront call. This applies on any host where the Next server's egress IPs are shared (Vercel's are pooled). The exact IPs depend on the deployment: **Unverified**. | Key `apiLimiter` on the verified user id when a token is present. Have the Next server send the real client IP in a header signed with a shared secret, and trust that header only when the signature matches (sketch in §5.1). |
| F2 | **High** | Data integrity / inventory | `src/controllers/product.controller.ts:613-638`; `admin: src/app/list/edit/[id]/page.tsx:170-185` | `updateProduct` always writes the **whole `variants` array, including `stock`** (line 624) and recomputes `product.stock` from it (line 632). The values come from the admin form, as loaded when the page opened, or from the document read at line 544. Checkout decrements stock with `$inc` (`src/utils/inventory.ts:166-170`), which does not change `__v`. Mongoose's version check on a whole-array `$set` therefore cannot detect the conflict. | Any edit of a variant product, even fixing a typo, puts stock back to what it was when the admin opened the page. Units sold in between are "un-sold", which leads to overselling and refunds. The chance grows with sales rate × edit duration. | Never write stock as an absolute value from the general edit form. Either send stock *deltas*, or make stock edits conditional on the value the admin saw (sketch in §5.2). |
| F3 | **High** | Payments / money owed | `src/services/paymentLifecycle.ts:88-110`, `src/services/razorpay.ts:303-307`; nothing outside `models/` and `services/` reads `requiresRefund` or `extraPaymentIds` (checked with grep) | Late payments on cancelled orders set `order.requiresRefund`, and duplicate captures are added to `payment.extraPaymentIds`. Nothing **surfaces** either one: they are only written to logs (`log.error`). | A customer charged twice, or charged for a cancelled order, is not refunded until someone searches the logs. This leads to chargebacks and complaints, and happens with every double payment or late payment. | Add an admin "Refunds owed" query and a dashboard counter (sketch in §5.3). Later, add a server-side refund endpoint (F27). |
| F4 | **High** | Product API performance | `src/controllers/product.controller.ts:507,522` | `Product.find(filter)` runs with **no projection and no `.lean()`**. Every card gets `description` (up to 5,000 chars), all images (up to 30), every variant (each with specs, nutrition, dimensions and more) and all specifications, hydrated as full Mongoose documents. | Payload and CPU grow with catalog richness. A 9-card page can be hundreds of KB, and the admin's 500-item call several MB. Hydrating full documents costs several times the CPU of lean reads. | Add a `CARD_FIELDS` projection and `.lean()` to list endpoints. Return the full document only from product detail. |
| F5 | **High** | Product API / admin correctness | `src/controllers/product.controller.ts:520-533`; `admin: src/app/dashboard/page.tsx:95-99`, `src/app/list/page.tsx`, `src/app/categories/page.tsx`, `src/app/list/edit/[id]/page.tsx:170-185` | With no `page` parameter, `/product/list` returns up to 500 full products. The admin depends on this for the product list, the dashboard and categories, and to **find a single product to edit**. | Above 500 products, products past the cap **cannot be opened in the admin edit page**, and silently disappear from the admin list. Before that, each admin page load moves multi-MB payloads. | Admin: use the paginated list, plus a `GET /product/:id` for the edit page. Backend: make pagination the default, and remove the legacy mode once clients have moved. |
| F6 | Medium (High if `JWT_TOKEN_SECRET` leaks) | Security / auth | `src/middlewares/auth.ts:13-27`, `src/middlewares/adminAuth.ts:9`, `src/controllers/user.controller.ts:155-185`, `src/models/user.model.ts:69-93` | `adminAuth` accepts a token signed with **either** secret. An admin who signs in through the storefront's `/user/login` gets a **7-day** `JWT_TOKEN_SECRET` token, and it works on every admin endpoint. The admin login issues 24 h tokens. | Defeats the separate admin secret and the shorter admin expiry. A leaked storefront secret becomes admin access. | `adminAuth` should verify only with `ADMIN_JWT_SECRET`. `/user/login` should refuse `role: admin` accounts. |
| F7 | Medium | Security | `src/controllers/user.controller.ts:238-283` | 2FA is optional for admins, including the super-admin configured in env. | A stolen admin password is enough to change prices, delete products and read every customer's personal data. | Require 2FA enrolment before an admin token is issued: return a setup-only token first. |
| F8 | Medium | Security | `admin: src/components/Login.tsx:66,106`, `admin: src/context/AdminAuthContext.tsx:87,114` | The admin JWT is stored in `localStorage`. | Any XSS in the admin app (raw `<img>` tags with remote URLs, admin-supplied content) can steal a 24 h admin token. | Store it in an httpOnly cookie set by a Next route handler, as the storefront already does. |
| F9 | Medium | Security / reliability | `src/utils/tokenBlacklist.ts:45-49`, `src/middlewares/rateLimiter.middleware.ts:43` | `isTokenBlacklisted` returns `false` on any DB error (fails open). Every rate limiter, login and 2FA included, sets `passOnStoreError: true`, so they also fail open when the Mongo store errors. | While the DB is having problems, logged-out tokens are accepted again and brute-force limits stop counting. `tokenVersion` still protects against password and role changes. | Fail closed (return 503) for the blacklist and the credential limiters. Keep fail-open only for the general `apiLimiter`. |
| F10 | Medium | Security / infra | `README.md:453` | The deployment checklist says to allow `0.0.0.0/0` in Atlas network access. The actual Atlas configuration is **Unverified**. | The database is reachable from the whole internet, protected only by credentials. | Use Render's static outbound IPs or private networking, with an Atlas IP allow-list. |
| F11 | Medium | Pagination correctness | `src/controllers/product.controller.ts:437-444,483` | Sorts are `{price}` or `{date}`, with **no unique tiebreaker**. Products created in bulk share a `date`, and many share a `price`. | When sort keys are equal, MongoDB's order across `skip` pages isn't stable, so items can repeat or vanish between pages. This shows on price sorts straight away. | Append `_id` to every sort (`{ price: 1, _id: 1 }`), and add matching compound indexes. |
| F12 | Medium | Pagination cost | `src/controllers/product.controller.ts:488-507`, `src/utils/validate.ts:198-205` | Offset pagination (`skip`), with no upper bound on `page` (only `limit` is capped, at 100), plus `countDocuments` on every request. A search runs **two** counts: text first, then the regex fallback. | Deep pages cost O(skip). The counts scan the matching index range on every request. Fine at hundreds of products; noticeable at tens of thousands, or when crawlers request `?page=500`. | Keyset (cursor) pagination for storefront browsing. Cache counts per filter (e.g. 60 s), or fetch `limit+1` rows and return `hasNextPage` instead of a total. |
| F13 | Medium | Search / indexing | `src/controllers/product.controller.ts:495`; `src/controllers/order.controller.ts:476-485`; `src/controllers/payment.controller.ts:39`; `src/controllers/user.controller.ts:676-677`; `src/controllers/category.controller.ts:32-33` | The fallback product search is an **unanchored, case-insensitive regex** on `name`, which cannot use the `name` index. Admin order search matches `shippingAddress.email` and `shippingAddress.phone`, which have no indexes. Payment search uses an unanchored regex on `razorpayOrderId`. User search uses a regex on name and email. | Each of these is a collection scan, run on every search. Cost grows linearly with collection size: noticeable from about 50k orders. A misspelled search also pays for both counts. | Products: Atlas Search, or anchored prefix matching with collation indexes. Ids, emails and phones: exact or prefix matching, with indexes on `shippingAddress.email` and `shippingAddress.phone`. |
| F14 | Medium | Index design | `src/models/product.model.ts:135-184` | There are 11 indexes on `products`. `date` is indexed twice (field-level and line 182). `stock` is indexed, and it changes on every checkout. There is no compound index for the combinations actually queried: `{category, date}`, `{bestseller, date}`, `{category, price, _id}`. | Every checkout's `$inc` also has to update the `stock` index. Category + newest, the default storefront sort, needs an in-memory sort or a filtered scan of the `date` index. | Drop the duplicate `date` index and the `stock` index. Add `{category:1, date:-1, _id:-1}`, `{bestseller:1, date:-1, _id:-1}` and `{category:1, price:1, _id:1}`. Confirm with `explain` (§6). |
| F15 | Medium | Caching / CDN | `src/routes/product.routes.ts:14`; the only `Cache-Control` headers are `no-store` at `review.controller.ts:125,146` | Product detail is `POST /product/single`. No public GET sends `Cache-Control`, and there is no Redis. The storefront's `"use cache"` is the only cache (per Next instance, minutes long). Admin edits never invalidate it: no code calls `revalidateTag('catalog')`, and the storefront's only `updateTag` calls are for reviews. | Responses can't be cached by a CDN or browser, and every Next cache miss hits Mongo. After an admin price change, the storefront shows the old price for up to the cache lifetime. Checkout still charges the DB price, so customers see a price mismatch. | Add `GET /product/:id`. Send `Cache-Control: public, s-maxage=60, stale-while-revalidate=300` on catalog GETs (Express already emits weak ETags). Add a signed revalidate webhook from the API to Next (`revalidateTag('catalog')`) on product, category and content writes. |
| F16 | Medium | N+1 (HTTP level) | `storefront: src/lib/catalog-api.ts:90-94,219-231,239-253` | `/products` makes one count request per category that lacks `productCount`, plus two price-bound requests. `/brands` makes one `/product/list` request per category. | With 30 categories, one uncached `/brands` render makes 31 API calls. Together with F1, a single page can use up much of the shared rate limit. | Add `GET /category?withCounts=true` (one `$group` aggregation), and a `/product/facets` endpoint that returns price bounds and counts in one aggregation. |
| F17 | Medium | Admin performance | `src/controllers/order.controller.ts:659-708`; `admin: src/app/dashboard/page.tsx:72-84` | The dashboard endpoint runs four whole-collection aggregations per load. The admin UI *also* downloads up to 1,000 orders (10 × 100, each populated with payments and products) to compute its charts in the browser. | Cost grows linearly with order count on every dashboard view. At 100k orders: several seconds per load and significant Atlas CPU. | Use only the aggregation endpoint. Back it with a daily `order_stats` rollup (or a `$merge` materialised view), and index `createdAt` for range queries. |
| F18 | Medium | Reliability | `src/server.ts:44-62` (no handlers) | No `SIGTERM` handling, so Render deploys kill in-flight requests. No `unhandledRejection` or `uncaughtException` handlers. No `server.close()` or `mongoose.disconnect()`. | A deploy mid-checkout can drop the response after the Razorpay order and the DB transaction have committed. The shopper retries and the Idempotency-Key replays the order, so this is mostly safe. Webhooks and jobs cut off mid-run rely on lease expiry. | Call `server.close()` with a drain timeout, stop the job timer, then disconnect from Mongo. Log and exit on fatal errors. |
| F19 | Medium | Reliability | `src/db/MongoDB.ts:24-26` | No `maxTimeMS`, `socketTimeoutMS` or pool settings. | One slow regex scan (F13) holds a pooled connection for as long as it runs. Under load the pool (default 100) fills up and every request queues behind it. | Set `maxTimeMS` globally through a Mongoose plugin, about 5 s for user-facing reads. Set `maxPoolSize` explicitly. |
| F20 | Medium | Reliability / product | `src/services/paymentLifecycle.ts` (no mail calls); `src/utils/mailService.ts` | No order confirmation, payment-failure or shipping notification is sent, and there is no queue to send one from. | Customers get no receipt and support load rises. After a missed verify (F1), the shopper can't tell whether they paid. | Add an outbox collection, written in the same update as `Pending→Placed`. Drain it from the existing job runner (or BullMQ + Redis) to send email or SMS. |
| F21 | Medium | Observability | `src/app.ts:86-88` | No request IDs, access log, metrics or error tracker. The health check `GET /` doesn't touch the database. | A shopper's failed checkout is hard to trace across Next → API → Razorpay. Render keeps routing traffic to an instance whose DB connection is dead. | Add a request-ID middleware (passed to the logger as a child field), pino-http, a `/healthz` that pings Mongo, and Sentry or similar. |
| F22 | Medium | Upload pipeline | `src/routes/upload.routes.ts:13-16`; `src/utils/mediaStorage.ts:67-104` | Up to 10 × 5 MB is held in memory per request. Each request opens a new FTP(S) connection and uploads the files one after another. Originals are stored without resizing. | A 50 MB memory spike per upload request, and slow uploads. `next/image` on the storefront does the resizing, but the Next image optimizer fetches multi-MB originals from Hostinger on every cache miss. | Stream to S3- or R2-compatible object storage, or use presigned direct uploads. Generate a few sizes on upload, or put an image CDN in front. |
| F23 | Low | Inventory semantics | `src/utils/inventory.ts:143-148` | Every checkout runs `updateMany({stock:{$exists:false}}, {$set:{stock:50}})`, so any product missing `stock` gets 50 units invented. | Phantom stock on legacy products, plus an extra write on every checkout. | Run a one-off backfill (in the style of `services/backfills.ts`) and remove this from the hot path. |
| F24 | Low | Inventory rules | `src/utils/productVariants.ts:322-327,382-386`; not referenced in `src/utils/inventory.ts` or `order.controller.ts` (grep) | Variant `minOrderQty`, `maxOrderQty`, `trackInventory` and `allowBackorder` are validated and stored, but never enforced at checkout. | These admin settings silently do nothing. A "do not track inventory" variant still blocks at 0 stock. | Enforce them in `planStockChanges` and `enrichOrderItems`, or remove them from the admin form. |
| F25 *(new)* | Low | Payments / atomicity | `src/services/paymentLifecycle.ts:125-140`; `src/controllers/order.controller.ts:416-418` | Settling a payment is two separate writes with no transaction: first Payment `Initiated→Success`, then the Order update in `applyPaymentToOrder`. If the process dies between them, the payment is `Success` but the order is still `Pending/Unpaid`. When the shopper's verify call is retried, the shortcut at line 416 answers **"Payment already verified"** and returns that stale unpaid order **without repairing it**. The reconcile job skips this case too: it only selects `Initiated` and `Failed` payments (`paymentJobs.ts:63`). | It does repair itself: a webhook retry, or the expiry job's `paidAtGateway` (`paymentJobs.ts:90-95`), calls `markPaymentSucceeded` again, which reapplies the order update. That can take up to the payment window plus 5 minutes (about 35 minutes by default). Meanwhile the shopper sees a paid checkout with an unpaid order. This needs a crash at exactly that moment, so it is rare. | In the line-416 shortcut, call `markPaymentSucceeded(payment._id, …)` (idempotent) before responding. Optionally, have reconcile also select records that are `Success` while their order is `Unpaid`. |
| F26 | Low | Payments hygiene | `src/models/payment.model.ts:211` | The `razorpayPaymentId` index is not unique. This is safe today, because settlement is keyed on the unique `razorpayOrderId` and checks `entity.order_id`. | Defence in depth only. | Make it `unique`, keeping the existing partial filter. |
| F27 | Low | Refunds | `src/services/razorpay.ts:20-21`; `src/controllers/order.controller.ts:600-601`; `src/controllers/webhook.controller.ts:147` | There is no server-side refund API. Refunds are issued in the Razorpay dashboard and recorded by the `refund.processed` webhook. `refund.failed` is not handled. | Refunds aren't tied to an admin user in the app's audit trail, and a failed refund leaves no trace in the app. | Add an admin-only refund endpoint: idempotent (via the Razorpay receipt and notes) and recorded. Handle `refund.failed`. |
| F28 *(new)* | Low | Audit trail | `src/controllers/order.controller.ts:750-751` | `deleteOrder` hard-deletes the order's Payment records, including their `attempts[]` history (failed payment attempts with Razorpay's error codes). Only `WebhookEvent` rows survive. | The history of failed attempts on abandoned or test orders is lost, which matters for fraud and dispute investigation. Paid and refunded orders are already protected (lines 729-740). | Soft-delete (`deletedAt`), or move the payment record into an archive collection instead of deleting it. |
| F29 *(new)* | Low | Reporting correctness | `src/controllers/order.controller.ts:674-684` vs `:660` | The `monthlySales` revenue filter only excludes `fulfillmentStatus: 'Cancelled'`. It therefore counts **unpaid** `Pending` orders that are still in their payment window, and **refunded** orders that weren't cancelled. `totalRevenue` uses the stricter `revenueMatch`. | The monthly chart overstates revenue and disagrees with the total revenue tile. | Reuse `revenueMatch` in the monthly aggregation. |
| F30 *(new)* | Low | Security | `src/controllers/user.controller.ts:158-168` | `login` returns straight away when the email is unknown, but runs a bcrypt compare (~50–100 ms) when the email exists. | Account enumeration by timing, which helps credential-stuffing target real accounts. The response text is already uniform. | When the user isn't found, compare against a dummy bcrypt hash anyway. |
| F31 *(new)* | Low | Config / environments | `src/constant.ts:1`, `src/db/MongoDB.ts:11-22` | The database name `ecommerceDB` is hardcoded and forced onto any `MONGODB_URI`. Dev, staging and production can only be separated by using different clusters. | Pointing a local `.env` at the production cluster (one wrong copy-paste) writes dev and test data into the production database. | Read the database name from the URI or a `DB_NAME` env var. Refuse to start with `NODE_ENV!=='production'` and a `rzp_live_` key, or the reverse. |
| F32 | Low | API design | `src/routes/*.ts`, `src/app.ts:65-70,96` | Several reads are exposed as POST (`/cart/get`, `/product/single`, `/order/list`, `/order/dashboard`). There are many aliases: 4 checkout routes, 3 webhook paths, 2 product-delete routes. The root `/checkout` sits outside `/api/v1`. `listProducts` returns two different payload shapes (`product.controller.ts:511-513`). | Reads can't be cached; there is more surface to secure and rate-limit; clients get confused. | Standardise on REST verbs, and deprecate the aliases with a sunset date. |
| F33 | Low | Layering | `src/controllers/product.controller.ts` (1,042 lines), `user.controller.ts` (867), `order.controller.ts` (786) | Validation, business rules and data access live in controllers; only payments have a service layer. Product bodies are validated inside the controller rather than by `schemas.ts` (`product.routes.ts:8`). | Checkout and product rules are hard to unit-test without HTTP, and logic gets duplicated: the pricing rules are mirrored in the storefront's `lib/catalog.ts`. | Extract `catalogService`, `orderService` and `inventoryService`, and keep the controllers thin. |
| F34 | Low | Security headers | `src/app.ts` | No `helmet`, although the API serves an HTML page (`/review/mail-action`). | That page has no CSP or `frame-ancestors` protection. | `app.use(helmet())`. |
| F35 | Low (but blocks safe change to payments) | Tests | `test/*.test.ts` | Only pure functions are tested. Nothing covers the checkout transaction, settling twice, verify/webhook races, the stock race, or expiry and reconcile against a real Mongo. | Regressions in the most valuable code path would ship unnoticed. | Add integration tests with `mongodb-memory-server` (replica-set mode) and a stub of the Razorpay SDK. |
| F36 | Low | Admin bug (Unverified) | `admin: src/components/dashboard/RestockModal.tsx:93-105`; `src/app.ts:73`, `src/routes/product.routes.ts:10` | Restock for products without variants posts **multipart** FormData to `/product/update`, which only has a JSON body parser. | Restock probably fails with "Invalid Product ID" because the body arrives empty. Not run. | Send JSON. |
| F37 | Low | Storefront gaps | `storefront: src/components/layout/SiteHeader.tsx:48-57`, `src/lib/catalog-api.ts:8,362`, `src/lib/order-api.ts:67-77`; `src/controllers/content.controller.ts:101-103` | There is no `/search` page. `/product/facets` and `/content/brands` don't exist on the API. Order lookup searches only the latest 50 orders. | Search is broken, every listing render produces 404 noise, and older orders can't be viewed. | Implement the endpoints, and add an owner-scoped `GET /order/:id`. |

**What is already done well (verified in this pass):**
- **Prices** come from the database, in integer paise (`order.controller.ts:134-162,321-329`). The client sends only product ids, options and quantities. Quantity is capped at 99 per line and at 50 lines (`schemas.ts:106,115`).
- **Razorpay order** is created server-side with `amount` in paise, `currency: INR`, and `receipt` set to the internal order id. The amount and currency are checked after creation (`order.controller.ts:338-346`).
- **Signature check:** HMAC-SHA256 of `order_id|payment_id` with the key secret, compared with `timingSafeEqual` after a hex-format check (`services/razorpay.ts:59-70`). There is no bypass. Ownership and the Razorpay order binding are checked before settling (`paymentVerification.middleware.ts:36-48`).
- **Webhook raw body:** webhooks are registered with `express.raw` **before** `express.json` and verified against the raw bytes with `RAZORPAY_WEBHOOK_SECRET` (`app.ts:65-70`, `paymentVerification.middleware.ts:66-94`).
- **Webhook idempotency:** events are de-duplicated by a unique `eventId`. A failed or abandoned claim is taken over by the retry (`webhook.controller.ts:63-78`).
- **Verify vs webhook vs double-click:** every path converges on `settleRazorpayPayment`, which uses only conditional transitions (`paymentLifecycle.ts:58-149`). A second capture is detected and recorded rather than settling twice (`razorpay.ts:303-307`).
- **Stock:** decremented in one conditional `$inc` per product (`stock >= qty`, plus per-size and per-variant conditions), inside a transaction (`inventory.ts:156-176`). Reservation is the unpaid order, held for 30 minutes. Stock is released exactly once via the `stockReleased` flag (`inventory.ts:209-259`).
- **Reconciliation and expiry jobs** run under lease locks and ask Razorpay before cancelling (`paymentJobs.ts:89-95`). Late authorized payments are captured.
- **Checkout idempotency:** a per-user idempotency key with a unique index, including recovery from a race (`order.controller.ts:314-317,386-391`).
- **Logs and audit rows** store ids and amounts only, never full payloads or card data (`webhook.controller.ts:213-223`).
- **Error handling** is centralised. Production 5xx responses hide internal messages (`error.middleware.ts:64-70`).
- **Secrets:** `.env` is gitignored and was never committed (`git log --all -- .env*` is empty). The local `.env` uses `rzp_test_` keys.

---

## 4. Top 10 fixes in priority order

### Quick wins (< 1 day each)

| # | Fix | Findings | Effort |
|---|---|---|---|
| 1 | Re-key the general rate limit: per verified user, or per client IP forwarded and signed by the Next server | F1 | 0.5 day (API) + 1 h (storefront header) |
| 2 | Stop absolute stock writes from the product edit form (deltas or compare-and-set) | F2 | 1 day (API + admin form) |
| 3 | "Refunds owed" admin query plus a dashboard badge for `requiresRefund` / `extraPaymentIds`; repair the order in the verify shortcut | F3, F25 | 0.5 day |
| 4 | Harden admin auth: `adminAuth` accepts only `ADMIN_JWT_SECRET`, `/user/login` refuses admins, the blacklist and credential limiters fail closed | F6, F9 | 2–3 h |
| 5 | List endpoints: card projection and `.lean()`; `_id` tiebreaker on every sort; compound indexes fixed and duplicates dropped | F4, F11, F14 | 0.5–1 day |
| 6 | Operational safety: graceful shutdown, `maxTimeMS` and pool config, a DB-aware `/healthz`, request IDs | F18, F19, F21 | 0.5–1 day |

### Larger refactors

| # | Fix | Findings | Effort |
|---|---|---|---|
| 7 | Cacheable catalog: `GET /product/:id`, `Cache-Control` on public GETs, a revalidate webhook from the API to Next on admin writes, `/category?withCounts`, `/product/facets` | F15, F16, F37 | 2–3 days |
| 8 | Move the admin off the 500-product legacy mode (paginated list, `GET /product/:id` for edit); run the dashboard on aggregations and rollups only | F5, F17 | 2–3 days |
| 9 | Integration tests for checkout → verify/webhook → expiry/reconcile, and for the stock race | F35 | 2–3 days |
| 10 | Mandatory admin 2FA; admin session in an httpOnly cookie; order notifications via an outbox drained by the job runner | F7, F8, F20 | 3–4 days |

**Next tier:**
- Keyset pagination and Atlas Search (F12, F13): 3–5 days.
- Object storage for images (F22): 1–2 days.
- A server-side refund endpoint and `refund.failed` handling (F27): 1–2 days.
- Under 1 hour each: F29, F30, F34.

---

## 5. Code sketches for the top 3 fixes

*Suggestions only; nothing here has been applied.*

### 5.1 Rate limit per user / real client (F1)

```ts
// src/middlewares/rateLimiter.middleware.ts
import crypto from 'crypto';
import { verifyAnyToken } from './auth.js';
import { extractToken } from '../utils/tokenBlacklist.js';

// The Next.js server signs the shopper's IP: X-Client-IP + X-Client-IP-Sig = HMAC(INTERNAL_PROXY_SECRET, ip)
const forwardedClientIp = (req: Request): string | null => {
    const ip = req.get('x-client-ip');
    const sig = req.get('x-client-ip-sig');
    const secret = process.env.INTERNAL_PROXY_SECRET;
    if (!ip || !sig || !secret || !/^[0-9a-f]{64}$/i.test(sig)) return null;
    const expected = crypto.createHmac('sha256', secret).update(ip).digest();
    return crypto.timingSafeEqual(expected, Buffer.from(sig, 'hex')) ? ip : null;
};

const apiKey = (req: Request): string => {
    const token = extractToken(req);
    if (token) {
        try {
            // Signature check only (no DB): forged ids can't spread load across buckets
            const { id } = verifyAnyToken(token);
            if (id) return `user:${id}`;
        } catch { /* fall through to IP */ }
    }
    return `ip:${ipKeyGenerator(forwardedClientIp(req) ?? req.ip ?? '')}`;
};

export const apiLimiter = makeLimiter({
    name: 'api',
    windowMs: 15 * 60 * 1000,
    limit: Number(process.env.API_RATE_LIMIT || 600),
    message: 'Too many requests. Please slow down.',
    keyGenerator: apiKey,
});
```

```ts
// storefront: src/lib/buyer-api.ts (and the catalog-api fetch helper): add to outgoing headers
import { headers } from 'next/headers';
const ip = (await headers()).get('x-forwarded-for')?.split(',')[0]?.trim() ?? '';
const sig = createHmac('sha256', process.env.INTERNAL_PROXY_SECRET!).update(ip).digest('hex');
// fetch(url, { headers: { token, 'x-client-ip': ip, 'x-client-ip-sig': sig } })
```

Cached catalog reads (`"use cache"`) run outside any request. Send them without a client IP, under their own generous `internal` bucket keyed on the signing secret, so that cache refills never use up shoppers' quota. Spreading keys across users and IPs also removes the single hot counter document.

### 5.2 No lost stock updates on product edit (F2)

The admin form sends, for each variant, the stock value it *loaded* (`stockSeen`) alongside the new value. The server applies only the difference, atomically, and saves everything else without touching stock:

```ts
// src/controllers/product.controller.ts: inside updateProduct, replacing the blanket variants/stock write
type StockEdit = { label: string; stock: number; stockSeen: number };

const stockEdits: StockEdit[] = (sentVariants ?? [])
    .map((v: any) => ({ label: v.label, stock: Number(v.stock), stockSeen: Number(v.stockSeen) }))
    .filter((e) => Number.isInteger(e.stock) && Number.isInteger(e.stockSeen) && e.stock !== e.stockSeen);

// 1. Save non-stock fields: keep each variant's *current* DB stock, not the form's
const current = await Product.findById(product._id).select('variants.label variants.stock').lean();
const liveStock = new Map(current?.variants?.map((v) => [v.label, v.stock]) ?? []);
product.variants = variants.map((v) => ({ ...v, stock: liveStock.get(v.label) ?? v.stock })) as any;
product.stock = [...liveStock.values()].reduce((a, b) => a + (b ?? 0), 0);
await product.save();

// 2. Apply the admin's intended change as a delta, atomically, alongside concurrent checkouts
for (const [i, e] of stockEdits.entries()) {
    const delta = e.stock - e.stockSeen;
    const res = await Product.updateOne(
        { _id: product._id, variants: { $elemMatch: { label: e.label, stock: { $gte: Math.max(0, -delta) } } } },
        { $inc: { [`variants.$[v${i}].stock`]: delta, stock: delta } },
        { arrayFilters: [{ [`v${i}.label`]: e.label }] }
    );
    if (res.modifiedCount !== 1) throw new ApiError(409, `Stock for "${e.label}" changed while you were editing; reload and try again`);
}
```

Apply the same pattern to `stock` and `sizeStock` on products without variants. Steps 1 and 2 should share a transaction session when one is available, as `createOrderWithStock` does. There is still a small gap between the `findById` and the `save()` in step 1. Closing it fully means `save()` must not write `variants[].stock`: build the `$set` for the variant fields explicitly instead.

### 5.3 Surface refunds owed (F3), plus the verify repair (F25)

```ts
// src/controllers/order.controller.ts
const refundsOwed = asyncHandler(async (_req, res) => {
    const [lateOrders, duplicatePayments] = await Promise.all([
        Order.find({ requiresRefund: true })
            .select('razorpayOrderId grandTotal cancellationReason cancelledAt shippingAddress.email userId')
            .sort({ cancelledAt: -1 }).limit(200).lean(),
        Payment.find({ 'extraPaymentIds.0': { $exists: true } })
            .select('orderId razorpayOrderId razorpayPaymentId extraPaymentIds amount updatedAt')
            .sort({ updatedAt: -1 }).limit(200).lean(),
    ]);
    res.json(new ApiResponse(200, { lateOrders, duplicatePayments },
        'Payments that must be refunded from the Razorpay dashboard'));
});

// src/routes/order.routes.ts
router.route('/refunds-owed').get(adminAuth, refundsOwed);

// src/models/order.model.ts / payment.model.ts: keep the query cheap
orderSchema.index({ requiresRefund: 1 }, { partialFilterExpression: { requiresRefund: true } });
paymentSchema.index({ 'extraPaymentIds.0': 1 }, { partialFilterExpression: { 'extraPaymentIds.0': { $exists: true } } });

// getDashboardStats: add  refundsOwed: await Order.countDocuments({ requiresRefund: true })
```

The `refund.processed` webhook already clears `requiresRefund` and moves extra ids to `refundedExtraPaymentIds`, so the list empties itself as refunds are issued.

```ts
// src/controllers/order.controller.ts:416 (F25): finish a half-applied settlement instead of returning a stale order
if (payment.status === 'Success' && payment.razorpayPaymentId === razorpayPaymentId) {
    const { order, payment: fresh } = await markPaymentSucceeded(payment._id, { razorpayPaymentId }); // idempotent
    return respond(200, order, fresh, "Payment already verified");
}
```

---

## 6. Open questions / unverified

1. **Query plans.** Not run (see the header). Run these against a dev copy to confirm F12–F14:
   ```js
   db.products.find({ category: { $in: ['Snacks'] } }).sort({ date: -1 }).skip(0).limit(9).explain('executionStats')
   db.products.find({ price: { $gte: 100, $lte: 500 } }).sort({ price: 1 }).skip(900).limit(9).explain('executionStats')
   db.products.find({ name: { $regex: 'choc', $options: 'i' } }).explain('executionStats')   // expect COLLSCAN
   db.orders.find({ 'shippingAddress.email': 'a@b.com' }).sort({ createdAt: -1 }).explain('executionStats') // expect COLLSCAN
   db.orders.aggregate([{ $group: { _id: '$fulfillmentStatus', n: { $sum: 1 } } }], { explain: true })
   ```
2. **Whether the local `.env` cluster is dev-only.** It points at Atlas `cluster0` with `rzp_test_` keys. Whether production uses a different cluster isn't recorded in the repo (see F31).
3. **F1 severity depends on deployment.** Neither repo records where the storefront is hosted, or how many egress IPs its server-side fetches use.
4. **Atlas network access.** Whether the production cluster really allows `0.0.0.0/0` (F10).
5. **Transactions everywhere.** Whether every environment's Atlas tier supports transactions. If any environment runs a standalone `mongod`, the non-transactional fallback in `createOrderWithStock` and `releaseOrderStock` applies, and a crash mid-way can leave stock decremented without an order.
6. **Razorpay capture settings.** Whether the account is set to auto-capture. The code captures `authorized` payments itself, which is correct either way, but authorized payments older than 3 days are not reconciled (`paymentJobs.ts:24`).
7. **Live keys.** Whether separate live Razorpay keys are configured on the production host. Only `rzp_test_` keys are visible locally, and the code has no test/live switch beyond environment variables.
8. **Admin restock and brands content.** How the multipart restock request behaves at runtime (F36), and whether `/content/brands` exists as a manually seeded document (F37).
9. **Real volumes.** The scale thresholds above are estimates from the schemas, not measurements of real catalog and order volumes.
10. **Uncommitted frontends.** The storefront and admin code is uncommitted. This review reflects the working tree as of the review date.
