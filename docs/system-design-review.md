# System Design & Scalability Review: Urbix e-commerce

*Revision 3, 2026-12-15. Replaces Revision 2 (2026-12-12), which is in git at `ceec3e2:docs/system-design-review.md` and keeps its code sketches for F1, F2, F3 and F25 (§5 there). Scope: `forever-backend` (Express API), `urbix-frontend` (Next.js storefront), `forever-admin` (Next.js admin). Read-only review: no application code was changed.*

Paths without a prefix are in `forever-backend`. Paths starting `storefront:` are in `../urbix-frontend`. Paths starting `admin:` are in `../forever-admin`.

**What is new in this revision**
- **Real numbers.** Collection sizes, indexes and query plans were read from the configured Atlas database. Only read-only commands were used: `estimatedDocumentCount`, `$collStats`, `listIndexes`, and `explain` in `queryPlanner` mode, which plans a query without running it. See §1.
- **New code since Revision 2.** CSV bulk import and export (`productImport.*`, `utils/productCsv.ts`), dummy-catalog scripts, and admin changes (dashboard, orders, CSV modal), reviewed in §4.6.
- **Fresh pass over both Next.js apps.** Every API call each app makes was mapped (§3.2, §3.3).
- **Re-organised by workstream.** §4 groups the weak points by the part of the system you will work on. §5 tracks the status of every Revision 2 finding. §6 is the order to work in.
- **Checks run.** `npm test` passes 94/94 (65 in Revision 2).

---

## 0. Summary

1. **The data is not the bottleneck yet; the design is.** The database holds 1,247 products (2.4 MB), 10 categories, 2 users and 1 order. Everything fits in memory. What will break first is how the apps *talk to* the data:
   - one shared rate-limit bucket for the whole storefront (F1)
   - full-document reads (F4)
   - lists capped at 500 and filtered in the browser (F5, A1–A4)
   - one HTTP call per product (S1, S2)
   - no cache invalidation (F15)
2. **Several limits are already close.** The admin reads at most 500 products (the catalogue is at 1,247 today). Its dashboard reads at most 1,000 orders, and its users page shows at most 20 users. The admin **cannot open products 501–1,247 from the product list or the categories page**. Counts on the products, categories and dashboard pages are already wrong, and only the products page says so.
3. **Payments are well built.** Prices are computed on the server, signatures are checked, webhooks are de-duplicated, state changes are conditional, and reconcile and expiry jobs exist. The open items are the gaps around them: refunds owed are never surfaced (F3), customers get no notifications (F20), and nothing is tested against a real database (F35).
4. **Inventory has three lost-update paths:**
   - The admin edit and restock forms write absolute stock (F2, A6).
   - The storefront cart writes absolute quantities (S5).
   - The guest-cart merge can double quantities (S5).
5. **Next as products, orders and users grow:** missing indexes and in-memory sorts (§1.2), offset pagination, regex search, no Redis or CDN cache, and no background queue.

---

## 1. Measured state of the database

### 1.1 Volumes

| Collection | Docs | Data | Indexes | Notes |
|---|---|---|---|---|
| products | **1,247** | 2.4 MB (avg 2.0 KB, max 4.3 KB) | 12 (1.4 MB) | 1.4 variants per product on average, max 4. 10 categories in use. |
| categories | 10 | — | 3 | |
| users | 2 | — | 3 | No index for the admin list sort or search |
| orders | 1 | — | 12 | |
| payments | 1 | — | **18** | At least 4 are left over from removed fields (below) |
| reviews | 1 | — | 9 | 2 left over (below) |
| webhookevents, ratelimithits, otps, tokenblacklists, … | 0–2 | — | — | |

The cluster is an Atlas replica set, so transactions are available.

**Leftover indexes.** These indexes exist in the database but no current schema defines them, and the model hides or ignores the fields:
- payments: `transactionId_1`, `transactionId_1_paymentProvider_1`, `gatewayPaymentId_1`, `refunds.gatewayRefundId_1`, `paymentMethod_1`, `paymentProvider_1_status_1_lastReconciledAt_1`
- reviews: `isApproved_1`, `approvalToken_1`
- orders: `userId_1`, `fulfillmentStatus_1` and `paymentStatus_1`, which are redundant with the compound indexes that start with the same field

Each one costs a write on every insert and update. Check each against the schema before dropping it (N3).

### 1.2 Query plans (explain, queryPlanner mode)

| Query (as the code builds it) | Winning plan | Verdict |
|---|---|---|
| `/product/list` default, newest | `IXSCAN(date_1) → FETCH → LIMIT` | OK |
| `/product/list?category=X&sort=newest` (storefront default) | `IXSCAN(category_1) → FETCH → **SORT**` | In-memory sort of the whole category (F14) |
| `/product/list?category=X&sort=low-high` | `IXSCAN(category_1_price_1) → LIMIT` | OK |
| `/product/list?bestseller=true` | `IXSCAN(bestseller_1) → FETCH → **SORT**` | In-memory sort (F14) |
| Search fallback `name: /choc/i` | Walks all of `date_1` and fetches every document | Full scan in effect (F13) |
| SKU uniqueness check (`checkSkusAcrossCatalogue`, collation strength 2) | **`COLLSCAN`** | The `variants.sku_1` index has no collation, so it can't be used (N1) |
| CSV import name check (collation strength 2) | **`COLLSCAN`** | Same cause (N1) |
| Admin orders, newest first, no filter | **`COLLSCAN → SORT`** | No `{createdAt:-1}` index (N2) |
| Admin orders, search by `shippingAddress.email` | **`COLLSCAN → SORT`** | F13 |
| Admin users, search by name or email regex | **`COLLSCAN → SORT`** | F13 |

