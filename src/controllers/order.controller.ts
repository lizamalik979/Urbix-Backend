import type { Request, Response } from 'express';
import { and, count, desc, eq, gte, inArray, like, lte, ne, or, sql, sum, type SQL } from 'drizzle-orm';
import { DELIVERY_POLICY } from '../constant.js';
import { db } from '../db/pool.js';
import { asId, isValidId, newId } from '../db/ids.js';
import { isDuplicateKey } from '../db/errors.js';
import { withTransaction, affectedRows } from '../db/tx.js';
import { orderItems, orders, payments, type NewOrderRow, type NewPaymentRow, type OrderRow } from '../db/schema/commerce.js';
import { products, type ProductRow } from '../db/schema/products.js';
import { users } from '../db/schema/users.js';
import { ORDER_FULFILLMENT_STATUSES, ORDER_PAYMENT_STATUSES, ORDER_STAGES, ORDER_TRANSITIONS, type OrderFulfillmentStatus, type OrderPaymentStatus } from '../domain/orders.js';
import { escapeLike, loadLineProducts, loadOrder, orderJson, toPublicOrder, withItems, type OrderRecord } from '../repositories/orders.js';
import { loadAttempts, loadPayment, paymentColumns, paymentJson, toPublicPayment, type PaymentRecord } from '../repositories/payments.js';
import { ApiResponse } from "../utils/ApiResponse.js";
import { ApiError } from "../utils/ApiError.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import crypto from 'crypto';
import { getUnitPrice, getVariantImage } from '../utils/variantPricing.js';
import { reserveStock, releaseOrderStock } from '../utils/inventory.js';
import { getRazorpay, isRazorpayConfigured } from '../utils/gateways.js';
import { CURRENCY, expectedPaise, fromPaise, toPaise } from '../utils/money.js';
import { isTransientError, withRetry } from '../utils/retry.js';
import { logger } from '../utils/logger.js';
import { getPagination, buildPagination } from '../utils/validate.js';
import { cancelUnpaidOrder } from '../services/paymentLifecycle.js';
import { fetchRazorpayPayment, settleRazorpayPayment } from '../services/razorpay.js';
import { isOrderPaidAtGateway, maybeRunPaymentJobs, runPaymentJobs } from '../services/paymentJobs.js';

const log = logger.child({ component: 'checkout' });

type IdLike = string | null | undefined;

/** Shipping address as sent by the storefront (several legacy field names are accepted). */
interface RawShippingAddress {
    firstName?: unknown;
    name?: unknown;
    lastName?: unknown;
    email?: unknown;
    phone?: unknown;
    mobileNumber?: unknown;
    street?: unknown;
    addressLine1?: unknown;
    city?: unknown;
    state?: unknown;
    zipcode?: unknown;
    zip?: unknown;
    postalCode?: unknown;
    country?: unknown;
}

type ShippingAddress = Record<'firstName' | 'lastName' | 'email' | 'phone' | 'street' | 'city' | 'state' | 'zipcode' | 'country', string>;

/** A cart / order line as sent by the client (already shape-checked by the route schema). */
interface RawOrderItem {
    productId?: IdLike;
    _id?: IdLike;
    variantId?: unknown;
    size?: unknown;
    quantity?: unknown;
    name?: unknown;
}

/** Order line built from the catalog */
interface EnrichedOrderItem {
    productId: string;
    variantId: string | null;
    quantity: number;
    priceAtTimeOfPurchase: number;
    name: string;
    category: string;
    size: string | null;
    image: unknown[];
}

// Delivery: a flat fee, waived once the items come to the free-delivery threshold (both in rupees).
// The storefront reads both from GET /order/delivery.
const { deliveryCharge, freeDeliveryThreshold } = DELIVERY_POLICY;
const shippingFor = (subTotal: number) => (subTotal >= freeDeliveryThreshold ? 0 : deliveryCharge);
// How long an unpaid order holds its stock while the customer pays
const PAYMENT_WINDOW_MINUTES = Math.max(5, Number(process.env.ORDER_PAYMENT_TIMEOUT_MINUTES) || 30);

// ==========================================
// Helpers
// ==========================================

const text = (value: unknown): string => (value === undefined || value === null ? '' : String(value).trim());

/**
 * Normalizes the shipping address from the client body. Numbers (phone, zipcode) are accepted and
 * converted to text; required fields that are missing are reported together as a 400.
 */
