# Urbix API — Frontend Integration Guide

How to connect the **storefront** (customer website) and the **admin panel** (admins) to this backend: every route, what to send, what comes back, and the flows that span several calls.

Everything here was taken from the code in `src/` (routes, controllers, validation schemas in `src/middlewares/schemas.ts`). If the code changes, update this file with it. The short route table in the [README](../README.md#-api-reference) stays as the quick overview.

**Contents**

1. [Basics](#1-basics): base URL, CORS, client setup, tokens, responses, errors, pagination, rate limits
2. [Data shapes](#2-data-shapes): TypeScript types for what the API returns
3. [Endpoints](#3-endpoints): [Auth](#31-auth--accounts) · [2FA](#32-two-factor-authentication-2fa) · [Profile & users](#33-profile--user-management) · [Products](#34-products) · [Categories](#35-categories) · [Cart](#36-cart) · [Checkout & orders](#37-checkout--orders) · [Payments](#38-payments) · [Reviews](#39-reviews) · [Newsletter](#310-newsletter) · [System](#311-system-routes-not-called-by-frontends)
4. [Flows](#4-flows): login with 2FA, cart, checkout (Razorpay), reviews, product form, order handling
5. [Which screen calls what](#5-which-screen-calls-what)
6. [Pitfalls](#6-pitfalls)
7. [Not in the API yet](#7-not-in-the-api-yet)

---

## 1. Basics

### Base URL

| Environment | Base URL |
| --- | --- |
| Local | `http://localhost:4000` (or `PORT`) |
| Production | The deployed API address (`BACKEND_URL`) |

All routes live under `/api/v1/...`, except `GET /` (health check), `POST /checkout` and `POST /webhook`.

### CORS

- **Production:** the browser's `Origin` must equal `FRONTEND_URL`, `ADMIN_URL`, `BACKEND_URL`, or one of the comma-separated `CORS_ORIGINS` (exact match, no trailing slash). Any other origin is refused. In the browser this shows up as a CORS/network error, not as a JSON error.
- **Development** (`NODE_ENV` not `production`): any `http://localhost:<port>` or `http://127.0.0.1:<port>` is allowed.
- Credentials (cookies) are allowed. Methods: `GET, POST, PUT, DELETE, PATCH, OPTIONS`.

When you deploy a frontend to a new address (including preview deployments), add it to the backend's environment first.

### Client setup (axios)

```js
// src/lib/api.js — one instance per app
import axios from 'axios';

const TOKEN_KEY = 'token'; // use a different key in the admin panel, e.g. 'adminToken'

export const api = axios.create({
  baseURL: import.meta.env.VITE_BACKEND_URL,   // e.g. http://localhost:4000
  withCredentials: true,                       // sends the login_device cookie (see Rate limits)
});

api.interceptors.request.use((config) => {
  const token = localStorage.getItem(TOKEN_KEY);
  if (token) config.headers.Authorization = `Bearer ${token}`;
  return config;
});

api.interceptors.response.use(
  (res) => res,
  (err) => {
    if (err.response?.status === 401) {
      localStorage.removeItem(TOKEN_KEY);
      // redirect to the login page
    }
    // err.response?.data?.message is a user-readable message
    return Promise.reject(err);
  }
);
```

With axios, the API's JSON body is `res.data`, so the payload is **`res.data.data`**.

`withCredentials: true` is worth keeping. After a successful login the API sets an httpOnly `login_device` cookie. Failed logins from that browser are then counted separately, so someone typing wrong passwords for a customer's email can't lock the customer out of their own browser.

### Tokens

Login and registration return the JWT **as the value of `data`** (a plain string), not inside an object:

```json
{ "statusCode": 200, "data": "eyJhbGciOiJIUzI1NiIs...", "message": "User successfully login", "success": true }
```

Send it on every protected call as `Authorization: Bearer <token>`. Also accepted: a `token: <token>` header, or a cookie named `token`.

| Token | Used by | Issued by | Lifetime | Claims (decodable with `jwt-decode`) |
| --- | --- | --- | --- | --- |
| Storefront | Storefront | `/user/register`, `/user/login`, 2FA login started from `/user/login` | 7 days (`JWT_TOKEN_EXPIRE`) | `id, email, role, tv, iat, exp` |
| Admin panel | Admin panel | `/user/admin`, 2FA login started from `/user/admin` | 24 hours (`ADMIN_JWT_EXPIRE`) | `id, email, name, role, tv, iat, exp` |

- **There are no refresh tokens.** When a token expires, protected calls return `401`. Send the user back to the login page.
- A token also stops working (`401`) after logout, a role change, a password change, or account deletion.
- The server reads the user's **role from the database** on every request (cached for up to 15 seconds). Decoding the token on the client is fine for choosing what UI to show (for example, hiding admin links from customers), but the server decides access.

### Access levels used below

| Level | Who |
| --- | --- |
| **Public** | No token needed |
| **Buyer** | Logged-in customers (`role: "user"`). Admins get `403` |
| **Logged in** | Any valid token (either kind) |
| **Admin** | Admin-panel accounts (`role: "admin"`) |

### Response format

```jsonc
// Success
{ "statusCode": 200, "data": <payload>, "message": "Human-readable text", "success": true, "pagination": { ... } }   // pagination only on lists

// Error (every error, including 404 for unknown routes and 429 rate limits)
{ "statusCode": 400, "success": false, "message": "Human-readable text", "data": {} }
```

Error `message` values are written for end users, so you can show them directly in a toast. Validation errors list every problem in one message, joined with `"; "`, for example `"email must be a valid email address; password must be at least 8 characters"`.

### Status codes

| Code | Meaning in this API |
| --- | --- |
| 200 / 201 | Success (201 for registrations, new checkouts, new categories, new users, new reviews) |
| 400 | Invalid input, invalid ID, or a business rule (out of stock, invalid option, …) |
| 401 | Not logged in, token expired or revoked, wrong credentials, bad 2FA session |
| 403 | Wrong role, not the owner, origin not allowed |
| 404 | Not found, or unknown route (`"Route GET /api/v1/x not found"`) |
| 409 | Already exists (email, category slug), not allowed in the current state (status change, delete), or the record changed meanwhile (ask the user to refresh) |
| 429 | Rate limited |
| 502 | Payment gateway refused or failed |
| 503 | Payment method not configured on the server, or database unavailable |
| 500 | Unexpected error (`"Internal server error"` in production) |

### Pagination

List endpoints accept `?page=` (from 1) and `?limit=`, and return:

```json
"pagination": { "total": 134, "page": 2, "limit": 20, "totalPages": 7, "hasNextPage": true }
```

| Endpoint | Default `limit` | Max `limit` |
| --- | --- | --- |
| `GET /product/list` (with `page` or `paginate=true`) | 20 | 100 |
| `GET /order/userorders` | 20 | 50 |
| `GET /order/list` | 50 | 100 |
| `GET /payment/list` | 50 | 100 |
| `GET /review/product/:productId` | 10 | 50 |
| `GET /review/admin/list` | 20 | 100 |
| `GET /user/all` | 20 | 100 |

### Rate limits

| Applies to | Limit |
| --- | --- |
| Every `/api/*` route and `POST /checkout` | 600 requests / 15 min per IP |
| `/user/login`, `/user/admin` | 10 **failed** attempts / 15 min per account (per device for browsers that logged in before), and 200 attempts / 15 min per IP |
| `/user/register` | 20 / hour per IP, and 15 wrong codes / 15 min per mobile number or email address (whichever received the code) |
| `/user/otp/send` | 5 / hour per mobile number or email address, and 30 / hour per IP |
| `/user/otp/login` | 15 wrong codes / 15 min per mobile number |
| `/user/password/forgot` | 5 / hour per email, and 20 / hour per IP |
| `/user/password/reset` | 20 / 15 min per IP |
| `/user/2fa/verify-login`, `/2fa/setup`, `/2fa/disable`, `/2fa/regenerate-backup-codes` | 10 / 15 min per account |
| `/newsletter/subscribe` | 30 / hour per IP |
| Checkout (`/order/checkout`, `/order/razorpay`, `/payment/checkout`, `/checkout`) | 20 / 15 min per account |
| `/order/verifyRazorpay`, `/payment/verify` | 30 / 15 min per account |

A `429` has the usual error body (for example `"Too many login attempts for this account. Please try again in 15 minutes."`) and standard `RateLimit` / `RateLimit-Policy` headers.

### IDs, dates, money

- IDs are MongoDB ObjectIds: 24-character hex strings (`_id`). Orders, payments and categories also include a matching `id`.
- Dates are ISO strings (`createdAt`, `updatedAt`). Exceptions: `product.date` and the order's `date` field are milliseconds since epoch.
- All money is in **Indian rupees (INR)**. Amounts are in rupees (for example `499.5`) everywhere, **except** the `amount` field of the checkout response, which is in paise for Razorpay (`49950`).

---

## 2. Data shapes

These are the shapes the API returns. Copy them into the frontends as a starting point. Mongo also adds `__v` to most documents; ignore it.

```ts
type ID = string;

// ---------- Users ----------
type Role = 'user' | 'admin';

interface User {
  _id: ID;
  name: string;
  email: string;
  role: Role;
  phone: string;
  cartData?: Cart;            // in profile responses; not in /user/all
  twoFactorEnabled: boolean;
  createdAt: string;
  updatedAt: string;
}

// ---------- Products ----------
interface ProductAttribute { name: string; values: string[] }                  // e.g. { name: 'Size', values: ['S','M','L'] }
interface VariantImage     { attribute: string; value: string; image: string }  // photo shown for one option
interface VariantPrice     { attribute: string; value: string; priceDelta: number } // e.g. Size XL → +20
// Same for every variant; every field optional (empty string / [] / null when not set)
interface ProductSpecifications {
  weight: number | null;      // net weight / volume of the pack
  weightUnit: 'g' | 'kg' | 'ml' | 'l' | 'pcs';
  servings: string;           // e.g. "2-3 people"
  shelfLife: string;          // e.g. "6 months from packaging"
  ingredients: string[];      // in label order
  benefits: string[];
}

interface Product {
  _id: ID;
  name: string;
  description: string;
  price: number;              // base price BEFORE discount and option adjustments; with variants, the cheapest variant price
  discount: number;           // percent, 0–100
  image: string[];            // image URLs, first one is the main photo
  category: string;           // category NAME (not ID)
  subCategory: string;        // sub-category NAME within `category`; '' = none
  attributes: ProductAttribute[];
  variantImages: VariantImage[];
  variantPrices: VariantPrice[];
  variants: ProductVariant[]; // per-combination price/stock/photos; when non-empty they win (see below)
  specifications: ProductSpecifications; // shared by all variants
  sizes: string[];            // legacy list, kept in sync with a "Size" attribute
  stock: number;              // total units (with variants: the sum of their stock)
  sizeStock: Record<string, number>;  // units per size value, when tracked
  bestseller: boolean;
  date: number;               // created, ms since epoch
  ratingAverage: number;      // approved reviews only, 1 decimal
  ratingCount: number;
  createdAt: string;
  updatedAt: string;
}

// ---------- Categories ----------
interface Category {
  _id: ID;
  id: ID;
  name: string;
  slug: string;
  description: string;
  image: string;              // URL (no upload endpoint; paste a URL)
  emoji: string;
  subCategories: SubCategory[]; // one level only
  createdAt: string;
  updatedAt: string;
}

interface SubCategory {
  _id: ID;
  id: ID;
  name: string;               // unique within its category (any case)
  slug: string;               // unique within its category
  description: string;
  image: string;
  emoji: string;
  createdAt: string;
  updatedAt: string;
}

// ---------- Cart ----------
// productId → variant label → quantity, e.g. { "665f…": { "M": 2, "L": 1 } }
type Cart = Record<ID, Record<string, number>>;

// ---------- Orders ----------
// 'Pending' = awaiting payment (set at checkout); 'Placed' once paid; then Processing → Shipped → Delivered.
// Cancelled from any stage before Delivered.
type FulfillmentStatus = 'Pending' | 'Placed' | 'Processing' | 'Shipped' | 'Delivered' | 'Cancelled';
// 'Refunded' once the whole amount has been refunded; a partial refund leaves the order 'Paid'
type OrderPaymentStatus = 'Unpaid' | 'Paid' | 'Refunded';

interface ShippingAddress {
  firstName: string; lastName: string; email: string; phone: string;
  street: string; city: string; state: string; zipcode: string; country: string;
}

interface OrderItem {
  _id: ID;
  // ID string, or (in order lists) the populated product, or null if the product was deleted since
  productId: ID | { _id: ID; name: string; price: number; image: string[]; category: string } | null;
  variantId: string | null;
  quantity: number;
  priceAtTimeOfPurchase: number;  // unit price actually charged
  // Snapshot taken at purchase time: use these for display
  name: string;
  category: string;
  size: string | null;            // the variant label
  image: string[];                // the chosen option's photo first
}

interface Order {
  _id: ID;
  id: ID;
  userId: ID;
  razorpayOrderId: string;        // e.g. "order_N8xK2…": the order's reference, show it to customers
  orderNumber?: string;           // only on orders placed before Razorpay-only checkout ("ORD-…")
  items: OrderItem[];
  subTotal: number;
  taxAmount: number;              // currently always 0
  shippingCost: number;           // 10, or 0 when subTotal is 499 or more (see GET /order/delivery)
  discountAmount: number;         // always 0 for new orders; older orders may carry a coupon discount
  grandTotal: number;
  shippingAddress: ShippingAddress;
  fulfillmentStatus: FulfillmentStatus;
  paymentStatus: OrderPaymentStatus;
  coupon: string;                 // always '' for new orders; kept on older orders
  notes: string;
  reservationExpiresAt: string | null; // unpaid online orders: pay before this or the order is cancelled
  cancelledBy: 'system' | 'admin' | null;
  requiresRefund: boolean;        // money arrived after cancellation; refund it from the gateway dashboard
  deliveredAt: string | null;
  cancelledAt: string | null;
  cancellationReason: string | null;
  createdAt: string;
  updatedAt: string;
  payments?: Payment[];           // populated in order lists

  // Older field names, still returned for existing screens:
  amount: number;                 // = grandTotal
  status: FulfillmentStatus;      // = fulfillmentStatus
  payment: boolean;               // = paymentStatus === 'Paid'
  address: ShippingAddress;       // = shippingAddress
  date: number;                   // = createdAt in ms
  paymentMethod: string;          // payments[0].paymentMethod (upi, card, …); 'Razorpay' when payments aren't populated
  paymentProvider: string;        // 'Razorpay' ('COD' / 'Stripe' only on older orders)
}

// ---------- Payments ----------
// 'Failed' means the order was cancelled or expired unpaid; a failed attempt the customer can retry
// leaves the payment 'Initiated'. 'Refunded' once the whole amount has been refunded (a partial refund
// leaves it 'Success' with amountRefunded set).
type PaymentStatus = 'Initiated' | 'Success' | 'Failed' | 'Refunded';

// What customers get (checkout, verify, GET /payment/:id and /payment/order/:id for non-admins)
interface PublicPayment {
  _id: ID;
  orderId: ID;
  razorpayOrderId: string;        // order_…
  razorpayPaymentId: string | null; // pay_… that paid the order; null until paid
  paymentMethod: string | null;   // as Razorpay reports it: upi, card, netbanking, wallet, …; null until paid
  amount: number;                 // rupees
  currency: 'INR';
  status: PaymentStatus;
  amountRefunded: number;         // rupees refunded so far; 0 if none
  failedAttempts: number;         // failed tries before (or without) success
  succeededOnAttempt: number | null; // which try paid the order, e.g. 3; null while unpaid
  createdAt: string;
  updatedAt: string;
}

interface PaymentAttempt {
  attempt: number;                // 1, 2, 3 … in the order the customer made them
  razorpayPaymentId: string;      // pay_…
  status: 'created' | 'authorized' | 'captured' | 'failed' | 'refunded';
  method: string | null;
  amountPaise: number | null;
  // Razorpay's failure details (null unless status is 'failed')
  errorCode: string | null;       // e.g. "BAD_REQUEST_ERROR"
  errorDescription: string | null; // e.g. "Payment was cancelled by the user"
  errorReason: string | null;     // e.g. "payment_cancelled"
  errorSource: string | null;     // e.g. "customer", "bank"
  errorStep: string | null;       // e.g. "payment_authentication"
  createdAt: string | null;       // when the customer made the attempt
  recordedAt: string;
}

// The full ledger record (admin endpoints, and populated `order.payments`). Raw gateway
// responses are never returned.
interface Payment {
  _id: ID;
  id: ID;
  orderId: ID | object;           // populated in ledger responses
  userId: ID | { _id: ID; name: string; email: string; phone: string };
  razorpayOrderId: string;        // order_… (missing only on records from before Razorpay-only checkout)
  razorpayPaymentId: string | null; // pay_… that paid the order
  paymentProvider: 'Razorpay';    // 'Stripe' / 'COD' only on older records
  paymentMethod: string | null;   // upi, card, netbanking, wallet, … (older records: UPI / Credit_Card / NetBanking / Cash)
  amount: number;                 // rupees
  amountPaise: number;            // the same amount in paise (missing on older records)
  currency: 'INR';
  status: PaymentStatus;
  attempts: PaymentAttempt[];     // every try on the Razorpay order, oldest first
  failedAttempts: number;
  succeededOnAttempt: number | null;
  refundedPaise?: number;         // refunded so far, in paise (missing until the first refund)
  amountRefunded?: number;        // the same in rupees
  lastRefundedAt?: string;
  extraPaymentIds?: string[];     // extra captures on an already-paid order: refund them in the Razorpay dashboard
  refundedExtraPaymentIds?: string[]; // extra captures that have since been fully refunded
  errorMessage: string | null;    // while unpaid: why the latest attempt failed
  createdAt: string;
  updatedAt: string;
}

// ---------- Reviews ----------
interface Review {
  _id: ID;
  productId: ID | Partial<Product>;   // populated in the moderation list
  userId: ID | { _id: ID; name: string; email: string };
  userName: string;
  rating: 1 | 2 | 3 | 4 | 5;
  title: string;
  comment: string;
  verifiedPurchase: boolean;
  status: 'pending' | 'approved' | 'rejected';
  isApproved: boolean;
  rejectionReason: string;
  approvedAt?: string;
  createdAt: string;
  updatedAt: string;
}

interface RatingStats {
  totalReviews: number;
  averageRating: number;                         // 1 decimal
  breakdown: Record<1 | 2 | 3 | 4 | 5, number>;  // counts
  breakdownPercentages: Record<1 | 2 | 3 | 4 | 5, number>;
}
```

### Variant labels and prices

A product's options are its `attributes`. The **variant label** is what the cart, checkout and orders use to identify the chosen option (the `size` field):

- With attributes: the chosen value of **every** attribute, in attribute order, joined with `" / "`. Example: attributes `[Size: S,M,L]` and `[Color: Black,White]` → `"M / Black"`.
- Legacy product with only `sizes`: the size, for example `"M"`.
- Product with no options at all: `"Standard"`.

Every attribute must have a value chosen, otherwise the API answers `400 "Please select a Size for '<product name>'"`.

The unit price the customer pays is computed like this. Use the same formula in the storefront so the shown price matches what checkout charges:

```js
export const VARIANT_SEPARATOR = ' / ';

export function unitPrice(product, label) {
  const parts = String(label || '').split(VARIANT_SEPARATOR).map((p) => p.trim());
  const attrs = product.attributes?.length ? product.attributes
    : product.sizes?.length ? [{ name: 'Size', values: product.sizes }] : [];
  const selected = {};
  attrs.forEach((a, i) => {
    selected[a.name] = a.values.includes(parts[i]) ? parts[i] : parts.find((p) => a.values.includes(p));
  });
  const delta = (product.variantPrices || [])
    .reduce((sum, vp) => (selected[vp.attribute] === vp.value ? sum + vp.priceDelta : sum), 0);
  const listPrice = Math.max(0, Math.round((product.price + delta) * 100) / 100);
  const discount = Math.min(100, Math.max(0, product.discount || 0));
  return Math.round(listPrice * (1 - discount / 100) * 100) / 100;
}
```

Order totals: `subTotal = Σ unitPrice × quantity`, plus a flat **delivery fee of 10**, tax 0. Always display the `grandTotal` the checkout response returns.

**Products with variants.** When `variants` is non-empty, the label must match one variant (same values in
attribute order, e.g. `"150g / Masala"`); combinations without a variant can't be bought. The list price is
that variant's `price` (no `variantPrices` adjustments), the discount still applies, its first `images` entry
is the line's photo, and units available are `min(stock, variant.stock)`.

```ts
interface ProductVariant {
  options: { name: string; value: string }[]; // one per attribute, in attribute order
  label: string;     // values joined with " / "; the cart key and the order line's size
  sku: string;       // optional, unique within the product
  price: number;     // list price before the product discount
  stock: number;
  images: string[];  // subset of the product's image URLs, first = the variant's photo
}
```

Units available for one option (products without variants): `min(stock, sizeStock[size])` when the product tracks per-size stock for the chosen size, otherwise `stock`.

---

## 3. Endpoints

Paths below are relative to `/api/v1` unless they start with a different root. "Body" means a JSON body (`Content-Type: application/json`).

### 3.1 Auth & accounts

Sign-up takes two calls: send a 6-digit code, then submit the form with that code. The user chooses where the code goes, with `channel`:

| `channel` | Code sent to | What it proves | Account gets |
| --- | --- | --- | --- |
| `"mobile"` (default) | `mobile`, by SMS | The mobile number | `mobile` set (can sign in with `/user/otp/login`), `emailVerified: false` |
| `"email"` | `email`, by email | The email address | `emailVerified: true`; no login mobile (a `mobile` sent at sign-up is only stored as the contact `phone`) |

Send the same `channel` to both calls. Leaving `channel` out means `"mobile"`, so older clients keep working.

#### `POST /user/otp/send` — send a 6-digit code by SMS or email
Public · see rate limits

```json
{ "channel": "mobile", "mobile": "9876543210", "purpose": "register", "email": "asha@example.com" }
```

```json
{ "channel": "email", "email": "asha@example.com", "purpose": "register" }
```

- `purpose` is `"register"` (sign-up) or `"login"` (mobile sign-in). Email codes are only for `"register"`: `channel: "email"` with `"login"` returns **400**.
- `channel: "mobile"`: `mobile` is required, and `email` too for `"register"`. `mobile` must be an Indian mobile number (`9876543210`, `+91 98765 43210` and `09876543210` all work).
- `channel: "email"`: `email` is required; `mobile` is ignored.
- **200** → `{ "channel": "mobile", "mobile": "+919876543210", "resendAfter": 30 }` or `{ "channel": "email", "email": "asha@example.com", "resendAfter": 30 }`. An SMS code lasts 5 minutes, an email code 10; each allows 5 tries.
- **409** (register) the mobile number or email already has an account. **404** (login) no account uses the number.
- **429** asked again within 30 seconds, or a rate limit. **503** SMS (or, in production, email) isn't configured on the server: offer the other channel.

#### `POST /user/register` — create a customer account
Public · see rate limits

```json
{ "channel": "mobile", "name": "Asha Rao", "email": "asha@example.com", "mobile": "9876543210", "password": "at-least-8-chars", "code": "123456" }
```

```json
{ "channel": "email", "name": "Asha Rao", "email": "asha@example.com", "password": "at-least-8-chars", "code": "123456" }
```

- `name` 1–100 chars, `email` valid (stored lowercase), `password` 8–128 chars and `code` (the 6-digit code from `/user/otp/send` with `purpose: "register"` and the same `channel`) are always required.
- `mobile` is required for `channel: "mobile"` and optional for `channel: "email"`, where it is only saved as the contact `phone`.
- A code only verifies the channel it was sent on: an email code can't be used with `channel: "mobile"`, and the reverse.
- **201** → `data`: storefront token (string).
- **400** wrong or expired code (the message says how many tries are left), or `mobile` missing for `channel: "mobile"`.
- **409** `"An account already uses this email address. Sign in instead."` (or the same for the mobile number), or the email is reserved.

#### `POST /user/login` — customer login
Public · login limits

```json
{ "email": "asha@example.com", "password": "..." }
```

- **200** → `data`: storefront token (string), **or** `{ "requires2FA": true, "tempToken": "..." }` when 2FA is on (see [2FA login](#41-login-storefront-and-admin-panel-including-2fa)).
- **401** `"Invalid email or password"`.
- Admin accounts can also log in here and get a storefront token, but cart and checkout refuse them with `403`. See [Pitfalls](#6-pitfalls).

#### `POST /user/otp/login` — customer login with a mobile number
Public · see rate limits

First call `POST /user/otp/send` with `{ "mobile": "...", "purpose": "login" }`, then:

```json
{ "mobile": "9876543210", "code": "123456" }
```

- **200** → same as `/user/login`: a storefront token, or the 2FA object when 2FA is on.
- **400** wrong or expired code. **404** no account uses this number.

A sign-in screen can take one field: if the user types an email, ask for the password and call `/user/login`; if they type a mobile number, send a code and call `/user/otp/login`.

#### `POST /user/password/forgot` — email a password reset link
Public · see rate limits

```json
{ "email": "asha@example.com" }
```

- **200** with the same message whether or not an account uses the email: `"If an account uses this email address, we've sent it a link to reset the password."`
- The email links to `FRONTEND_URL/reset-password?token=<64 hex characters>`. The link expires in 30 minutes and works once; requesting another link cancels the previous one.
- **502** the email couldn't be sent; try again.

#### `POST /user/password/reset` — set a new password from the link
Public · see rate limits

```json
{ "token": "<token from the link>", "password": "at-least-8-chars" }
```

- **200** `"Your password has been reset. Sign in with your new password."` No token is returned: send the user to sign in. All of the account's existing sessions are signed out.
- **400** the link is invalid, expired or already used, or the password is too short.

#### `POST /user/admin` — admin panel login
Public · login limits

```json
{ "email": "admin@example.com", "password": "..." }
```

- **200** → `data`: admin-panel token (string), or the 2FA object above. Message: `"Admin Login Successfully"`.
- **401** `"Invalid Admin Credentials"`.
- **403** `"Access denied: Account is not registered as an admin"` (a customer account).

#### `POST /user/logout`
Send the current token in the header. No body.

- **200** → `data: {}`. The token is revoked on the server. Delete it locally as well.
- **400** `"Token is required for logout"` if no token was sent.

### 3.2 Two-factor authentication (2FA)

Works for both kinds of accounts. All routes except `verify-login` need a token (either kind).

#### `POST /user/2fa/verify-login` — finish a login that returned `requires2FA`
Public (uses the temp token) · 10 / 15 min per account

```json
{ "tempToken": "<from login>", "code": "123456", "isBackupCode": false }
```

- For a backup code, send it as `code` (for example `"A1B2-C3D4"`) with `isBackupCode: true`. Each backup code works once.
- **200** → `data`: the real token (string). It is an admin-panel token when the login started at `/user/admin`, otherwise a storefront token.
- **401** `"2FA verification session has expired. Please log in again."` The temp token lasts **5 minutes**; send the user back to the login form.
- **400** invalid code, or backup code already used.

#### `GET /user/2fa/status`
**200** →
```json
{
  "twoFactorEnabled": true,
  "remainingBackupCodes": 6,
  "user": { "id": "…", "name": "…", "email": "…", "role": "user", "phone": "…" }
}
```

#### `POST /user/2fa/setup` — start setup
10 / 15 min per account. Body: `{}` normally. If 2FA is **already on** (replacing the authenticator), send `{ "code": "123456" }` or `{ "password": "..." }`.

**200** →
```json
{
  "qrCode": "data:image/png;base64,…",   // put straight into <img src>
  "secret": "JBSWY3DPEHPK3PXP",
  "manualEntryKey": "JBSWY3DPEHPK3PXP",  // same value, for typing into the app
  "otpauthUri": "otpauth://totp/Urbix%20Store:…"
}
```

#### `POST /user/2fa/verify-setup` — confirm with the first code

```json
{ "code": "123456" }
```

**200** → `{ "twoFactorEnabled": true, "backupCodes": ["A1B2-C3D4", … 8 codes] }`. **These codes are shown only once.** Ask the user to save them.
**400** setup not started, or wrong code.

#### `POST /user/2fa/disable`
10 / 15 min. Body `{ "password": "..." }` or `{ "code": "123456" }`.
**200** → `{ "twoFactorEnabled": false }`. **401** `"Incorrect password"`. **400** wrong code, or 2FA not on.

#### `POST /user/2fa/regenerate-backup-codes`
10 / 15 min. Body `{ "code": "123456" }` or `{ "password": "..." }`.
**200** → `{ "backupCodes": [ … 8 new codes ] }`. The old codes stop working.

### 3.3 Profile & user management

#### `GET /user/profile` — own profile
Logged in. **200** → `User` (no password or 2FA secrets; includes `cartData` and `twoFactorEnabled`).
Admins can read anyone's with `GET /user/profile?id=<userId>` or `GET /user/profile/:id`.

#### `PUT /user/profile` — update own profile
Also `POST /user/profile` and `POST /user/update-profile` (same handler). Logged in.

```json
{ "name": "Asha R.", "phone": "9876543210" }
```

- All fields optional.
- Email and password **cannot** be changed through the API.
- **200** → updated `User`.
- Admins can update another user with `PUT /user/profile/:id`, or by adding `"userId"` to the body.

#### `GET /user/all` — list users
Admin. Query: `role` (`user` | `admin`), `search` (name or email), `page`, `limit` (default 20, max 100). Newest first.

**200** →
```json
{ "users": [User, …], "total": 57, "totalPages": 3, "currentPage": 1, "pageSize": 20,
  "counts": { "all": 57, "user": 55, "admin": 2 } }
```
plus `pagination` (with `maxPage`). `counts` are per role among the accounts that match `search`; `role` doesn't
narrow them, so they can label role tabs. `total` is the count for the requested role. Pages past `maxPage`
(5,000 accounts deep) are a **400**. Users in this list have no `cartData`.

#### `POST /user/create` — create a user with any role
Admin.

```json
{ "name": "…", "email": "…", "password": "8+ chars", "role": "user", "phone": "…" }
```

`role` (`user` | `admin`) defaults to `user`. **201** → `User`. **409** email taken.

#### `POST /user/update-user` and `POST /user/role` — edit another user
Admin. Both run the same handler.

```json
{ "userId": "<id>", "role": "admin", "name": "…", "phone": "…" }
```

- Changing `role` **signs that user out everywhere** (their tokens stop working).
- You can't remove your own admin role (`400`) or demote the env super admin (`403`).
- **200** → updated `User`.

#### `POST /user/delete` (`{ "userId": "<id>" }`) or `DELETE /user/:id`
Admin. **200** → `{}`. You can't delete yourself (`400`) or the super admin (`403`).

### 3.4 Products

#### `GET /product/list` — catalogue
Public. Search, filters, sort and paging all run on the server.

| Query | Meaning |
| --- | --- |
| `search` | Full-text search (name, description, category); falls back to a partial name match |
| `searchMode` | `catalog` (signed-in admins only; ignored otherwise): `search` matches product **name or SKU** instead. Every word must start a word of the name or be part of a variant SKU, case-insensitive; a query that is exactly one SKU returns only that product. Ranked best match first (exact SKU, SKU prefix, exact name, name prefix, words in order, the rest; then newest) when `sort` is `relevance` or missing, numbered and legacy pages only |
| `category` | Category **names**; comma-separate several (`category=Electronics,Furniture`) |
| `subCategory` | Sub-category **names**; comma-separate several. Usually sent with `category` (`category=Snacks&subCategory=Namkeen`) |
| `minPrice`, `maxPrice` | Range on the base `price` (before discount) |
| `bestseller` | `true` / `false` |
| `minRating` | `1`–`5`: average rating at least this. Products without reviews (average `0`) are left out |
| `minDiscount` | `1`–`100`: on sale by at least this many percent, through the product's `discount` or an active variant's `discountPercent` (`minDiscount=1` = anything on sale) |
| `minStock`, `maxStock` | Whole numbers ≥ 0: range on total `stock`. `maxStock=0` = out of stock; `minStock=1&maxStock=10` = low stock |
| `sort` | `newest` (default), `oldest`, `low-high` / `price_asc`, `high-low` / `price_desc`, `name-asc`, `name-desc`, `stock-asc`, `stock-desc`, `discount-desc`. With `search` and no `sort`: best match first (numbered pages only). `relevance`: best match first with `searchMode=catalog`, otherwise the same as no `sort` |
| `page`, `limit` | Numbered pages (`limit` default 20, max 100) |
| `paginate=true` | Numbered pages with an object payload (see below) |
| `cursor`, `limit` | "Load more" pages (see below). Empty `cursor=` for the first page |
| `withTotal=true` | With `cursor`: also return `pagination.total` |

Every sort ends with `_id`, so products that share a price, name or date keep one order and never repeat or go
missing between pages.

**Fields.** Each product in the list has only what a product card needs (`ProductCard`, defined in
`src/utils/productCard.ts`):

- **Main fields:** `_id`, `name`, `description`, `image`, `category`.
- **Labels:** `subCategory`, `bestseller`.
- **Price and rating:** `price`, `discount`, `stock`, `ratingAverage`, `ratingCount`, `date`.
- **Option picker:** `attributes`, `sizes`, `variantPrices`.
- **`variants`**, each with only `label`, `options`, `status`, `isDefault`, `price`, `mrp`, `stock`, `trackInventory`,
  `allowBackorder`, `images`, `netWeight` and `netWeightUnit`.

Fields the list leaves out (product `specifications`, variant nutrition, specs, SKU, barcode, tax, cost price and
dimensions) come from `POST /product/single`. A request with a **signed-in admin's** token gets full `Product`
documents instead, sent with `Cache-Control: private, no-store`. An invalid or non-admin token isn't an error: it
gets card fields.

The response shape depends on the paging parameters:

| You send | `data` is | `pagination` |
| --- | --- | --- |
| `page=N` | `ProductCard[]` | `total`, `page`, `limit`, `totalPages`, `hasNextPage`, `currentPage`, `pageSize`, `maxPage` |
| `paginate=true` | `{ products: ProductCard[], total, totalPages, currentPage, pageSize }` | as for `page` |
| `cursor=…` | `ProductCard[]` | `limit`, `hasNextPage`, `nextCursor` (`null` on the last page), and `total` with `withTotal=true` |
| none of these | `ProductCard[]` | **Deprecated.** At most 500 products (`PRODUCT_LIST_MAX`), `truncated: true` when there are more. Sent with a `Deprecation: true` header |

**Numbered pages** stop at `maxPage` = 5,000 products deep ÷ `limit` (`PRODUCT_LIST_MAX_OFFSET`); a later page is a
**400**. Totals are cached per filter for 60 s (`PRODUCT_COUNT_TTL_MS`); a product write clears the cache on the
server that handled it.

**Cursor pages** cost the same at any depth and don't count products. Send the returned `nextCursor` back as
`cursor`, with the same filters and `sort`, until it is `null`. Cursors work with `newest`, `oldest`, the price
sorts and the name sorts; any other `sort` is a **400**, and so is a cursor from a different sort. With `search`,
cursor pages follow `sort` (default `newest`), not best match.

```
GET /product/list?category=Tea&sort=name-asc&limit=30&cursor=
→ "pagination": { "limit": 30, "hasNextPage": true, "nextCursor": "eyJzIjoi…" }
GET /product/list?category=Tea&sort=name-asc&limit=30&cursor=eyJzIjoi…
```

#### `GET /product/:id/edit` — one product for the edit form
Admin. **200** → the full `Product` (every field the edit form needs), `Cache-Control: no-store`. **400** invalid
id, **404** not found.

#### `GET /product/stats` — catalogue counts
Admin. Query: `lowStock` (default 10): the "low stock" threshold.

**200** →
```json
{
  "lowStock": 10,
  "totals": { "all": 1247, "inStock": 1100, "lowStock": 90, "outOfStock": 57, "onSale": 210, "bestseller": 40 },
  "byCategory": [
    { "category": "Tea", "total": 52, "inStock": 40, "lowStock": 8, "outOfStock": 4, "units": 2100,
      "minPrice": 99, "maxPrice": 999, "preview": [{ "_id": "…", "name": "…", "image": "https://…" }] }
  ]
}
```

`totals` use the same filters as `/product/list` (`minStock`/`maxStock`, `minDiscount=1`, `bestseller=true`), so
each equals the `total` of the list it opens. `byCategory` has one row per category name products store,
including names no category has. `minPrice`/`maxPrice` are after the product-wide discount; `preview` is up to
4 products in name order.

#### `POST /product/single` — one product
Public. This read uses **POST**.

```json
{ "productId": "<id>" }
```

**200** → `Product`. **404** `"Product Not Found"`.

#### `POST /product/add` — create
Admin. JSON body (up to 100 KB). List fields may be sent as JSON arrays/objects or as JSON strings.

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `images` | string[] | yes, 1–30 | Public `http(s)` image URLs, in display order (first is the main photo). Upload the files to the asset host first. Duplicates are dropped |
| `name` | text | yes | ≤ 200 |
| `price` | number | yes, unless `variants` is sent | 0 – 10,000,000. With variants it is replaced by the cheapest variant price |
| `category` | text | yes | category name, ≤ 100 |
| `subCategory` | text | no | One of the category's sub-categories (name in any case, or slug); stored as its name. 400 when the category doesn't have it |
| `description` | text | no | ≤ 5000 |
| `discount` | number | no | 0–100 |
| `stock` | integer | no | default 50. Split evenly across sizes when `sizeStock` isn't sent |
| `bestseller` | boolean | no | |
| `attributes` | array | no | `[{"name":"Size","values":["S","M","L"]},{"name":"Color","values":["Black","White"]}]`. Max 10 attributes, 50 values each |
| `sizes` | array | no | Legacy `["S","M"]`; becomes a `Size` attribute |
| `sizeStock` | object | no | `{"S":10,"M":5}`. Keys must be values of the `Size` attribute. When sent, `stock` = their sum |
| `variantPrices` | array | no | `[{"attribute":"Size","value":"XL","priceDelta":20}]` |
| `variantImages` | array | no | `[{"attribute":"Color","value":"Black","image":"https://…/black.jpg"}]`. `image` must be one of `images`; other links are dropped |
| `variants` | array | no | `[{"options":{"Weight":"150g","Flavour":"Masala"},"sku":"CH-150-M","price":55,"stock":12,"images":["https://…/masala.jpg"]}]`. `options` may also be `[{name,value}]`; it must pick one value of every attribute. `price` required, `stock` defaults to 0, `sku` optional but unique, `images` must be among `images`. Max 100. When sent non-empty, `price`/`stock` are derived from them and `variantPrices`, `variantImages` and `sizeStock` are cleared |
| `specifications` | object | no | Shared by all variants: `{"weight":500,"weightUnit":"g","servings":"2-3 people","shelfLife":"6 months","ingredients":["Wheat flour","Sugar"],"benefits":["High in fibre","No preservatives"]}`. All fields optional. `weightUnit` is one of `g`, `kg`, `ml`, `l`, `pcs` (default `g`). `ingredients` may also be one comma-separated string and `benefits` one string with one benefit per line. Limits: servings ≤ 100 chars, shelfLife ≤ 200, 100 ingredients (≤ 200 chars each), 20 benefits (≤ 300 chars each) |

Option names and values **can't contain `.` or `/`, and can't start with `$`** (write `1,5L` or `1-5L`, not `1.5L`).

**200** → the created `Product` (the status is 200, not 201).

#### `POST /product/update` — edit
Admin. JSON body.

Send `id` (or `productId`) plus any fields from `/add`. `subCategory: ""` removes the sub-category; changing `category` without sending `subCategory` clears it too. `images`, when sent, **replaces** the whole image list (in order, 1–30); leave it out to keep the current images. `variantImages` links must point at the final image list.

`variants`, when sent, replaces the whole list (`[]` turns them off). Left out, the stored variants are kept,
minus any whose option value was removed, and their photos are trimmed to the final image list. A product with
variants rejects a bare `stock` (400): restock by sending `variants` with the new counts.

`specifications`, when sent, replaces the whole object (fields left out are cleared; `null` clears them all). Left out, they are kept.

Sending `sizeStock` as `{}` clears per-size stock. **200** → updated `Product`.

#### `POST /product/bulk-upload` — create or update products from a CSV
Admin. `multipart/form-data` with the CSV in the field **`file`** (≤ 2 MB, ≤ 2000 rows, UTF-8; in Excel use *Save As → CSV UTF-8*).
Options, as query parameters or form fields: `dryRun=true` validates and reports without writing; `createCategories=true` creates categories the file names that don't exist yet (otherwise they are errors).

- **One row per variant** (pack size / flavour). Rows with the same `handle` (or, without a handle, the same `name`) become one product. Product columns (`name`, `category`, `description`, `images`, `ingredients`, …) are read from the product's first row and may be left blank on the others.
- A product with option values or a `netWeight` gets variants (MRP, SKU, GST and nutrition live on variants). `option1Name` defaults to `Pack Size` and `option1Value` to `netWeight` + `netWeightUnit` (e.g. `500 g`); up to 3 options. A single row with neither is a **simple product** (price and stock only; variant columns are then rejected).
- Lists (`images`, `variantImages`, `ingredients`, `benefits`) are separated with `|`. Without any image, the product gets a placeholder (`https://placehold.co/…` with its name) to replace later.
- `category` may be a category name or slug, in any case. Column names are matched ignoring case and spaces (`Selling Price` works); unknown columns are rejected. Required: `name`, `category`, `sellingPrice`.
- **Update or create**: a row with a `productId` (written by `/product/bulk-export`) updates that product; without one (or with an id this database doesn't have) it creates a product. New products whose name already exists in the same category are **skipped**, so a file can be uploaded again safely.
- Updates lay each row over the stored variant with the same options, so fields the CSV has no column for (dimensions, specs, highlights, order limits, warehouse) are kept. Products whose data doesn't change are reported as `unchanged` and not written.
- **Stale files are refused**: the export's `version` is the product's last update time. If the product changed after the export (an order took stock, another admin edited it), that product is an error: export again and redo the edit.
- Every product goes through the same validation as `/product/add`; SKUs must be unique in the file and the catalogue. HSN codes that a spreadsheet stripped of their leading 0 (`902`) are read as `0902`; numbers a spreadsheet turned into `8.9E+12` are rejected with a hint.
- **All or nothing**: if any row has a problem, nothing is written; the writes run in one transaction.

**200** →
```jsonc
{
  "dryRun": false, "rows": 69,
  "created":   [ { "name": "Premium Basmati Rice", "category": "Staples & Grains", "rows": [2, 3], "variants": 2, "placeholderImages": true, "id": "<id>" } ],
  "updated":   [ { "name": "Assam CTC Tea", "category": "Drinks", "rows": [26, 27], "id": "<id>", "changes": ["price", "variants", "stock"] } ],
  "unchanged": [ { "name": "Mustard Oil", "category": "Fats & Oils", "rows": [30], "id": "<id>" } ],
  "skipped":   [ { "name": "Turmeric Powder", "category": "Spices and Masalas", "rows": [20, 21], "reason": "Already in the catalogue" } ],
  "categoriesCreated": ["Staples & Grains"],
  "errors": []
}
```
**400** → nothing was imported. `message` summarises; `errors` lists every problem with its spreadsheet rows (the header is row 1):
`[{ "rows": [7], "product": "basmati-rice", "message": "sellingPrice: Selling price can't be more than the MRP", "text": "Row 7 (basmati-rice): sellingPrice: …" }]`.
**409** → a product changed while the import was being written; nothing was imported (when transactions are available). Export again and retry.

#### `GET /product/bulk-export`
Admin. Downloads `products-<date>.csv`: every product in the upload format, with `productId` and `version`, to edit and upload again. `?category=Drinks,Fats %26 Oils` limits it to some categories.
Response headers: `X-Export-Count` (products in the file) and `X-Export-Skipped` (products the CSV can't describe without losing data: old per-size products without variants, or more than 3 options; they are left out).

#### `GET /product/bulk-template`
Admin. Downloads `product-import-template.csv`: every column, with example rows (a product in two pack sizes and one with a single pack).

| Column | Level | Notes |
| --- | --- | --- |
| `productId` | product | Filled in by the export: the row then updates that product. Leave blank to create a new product |
| `version` | product | Filled in by the export (e.g. v1765790430123); don't edit. The update is refused if the product changed after the export |
| `handle` | product | Groups rows into one product (e.g. "basmati-rice"). Defaults to the name |
| `name` (required) | product | Product name, up to 200 characters |
| `category` (required) | product | Category name or slug |
| `description` | product | Up to 5000 characters |
| `bestseller` | product | true / false |
| `discount` | product | Extra discount %, 0-100 (only applies to variants without an MRP) |
| `images` | product | Image URLs separated by \|. Blank: a placeholder image |
| `weight` | product | Net weight shown on the product page, e.g. 500 |
| `weightUnit` | product | g, kg, ml, l or pcs |
| `servings` | product | e.g. "4-5 people" |
| `shelfLife` | product | e.g. "6 months from packaging" |
| `ingredients` | product | Separated by \|, in label order |
| `benefits` | product | Separated by \| |
| `option1Name` | variant | Defaults to "Pack Size" |
| `option1Value` | variant | e.g. "500 g". Defaults to netWeight + netWeightUnit. No "." or "/" |
| `option2Name` | variant | Optional second option, e.g. "Flavour" |
| `option2Value` | variant | e.g. "Masala" |
| `option3Name` | variant | Optional third option |
| `option3Value` | variant |  |
| `sku` | variant | Unique across the catalogue |
| `barcode` | variant | 8, 12, 13 or 14 digit EAN/UPC |
| `sellingPrice` (required) | variant | Price the shopper pays (INR) |
| `mrp` | variant | MRP (INR), at least the selling price |
| `costPrice` | variant | Your cost (INR), not shown to shoppers |
| `gstRate` | variant | 0, 5, 12, 18 or 28 |
| `hsnCode` | variant | 4 to 8 digits |
| `stock` | variant | Whole number. Default 0 |
| `netWeight` | variant | Pack weight, e.g. 500 |
| `netWeightUnit` | variant | g, kg, ml, l or pcs |
| `variantImages` | variant | This variant's photos, separated by \|. They may differ from the product's images. Blank: the product's first image |
| `isDefault` | variant | true on the variant shown first. Default: the first row |
| `status` | variant | active (default), draft or hidden |
| `energyKcal` | variant | Per 100 g / 100 ml |
| `protein` | variant | g per 100 g |
| `carbohydrates` | variant | g per 100 g |
| `sugar` | variant | g per 100 g |
| `fat` | variant | g per 100 g |
| `saturatedFat` | variant | g per 100 g |
| `sodium` | variant | mg per 100 g |

#### `POST /product/discount`
Admin.

```json
{ "productId": "<id>", "discount": 15 }
```

**200** → updated `Product`.

#### `POST /product/remove` (alias `POST /product/delete`)
Admin. Body `{ "productId": "<id>" }` (or `id`). **200** → `{}`.

#### `GET /product/insights/:productId` (or `POST /product/insights` with `{ "productId" }`)
Admin. Product dashboard data:

```jsonc
{
  "product": { "_id", "name", "description", "price", "discount", "discountedPrice", "category",
               "attributes", "sizes", "image", "bestseller", "storeName", "sellerId", "date", "createdAt" },
  "sales": {
    "totalOrders": 12, "totalUnitsOrdered": 20, "totalUnitsSold": 15, "pendingUnits": 5,
    "totalRevenue": 1499.25, "potentialRevenue": 1999.0,
    "statusBreakdown": { "Placed": 2, "Processing": 1, "Shipped": 3, "Delivered": 5, "Cancelled": 1 },   // order stages
    "fulfillmentBreakdown": { "Pending": 1, "Placed": 2, "Processing": 1, "Shipped": 3, "Delivered": 5, "Cancelled": 1 }, // also awaiting payment
    "sizeBreakdown": { "M": 8, "L": 12 },
    "paymentBreakdown": { "Razorpay": { "count", "units", "revenue" }, "Stripe": { … }, "COD": { … } },
    "recentOrders": [ { "orderId", "razorpayOrderId", "orderNumber" /* older orders */, "date", "customer": { "name", "email", "phone", "city", "country" },
                        "sizes": "M (x1), L (x2)", "quantity", "subtotal", "status", "paymentStatus", "paymentMethod", "payment" } ],  // latest 15
    "monthlySales": [ { "month": "2026-11", "units": 6, "revenue": 450, "orders": 4 } ]   // last 12 months
  },
  "inventory": { "currentStock": 30, "sizeStock": { "M": 10, "L": 20 }, "stockStatus": "In Stock | Low Stock | Out of Stock",
                 "sellThroughRate": 40, "totalInventoryHandled": 50 },
  "reviews": { "stats": RatingStats, "items": [Review, …] }   // all statuses, latest 20
}
```

#### `GET /product/:id/marketing?range=7d|30d|90d|12m|all`
Admin. The product's marketing analysis report, for one period (default `30d`) compared with the equal period
before it (`previous` is `null` for `all`). Days, weekdays and hours are in `REPORT_TIME_ZONE` (default
`Asia/Kolkata`). Cached for 60 s per product and range; `&refresh=1` skips the cache.

"Sold" means paid, or delivered cash on delivery, and not fully refunded. Revenue is this product's lines at the
price paid. An order's `discountAmount` is shared out over its lines by value. "Abandoned" means a checkout that
was never paid and was closed by the system (the payment window expired).

```jsonc
{
  "generatedAt", "range", "timeZone",
  "period": { "start", "end", "previousStart", "bucket": "day | week | month", "days" },
  "product": { "_id", "name", "image", "category", "price", "discount", "effectivePrice", "stock", "bestseller", "createdAt" },
  "kpis": {
    "current":  { "checkouts", "paidOrders", "unitsSold", "revenue", "abandoned", "awaitingPayment", "cancelledAfterPayment",
                  "refunded", "delivered", "buyers", "couponOrders", "discountGiven", "avgBasketValue", "avgUnitsPerOrder" },
    "previous": { … } | null
  },
  "funnel": { "wishlisted", "inCarts", "cartUnits",   // live counts (now)
              "checkouts", "paid", "delivered" },     // the period
  "series": [ { "key": "2026-12-14", "revenue", "units", "orders" } ],   // every bucket, zero-filled
  "geography": { "states": [ { "name", "revenue", "units", "orders" } ], "cities": [ … ] },   // top 8 by revenue
  "coupons": [ { "code", "orders", "revenue", "discount" } ],                                // top 6
  "pricePoints": [ { "price", "units", "revenue", "orders" } ],                              // price paid, ascending
  "timing": { "weekday": [ { "orders", "units" } × 7, Monday first ], "hour": [ … × 24 ] },
  "crossSell": [ { "productId", "name", "image", "orders", "units" } ],                       // top 5 bought together
  "customers": { "buyers", "newToStore", "returning", "buyersAllTime", "repeatBuyersAllTime" },
  "reviews": { "current": { "count", "average", "positive", "negative" }, "previous": { … } | null, "allTime": { "count", "average" } },
  "category": { "name", "rank" /* null if no sales */, "sellers", "products", "productRevenue", "categoryRevenue", "share" },
  "inventory": { "stock", "dailyVelocity", "daysOfCover" /* null when nothing sold */ }
}
```

### 3.5 Categories

Each category can have **sub-categories**, one level deep (Snacks → Namkeen, Chips & Crisps). They are returned inside the category as `subCategories`. Products store the category **name** and the sub-category **name** as text (`category`, `subCategory`), not IDs. Use those names when creating products and filtering the catalogue.

#### `GET /category` (alias `GET /category/list`)
Public.

| Query | Result |
| --- | --- |
| *(none)* | All categories, sorted by name |
| `search=…` | Filter by name, slug or description |

**200** → `Category[]`. (The first call on an empty database creates a default set of categories.)

#### `GET /category/:id`
Public. **200** → `Category`.

#### `POST /category` (alias `POST /category/add`)
Admin.

```json
{ "name": "Smartwatches", "slug": "smartwatches", "description": "", "image": "https://…", "emoji": "⌚" }
```

`slug` is optional (made from the name). **201** → `Category`. **409** slug already used.

#### `PUT /category/:id` (aliases `PUT /category/update/:id`, `POST /category/update` with `id` in the body)
Admin. Any of the fields above. **Renaming a category also renames it on every product** that used the old name (the message says how many products moved). **200** → `Category`.

#### `DELETE /category/:id` (alias `POST /category/delete` with `{ "id" }`)
Admin. Refused (`400`) while any product uses the category. Its sub-categories go with it. **200** → `{ "id": "<id>" }`.

#### `GET /category/:id/subcategories`
Public. **200** → `SubCategory[]`, sorted by name. **404** unknown category.

#### `GET /category/:id/subcategories/:subId`
Public. **200** → `SubCategory`. **404** unknown category, or the sub-category isn't in it.

#### `POST /category/:id/subcategories`
Admin.

```json
{ "name": "Namkeen", "slug": "namkeen", "description": "", "image": "https://…", "emoji": "🥨" }
```

Only `name` is required; `slug` is made from the name. **201** → the new `SubCategory`. **409** the category already has a sub-category with that name or slug.

#### `PUT /category/:id/subcategories/:subId`
Admin. Any of the fields above. **Renaming a sub-category also renames it on every product** of the category that used the old name (the message says how many moved). **200** → `SubCategory`. **409** name or slug taken by another sub-category of the category.

#### `DELETE /category/:id/subcategories/:subId`
Admin. Refused (`400`) while any product uses the sub-category. **200** → `{ "id": "<subId>", "categoryId": "<id>" }`.

### 3.6 Cart

Buyer only. The cart is stored on the server, per account. All three routes are **POST** and return the whole cart (`Cart`) as `data`.

#### `POST /cart/get`
No body. **200** → `Cart`, for example `{ "665f…": { "M / Black": 2 } }`.

#### `POST /cart/add` — add **one** unit

```json
{ "itemId": "<productId>", "size": "M / Black" }
```

- `size` is the [variant label](#variant-labels-and-prices) (`"Standard"` for products without options).
- **400** `"This piece is currently out of stock"`, `"Only 3 available — you already have 3 in your bag"`, `"Please select a Color for 'Tee'"`, `"Invalid product option"`. **404** product not found.

#### `POST /cart/update` — set the quantity

```json
{ "itemId": "<productId>", "size": "M / Black", "quantity": 3 }
```

`quantity` 0–99; **0 removes the line**. **400** if more than the available stock.

There is no "clear cart" route. The server removes purchased lines itself after checkout, except for orders placed with `keepCart: true` (see [Checkout](#43-checkout)).

### 3.7 Checkout & orders

#### `POST /order/checkout` — place an order
Buyer. The same handler also answers at `POST /checkout` and `POST /payment/checkout`.

Headers: `Idempotency-Key: <uuid per checkout attempt>` (recommended; or send `idempotencyKey` in the body).

```jsonc
{
  "items": [
    { "productId": "<id>", "size": "M / Black", "quantity": 2 }     // 1–50 lines; quantity 1–99; "_id" accepted instead of productId
  ],
  "address": {                                                     // or "shippingAddress"
    "firstName": "Asha", "lastName": "Rao", "email": "asha@example.com",
    "phone": "9876543210", "street": "12 MG Road", "city": "Bengaluru",
    "state": "KA", "zipcode": "560001", "country": "India"
  },
  "paymentProvider": "Razorpay", // optional: Razorpay is the only method; anything else → 400
  "notes": "Leave at the door",  // optional, ≤ 500
  "keepCart": true               // optional: "Buy now" checkouts. Paying leaves the cart alone
}
```

- Address: required `firstName, phone, street, city, state, zipcode`. `country` defaults to `India`. `phone` must be 6–20 characters of digits, spaces or `+ ( ) -`. Also accepted: `name` for `firstName`, `mobileNumber` for `phone`, `addressLine1` for `street`, `zip` / `postalCode` for `zipcode`.
- The server ignores any prices sent by the client and uses the catalogue. Every line's stock is reserved together: if one line can't be covered, nothing is reserved and you get `400` with the shortage.

**201** →
```jsonc
{
  "id": "order_N8x…",           // Razorpay order id: pass as order_id to Razorpay Checkout
  "amount": 109900,             // PAISE, for Razorpay
  "currency": "INR",
  "key": "rzp_live_…",          // Razorpay key id (public)
  "order": {                    // public fields only
    "_id", "razorpayOrderId", "items", "subTotal", "taxAmount", "shippingCost", "discountAmount",
    "grandTotal", "shippingAddress", "fulfillmentStatus", "paymentStatus", "notes",
    "reservationExpiresAt", "createdAt"
  },
  "payment": PublicPayment,
  "paymentDeadline": "2026-12-07T10:30:00.000Z"   // stock is held until then; unpaid after that → cancelled
}
```

| Error | When |
| --- | --- |
| 400 | Empty items, bad address, out of stock, invalid option, online total under ₹1 |
| 403 | Admin account |
| 404 | `"Product '<name>' is no longer available"` |
| 409 | Retried with an `Idempotency-Key` whose order was cancelled. Make a new key |
| 429 | More than 20 checkouts in 15 minutes from this account |
| 502 | Gateway couldn't start the payment (the order is cancelled and its stock released) |
| 400 | `paymentProvider` other than Razorpay |
| 502 | Razorpay couldn't create the order (nothing was saved; try again) |
| 503 | Razorpay isn't configured on the server |

Repeating a request with the same `Idempotency-Key` returns the original order with **200** instead of creating a second one.

#### `POST /order/razorpay`
Older alias of the same checkout. Same body and response. (`/order/place`, the cash-on-delivery shortcut, no longer exists.)

#### `POST /order/verifyRazorpay` (alias `POST /payment/verify`)
Logged in (the order's owner). Send what Razorpay Checkout passes to its `handler`, plus our order ID:

```json
{
  "razorpay_order_id": "order_N8x…",
  "razorpay_payment_id": "pay_N8y…",
  "razorpay_signature": "…",
  "orderId": "<our order _id>"
}
```

All three `razorpay_*` fields are required; `orderId` is optional (if sent, it must be the order this Razorpay order belongs to).

The server accepts the payment only if the signature is valid (no fallback, no test bypass), then fetches the payment from Razorpay and checks it is for this order, in INR, for exactly the order total, and captured. An authorized payment is captured first.

**200** → `{ "order": <public order>, "payment": PublicPayment }` with `order.paymentStatus: "Paid"`. Calling it again for the same payment also returns 200.

| Error | When |
| --- | --- |
| 400 | Missing field, invalid signature, payment doesn't match the order, or the payment failed |
| 403 | Not your order |
| 404 | No checkout for this Razorpay order |
| 409 | Razorpay hasn't completed the payment yet. Show "processing"; the order updates by itself |
| 429 | Too many verification attempts |
| 502 | Razorpay couldn't be reached. Tell the user the order will update automatically if they were charged; the server reconciles within minutes |

#### `GET /order/delivery` — delivery fee
Public.

**200** → `{ "deliveryCharge": 10, "freeDeliveryThreshold": 499 }` (rupees). Checkout charges `deliveryCharge` unless the items' `subTotal` is `freeDeliveryThreshold` or more, in which case delivery is free. Use it for the cart's "₹X away from free delivery" message and its price breakdown.

#### `GET /order/userorders` (also POST) — my orders
Logged in. Query `page`, `limit`. Newest first.
**200** → `Order[]` with `payments` populated and `items[].productId` populated (see [Pitfalls](#6-pitfalls)), plus `pagination`.
Admins can pass `?userId=<id>` to see a customer's orders.

#### `GET /order/list` (also POST with the same fields in the body) — order management
Admin.

| Query | Meaning |
| --- | --- |
| `status` | `Pending` (awaiting payment), `Placed`, `Processing`, `Shipped`, `Delivered`, `Cancelled`, or `ALL` |
| `paymentStatus` | `Unpaid`, `Paid`, `Refunded` |
| `search` | Razorpay order id (`order_…`), older order number prefix (`ORD-2026…`), exact customer email, exact phone, or order `_id` |
| `from`, `to` | ISO dates on `createdAt` |
| `page`, `limit` | |

**200** → `Order[]` (newest first, `payments` and `items[].productId` populated) plus `pagination`.

#### `POST /order/status` — change fulfilment status
Admin.

```json
{ "orderId": "<id>", "status": "Shipped", "reason": "optional, used when cancelling" }
```

`status` is one of `Placed`, `Processing`, `Shipped`, `Delivered`, `Cancelled`. Allowed moves:

| From | To |
| --- | --- |
| Pending (awaiting payment) | Cancelled (payment moves it to Placed; by hand only for older cash-on-delivery orders) |
| Placed | Processing, Shipped, Delivered, Cancelled |
| Processing | Placed, Shipped, Delivered, Cancelled |
| Shipped | Placed, Processing, Delivered, Cancelled |
| Delivered, Cancelled | nothing (final) |

Rules the UI should reflect:
- A **paid** order can't be cancelled here (`409`). Refund it in the Razorpay dashboard first; once the refund webhook marks it **Refunded**, it can be cancelled.
- An **unpaid online** order can only be cancelled (`409` otherwise).
- Marking an older cash-on-delivery order **Delivered** also marks it **Paid**.
- Cancelling puts the stock back.

**200** → the updated `Order`. **409** `"Cannot change an order from Delivered to Shipped"`, or `"The order changed … Please refresh"`.

#### `GET /order/dashboard` (also POST) — sales dashboard
Admin.

```jsonc
{
  "totalRevenue": 12345.5,      // paid orders, plus delivered unpaid ones (older COD orders)
  "totalOrders": 210,
  "deliveredOrders": 150,
  "pendingOrders": 40,          // Placed + Processing + Shipped (not awaiting payment)
  "totalProducts": 87,
  "totalUsers": 530,
  "paymentDistribution": { "razorpay": 120, "cod": 80, "stripe": 10 },   // cod / stripe: older orders only
  "recentOrders": [Order, …],   // latest 5
  "monthlySales": [ { "_id": "2026-07", "revenue": 2100, "orders": 31 } ]  // last 6 months, oldest first, excludes cancelled
}
```

#### `POST /order/delete`
Admin. `{ "orderId": "<id>" }`. Only for orders where no money ever moved (abandoned or test orders). **409** for paid orders, or while an online payment window is still open. **200** → `{}`.

### 3.8 Payments

#### `GET /payment/list` (also `POST /payment/list`, `GET /payment/admin/all`) — transaction ledger
Admin.

| Query | Meaning |
| --- | --- |
| `status` | `Initiated`, `Success`, `Failed`, `Refunded`, or `ALL` |
| `provider` | `Razorpay`, `Stripe`, `COD` (the last two: older records only), or `ALL` |
| `search` | Transaction id (partial), gateway payment id, payment `_id` or order `_id` |
| `page`, `limit` | |

**200** →
```jsonc
{
  "payments": [Payment, …],   // with attempts; orderId populated: { razorpayOrderId, orderNumber, grandTotal, fulfillmentStatus, paymentStatus, items, shippingAddress, createdAt }
                              // userId populated:  { name, email, phone }
  "stats": {
    "totalTransactions": 300, "totalSuccessAmount": 45000, "successCount": 250, "failedCount": 20,
    "initiatedCount": 20
  },
  "total": 300, "page": 1, "pages": 6
}
```
plus `pagination`. `stats` ignores the `status` and `search` filters, but respects `provider`.

#### `GET /payment/order/:orderId`
Logged in (order owner or admin). **200** → for admins `Payment[]`, for the owner `PublicPayment[]`; newest first.

#### `GET /payment/:paymentId`
Logged in (payer or admin). **200** → `Payment` with `orderId` and `userId` populated.

### 3.9 Reviews

Only customers with a **paid or delivered, non-cancelled order** for the product can review it. New and edited reviews start as `pending` and only appear publicly once an admin approves them. The admin also gets an email with approve/reject links.

#### `GET /review/product/:productId` — public reviews
Public. Query `page`, `limit`.
**200** → `{ "reviews": Review[], "stats": RatingStats }` (approved reviews only, newest first) plus `pagination`.

#### `GET /review/my-review/:productId`
Logged in. **200** → `{ "review": Review | null, "canReview": boolean }`. The review is returned even while it is pending, so you can show "Awaiting approval". `canReview` is true when the user has a qualifying purchase.

#### `POST /review/add` — add or edit (one review per user per product)
Logged in.

```json
{ "productId": "<id>", "rating": 5, "title": "Great fit", "comment": "At least 3 characters…" }
```

`rating` 1–5 (integer), `title` ≤ 120 (optional), `comment` 3–2000.
**201** → `{ "review": Review }` with `status: "pending"`. **403** the user hasn't bought it.

#### `POST /review/delete` (`{ "reviewId": "<id>" }`) or `DELETE /review/:id`
Logged in: the author or an admin. **200** → `{}`.

#### `GET /review/admin/list` — moderation queue
Admin. Query `status` (`all` | `pending` | `approved` | `rejected`), `productId`, `search` (name, title, comment), `page`, `limit`.

**200** →
```json
{
  "reviews": [Review, …],
  "counts": { "all": 40, "pending": 5, "approved": 33, "rejected": 2 }
}
```
plus `pagination`. `productId` is populated with `{ name, image, price, category }` and `userId` with `{ name, email }`.

#### `POST /review/admin/update-status`
Admin.

```json
{ "reviewId": "<id>", "status": "rejected", "rejectionReason": "Off-topic" }
```

`status`: `pending`, `approved` or `rejected`. **200** → `Review`. The product's rating updates right away.

#### `GET` / `POST /review/mail-action`
Used by the email links; the API serves the HTML pages itself. Frontends don't call these.

### 3.10 Newsletter

#### `POST /newsletter/subscribe`
Public · 30/hour per IP.

```json
{ "email": "someone@example.com" }
```

**200** → `data: null`, message `"You're subscribed. Watch your inbox for offers."`. Subscribing again gives the same answer.

### 3.11 System routes (not called by frontends)

| Route | Purpose |
| --- | --- |
| `GET /` | Health check, returns plain text `Urbix eCommerce API is running...` |
| `POST /webhook` (also `/api/v1/order/webhook`, `/api/v1/payment/webhook`) | Razorpay webhooks. Set the URL in the Razorpay dashboard to `<BACKEND_URL>/webhook`. Events: `payment.authorized`, `payment.captured`, `payment.failed`, `order.paid`, `refund.processed`. Bad or missing signature → `400` |
| `GET`/`POST /order/maintenance/release-expired` | Cron job: reconciles open Razorpay payments, then cancels unpaid online orders past their deadline. Needs `Authorization: Bearer <CRON_SECRET>` |

---

## 4. Flows

### 4.1 Login (storefront and admin panel), including 2FA

```js
async function login(email, password, { admin = false } = {}) {
  const { data: res } = await api.post(admin ? '/api/v1/user/admin' : '/api/v1/user/login', { email, password });
  if (typeof res.data === 'string') return saveToken(res.data);          // done
  if (res.data.requires2FA) return { needs2FA: true, tempToken: res.data.tempToken };
}

async function finish2FA(tempToken, code, isBackupCode = false) {
  const { data: res } = await api.post('/api/v1/user/2fa/verify-login', { tempToken, code, isBackupCode });
  return saveToken(res.data);   // a string token
}
```

- Show the code screen with a "Use a backup code" toggle. If the user takes longer than 5 minutes, verify-login returns `401`; restart from the password step.
- **Storefront:** after login, decode the token. If `role` isn't `user`, tell the person this is an admin account and point them to the admin panel (cart and checkout will refuse them).

Turning 2FA on (profile or settings page): `POST /2fa/setup` → show `qrCode` and `manualEntryKey` → user types the first code → `POST /2fa/verify-setup` → show the 8 `backupCodes` once, with a copy or download button.

### 4.2 Cart

1. On app load, when logged in: `POST /cart/get` → keep the `Cart` in state.
2. Product page: build the variant label from the selected options → `POST /cart/add`. Disable "Add" until every attribute has a value chosen.
3. Cart page: for each `productId` in the cart, look up the product (from `/product/list` data you already have, or `/product/single`) and show one row per label. **Skip product IDs that no longer exist and labels with quantity 0** (the cart can still hold products that were deleted later).
4. Quantity changes → `POST /cart/update` (`quantity: 0` removes the row).
5. Every cart call returns the full cart: replace your state with it.

### 4.3 Checkout

Build `items` from the cart:

```js
const items = Object.entries(cart).flatMap(([productId, labels]) =>
  Object.entries(labels).filter(([, qty]) => qty > 0).map(([size, quantity]) => ({ productId, size, quantity })));
```

Create **one idempotency key per checkout attempt** (`crypto.randomUUID()`) and reuse it if the user retries after a network error. This prevents double orders. Create a new key once an order has succeeded or been cancelled.

**Razorpay** (load `https://checkout.razorpay.com/v1/checkout.js` first)

```js
const { data: res } = await api.post('/api/v1/order/checkout',
  { items, address }, { headers: { 'Idempotency-Key': key } });
const { id, amount, currency, key: razorpayKey, order } = res.data;

const rzp = new window.Razorpay({
  key: razorpayKey,
  amount,                       // already in paise
  currency,
  order_id: id,
  name: 'Urbix',
  prefill: { name: address.firstName, email: address.email, contact: address.phone },
  handler: async (rzpResponse) => {
    // rzpResponse = { razorpay_payment_id, razorpay_order_id, razorpay_signature }
    await api.post('/api/v1/order/verifyRazorpay', { ...rzpResponse, orderId: order._id });
    await refreshCart();        // purchased lines are removed once the payment succeeds
    navigate(`/orders?placed=${order.razorpayOrderId}`);
  },
  modal: {
    ondismiss: () => {
      // The order stays Unpaid and holds stock until res.data.paymentDeadline (30 min by default),
      // then it is cancelled automatically. The cart is untouched, so the user can try again.
    },
  },
});
// A failed try (declined card, cancelled UPI) doesn't close Checkout: the customer can try again on the
// same order. The server records every failed try and its reason (payment.attempts); just show the message.
rzp.on('payment.failed', (resp) => showError(resp.error.description));
rzp.open();
```

If the browser closes before `verifyRazorpay` runs, the Razorpay webhook (when configured on the server) still marks the order paid, and the reconciliation job catches anything both missed.

### 4.4 Reviews (product page)

1. `GET /review/product/:productId?page=1` → list and rating summary.
2. If logged in: `GET /review/my-review/:productId`.
   - `canReview: false` → hide the form or show "Only customers who bought this can review".
   - `review` present → pre-fill the form; if `status` is `pending`, show "Awaiting approval"; if `rejected`, show `rejectionReason`.
3. Submit → `POST /review/add` → show "Thanks, your review will appear once approved."

### 4.5 Product form (admin panel)

Images are uploaded to the asset host separately; the form only sends their URLs.

```js
await api.post('/api/v1/product/add', {
  name: form.name,
  price: form.price,
  category: form.category,          // category name
  description: form.description,
  discount: form.discount ?? 0,
  bestseller: form.bestseller,
  images: form.imageUrls,           // e.g. ['https://assets.example.com/products/tee-black.jpg', ...]
  attributes: [{ name: 'Size', values: ['S', 'M', 'L'] }, { name: 'Color', values: ['Black', 'White'] }],
  sizeStock: { S: 10, M: 15, L: 5 },
  variantPrices: [{ attribute: 'Size', value: 'L', priceDelta: 5 }],
  variantImages: [{ attribute: 'Color', value: 'White', image: form.imageUrls[1] }],
  specifications: {                 // same for every variant
    weight: 500, weightUnit: 'g',
    servings: '2-3 people',
    shelfLife: '6 months from packaging',
    ingredients: ['Wheat flour', 'Sugar', 'Cocoa (5%)'],
    benefits: ['High in fibre', 'No added preservatives'],
  },
});
```

For **edit**, add `id: product._id` and post to `/api/v1/product/update`. Send `images` with the full, ordered list to change images; leave it out to keep them.

Get category names from `GET /category` for the category dropdown.

### 4.6 Orders (admin panel)

- List with `GET /order/list?status=…&page=…`.
- Status dropdown: offer only the moves allowed from the current status (table in [3.7](#post-orderstatus--change-fulfilment-status)). Hide "Cancel" once the order is paid.
- There is no refund endpoint: refunds are issued from the Razorpay dashboard, and the `refund.processed` webhook records them (`amountRefunded` on the payment; `Refunded` status on a full refund).
- Show a warning badge on orders with `requiresRefund: true` (money arrived after the order was cancelled) and on payments with a non-empty `extraPaymentIds` (the customer paid twice): both need a refund in the gateway dashboard. Both clear themselves once the refund is processed.

---

## 5. Which screen calls what

### Storefront

| Screen | Calls |
| --- | --- |
| Header / menu | `GET /category`, `POST /cart/get` (if logged in) |
| Home | `GET /product/list?bestseller=true&page=1&limit=10`, `GET /product/list?sort=newest&page=1&limit=10` |
| Collection / search | `GET /product/list?search=&category=&minPrice=&maxPrice=&sort=&page=` |
| Product page | `POST /product/single`, `GET /review/product/:id`, `GET /review/my-review/:id`, `POST /cart/add`, `POST /review/add` |
| Cart | `POST /cart/get`, `POST /cart/update` |
| Checkout | `GET /order/delivery`, `POST /order/checkout`, `POST /order/verifyRazorpay` |
| Orders | `GET /order/userorders?page=` |
| Login / sign-up | `POST /user/login`, `POST /user/otp/send`, `POST /user/otp/login`, `POST /user/register`, `POST /user/2fa/verify-login` |
| Forgot password | `POST /user/password/forgot`, `POST /user/password/reset` (page at `/reset-password?token=`) |
| Profile / security | `GET /user/profile`, `PUT /user/profile`, `GET /user/2fa/status`, `POST /user/2fa/setup`, `/verify-setup`, `/disable`, `/regenerate-backup-codes` |
| Logout | `POST /user/logout` |
| Footer | `POST /newsletter/subscribe` |

### Admin panel

| Screen | Calls |
| --- | --- |
| Login | `POST /user/admin`, `POST /user/2fa/verify-login` |
| Dashboard | `GET /order/dashboard` |
| Products list | `GET /product/list?page=&limit=&sort=&search=&searchMode=catalog&category=&minStock=&maxStock=…`, `GET /product/stats` (quick-view counts) |
| Add / edit product | `GET /category`, `GET /product/:id/edit`, `POST /product/add`, `POST /product/update` |
| Discount, delete | `POST /product/discount`, `POST /product/remove` |
| Bulk export / import (CSV) | `GET /product/bulk-export`, `GET /product/bulk-template`, `POST /product/bulk-upload` (`?dryRun=true` first to preview) |
| Product insights | `GET /product/insights/:id` |
| Product marketing report | `GET /product/:id/marketing?range=` |
| Categories | `GET /category`, `GET /product/stats` (counts per category), `GET /product/list?category=&cursor=` (a category's products), `POST /category`, `PUT /category/:id`, `DELETE /category/:id` |
| Orders | `GET /order/list`, `POST /order/status`, `POST /order/delete` |
| Transactions | `GET /payment/list`, `GET /payment/:id` |
| Reviews | `GET /review/admin/list`, `POST /review/admin/update-status`, `POST /review/delete` |
| Users | `GET /user/all`, `POST /user/create`, `POST /user/update-user`, `POST /user/role`, `DELETE /user/:id` |
| Customer's orders | `GET /order/userorders?userId=` |
| Profile / 2FA | `GET /user/profile`, `PUT /user/profile`, `/user/2fa/*` |
| Logout | `POST /user/logout` |

---

## 6. Pitfalls

1. **Login and registration return the token as `data` itself** (a string). With 2FA on, `data` is an object instead. Check `typeof data === 'string'`.
2. **Some reads are POST:** `/cart/get` and `/product/single` (and `/product/insights`, which also has a GET).
3. **`amount` in the checkout response is in paise** (for Razorpay). Every other money field is in normal units.
4. **Don't read `order.paymentMethod` or `order.paymentProvider` from the checkout response or the dashboard's `recentOrders`**: payments aren't attached there, so they always say `Razorpay`. Use `payment.paymentMethod` from the verify response, or `order.payments[0]` in order lists.
5. **In order lists, `items[].productId` is an object** (`{ _id, name, price, image, category }`), or `null` if the product was deleted since. Display the item's own snapshot fields (`name`, `image[0]`, `size`, `priceAtTimeOfPurchase`) and get the ID with `item.productId?._id ?? item.productId`.
6. **`product.price` is before discount and option adjustments.** Show prices with the [`unitPrice`](#variant-labels-and-prices) formula. Price filters and price sorting use the base price.
7. **Products reference categories by name.** Filter the catalogue with category names, not IDs or slugs.
8. **The cart can contain products that no longer exist**, and empty entries. Skip them when rendering.
9. **Orders expire.** Unpaid orders are cancelled after `paymentDeadline` (30 minutes by default) and their stock is released. A payment that still arrives later re-opens an order the system cancelled, but never one an admin cancelled.
10. **Show `razorpayOrderId` as the order reference.** New orders have no `orderNumber`; only older orders do.
11. **Admin accounts can log in to the storefront** (`/user/login` doesn't check the role) but get `403` on cart and checkout. Handle this right after login.
12. **Admin-panel tokens expire after 24 hours** and there is no refresh. Handle `401` globally.
13. **Product option values can't contain `.` or `/`, or start with `$`.** Validate this in the product form.
14. **A blocked CORS origin looks like a network error** in the browser. Check the backend's `FRONTEND_URL`, `ADMIN_URL` and `CORS_ORIGINS` first.
15. **`/product/list` without `page` or `cursor` is deprecated** and returns at most 500 products. Use `page` and `limit` for numbered pages, or `cursor` for "load more".
16. **New reviews don't show up publicly** until they are approved. Use `/review/my-review/:productId` to show the user their pending review.

---

## 7. Not in the API yet

Features a frontend may expect but the backend doesn't offer today. Hide them in the UI or add endpoints first:

- **Password:** no change password while logged in (use forgot password), no change email or mobile number.
- **Customer order actions:** customers can't cancel or return an order themselves, and there is no "get one order by ID" for customers (use `/order/userorders`). Orders have no tracking number field.
- **Coupons:** not supported. Checkout ignores a `coupon` field, and there is no `validate-coupon` endpoint.
- **Newsletter:** no subscriber list, export or unsubscribe.
- **Images:** products and categories take image URLs only; there is no upload endpoint.
- **Other:** no wishlist, no saved addresses (the address is sent with each checkout), no "clear cart" (set each line to 0), no product lookup by slug.