None of these is slow at today's volumes. At 1,247 products a collection scan takes milliseconds. Each one grows linearly with its collection, and the order and user scans grow with every sale and sign-up.

---

## 2. Architecture

### 2.1 Today

```mermaid
flowchart LR
  subgraph Browser
    SB[Shopper browser]
    AB[Admin browser<br/>JWT in localStorage]
  end
  subgraph Storefront["urbix-frontend (Next 16)"]
    RSC[Server Components + Server Actions<br/>'use cache' per instance, minutes]
  end
  subgraph Admin["forever-admin (Next 15)"]
    AC[All pages 'use client'<br/>axios in useEffect, no cache]
  end
  subgraph API["forever-backend (Express 5, Render)"]
    MW[CORS → sanitize → apiLimiter per IP → auth → validate]
    CTRL[Controllers 800–1,050 lines<br/>services only for payments + import]
    JOBS[setInterval 5 min<br/>reconcile + expire, Mongo lease lock]
  end
  DB[(MongoDB Atlas<br/>ecommerceDB)]
  FTP[(Hostinger FTP<br/>product images)]
  RZP[Razorpay]

  SB -->|pages| RSC
  SB -->|login/register only| MW
  RSC -->|all reads/writes<br/>from the Next server IP| MW
  AB --> AC -->|direct, token header| MW
  MW --> CTRL --> DB
  MW -->|rate-limit counters| DB
  CTRL -->|uploads| FTP
  RSC -->|next/image fetches originals| FTP
  CTRL <-->|orders, fetch, capture| RZP
  RZP -->|webhooks| MW
  JOBS --> DB
  JOBS --> RZP
```

**Properties that matter for scaling:**
- **Stateless API.** Sessions are JWTs. Rate limits, job locks and webhook de-duplication live in MongoDB. So the API can run as N instances today.
- **The storefront is a backend-for-frontend.** Every shopper request reaches the API from the Next server, so the API sees few client IPs. That is why F1 matters.
- **The admin talks to the API directly from the browser.** It does no caching and does a lot of work in the browser.
- **MongoDB is also the rate-limit store, the job lock and the webhook log.** Every API request costs at least one extra write (the rate-limit counter) on the same cluster that serves the catalogue and checkout.

### 2.2 Target (what the workstreams below build towards)

```mermaid
flowchart LR
  SB[Shopper] --> CDN[CDN<br/>static + image CDN]
  CDN --> RSC[Storefront Next<br/>shared cache handler, tag revalidation]
  AB[Admin] --> AN[Admin Next<br/>httpOnly cookie via route handler]
  RSC -->|signed client IP / user id| API
  AN --> API
  subgraph API[API instances × N]
    R[thin routes] --> S[catalog / order / inventory / payment services]
  end
  S --> DB[(Mongo primary<br/>+ read pref secondary for admin reports)]
  S --> REDIS[(Redis<br/>rate limits, hot catalog cache, queues)]
  S -->|writes outbox| DB
  W[Worker process<br/>BullMQ: email/SMS, imports, exports, rollups, reconcile] --> REDIS
  W --> DB
  S -->|presigned upload| OBJ[(Object storage R2/S3)]
  OBJ --> CDN
  S -->|revalidateTag webhook| RSC
  S <--> RZP[Razorpay]
```

You don't need all of this at once. §6 gives the order. Redis and a worker become necessary at the point where Mongo-backed rate limits, synchronous imports and exports, and notifications start to hurt. Fix the shape of the APIs first.

---

## 3. Endpoint inventory with scale notes

### 3.1 API (`/api/v1/*` unless noted)

**Legend.** ✅ fine at scale. ⚠️ needs work as data grows. ❌ breaks or is already wrong.