const normalizeShippingAddress = (addressObj: RawShippingAddress = {}): ShippingAddress => {
    const address: ShippingAddress = {
        firstName: text(addressObj.firstName || addressObj.name),
        lastName: text(addressObj.lastName),
        email: text(addressObj.email).toLowerCase(),
        phone: text(addressObj.phone ?? addressObj.mobileNumber),
        street: text(addressObj.street || addressObj.addressLine1),
        city: text(addressObj.city),
        state: text(addressObj.state),
        zipcode: text(addressObj.zipcode ?? addressObj.zip ?? addressObj.postalCode),
        country: text(addressObj.country) || 'India'
    };

    const required: (keyof ShippingAddress)[] = ['firstName', 'phone', 'street', 'city', 'state', 'zipcode'];
    const missing = required.filter((f) => !address[f]);
    if (missing.length) {
        throw new ApiError(400, `Shipping address is missing: ${missing.join(', ')}`);
    }
    const limits: Record<keyof ShippingAddress, number> = { firstName: 60, lastName: 60, email: 254, phone: 20, street: 200, city: 80, state: 80, zipcode: 12, country: 60 };
    for (const field of Object.keys(limits) as (keyof ShippingAddress)[]) {
        const max = limits[field];
        if (address[field].length > max) throw new ApiError(400, `Shipping address ${field} must be at most ${max} characters`);
    }
    if (!/^[0-9+()\-\s]{6,20}$/.test(address.phone)) {
        throw new ApiError(400, "Shipping address phone must be a valid phone number");
    }
    return address;
};

// Product photos with the purchased option's photo first, so order views show what was bought
const orderLineImages = (product: Pick<ProductRow, 'image'> & Parameters<typeof getVariantImage>[0], label: unknown): unknown[] => {
    const images = Array.isArray(product.image) ? [...product.image] : [];
    const chosen = getVariantImage(product, label);
    return chosen ? [chosen, ...images.filter((img) => img !== chosen)] : images;
};

/**
 * Builds order lines from the catalog. Prices always come from the database, never from the client.
 */
const enrichOrderItems = async (items: RawOrderItem[]): Promise<EnrichedOrderItem[]> => {
    const productIds = [...new Set(items
        .map(i => String(i.productId || i._id || '').toLowerCase())
        .filter((id) => isValidId(id)))];

    const rows = productIds.length === 0 ? [] : await db
        .select({
            _id: products._id, name: products.name, price: products.price, discount: products.discount,
            attributes: products.attributes, variantPrices: products.variantPrices, variantImages: products.variantImages,
            variants: products.variants, sizes: products.sizes, image: products.image, category: products.category
        })
        .from(products)
        .where(inArray(products._id, productIds));
    // Legacy `sizes` is a list of size names
    const productMap = new Map(rows.map(p => [p._id, { ...p, sizes: p.sizes as string[] }]));

    return items.map((item): EnrichedOrderItem => {
        const pid = String(item.productId || item._id || '').toLowerCase();
        const prod = productMap.get(pid);
        if (!prod) {
            throw new ApiError(404, `Product '${text(item.name) || pid}' is no longer available`);
        }

        return {
            productId: pid,
            variantId: text(item.variantId || item.size) || null,
            quantity: Math.max(1, Math.floor(Number(item.quantity)) || 1),
            // Whole paise, so line totals and the gateway amount add up exactly
            priceAtTimeOfPurchase: fromPaise(toPaise(getUnitPrice(prod, item.size))),
            name: prod.name.trim(),
            category: prod.category || 'General',
            size: typeof item.size === 'string' ? item.size.trim() : null,
            image: orderLineImages(prod, item.size)
        };
    });
};

/**
 * Create the order (with its lines) + payment record and reserve stock as one unit: one transaction, so an
 * out-of-stock line or any failed write leaves nothing behind (no order, no payment, no stock taken).
 */
interface OrderData {
    order: NewOrderRow & { _id: string };
    items: EnrichedOrderItem[];
    payment: NewPaymentRow & { _id: string };
}

const createOrderWithStock = async ({ order, items, payment }: OrderData): Promise<{ order: OrderRecord; payment: PaymentRecord }> => {
    await withTransaction(async (tx) => {
        await reserveStock(items, { tx });
        await tx.insert(orders).values(order);
        await tx.insert(orderItems).values(items.map((item, position) => ({ ...item, _id: newId(), orderId: order._id, position })));
        await tx.insert(payments).values(payment);
    });
    const [created, createdPayment] = await Promise.all([loadOrder(db, order._id), loadPayment(db, payment._id)]);
    if (!created || !createdPayment) throw new ApiError(500, 'Checkout transaction did not complete');
    return { order: created, payment: createdPayment };
};

/**
 * What the storefront needs to open Razorpay Checkout (or resume paying). Only public order /
 * payment fields: never raw gateway responses, the idempotency key or other internal bookkeeping.
 */
const checkoutResponse = (order: OrderRecord, payment: PaymentRecord) => ({
    id: payment.razorpayOrderId,              // Razorpay order id: pass as `order_id` to Razorpay Checkout
    amount: expectedPaise(payment),           // paise
    currency: CURRENCY,
    key: process.env.RAZORPAY_KEY_ID || '',   // public key id for Razorpay Checkout
    order: toPublicOrder(order),
    payment: toPublicPayment(payment),
    paymentDeadline: order.reservationExpiresAt
});

const latestPayment = async (orderId: string): Promise<PaymentRecord | null> => {
    const [payment] = await db
        .select(paymentColumns)
        .from(payments)
        .where(eq(payments.orderId, orderId))
        .orderBy(desc(payments.createdAt), desc(payments._id))
        .limit(1);
    return payment ?? null;
};

const findByIdempotencyKey = async (idempotencyKey: string, userId?: string): Promise<OrderRecord | null> => {
    const [row] = await db
        .select()
        .from(orders)
        .where(and(eq(orders.idempotencyKey, idempotencyKey), userId ? eq(orders.userId, userId) : undefined))
        .limit(1);
    return row ? (await withItems(db, [row]))[0] : null;
};

const idempotentReplay = async (res: Response, order: OrderRecord) => {
    if (order.fulfillmentStatus === 'Cancelled') {
        throw new ApiError(409, "This checkout was cancelled; please place the order again");
    }
    const payment = await latestPayment(order._id);
    if (!payment) throw new ApiError(409, "This checkout is still being created; please try again in a moment");
    return res.status(200).json(
        new ApiResponse(200, checkoutResponse(order, payment), "Order and Payment retrieved (idempotent request)")
    );
};

// ==========================================
// Controllers
// ==========================================

/**
 * POST /checkout: Razorpay is the only way to pay.
 *
 * 1. Prices come from the catalogue; totals are computed in paise.
 * 2. A Razorpay order is created for that exact amount in INR. Its id (order_…) is the order's
 *    reference everywhere: no other order or transaction number is generated.
 * 3. The Order (Unpaid) and its Payment record (Initiated) are written and stock is reserved, as one unit.
 *    If that fails (e.g. out of stock) the Razorpay order is simply never paid and expires at Razorpay.
 * The ordered lines are removed from the cart once the payment succeeds (unless `keepCart`); stock is held for ORDER_PAYMENT_TIMEOUT_MINUTES (default 30).
 */