| Area | Endpoint | Auth | Scale note |
|---|---|---|---|
| **Product** | `GET /product/list` (paginated) | public | ⚠️ Full documents, no `.lean()` (F4). `countDocuments` on every call, two for a search (F12). Offset paging with no `_id` tiebreaker (F11). In-memory sort for category and bestseller filters (§1.2). |
| | `GET /product/list` (no `page`: legacy mode) | public | ❌ Capped at 500 full documents. The admin relies on it (F5, A1–A4). |
| | `POST /product/single` | public | ⚠️ A POST read, so no CDN or browser caching (F15). No batch version, so callers fetch one product per request (S2). |
| | `POST /product/add`, `/update`, `/discount`, `/remove`, `/delete` | admin | ❌ `/update` writes absolute stock (F2). ⚠️ The SKU check is a COLLSCAN (N1). Nothing tells the storefront cache (F15). |
| | `POST /product/bulk-upload` | admin | ⚠️ Synchronous, single transaction, one query per product (§4.6, N4–N6) |
| | `GET /product/bulk-export` | admin | ⚠️ Loads the whole catalogue into memory and builds one string (N7) |
| | `GET /product/bulk-template` | admin | ✅ |
| | `GET /product/insights/:id`, `POST /product/insights` | admin | ⚠️ `$lookup` per order with `items.productId` (F17 family) |
| | `GET /product/facets` | — | ❌ **Doesn't exist.** The storefront calls it on every listing render (F37). |
| **Category** | `GET /category`, `/category/list` | public | ⚠️ Unbounded, no product counts, so the storefront counts per category (F16). |
| | `POST/PUT/DELETE /category…` (+ aliases) | admin | ⚠️ A rename runs `updateMany` on products. `category` is a string, not a reference (§4.2). |
| **Cart** | `POST /cart/get`, `/cart/add`, `/cart/update` | buyer | ⚠️ `/update` sets an absolute quantity (S5). The cart lives on the user document. Fine at this size. |
| **Order** | `POST /order/checkout`, `/order/razorpay`, `/payment/checkout`, root `/checkout` | buyer | ✅ Transactional and idempotent. ⚠️ Four aliases for one handler (F32). |
| | `POST /order/verifyRazorpay`, `/payment/verify` | user | ✅. ⚠️ The verify shortcut doesn't repair a half-settled order (F25). |
| | `POST /webhook`, `/order/webhook`, `/payment/webhook` | HMAC | ✅ |
| | `GET/POST /order/userorders` | user | ⚠️ Populates payments and products. No single-order endpoint (S4). |
| | `GET/POST /order/list` | admin | ⚠️ COLLSCAN + SORT with no filter (N2). Unindexed email and phone search (F13). The admin calls it 7–17 times per page (A3, A5). |
| | `GET/POST /order/dashboard` | admin | ⚠️ Whole-collection aggregations on every load. ❌ Its range metrics are missing, so the admin computes them in the browser (A3). |
| | `POST /order/status`, `/order/delete` | admin | ✅. ⚠️ Delete hard-deletes the payment history (F28). |
| | `GET/POST /order/maintenance/release-expired` | CRON_SECRET | ✅ |
| | `GET /order/delivery` | public | ✅ |
| **Payment** | `GET /payment/list`, `/payment/admin/all` | admin | ⚠️ Unanchored regex on `razorpayOrderId` (F13) |
| | `GET /payment/order/:orderId`, `/payment/:paymentId` | owner or admin | ✅ |
| **Review** | `GET /review/product/:id` | public | ✅ Indexed. ⚠️ The storefront fetches it to price cart lines (S2). |
| | `GET /review/admin/list` | admin | ⚠️ 5 × `countDocuments` per call. The admin sorts in the browser (A7). |
| | `add`, `delete`, `my-review`, `mail-action`, `admin/update-status` | various | ✅ |
| **User** | `register`, `login`, `admin`, `logout`, `password/*`, `2fa/*` | public or user | ⚠️ Fail-open limiters (F9). Timing leak on login (F30). Admin 2FA is optional (F7). |
| | `GET /user/profile` | user | ⚠️ Called on **every** storefront page render for signed-in users (S1) |
| | `wishlist*`, `addresses*` | buyer | ⚠️ The wishlist is unpaginated and populated (S6) |
| | `GET /user/all` | admin | ❌ The admin sends no `page`, so it only ever sees 20 users (A4). Regex COLLSCAN (F13). |
| | `create`, `update-user`, `role`, `delete`, `DELETE /:id` | admin | ✅ |
| **Other** | `POST /upload/images` | admin | ⚠️ 10 × 5 MB in memory, sequential FTP, no resizing (F22) |
| | `GET/PUT /content/:key` | public or admin | ❌ `/content/brands` and `/content/product-listing` return 404 (F37) |
| | `POST /newsletter/subscribe` | public | ✅ |
| | `GET /` | public | ⚠️ Health check without a DB ping (F21) |

**Missing endpoints the clients need:**
- `GET /product/:id` (cacheable)
- `POST /product/by-ids` (batch, card fields only)
- `GET /product/facets`
- `GET /category?withCounts=true`
- `GET /order/my/:ref` (single order, owner only)
- `GET /session` (profile, cart count and wishlist ids in one call)
- `POST /cart/merge` (idempotent)
- dashboard range stats with a `from`/`to` range
- `GET /order/refunds-owed`

### 3.2 Calls made by the storefront (verified)

| Where | Calls | Problem |
|---|---|---|
| Every page, signed in | Header `AccountMenu` → `/user/profile` (no-store). Providers → `/cart/get` and `/user/wishlist/ids`. | 3 uncached calls per page view (S1). `storefront: src/components/layout/AccountMenu.tsx:13`, `CartProvider.tsx:185`, `WishlistProvider.tsx:75` |
| Cart, drawer, checkout | `describeLines` → per product, `/product/single` **and** `/review/product/:id` | N calls per cart change, with reviews loaded just to price a line (S2). `storefront: src/lib/cart-lines.ts:43-48`, `src/lib/product-api.ts:62-76` |
| Sign-in with a guest cart | `mergeGuestCart`: per line, **sequentially**, a product fetch then `/cart/update` | Up to 200 round trips, plus a double-merge race (S2, S5). `storefront: src/app/actions/cart.ts:120-141` |
| Drawer recommendations | Up to 20 product details + 3 lists per open | S2 |
| `/products` | `/product/list` + 2 price-bound lists + one count per category + `/product/facets` (404) + `/content/product-listing` (404) | F16, F37 |
| `/brands` | One `/product/list` per category + `/content/brands` (404) | F16, F37 |
| Order pages | `/order/userorders?limit=50`, then a search of that list | Orders older than the newest 50 can't be opened (S4) |

### 3.3 Calls made by the admin (verified)

| Page | Calls | Problem |
|---|---|---|
| Products `/list` | `GET /product/list` (no params) | Max 500. Search, filter and sort run in the browser. No virtualization (A1). |
| Edit `/list/edit/[id]` | The same 500-product list, then `find(id)` | Products past the newest 500 can't be opened (A2) |
| Categories | The same 500-product list for counts | Comment says the counts are "exact"; they are not (`admin: src/app/categories/page.tsx:261`) (A1) |
| Dashboard | `/order/list` × up to 10 pages **in sequence** + `/product/list` (500) + `/order/dashboard` + more, about 14 requests | KPIs computed in the browser from at most 1,000 orders; undercounts with no warning (A3) |
| Orders | 7 × `/order/list?limit=1` for tab counts + `/order/dashboard`. CSV export via up to 50 sequential pages. | A5 |
| Users | `/user/all` with no `page` | Only 20 users ever shown. A request on every keystroke (A4). |
| Reviews | Paginated on the server, sorted in the browser | Sort only reorders the current page (A7) |

---

## 4. Weak points by workstream

**Severity:**
- **C** (critical): breaks money, security or availability.
- **H** (high): wrong data, or a serious problem soon.
- **M** (medium): will hurt as data grows.
- **L** (low): hygiene.

**IDs:** `F*` from Revision 2; `N*` new backend findings; `A*` admin; `S*` storefront.

### 4.1 W1: Traffic shaping & rate limiting

| ID | Sev | Problem | Fix |
|---|---|---|---|
| F1 | **C** | `apiLimiter` (600 requests per 15 min) is keyed on `req.ip` and runs before auth. Every storefront call comes from the Next server, so **all shoppers share one bucket**. It is also stored in one Mongo document that every request writes (`src/app.ts:91`, `src/middlewares/rateLimiter.middleware.ts:51-56`). Still open. | Key the limit on the user id when a token is present. Otherwise use a client IP that the Next server signs with HMAC. Give cached catalog refills their own `internal` bucket. Sketch in Revision 2 §5.1. |
| S7 | M | Public Server Actions have no rate limit and no auth: `describeCartLines` (100 ids), `getCartRecommendations` (20) and `checkGuestLine`. Random ObjectIds miss the cache and cost 2 API calls each (`storefront: src/app/actions/cart.ts`). | Rate-limit in `storefront: src/proxy.ts` or at the edge. Cap the ids, and use the batch endpoint. |
| N8 | M | Every request writes a rate-limit counter to Mongo, so the limiter's write load equals request load. | Move the counters to Redis when traffic grows. The `MongoRateLimitStore` interface makes that a drop-in change. |

### 4.2 W2: Database, indexes, queries, pagination

| ID | Sev | Problem | Fix |
|---|---|---|---|
| F4 | H | List endpoints return full Mongoose documents: no projection, no `.lean()` (`product.controller.ts:520,535`). Today that is 2 KB per product, about 1 MB for the 500-product legacy call. It grows with descriptions, images and variants. | Use a `CARD_FIELDS` projection with `.lean()`. Return the full document only for detail and edit. |
| F14 | M | Category + newest and bestseller + newest sort in memory (§1.2). `date` is indexed twice, and `stock` is indexed even though every checkout changes it. | Add `{category:1,date:-1,_id:-1}`, `{bestseller:1,date:-1,_id:-1}` and `{category:1,price:1,_id:1}`. Drop `date_1` (keep `date_-1`) and `stock_1`. |
| N1 | M | The SKU uniqueness check (`product.controller.ts:301-316`) and the import's name check (`services/productImport.ts:205`) query with collation strength 2, but the indexes have the default collation, so both are **COLLSCANs**. The SKU check runs for every product added, and **once per product in an import**. SKU uniqueness is also not enforced by a unique index, so two concurrent adds can both pass the check. | Store `skuKey` (lower-case) and `nameKey` (lower-case name + category) and index them, with `unique` on `skuKey` if possible. Or create the indexes with `collation: {locale:'en', strength:2}`. Then one `$in` query per import instead of one per product. |
| N2 | M | Orders have no index that serves "newest first" without a filter (the admin default) or a `createdAt` range (dashboard months, admin date filters). Users have none for the admin list sort. | Add `orders {createdAt:-1}` and `users {createdAt:-1}`. Index `shippingAddress.email` and `shippingAddress.phone` (F13). |
| N3 | L | 8–10 leftover or redundant indexes on payments, reviews and orders (§1.1) | Drop them after checking each against the schema. Add an index check to `runBackfills` so drift is visible. |
| F11 | M | Sorts have no unique tiebreaker. Products created in bulk, or with the same price, can repeat or vanish between pages. No two products share a `date` today, but many share a `price`. | Append `_id` to every sort, matching the indexes above. |
| F12 | M | Offset pagination with unbounded `page`, plus `countDocuments` on every request (two for a search). The storefront doesn't cap `page` either (`storefront: src/lib/catalog.ts:148,166`). | Cap `page` (for example 50). Use keyset pagination for "load more". Cache counts per filter for 60 s, or return `hasNextPage` from `limit+1`. |
| F13 | M | Unanchored regex searches: product name, user name and email, payment id, order email and phone. All are COLLSCAN (§1.2). There is no `/search` page at all. | Use Atlas Search for products. Use exact or prefix matching on indexed fields for admin lookups. |
| F19 | M | No `maxTimeMS` and no pool settings (`src/db/MongoDB.ts`). One slow scan holds a pooled connection. | Set `maxTimeMS` globally through a plugin (about 5 s user-facing, more for admin reports), and set `maxPoolSize` explicitly. |
| N9 | L | `category` on a product is the category **name** as a string. A rename is an `updateMany` over the category's products, and there is no referential integrity. | Fine at 10 categories. If categories grow or become nested, move to `categoryId` plus a denormalised name. |
| N10 | L | `ecommerceDB` is hardcoded and the local `.env` points at the shared Atlas cluster (F31). This review read from that cluster, and seeding and import scripts write to it. | Use a `DB_NAME` env var. Use a separate dev cluster or database. Make scripts refuse to write without `--yes` when `NODE_ENV=production` or the host matches the production cluster. |