const checkout = asyncHandler(async (req: Request, res: Response) => {
    if (req.user?.role !== 'user') {
        throw new ApiError(403, "Admins do not place consumer orders");
    }
    const currentUserId = req.user.id;

    // Reconcile open payments and release stock held by abandoned checkouts (throttled, locked, non-blocking)
    maybeRunPaymentJobs();

    const {
        items,
        shippingAddress: bodyAddress,
        address,
        paymentProvider: bodyProvider,
        idempotencyKey: bodyKey,
        notes,
        keepCart
    } = req.body;

    const rawKey = text(req.headers['idempotency-key'] || bodyKey).slice(0, 100);
    // Keys are scoped per user so two customers can't collide on the same key
    const idempotencyKey = rawKey ? `${currentUserId}:${rawKey}` : undefined;
    const rawAddress: unknown = bodyAddress || address;

    if (!Array.isArray(items) || items.length === 0) {
        throw new ApiError(400, "Order items must be a non-empty array");
    }
    if (!rawAddress || typeof rawAddress !== 'object') {
        throw new ApiError(400, "Valid shippingAddress is required");
    }
    // paymentProvider is optional; anything other than Razorpay (e.g. an old COD / Stripe client) is refused
    if (bodyProvider !== undefined && bodyProvider !== null && bodyProvider !== '' && !/razorpay/i.test(String(bodyProvider))) {
        throw new ApiError(400, "Only online payment through Razorpay is available");
    }

    const shippingAddress = normalizeShippingAddress(rawAddress as RawShippingAddress);

    if (!isRazorpayConfigured()) {
        throw new ApiError(503, "Online payments are not available right now. Please try again later.");
    }

    if (idempotencyKey) {
        const existingOrder = await findByIdempotencyKey(idempotencyKey, currentUserId);
        if (existingOrder) return idempotentReplay(res, existingOrder);
    }

    const enrichedItems = await enrichOrderItems(items as RawOrderItem[]);

    // Financial calculation (server-side prices only), in integer paise so nothing is lost to rounding
    const subTotalPaise = enrichedItems.reduce((acc, item) => acc + toPaise(item.priceAtTimeOfPurchase) * item.quantity, 0);
    const shippingPaise = toPaise(shippingFor(fromPaise(subTotalPaise)));
    const taxPaise = 0;
    const grandTotalPaise = subTotalPaise + taxPaise + shippingPaise;
    if (!Number.isSafeInteger(grandTotalPaise) || grandTotalPaise < 100) {
        // Razorpay's minimum is ₹1
        throw new ApiError(400, "The order total must be at least ₹1");
    }

    // Our ids are chosen up front so the Razorpay order can carry them in its notes
    const orderId = newId();
    const paymentId = newId();

    let razorpayOrderId: string;
    try {
        // A retry after a timeout may leave an unused Razorpay order behind; that is harmless
        const razorpayOrder = await withRetry(() => getRazorpay().orders.create({
            amount: grandTotalPaise,
            currency: CURRENCY,
            receipt: orderId,
            notes: { orderId, paymentId, userId: currentUserId }
        }), { label: 'razorpay.orders.create', retries: 2 });
        if (Number(razorpayOrder.amount) !== grandTotalPaise || razorpayOrder.currency !== CURRENCY) {
            throw new Error(`Razorpay order ${razorpayOrder.id} was created for ${razorpayOrder.amount} ${razorpayOrder.currency}, expected ${grandTotalPaise} ${CURRENCY}`);
        }
        razorpayOrderId = razorpayOrder.id;
    } catch (err) {
        log.error('checkout.razorpay_order_failed', { orderId, amountPaise: grandTotalPaise, err });
        throw new ApiError(502, "Couldn't start the payment with Razorpay. Please try again.");
    }

    const order: OrderData['order'] = {
        _id: orderId,
        userId: currentUserId,
        razorpayOrderId,
        subTotal: fromPaise(subTotalPaise),
        taxAmount: fromPaise(taxPaise),
        shippingCost: fromPaise(shippingPaise),
        discountAmount: 0,
        grandTotal: fromPaise(grandTotalPaise),
        shipFirstName: shippingAddress.firstName,
        shipLastName: shippingAddress.lastName,
        // Optional: absent rather than '' (as the old model stored it)
        shipEmail: shippingAddress.email || null,
        shipPhone: shippingAddress.phone,
        shipStreet: shippingAddress.street,
        shipCity: shippingAddress.city,
        shipState: shippingAddress.state,
        shipZipcode: shippingAddress.zipcode,
        shipCountry: shippingAddress.country,
        fulfillmentStatus: 'Pending',
        paymentStatus: 'Unpaid',
        notes: text(notes).slice(0, 500),
        // "Buy now": the items didn't come from the cart, so paying mustn't remove them from it
        keepCart: keepCart === true,
        reservationExpiresAt: new Date(Date.now() + PAYMENT_WINDOW_MINUTES * 60 * 1000),
        idempotencyKey: idempotencyKey ?? null
    };
    const payment: OrderData['payment'] = {
        _id: paymentId,
        orderId,
        userId: currentUserId,
        razorpayOrderId,
        paymentProvider: 'Razorpay',
        amount: fromPaise(grandTotalPaise),
        amountPaise: grandTotalPaise,
        currency: CURRENCY,
        status: 'Initiated'
    };

    let newOrder: OrderRecord;
    let newPayment: PaymentRecord;
    try {
        ({ order: newOrder, payment: newPayment } = await createOrderWithStock({ order, items: enrichedItems, payment }));
    } catch (err) {
        log.info('checkout.not_created', { orderId, razorpayOrderId, reason: err instanceof Error ? err.message : String(err) });
        // Two identical requests raced: return the one that won (this one's transaction rolled back)
        if (idempotencyKey && isDuplicateKey(err, 'uniq_orders_idempotency_key')) {
            const existingOrder = await findByIdempotencyKey(idempotencyKey);
            if (existingOrder) return idempotentReplay(res, existingOrder);
        }
        throw err;
    }

    log.info('checkout.created', { orderId: newOrder._id, paymentId: newPayment._id, razorpayOrderId, amountPaise: grandTotalPaise, currency: CURRENCY });
    res.status(201).json(
        new ApiResponse(201, checkoutResponse(newOrder, newPayment), "Checkout created. Open Razorpay Checkout with the returned id, amount and key.")
    );
});

/**
 * Razorpay checkout callback (POST /api/v1/order/verifyRazorpay, /api/v1/payment/verify).
 * verifyRazorpayPayment has already checked the signature and that the caller owns the order. Here the
 * payment is fetched from Razorpay and settled only if it is captured (or authorized, then captured)
 * for exactly this order's amount in INR. Repeating the call is safe.
 */