### 4.3 W3: Catalog delivery & caching

| ID | Sev | Problem | Fix |
|---|---|---|---|
| F15 | H | No cache invalidation. An admin price or stock edit isn't seen until the storefront's `cacheLife("minutes")` expires. Nothing calls `revalidateTag('catalog')`. The API sends no `Cache-Control`. Product detail is a POST. | A signed webhook from the API to a storefront route handler that calls `revalidateTag('catalog')` or `product:<id>` on product, category, content and import writes. Add `GET /product/:id` with `Cache-Control: public, s-maxage=60, stale-while-revalidate=300`. |
| S8 | M | Each storefront instance has its own in-memory `"use cache"` (no `cacheHandlers`). Cache keys include free-form `minPrice`, `maxPrice`, `category` and `page`, so the number of keys is unbounded. Every new instance starts cold, and memory grows. | Normalise listing params: whitelist categories, round prices to buckets, cap `page`. Configure a shared cache handler (Redis) once there is more than one instance. |
| S2 | H | The cart, checkout, guest merge, recommendations and "buy again" fetch one product per HTTP call, and each call also fetches reviews (`storefront: src/lib/cart-lines.ts:43-48`, `product-api.ts:62-76`). The guest merge is **sequential** (up to 100 lines × 2 calls). | `POST /product/by-ids` returning card and variant fields only, with no reviews. Separate the reviews fetch from the product cache entry. Add `POST /cart/merge`. |
| S1 | H | Signed-in page views make 3 uncached calls: profile, cart and wishlist ids. Profile is fetched again on the checkout and account pages. `BuyPanel` loads the whole cart just to learn whether the user is signed in. | One `GET /session` bootstrap, wrapped in `React.cache` per request. Decide signed-in state from the cookie. |
| F16 | M | `/products` and `/brands` fan out: one count or list per category, plus 2 price-bound queries. | `GET /category?withCounts=true` (one `$group`) and `GET /product/facets` (price bounds and counts in one aggregation) |
| F37 | M | `/product/facets`, `/content/brands` and `/content/product-listing` don't exist on the API, so every cache window logs 404s and facet params are dropped. Older orders can't be opened. | Implement them (above) and `GET /order/my/:ref` |
| S6 | L | Wishlist is fetched whole and populated (`storefront: src/lib/account-api.ts:51-55`) | Paginate it, with a card projection |

### 4.4 W4: Inventory & data integrity

| ID | Sev | Problem | Fix |
|---|---|---|---|
| F2 | **H** | `updateProduct` writes the whole `variants` array **including stock**, and recomputes `product.stock`. That undoes sales made while the form was open (`product.controller.ts:637,645`). Still open. | Send stock *deltas*, or compare-and-set on the value the admin saw. Never write absolute stock from the general edit form. Sketch in Revision 2 §5.2. |
| A6 | H | The admin restock modal sends absolute `stock: newStock` or the whole `variants` array, computed from stock loaded earlier (`admin: src/components/dashboard/RestockModal.tsx:45,93-103`). It also posts **multipart** form data to a JSON-only route (F36, still there). | `POST /product/restock {productId, label, add: n}` doing `$inc`. Send JSON. |
| S5 | M | The storefront cart sends **absolute** quantities from the tab's copy, so two tabs or devices overwrite each other. Guest merge is read-modify-write, so two tabs signing in at once can double quantities (`storefront: src/components/cart/CartProvider.tsx:218-226`, `src/app/actions/cart.ts:126-141`). | `/cart/add` with `$inc` semantics for "add". Make the merge idempotent with a merge id, applied once on the server. |
| F23 | L | Every checkout runs `updateMany({stock:{$exists:false}},{$set:{stock:50}})`, which invents stock (`src/utils/inventory.ts:145`) | Run it as a one-off backfill and remove it from the hot path |
| F24 | L | Variant `minOrderQty`, `maxOrderQty`, `trackInventory` and `allowBackorder` are stored but never enforced | Enforce them at checkout or remove them from the form |
| N11 | M | Inventory is a field on the product document. Every sale, restock and edit contends on the same product document, which also holds descriptions, specs and images. | Fine for now. At high order rates per SKU, split stock into an `inventory` collection keyed by `{productId, label}`. That also enables reservations, warehouses and an audit trail of stock movements. |

### 4.5 W5: Orders, payments & notifications

| ID | Sev | Problem | Fix |
|---|---|---|---|
| F3 | H | `requiresRefund` and `extraPaymentIds` are only logged. The dashboard now excludes them from revenue, but nothing lists them. | `GET /order/refunds-owed` with partial indexes, plus a dashboard badge. Sketch in Revision 2 §5.3. |
| F20 | M | No order confirmation, payment-failure or shipping email or SMS (`mailService.ts` only has review, reset and verification mails) | Write an outbox document in the same update as `Pending→Placed`, and drain it from the job runner (later from a worker) |
| F25 | L | The "already verified" shortcut returns a stale unpaid order instead of repairing it (`order.controller.ts:419-420`) | Call `markPaymentSucceeded` (idempotent) before responding |
| S4 | M | There is no single-order endpoint for shoppers, so the storefront searches the newest 50 orders (`storefront: src/lib/order-api.ts:62-77`) | `GET /order/my/:ref`, owner-scoped |
| F27, F28 | L | No refund API and no `refund.failed` handling. Deleting an order hard-deletes its payment attempts. | Admin refund endpoint. Soft-delete or archive. |
| N12 | M | Payment jobs run every 5 min inside each web instance (`src/server.ts:66`), with Mongo lease locks. They compete with request handling for CPU and DB connections, and deploys cut them off mid-run. | Run jobs in a separate worker process, or Render cron. Keep the lease locks. |

### 4.6 W6: Bulk import / export (new since Revision 2)

The import is well designed for correctness:
- It is all or nothing, and supports a dry run.
- It uses the same validation as `/product/add`.
- It does optimistic concurrency on `updatedAt`, which checkout's `$inc` also updates through Mongoose timestamps.
- It caps file size and the number of categories created.

The problems are with throughput and size:

| ID | Sev | Problem | Fix |
|---|---|---|---|
| N4 | M | Validation calls `prepareNewProduct` → `checkSkusAcrossCatalogue` **once per product, sequentially, each a COLLSCAN** (N1). A 2 MB CSV of about 1,000 products means about 1,000 scans of the full catalogue inside one HTTP request (`services/productImport.ts:229-249`). | Fix N1. Pre-load every SKU in the file with one `$in` query, and pass a lookup map into validation. |
| N5 | M | All writes run in **one transaction**. Updates are conditional on `updatedAt`, so on a live store any order touching any product in the file aborts the whole import with 409. The import becomes harder to complete as traffic grows, and a long transaction holds write conflicts against checkout. | Commit in chunks (for example 200 products per transaction). Keep all-or-nothing *validation*, but report per-chunk results, and retry only the products that conflicted. Leave stock out of import updates, or apply it as deltas (F2). |
| N6 | M | Import runs synchronously inside the request. With a host timeout, a large file fails part-way through validation, and the admin can't see progress. | Make it a job: upload, then `importId`, then poll status. It runs in the worker (N12). |
| N7 | M | Export loads **every** product as a full document into memory and builds one CSV string (`productImport.controller.ts:82-96`). About 2.5 MB today; at 100k products it is hundreds of MB on one request. | Stream it: a cursor with a projection, a CSV row transform, then `res.write`. Or generate it in the worker and store it in object storage. |
| N13 | L | Import and seed scripts (`seed:dummy-food`, `seed:dummy-activity`, `catalog:generate`, `products:import`) write to whatever `MONGODB_URI` points at, which is the shared Atlas cluster (N10) | Add an environment guard |

### 4.7 W7: Admin panel (`forever-admin`)

| ID | Sev | Problem | Fix |
|---|---|---|---|
| A1 | **H** | Products, categories and the dashboard load `/product/list` with no params, so at most 500 products, filtered and sorted in the browser. **The catalogue already has 1,247.** Products past the cap can't be found, and the counts are wrong. Only the products page warns that the list is cut off. No virtualization, and plain `<img>` without lazy loading (`admin: src/app/list/page.tsx:222,334-396`). | Use server-side `page`, `limit`, `search`, `sort` and filters with a card projection. Debounce search. Get counts from `/category?withCounts`. Paginate or virtualize the table. |
| A2 | **H** | The edit page loads the 500-product list and runs `find(id)` on it (`admin: src/app/list/edit/[id]/page.tsx:171-183`) | Add an admin `GET /product/:id/edit` returning the full document |
| A3 | **H** | The dashboard fetches up to 10 × 100 orders **in sequence** and computes revenue, AOV, status, payment mix, top products and customers in the browser. Past 1,000 orders in the range it silently undercounts. Low stock comes from the 500-product list (`admin: src/app/dashboard/page.tsx:97-111,207-470`). | Add `GET /order/dashboard?from&to` computing every KPI as aggregations, backed by a daily rollup collection. Add `GET /product/low-stock`. Paginate recent orders on the server. |
| A4 | H | The users page sends no `page`, so the backend default `limit=20` applies. Tab counts are `users.length`, and every keystroke sends a request (`admin: src/app/users/page.tsx:74-95`). | Pagination UI, counts from the server, debounce |
| A5 | M | The orders page makes 7 × `/order/list?limit=1` plus `/order/dashboard` for tab counts, each running `countDocuments` plus a populated find. CSV export makes up to 50 sequential page requests. | One `GET /order/counts` (a single `$group`). Server-side streamed export (as in N7). |
| A7 | L | Reviews are sorted in the browser over the current page of 20 | Pass `sort` to the API |
| A8 | M | Every page is `'use client'` with `useEffect` + axios and no client cache. Categories and the 500-product list are refetched on every navigation. | Add SWR or TanStack Query with shared keys, or move reads to Server Components |
| A9 | L | The `_backup_before_*_src` folders hold 69 tracked files. `_backup_before_seller_removal_src` is still type-checked and linted. Components run up to 1,034 lines. | Delete the backups; git has the history. Split the large pages. |

### 4.8 W8: Storefront (`urbix-frontend`)

S1, S2, S4–S8 are covered above. In addition:

| ID | Sev | Problem | Fix |
|---|---|---|---|
| S9 | M | `CheckoutContent` loads in a waterfall: profile → cart → line descriptions → delivery and addresses | Run independent calls with `Promise.all` |
| S10 | L | The cart context value changes on every pending tick, so every product card re-renders on cart and wishlist changes | Split the context (state and actions), and memoise `isSaved` |
| S11 | M | Images come from a Hostinger **preview** domain (`avid-snow-dinosaur-83.hostingersite.com`) through the Next image optimiser, which fetches originals of several MB on every miss (F22) | Object storage + an image CDN, or a custom `next/image` loader |