const verifyRazorpay = asyncHandler(async (req: Request, res: Response) => {
    const data = req.paymentData;
    if (!data) throw new ApiError(400, "Payment verification failed");
    const { payment, razorpayPaymentId } = data;

    const respond = (status: number, order: OrderRecord, record: PaymentRecord, message: string) =>
        res.status(status).json(new ApiResponse(status, { order: toPublicOrder(order), payment: toPublicPayment(record) }, message));

    // Already settled by this very payment (a retried call, or the webhook got there first)
    if (payment.status === 'Success' && payment.razorpayPaymentId === razorpayPaymentId) {
        return respond(200, data.order, payment, "Payment already verified");
    }

    let entity;
    try {
        entity = await fetchRazorpayPayment(razorpayPaymentId);
    } catch (err) {
        log.error('verify.fetch_failed', { orderId: data.order._id, paymentId: payment._id, razorpayPaymentId, err });
        if (isTransientError(err)) {
            // The reconciliation job will settle it once Razorpay answers
            throw new ApiError(502, "We couldn't confirm your payment with Razorpay just now. If you were charged, your order will be updated automatically within a few minutes.");
        }
        throw new ApiError(400, "Payment verification failed: Razorpay did not recognise this payment");
    }

    const outcome = await settleRazorpayPayment(payment, entity, { source: 'verify' });
    switch (outcome.kind) {
        case 'succeeded':
            return respond(200, outcome.order, outcome.payment, outcome.changed ? "Payment verified successfully" : "Payment already verified");
        case 'duplicate_payment':
            return respond(200, outcome.order, outcome.payment, "This order was already paid. The extra payment has been flagged for a refund.");
        case 'mismatch':
            throw new ApiError(400, "Payment verification failed: the payment does not match this order");
        case 'not_captured':
            if (outcome.gatewayStatus === 'failed') throw new ApiError(400, "The payment failed. Please try again.");
            throw new ApiError(409, `The payment is not complete yet (status: ${outcome.gatewayStatus}). Please wait a moment and check your orders.`);
    }
});

/**
 * Backward-compatible alias of POST /checkout (POST /order/razorpay)
 */
const placeOrderRazorpay = asyncHandler(async (req: Request, res: Response, next) => {
    req.body.paymentProvider = 'Razorpay';
    return checkout(req, res, next);
});

/**
 * Public: the delivery fee and the order value from which delivery is free, for cart pages.
 */
const deliveryPolicy = asyncHandler(async (_req: Request, res: Response) => {
    res.status(200).json(new ApiResponse(200, { deliveryCharge, freeDeliveryThreshold }, "Delivery policy"));
});

/** Filters shared by the admin order list: ?status=&paymentStatus=&search=&from=&to= */
type OrderListQuery = Record<string, unknown>;

const buildOrderFilter = (query: OrderListQuery): SQL | undefined => {
    const conditions: SQL[] = [];
    const status = typeof query.status === 'string' ? query.status : '';
    if ((ORDER_FULFILLMENT_STATUSES as readonly string[]).includes(status)) {
        conditions.push(eq(orders.fulfillmentStatus, status as OrderFulfillmentStatus));
    }
    if (typeof query.paymentStatus === 'string' && (ORDER_PAYMENT_STATUSES as readonly string[]).includes(query.paymentStatus)) {
        conditions.push(eq(orders.paymentStatus, query.paymentStatus as OrderPaymentStatus));
    }
    const search = text(query.search).slice(0, 100);
    if (search) {
        const anyOf: SQL[] = [
            eq(orders.razorpayOrderId, search),
            // Older orders carry a generated ORD-… number (stored upper-case)
            like(orders.orderNumber, `${escapeLike(search.toUpperCase())}%`),
            eq(orders.shipEmail, search.toLowerCase()),
            eq(orders.shipPhone, search)
        ];
        const id = asId(search);
        if (id) anyOf.push(eq(orders._id, id));
        conditions.push(or(...anyOf) as SQL);
    }
    const toDate = (v: unknown) => {
        if (typeof v !== 'string' || !v) return null;
        const d = new Date(v);
        return isNaN(d.getTime()) ? null : d;
    };
    const from = toDate(query.from);
    const to = toDate(query.to);
    if (from) conditions.push(gte(orders.createdAt, from));
    if (to) conditions.push(lte(orders.createdAt, to));
    return conditions.length > 0 ? and(...conditions) : undefined;
};

/**
 * Orders as the lists return them: each with its payment records (populate('payments'), oldest first) and,
 * with `products`, each line's product (category name price image, plus stock for the admin list). A fixed
 * number of queries for the whole page.
 */
const listJson = async (rows: OrderRow[], { products: withProducts = false, withStock = false } = {}) => {
    const records = await withItems(db, rows);
    const ids = records.map((o) => o._id);
    const paymentRows = ids.length === 0 ? [] : await db
        .select(paymentColumns)
        .from(payments)
        .where(inArray(payments.orderId, ids))
        .orderBy(payments.createdAt, payments._id);
    const [attempts, productsById] = await Promise.all([
        loadAttempts(db, paymentRows.map((p) => p._id)),
        withProducts ? loadLineProducts(db, records, { withStock }) : Promise.resolve(undefined)
    ]);
    const paymentsByOrder = new Map<string, ReturnType<typeof paymentJson>[]>();
    for (const p of paymentRows) {
        const list = paymentsByOrder.get(p.orderId) ?? [];
        list.push(paymentJson(p, attempts.get(p._id) ?? []));
        paymentsByOrder.set(p.orderId, list);
    }
    return records.map((o) => orderJson(o, { payments: paymentsByOrder.get(o._id) ?? [], products: productsById }));
};