### 4.9 W9: Security

| ID | Sev | Problem | Fix |
|---|---|---|---|
| F6 | M→H | `adminAuth` still accepts storefront-signed tokens. `verifyAnyToken(token, preferAdmin)` tries both secrets (`src/middlewares/auth.ts:13-21`). An admin who signs in on the storefront gets a 7-day token that works on admin routes. | Verify admin routes only with `ADMIN_JWT_SECRET`, and refuse `role: admin` on `/user/login` |
| F7 | M | Admin 2FA is optional | Require enrolment before a full admin token is issued |
| F8 | M | The admin JWT is in `localStorage`, and the admin app sends no CSP or security headers. If the token can't be decoded in the browser, it is still accepted (`admin: src/context/AdminAuthContext.tsx:110`). | An httpOnly cookie set by a Next route handler. Add CSP. |
| S12 | L | The storefront passes the raw JWT through browser JS at sign-in (the browser calls the API, then `startSession`). The storefront sends no CSP. | Sign in through a Server Action or route handler so the token never reaches the browser |
| F9 | M | The token blacklist and every limiter fail **open** on DB errors (`src/utils/tokenBlacklist.ts:40-49`) | Fail closed for the blacklist and the credential limiters |
| F10 | M | The README says to allow Atlas `0.0.0.0/0` (not verified on the cluster) | IP allow-list or private networking |
| F30, F34 | L | Login timing reveals whether an account exists. No `helmet`. | Compare against a dummy hash. `app.use(helmet())`. |

### 4.10 W10: Reliability, observability & operations

| ID | Sev | Problem | Fix |
|---|---|---|---|
| F18 | M | No `SIGTERM` handling and no `unhandledRejection` handler. Deploys cut off in-flight checkouts and jobs. | `server.close()` with a drain period, stop the job timer, `mongoose.disconnect()` |
| F21 | M | No request IDs, access log, metrics or error tracker. `GET /` doesn't check the DB. | Request-ID middleware, pino-http, a `/healthz` that pings Mongo, Sentry. Add Atlas alerts for slow queries and connections. |
| N14 | M | No load test or performance budget, so thresholds are guesses | A k6 script for home → listing → product → add to cart → checkout (against Razorpay test keys), run before each phase |
| F35 | M | 94 unit tests. None for checkout, verify, webhooks, expiry or the stock race against a real Mongo. | `mongodb-memory-server` in replica-set mode plus a Razorpay stub |

### 4.11 W11: Code health & delivery

| ID | Sev | Problem | Fix |
|---|---|---|---|
| N15 | H (process) | Most work is uncommitted. Backend: 7 modified and 10 untracked files, including the whole CSV import. Admin: 1 commit, with large uncommitted changes. Storefront: 2 commits (the template + "first commit") with later edits uncommitted. Nothing runs CI. | Commit in small, reviewed pieces. Add CI running typecheck, lint and tests on each repo. |
| F33 | M | Controllers of 800–1,050 lines hold validation, rules and data access. Pricing rules are duplicated in `storefront: src/lib/catalog.ts`. | Extract `catalogService`, `orderService` and `inventoryService` as each workstream touches them. Share pricing through a small package or an API field. |
| F32 | L | Reads exposed as POST, 4 checkout aliases, 3 webhook paths, root `/checkout` | Standardise on REST verbs and give the aliases a removal date |

---

## 5. Status of Revision 2 findings

| Finding | Status (2026-12-15) |
|---|---|
| F1 rate limit per IP | **Open** |
| F2 absolute stock on edit | **Open** |
| F3 refunds owed not surfaced | **Open** (now only excluded from revenue) |
| F4 no projection / lean | **Open** |
| F5 500-product legacy mode | **Fixed.** No client uses it any more; it stays, marked `Deprecation: true`, for old clients |
| F6 admin accepts storefront token | **Open** |
| F7 optional admin 2FA | **Open** |
| F8 admin JWT in localStorage | **Open** |
| F9 fail-open blacklist and limiters | **Open** |
| F10 Atlas 0.0.0.0/0 | Unverified |
| F11 no sort tiebreaker | **Fixed.** Every sort ends with `_id`; matching indexes added (the ones without `_id` can be dropped, see below) |
| F12 offset pagination and counts | **Fixed** in the API: page depth capped (5,000 products, 400 past it), cursor paging for "load more", counts cached 60 s per filter and cleared on product writes, one count per search. The storefront still doesn't cap `page` itself (it gets a 400 past the cap) |
| F13 regex searches | **Open.** COLLSCAN confirmed by explain |
| F14 index design | **Open.** In-memory sorts confirmed by explain |
| F15 no cache invalidation | **Open** |
| F16 per-category fan-out | **Open** |
| F17 dashboard aggregations and client download | **Partly.** The API side is aggregation-only; the admin still downloads 1,000 orders (A3) |
| F18 graceful shutdown | **Open** |
| F19 maxTimeMS / pool | **Open** |
| F20 notifications | **Open** |
| F21 observability | **Open** |
| F22 uploads in memory over FTP | **Open** |
| F23 phantom stock 50 | **Open** |
| F24 variant order rules unenforced | **Open** |
| F25 verify shortcut | **Open** |
| F26 non-unique payment id index | **Open** |
| F27 refund API | **Open** |
| F28 hard-delete payment history | **Open** |
| F29 monthly revenue filter | **Fixed.** It uses `revenueMatch` (`order.controller.ts:683-684`) |
| F30 login timing | **Open** |
| F31 hardcoded DB name | **Open** |
| F32 POST reads / aliases | **Open** |
| F33 fat controllers | **Open.** The import added a service layer for products |
| F34 helmet | **Open** |
| F35 integration tests | **Open.** Unit tests went from 65 to 94 |
| F36 restock multipart | **Open** (A6) |
| F37 missing endpoints and `/search` | **Open** |