const newestFirst = [desc(orders.createdAt), desc(orders._id)];

/**
 * Order list for the admin panel (all orders).
 * Paginated: ?page=1&limit=50 (max 100). `data` stays an array; paging info is in `pagination`.
 */
const allOrders = asyncHandler(async (req: Request, res: Response) => {
    const query: OrderListQuery = { ...req.query, ...(req.method === 'POST' ? req.body : {}) };
    const { page, limit, skip } = getPagination(query, { defaultLimit: 50, maxLimit: 100 });
    const where = buildOrderFilter(query);

    const [[{ total }], rows] = await Promise.all([
        db.select({ total: count() }).from(orders).where(where),
        db.select().from(orders).where(where).orderBy(...newestFirst).limit(limit).offset(skip)
    ]);
    // The admin list also shows each product's current stock (dashboard top products)
    const list = await listJson(rows, { products: true, withStock: true });

    res.status(200).json(
        new ApiResponse(200, list, "All Orders Fetched Successfully", buildPagination(total, page, limit))
    );
});

/**
 * Customer order history. Paginated: ?page=1&limit=20 (max 50).
 * Admins (using a storefront-compatible token) may pass ?userId= to view a customer's orders.
 */
const userOrders = asyncHandler(async (req: Request, res: Response) => {
    const query: OrderListQuery = { ...req.query, ...(req.method === 'POST' ? req.body : {}) };
    if (!req.user) throw new ApiError(401, "First You Have To Login");
    let targetUserId: string = req.user.id;
    const requested = query.userId ? String(query.userId) : null;
    if (requested && requested !== req.user.id) {
        if (req.user.role !== 'admin') {
            throw new ApiError(403, "Access denied: You can only view your own purchases");
        }
        const id = asId(requested);
        if (!id) throw new ApiError(400, "Invalid user ID");
        targetUserId = id;
    }

    const { page, limit, skip } = getPagination(query, { defaultLimit: 20, maxLimit: 50 });
    const where = eq(orders.userId, targetUserId);
    const [[{ total }], rows] = await Promise.all([
        db.select({ total: count() }).from(orders).where(where),
        db.select().from(orders).where(where).orderBy(...newestFirst).limit(limit).offset(skip)
    ]);
    const list = await listJson(rows, { products: true });

    res.status(200).json(
        new ApiResponse(200, list, "User Orders Fetched successfully", buildPagination(total, page, limit))
    );
});

// The statuses an admin can set: the order stages (Pending is reached only through checkout)
export const ORDER_STATUS_VALUES: string[] = [...ORDER_STAGES];

/**
 * Update order status (admin panel)
 */
const updateStatus = asyncHandler(async (req: Request, res: Response) => {
    const { status, reason } = req.body;

    const orderId = asId(req.body.orderId);
    if (!orderId) {
        throw new ApiError(400, "Invalid Order ID");
    }
    const newStatus = ORDER_STATUS_VALUES.includes(status) ? status as OrderFulfillmentStatus : undefined;
    if (!newStatus) {
        throw new ApiError(400, `Invalid status. Allowed: ${ORDER_STATUS_VALUES.join(', ')}`);
    }
    const cancellationReason = text(reason);
    if (newStatus === 'Cancelled' && !cancellationReason) {
        throw new ApiError(400, "Please give a reason for cancelling this order");
    }

    const order = await loadOrder(db, orderId);
    if (!order) {
        throw new ApiError(404, "Order not found");
    }

    const current = order.fulfillmentStatus;
    if (current === newStatus) {
        return res.status(200).json(new ApiResponse(200, orderJson(order), "Status unchanged"));
    }
    if (!ORDER_TRANSITIONS[current]?.includes(newStatus)) {
        throw new ApiError(409, `Cannot change an order from ${current} to ${newStatus}`);
    }

    const payment = await latestPayment(order._id);
    // Only orders from before Razorpay-only checkout can be cash on delivery
    const isCod = payment?.paymentProvider === 'COD';

    if (newStatus === 'Cancelled') {
        if (order.paymentStatus === 'Paid') {
            throw new ApiError(409, "This order has been paid, so it can't be cancelled here. Refund it from the Razorpay dashboard first.");
        }
        const cancelled = await cancelUnpaidOrder(
            order._id,
            cancellationReason.slice(0, 200),
            { source: 'admin' }
        );
        if (!cancelled) {
            throw new ApiError(409, "The order changed while it was being cancelled. Please refresh and try again.");
        }
        return res.status(200).json(new ApiResponse(200, orderJson(cancelled), "Status Updated Successfully"));
    }

    // Unpaid online orders can only be cancelled; any other move would also stop their stock
    // reservation from expiring
    if (!isCod && order.paymentStatus !== 'Paid') {
        throw new ApiError(409, "This online order hasn't been paid yet");
    }

    const set: Partial<NewOrderRow> = { fulfillmentStatus: newStatus, reservationExpiresAt: null };
    if (newStatus === 'Delivered') set.deliveredAt = new Date();

    const moved = await db
        .update(orders)
        .set(set)
        .where(and(eq(orders._id, order._id), eq(orders.fulfillmentStatus, current)));
    if (affectedRows(moved) !== 1) {
        throw new ApiError(409, "The order changed while it was being updated. Please refresh and try again.");
    }
    let updated = await loadOrder(db, order._id);
    if (!updated) throw new ApiError(404, "Order not found");

    // Older cash-on-delivery orders: the money is collected at delivery
    if (newStatus === 'Delivered' && isCod && payment && updated.paymentStatus === 'Unpaid') {
        const paid = await db
            .update(payments)
            .set({ status: 'Success' })
            .where(and(eq(payments._id, payment._id), eq(payments.status, 'Initiated')));
        if (affectedRows(paid) === 1) {
            await db.update(orders).set({ paymentStatus: 'Paid' }).where(eq(orders._id, order._id));
            updated = (await loadOrder(db, order._id)) ?? updated;
        }
    }

    res.status(200).json(new ApiResponse(200, orderJson(updated), "Status Updated Successfully"));
});

/** First day of the month `monthsBack` months ago (UTC) */
const monthStart = (monthsBack: number): Date => {
    const d = new Date();
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - monthsBack, 1));
};

/**
 * Sales dashboard for the admin panel (aggregations only; nothing loads every order)
 */
const getDashboardStats = asyncHandler(async (_req: Request, res: Response) => {
    // Money actually collected: paid orders, plus older cash-on-delivery orders that were delivered (they
    // may never have been marked paid). Not awaiting-payment checkouts, refunded orders, or payments that
    // arrived after a cancellation and are waiting to be refunded (requiresRefund).
    const revenueMatch = and(
        or(eq(orders.paymentStatus, 'Paid'), and(eq(orders.fulfillmentStatus, 'Delivered'), ne(orders.paymentStatus, 'Refunded'))),
        eq(orders.requiresRefund, false)
    );
    const sixMonthsAgo = monthStart(5);
    // UTC calendar month (the session time zone is UTC), the same text $dateToString gave
    const month = sql<string>`DATE_FORMAT(${orders.createdAt}, '%Y-%m')`;

    const [statusCounts, [revenueRow], providerCounts, [productCount], [userCount], recentRows, monthlySales] = await Promise.all([
        db.select({ _id: orders.fulfillmentStatus, count: count() }).from(orders).groupBy(orders.fulfillmentStatus),
        db.select({ totalRevenue: sum(orders.grandTotal).mapWith(Number) }).from(orders).where(revenueMatch),
        db.select({ _id: payments.paymentProvider, count: count() }).from(payments).groupBy(payments.paymentProvider),
        db.select({ n: count() }).from(products),
        db.select({ n: count() }).from(users),
        db.select().from(orders).orderBy(...newestFirst).limit(5),
        // The latest six calendar months, oldest first: collected revenue only (same rule as the total)
        db.select({ _id: month, revenue: sum(orders.grandTotal).mapWith(Number), orders: count() })
            .from(orders)
            .where(and(gte(orders.createdAt, sixMonthsAgo), revenueMatch))
            .groupBy(month)
            .orderBy(month)
    ]);
    const recentOrders = await listJson(recentRows);

    const countOf = (statuses: string[]) => statusCounts.filter((s) => statuses.includes(s._id)).reduce((n, s) => n + s.count, 0);
    const providerCount = (name: string) => providerCounts.find((p) => p._id === name)?.count || 0;

    const stats = {
        totalRevenue: revenueRow?.totalRevenue || 0,
        totalOrders: statusCounts.reduce((n, s) => n + s.count, 0),
        deliveredOrders: countOf(['Delivered']),
        // Placed orders still to deliver (awaiting-payment orders aren't counted)
        pendingOrders: countOf(['Placed', 'Processing', 'Shipped']),
        totalProducts: productCount?.n ?? 0,
        totalUsers: userCount?.n ?? 0,
        paymentDistribution: {
            razorpay: providerCount('Razorpay'),
            cod: providerCount('COD'),
            stripe: providerCount('Stripe')
        },
        recentOrders,
        monthlySales
    };

    res.status(200).json(new ApiResponse(200, stats, "Dashboard metrics fetched successfully"));
});