**Fixed after this revision (2026-12-15): F5, F11, F12, A1, A2, A4.**
- **A1.** The admin products page sends `page`, `limit`, `sort`, `search` (debounced) and its filters to `/product/list` (new `minStock`/`maxStock` filters and name, stock and discount sorts). Quick-view counts come from the new admin `GET /product/stats`. The categories page gets its counts from `/product/stats` (`byCategory`) and loads a category's products with cursor paging. The dashboard asks for only its low-stock products (`sort=stock-asc&maxStock=15`). Images in the table load lazily. Still open: the card projection (F4); the price sort is on `price`, not the discounted price.
- **A2.** The edit page loads `GET /product/:id/edit` (admin). The sessionStorage hand-off is gone.
- **A4.** The users page pages on the server, debounces search, and takes its tab counts from `counts` in `/user/all`.
- **Indexes.** The new `_id`-suffixed indexes supersede these, which can be dropped once the new ones are built: products `date_-1`, `category_1_price_1`; orders `userId_1_createdAt_-1`, `fulfillmentStatus_1_createdAt_-1`, `paymentStatus_1_createdAt_-1`; payments `orderId_1_createdAt_-1`, `userId_1_createdAt_-1`, `status_1_createdAt_-1`; reviews `productId_1_createdAt_-1`.

---

## 6. Roadmap: the order to work in

Each phase leaves the system working, and later phases depend on earlier ones. Effort is in developer-days for one person who knows the code.

### Phase 0: Safety net (1–2 days)
1. Commit the current work and add CI (typecheck, lint, test) to all three repos (N15). Delete the admin backups (A9).
2. Separate dev and production data: `DB_NAME` env var, script guards (N10, N13, F31).
3. Request IDs, `/healthz` with a DB ping, error tracker, graceful shutdown, `maxTimeMS` and pool settings (F18, F19, F21).
4. A first k6 baseline (N14).

### Phase 1: Things that are already wrong (3–4 days)
5. **Admin product access:** admin `GET /product/:id/edit`, then a server-paginated product list with search, filters and sort, and category counts from the server (A1, A2, F5).
6. **Users page pagination** (A4). **Dashboard** range KPIs from server aggregations, and stop downloading orders (A3, F17).
7. **Stock lost updates:** deltas or compare-and-set in edit, a `$inc` restock endpoint, JSON restock (F2, A6, F36).
8. **Refunds owed** list and badge; verify-shortcut repair (F3, F25).

### Phase 2: Traffic & security hardening (2–3 days)
9. Rate limit keyed on the user or a signed client IP; a separate internal bucket; limits on Server Actions (F1, S7).
10. Admin auth: admin secret only, mandatory 2FA, httpOnly cookie, CSP, helmet, fail-closed blacklist (F6–F9, F34, S12).

### Phase 3: Catalog API shape (4–5 days)
11. Card projection and `.lean()`, `_id` tiebreakers, compound indexes, drop leftover indexes, case-insensitive key fields for SKU and name (F4, F11, F14, N1–N3).
12. New endpoints: `GET /product/:id`, `POST /product/by-ids`, `/product/facets`, `/category?withCounts`, `/order/my/:ref`, `/session`, `/cart/merge`, `/order/counts` (S1, S2, S4, F16, F37, A5).
13. Storefront switches to them, and listing params are normalised and capped (S1, S2, S5, S8, F12).

### Phase 4: Caching & media (3–4 days)
14. API → storefront `revalidateTag` webhook on every catalog write, including import; `Cache-Control` on public GETs (F15).
15. Object storage (R2 or S3) with presigned uploads and an image CDN; move off the Hostinger preview domain (F22, S11).

### Phase 5: Async work & growth infrastructure (5–8 days, when traffic justifies it)
16. Redis: rate-limit store, shared Next cache handler (N8, S8).
17. A worker process with a queue: notification outbox, CSV import and export as jobs (streamed and chunked), payment jobs moved out of the web process, daily order rollups (F20, N4–N7, N12, A3).
18. Atlas Search for product search, and a `/search` page (F13, F37).
19. Integration tests for checkout, verify, webhook, expiry and the stock race (F35).

### Later, when the numbers call for it
- Inventory in its own collection (N11), and `categoryId` references (N9).
- Reading admin reports from a secondary.
- Service extraction (F33) and API clean-up (F32), done as each area is touched.

---

## 7. Open questions

1. **Is the configured Atlas cluster production?** It holds 1 order and 2 users with `rzp_test_` keys, which suggests dev or staging. Confirm, and say where production lives (F10, F31, N10).
2. **Expected scale.** What are the target product count, orders per day and peak concurrent shoppers? The phase order above assumes growth in the catalogue first, then in orders.
3. **Where the storefront and admin are hosted,** and how many egress IPs they use. This decides how urgent F1 is.
4. **Is more than one storefront instance planned?** That makes the shared cache handler (S8) necessary.
5. **Leftover indexes (N3).** Confirm that no external tool or report uses them before dropping them.