/** True when the order has a payment record in one of these statuses. */
const hasPayment = async (orderId: string, statuses: Array<NewPaymentRow['status'] & string>): Promise<boolean> => {
    const [row] = await db
        .select({ id: payments._id })
        .from(payments)
        .where(and(eq(payments.orderId, orderId), inArray(payments.status, statuses)))
        .limit(1);
    return Boolean(row);
};

/**
 * Super Admin order deletion, for orders where no money ever moved (e.g. abandoned or test orders).
 * Orders that were paid or refunded are kept, with their payment records, as the accounting trail.
 * Stock is given back unless the goods were delivered (and only once).
 */
const deleteOrder = asyncHandler(async (req: Request, res: Response) => {
    const orderId = asId(req.body.orderId);
    if (!orderId) {
        throw new ApiError(400, "Valid Order ID is required");
    }
    if (req.user?.role !== 'admin') {
        throw new ApiError(403, "Access denied: Only Super Admin can delete orders");
    }

    const order = await loadOrder(db, orderId);
    if (!order) {
        throw new ApiError(404, "Order not found");
    }
    if (order.paymentStatus === 'Paid') {
        throw new ApiError(409, "Paid orders can't be deleted.");
    }
    // Money has moved on this order (paid, then refunded): keep the order and its payment records as
    // the accounting trail. Cancelled orders already release their stock.
    const moneyMoved = order.paymentStatus === 'Refunded' || await hasPayment(order._id, ['Success', 'Refunded']);
    if (moneyMoved) {
        throw new ApiError(409, "This order has a payment or refund history, so it is kept for your records. Cancelled orders don't hold any stock.");
    }
    // An online payment may still be completed; deleting its record would leave the money untracked
    const paymentWindowOpen = order.reservationExpiresAt && new Date(order.reservationExpiresAt).getTime() > Date.now();
    if (paymentWindowOpen && await hasPayment(order._id, ['Initiated'])) {
        throw new ApiError(409, "The customer's payment may still arrive; cancel the order first or wait for the payment window to close.");
    }
    // The window has closed, but a payment made near the deadline may not have reached us yet (a slow
    // webhook, or the sweeper hasn't run). Ask Razorpay before the payment records are deleted: without
    // them a late payment can't be matched to anything and the money would go untracked.
    let paidAtGateway: boolean;
    try {
        paidAtGateway = await isOrderPaidAtGateway(order._id);
    } catch (err) {
        log.warn('order.delete_gateway_check_failed', { orderId: order._id, err });
        throw new ApiError(503, "Couldn't confirm with Razorpay that this order was never paid. Please try again in a moment.");
    }
    if (paidAtGateway) {
        throw new ApiError(409, "Razorpay has a payment for this order, so it has been recorded and the order is kept.");
    }

    // Restock, payment records and the order (its lines and attempts cascade) go together or not at all
    await withTransaction(async (tx) => {
        const [locked] = await tx
            .select({ paymentStatus: orders.paymentStatus, fulfillmentStatus: orders.fulfillmentStatus })
            .from(orders)
            .where(eq(orders._id, orderId))
            .for('update');
        if (!locked) throw new ApiError(404, "Order not found");
        // A payment that arrived while Razorpay was being asked
        if (locked.paymentStatus !== 'Unpaid') throw new ApiError(409, "Paid orders can't be deleted.");
        if (locked.fulfillmentStatus !== 'Delivered') {
            await releaseOrderStock(orderId, { tx });
        }
        await tx.delete(payments).where(eq(payments.orderId, orderId));
        await tx.delete(orders).where(eq(orders._id, orderId));
    });

    res.status(200).json(new ApiResponse(200, {}, "Order and linked payments deleted successfully"));
});

/**
 * Payment maintenance: reconcile open Razorpay payments, then release stock held by unpaid online
 * orders past their payment window. Each job holds a lock, so overlapping triggers are harmless.
 * GET/POST /api/v1/order/maintenance/release-expired with `Authorization: Bearer <CRON_SECRET>`
 * (Vercel Cron sends this header automatically when CRON_SECRET is set).
 */
const releaseExpiredOrders = asyncHandler(async (req: Request, res: Response) => {
    const secret = process.env.CRON_SECRET;
    const provided = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    // Compare fixed-length digests so the comparison is constant-time and can't throw
    const digest = (value: string) => crypto.createHash('sha256').update(value).digest();
    const valid = Boolean(secret) && crypto.timingSafeEqual(digest(provided), digest(secret as string));
    if (!valid) {
        throw new ApiError(401, "Invalid cron credentials");
    }
    const result = await runPaymentJobs();
    res.status(200).json(new ApiResponse(200, result, "Payment maintenance run"));
});

export {
    checkout,
    verifyRazorpay,
    placeOrderRazorpay,
    allOrders,
    userOrders,
    updateStatus,
    getDashboardStats,
    deleteOrder,
    deliveryPolicy,
    releaseExpiredOrders
};
