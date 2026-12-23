import type { Request, Response } from 'express';
import { DELIVERY_POLICY } from '../constant.js';
import { Order, ORDER_FULFILLMENT_STATUSES, ORDER_PAYMENT_STATUSES, ORDER_STAGES, ORDER_TRANSITIONS, toPublicOrder, type OrderDocument, type OrderFulfillmentStatus } from "../models/order.model.js";
import { Payment, toPublicPayment, type PaymentDocument } from "../models/payment.model.js";
import { User } from "../models/user.model.js";
import { Product, type ProductDocument } from "../models/product.model.js";
import { ApiResponse } from "../utils/ApiResponse.js";
import { ApiError } from "../utils/ApiError.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import crypto from 'crypto';
import mongoose, { type ClientSession, type Types } from 'mongoose';
import { getUnitPrice, getVariantImage } from '../utils/variantPricing.js';
import { reserveStock, restoreItems, releaseOrderStock, isTransactionUnsupportedError } from '../utils/inventory.js';
import { getRazorpay, isRazorpayConfigured } from '../utils/gateways.js';
import { CURRENCY, expectedPaise, fromPaise, toPaise } from '../utils/money.js';
import { isTransientError, withRetry } from '../utils/retry.js';
import { logger } from '../utils/logger.js';
import { getPagination, buildPagination, escapeRegex } from '../utils/validate.js';
import { cancelUnpaidOrder, removeOrderedItemsFromCart } from '../services/paymentLifecycle.js';
import { fetchRazorpayPayment, settleRazorpayPayment } from '../services/razorpay.js';
import { isOrderPaidAtGateway, maybeRunPaymentJobs, runPaymentJobs } from '../services/paymentJobs.js';

const log = logger.child({ component: 'checkout' });

type IdLike = Types.ObjectId | string | null | undefined;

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
    productId: Types.ObjectId;
    variantId: string | null;
    quantity: number;
    priceAtTimeOfPurchase: number;
    name: string;
    category: string;
    size: string | null;
    image: unknown[];
}

interface MongoLikeError {
    code?: number;
    keyPattern?: Record<string, unknown>;
    message?: string;
}

const asMongoError = (err: unknown): MongoLikeError =>
    (err && typeof err === 'object' ? err : {}) as MongoLikeError;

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
const orderLineImages = (product: ProductDocument, label: unknown): unknown[] => {
    const images = Array.isArray(product.image) ? [...product.image] : [];
    const chosen = getVariantImage(product, label);
    return chosen ? [chosen, ...images.filter((img) => img !== chosen)] : images;
};

/**
 * Builds order lines from the catalog. Prices always come from the database, never from the client.
 */
const enrichOrderItems = async (items: RawOrderItem[]): Promise<EnrichedOrderItem[]> => {
    const productIds = items
        .map(i => i.productId || i._id)
        .filter((id): id is Types.ObjectId | string => Boolean(id) && mongoose.isValidObjectId(id));

    const products = await Product.find({ _id: { $in: productIds } })
        .select("name price discount attributes variantPrices variantImages variants sizes image stock sizeStock category");
    const productMap = new Map(products.map(p => [p._id.toString(), p]));

    return items.map((item): EnrichedOrderItem => {
        const pid = (item.productId || item._id)?.toString() || '';
        const prod = productMap.get(pid);
        if (!prod) {
            throw new ApiError(404, `Product '${text(item.name) || pid}' is no longer available`);
        }

        return {
            productId: new mongoose.Types.ObjectId(pid),
            variantId: text(item.variantId || item.size) || null,
            quantity: Math.max(1, Math.floor(Number(item.quantity)) || 1),
            // Whole paise, so line totals and the gateway amount add up exactly
            priceAtTimeOfPurchase: fromPaise(toPaise(getUnitPrice(prod, item.size))),
            name: prod.name,
            category: prod.category || 'General',
            size: typeof item.size === 'string' ? item.size : null,
            image: orderLineImages(prod, item.size)
        };
    });
};

/**
 * Create the order + payment record and reserve stock as one unit.
 * Uses a MongoDB transaction when the server supports it (replica set / Atlas). On a standalone
 * server it falls back to explicit compensation: any failure after stock is taken puts it back.
 * Only "transactions not supported" triggers the fallback; every other error is re-thrown, so the
 * deduction can never run twice.
 */
interface OrderData {
    _id: Types.ObjectId;
    userId: string;
    razorpayOrderId: string;
    items: EnrichedOrderItem[];
    [key: string]: unknown;
}

const createOrderWithStock = async (
    { orderData, paymentData }: { orderData: OrderData; paymentData: Record<string, unknown> }
): Promise<{ order: OrderDocument; payment: PaymentDocument }> => {
    let session: ClientSession | null = null;
    try {
        session = await mongoose.startSession();
    } catch {
        session = null;
    }

    try {
        if (session) {
            try {
                const txSession = session;
                let order: OrderDocument | undefined;
                let payment: PaymentDocument | undefined;
                await txSession.withTransaction(async () => {
                    await reserveStock(orderData.items, { session: txSession });
                    const [createdOrder] = await Order.create([orderData], { session: txSession });
                    if (!createdOrder) throw new ApiError(500, 'Order could not be created');
                    const [createdPayment] = await Payment.create([{ ...paymentData, orderId: createdOrder._id }], { session: txSession });
                    if (!createdPayment) throw new ApiError(500, 'Payment record could not be created');
                    order = createdOrder;
                    payment = createdPayment;
                });
                if (!order || !payment) throw new ApiError(500, 'Checkout transaction did not complete');
                return { order, payment };
            } catch (err) {
                if (!isTransactionUnsupportedError(err)) throw err;
                // Standalone MongoDB: nothing was written; continue without a transaction
            }
        }

        await reserveStock(orderData.items);
        let order: OrderDocument;
        try {
            order = await Order.create(orderData);
        } catch (err) {
            await restoreItems(orderData.items);
            throw err;
        }

        let payment: PaymentDocument;
        try {
            payment = await Payment.create({ ...paymentData, orderId: order._id });
        } catch (err) {
            await Order.deleteOne({ _id: order._id });
            await restoreItems(orderData.items);
            throw err;
        }
        return { order, payment };
    } finally {
        if (session) await session.endSession();
    }
};

/**
 * What the storefront needs to open Razorpay Checkout (or resume paying). Only public order /
 * payment fields: never raw gateway responses, the idempotency key or other internal bookkeeping.
 */
const checkoutResponse = (order: OrderDocument, payment: PaymentDocument) => ({
    id: payment.razorpayOrderId,              // Razorpay order id: pass as `order_id` to Razorpay Checkout
    amount: expectedPaise(payment),           // paise
    currency: CURRENCY,
    key: process.env.RAZORPAY_KEY_ID || '',   // public key id for Razorpay Checkout
    order: toPublicOrder(order),
    payment: toPublicPayment(payment),
    paymentDeadline: order.reservationExpiresAt
});

const idempotentReplay = async (res: Response, order: OrderDocument) => {
    if (order.fulfillmentStatus === 'Cancelled') {
        throw new ApiError(409, "This checkout was cancelled; please place the order again");
    }
    const payment = await Payment.findOne({ orderId: order._id }).sort({ createdAt: -1, _id: -1 });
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
        const existingOrder = await Order.findOne({ idempotencyKey, userId: currentUserId });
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
    const orderId = new mongoose.Types.ObjectId();
    const paymentId = new mongoose.Types.ObjectId();

    let razorpayOrderId: string;
    try {
        // A retry after a timeout may leave an unused Razorpay order behind; that is harmless
        const razorpayOrder = await withRetry(() => getRazorpay().orders.create({
            amount: grandTotalPaise,
            currency: CURRENCY,
            receipt: orderId.toString(),
            notes: { orderId: orderId.toString(), paymentId: paymentId.toString(), userId: currentUserId }
        }), { label: 'razorpay.orders.create', retries: 2 });
        if (Number(razorpayOrder.amount) !== grandTotalPaise || razorpayOrder.currency !== CURRENCY) {
            throw new Error(`Razorpay order ${razorpayOrder.id} was created for ${razorpayOrder.amount} ${razorpayOrder.currency}, expected ${grandTotalPaise} ${CURRENCY}`);
        }
        razorpayOrderId = razorpayOrder.id;
    } catch (err) {
        log.error('checkout.razorpay_order_failed', { orderId, amountPaise: grandTotalPaise, err });
        throw new ApiError(502, "Couldn't start the payment with Razorpay. Please try again.");
    }

    const orderData: OrderData = {
        _id: orderId,
        userId: currentUserId,
        razorpayOrderId,
        items: enrichedItems,
        subTotal: fromPaise(subTotalPaise),
        taxAmount: fromPaise(taxPaise),
        shippingCost: fromPaise(shippingPaise),
        grandTotal: fromPaise(grandTotalPaise),
        shippingAddress,
        fulfillmentStatus: 'Pending',
        paymentStatus: 'Unpaid',
        notes: text(notes).slice(0, 500),
        // "Buy now": the items didn't come from the cart, so paying mustn't remove them from it
        keepCart: keepCart === true,
        reservationExpiresAt: new Date(Date.now() + PAYMENT_WINDOW_MINUTES * 60 * 1000),
        ...(idempotencyKey && { idempotencyKey })
    };
    const paymentData = {
        _id: paymentId,
        userId: currentUserId,
        razorpayOrderId,
        paymentProvider: 'Razorpay',
        amount: fromPaise(grandTotalPaise),
        amountPaise: grandTotalPaise,
        currency: CURRENCY,
        status: 'Initiated'
    };

    let newOrder: OrderDocument;
    let newPayment: PaymentDocument;
    try {
        ({ order: newOrder, payment: newPayment } = await createOrderWithStock({ orderData, paymentData }));
    } catch (err) {
        log.info('checkout.not_created', { orderId, razorpayOrderId, reason: err instanceof Error ? err.message : String(err) });
        // Two identical requests raced: return the one that won
        const mongoErr = asMongoError(err);
        if (mongoErr.code === 11000 && idempotencyKey && (mongoErr.keyPattern?.idempotencyKey || String(mongoErr.message).includes('idempotencyKey'))) {
            const existingOrder = await Order.findOne({ idempotencyKey });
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

    const respond = (status: number, order: OrderDocument, record: PaymentDocument, message: string) =>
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

const ORDER_POPULATE = { path: 'items.productId', select: 'category name price image' };
// The admin list also shows each product's current stock (dashboard top products)
const ADMIN_ORDER_POPULATE = { ...ORDER_POPULATE, select: `${ORDER_POPULATE.select} stock` };

/** Filters shared by the admin order list: ?status=&paymentStatus=&search=&from=&to= */
type OrderListQuery = Record<string, unknown>;

const buildOrderFilter = (query: OrderListQuery): Record<string, unknown> => {
    const filter: Record<string, unknown> = {};
    const status = typeof query.status === 'string' ? query.status : '';
    if ((ORDER_FULFILLMENT_STATUSES as readonly string[]).includes(status)) {
        filter.fulfillmentStatus = status;
    }
    if (typeof query.paymentStatus === 'string' && (ORDER_PAYMENT_STATUSES as readonly string[]).includes(query.paymentStatus)) {
        filter.paymentStatus = query.paymentStatus;
    }
    const search = text(query.search).slice(0, 100);
    if (search) {
        const or: Record<string, unknown>[] = [
            { razorpayOrderId: search },
            // Older orders carry a generated ORD-… number
            { orderNumber: { $regex: `^${escapeRegex(search.toUpperCase())}` } },
            { 'shippingAddress.email': search.toLowerCase() },
            { 'shippingAddress.phone': search }
        ];
        if (mongoose.isValidObjectId(search)) or.push({ _id: search });
        filter.$or = or;
    }
    const toDate = (v: unknown) => {
        if (typeof v !== 'string' || !v) return null;
        const d = new Date(v);
        return isNaN(d.getTime()) ? null : d;
    };
    const from = toDate(query.from);
    const to = toDate(query.to);
    if (from || to) {
        const createdAt: { $gte?: Date; $lte?: Date } = {};
        if (from) createdAt.$gte = from;
        if (to) createdAt.$lte = to;
        filter.createdAt = createdAt;
    }
    return filter;
};

/**
 * Order list for the admin panel (all orders).
 * Paginated: ?page=1&limit=50 (max 100). `data` stays an array; paging info is in `pagination`.
 */
const allOrders = asyncHandler(async (req: Request, res: Response) => {
    const query: OrderListQuery = { ...req.query, ...(req.method === 'POST' ? req.body : {}) };
    const { page, limit, skip } = getPagination(query, { defaultLimit: 50, maxLimit: 100 });
    const filter = buildOrderFilter(query);

    const [total, orders] = await Promise.all([
        Order.countDocuments(filter),
        Order.find(filter)
            .populate('payments')
            .populate(ADMIN_ORDER_POPULATE)
            .sort({ createdAt: -1, _id: -1 })
            .skip(skip)
            .limit(limit)
    ]);

    res.status(200).json(
        new ApiResponse(200, orders, "All Orders Fetched Successfully", buildPagination(total, page, limit))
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
        if (!mongoose.isValidObjectId(requested)) throw new ApiError(400, "Invalid user ID");
        targetUserId = requested;
    }

    const { page, limit, skip } = getPagination(query, { defaultLimit: 20, maxLimit: 50 });
    const filter = { userId: targetUserId };
    const [total, orders] = await Promise.all([
        Order.countDocuments(filter),
        Order.find(filter)
            .populate('payments')
            .populate(ORDER_POPULATE)
            .sort({ createdAt: -1, _id: -1 })
            .skip(skip)
            .limit(limit)
    ]);

    res.status(200).json(
        new ApiResponse(200, orders, "User Orders Fetched successfully", buildPagination(total, page, limit))
    );
});

// The statuses an admin can set: the order stages (Pending is reached only through checkout)
export const ORDER_STATUS_VALUES: string[] = [...ORDER_STAGES];

/**
 * Update order status (admin panel)
 */
const updateStatus = asyncHandler(async (req: Request, res: Response) => {
    const { orderId, status, reason } = req.body;

    if (!mongoose.isValidObjectId(orderId)) {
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

    const order = await Order.findById(orderId);
    if (!order) {
        throw new ApiError(404, "Order not found");
    }

    const current = order.fulfillmentStatus as OrderFulfillmentStatus;
    if (current === newStatus) {
        return res.status(200).json(new ApiResponse(200, order, "Status unchanged"));
    }
    if (!ORDER_TRANSITIONS[current]?.includes(newStatus)) {
        throw new ApiError(409, `Cannot change an order from ${current} to ${newStatus}`);
    }

    const payment = await Payment.findOne({ orderId: order._id }).sort({ createdAt: -1, _id: -1 });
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
        return res.status(200).json(new ApiResponse(200, cancelled, "Status Updated Successfully"));
    }

    // Unpaid online orders can only be cancelled; any other move would also stop their stock
    // reservation from expiring
    if (!isCod && order.paymentStatus !== 'Paid') {
        throw new ApiError(409, "This online order hasn't been paid yet");
    }

    const set: { fulfillmentStatus: OrderFulfillmentStatus; reservationExpiresAt: null; deliveredAt?: Date } = { fulfillmentStatus: newStatus, reservationExpiresAt: null };
    if (newStatus === 'Delivered') set.deliveredAt = new Date();

    const updated = await Order.findOneAndUpdate(
        { _id: order._id, fulfillmentStatus: current },
        { $set: set },
        { returnDocument: 'after' }
    );
    if (!updated) {
        throw new ApiError(409, "The order changed while it was being updated. Please refresh and try again.");
    }

    // Older cash-on-delivery orders: the money is collected at delivery
    if (newStatus === 'Delivered' && isCod && payment && updated.paymentStatus === 'Unpaid') {
        const paid = await Payment.findOneAndUpdate(
            { _id: payment._id, status: 'Initiated' },
            { $set: { status: 'Success' } },
            { returnDocument: 'after' }
        );
        if (paid) {
            updated.paymentStatus = 'Paid';
            await updated.save();
        }
    }

    res.status(200).json(new ApiResponse(200, updated, "Status Updated Successfully"));
});

/** First day of the month `monthsBack` months ago (UTC) */
interface StatusCount { _id: string; count: number }

const monthStart = (monthsBack: number): Date => {
    const d = new Date();
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - monthsBack, 1));
};

/**
 * Sales dashboard for the admin panel (aggregations only; nothing loads every order)
 */
const getDashboardStats = asyncHandler(async (req: Request, res: Response) => {
    // Money actually collected: paid orders, plus older cash-on-delivery orders that were delivered (they
    // may never have been marked paid). Not awaiting-payment checkouts, refunded orders, or payments that
    // arrived after a cancellation and are waiting to be refunded (requiresRefund).
    const revenueMatch = {
        $or: [{ paymentStatus: 'Paid' }, { fulfillmentStatus: 'Delivered', paymentStatus: { $ne: 'Refunded' } }],
        requiresRefund: { $ne: true }
    };
    const sixMonthsAgo = monthStart(5);

    const [statusCounts, revenueAgg, providerCounts, totalProducts, totalUsers, recentOrders, monthlySales] = await Promise.all([
        Order.aggregate<StatusCount>([{ $group: { _id: '$fulfillmentStatus', count: { $sum: 1 } } }]),
        Order.aggregate<{ totalRevenue: number }>([
            { $match: revenueMatch },
            { $group: { _id: null, totalRevenue: { $sum: "$grandTotal" } } }
        ]),
        Payment.aggregate<StatusCount>([{ $group: { _id: '$paymentProvider', count: { $sum: 1 } } }]),
        Product.estimatedDocumentCount(),
        User.estimatedDocumentCount(),
        Order.find({}).populate('payments').sort({ createdAt: -1, _id: -1 }).limit(5),
        // The latest six calendar months, oldest first: collected revenue only (same rule as the total)
        Order.aggregate([
            { $match: { createdAt: { $gte: sixMonthsAgo }, ...revenueMatch } },
            {
                $group: {
                    _id: { $dateToString: { format: "%Y-%m", date: "$createdAt" } },
                    revenue: { $sum: "$grandTotal" },
                    orders: { $sum: 1 }
                }
            },
            { $sort: { _id: 1 } }
        ])
    ]);

    const countOf = (statuses: string[]) => statusCounts.filter((s) => statuses.includes(s._id)).reduce((n, s) => n + s.count, 0);
    const providerCount = (name: string) => providerCounts.find((p) => p._id === name)?.count || 0;

    const stats = {
        totalRevenue: revenueAgg[0]?.totalRevenue || 0,
        totalOrders: statusCounts.reduce((n: number, s: StatusCount) => n + s.count, 0),
        deliveredOrders: countOf(['Delivered']),
        // Placed orders still to deliver (awaiting-payment orders aren't counted)
        pendingOrders: countOf(['Placed', 'Processing', 'Shipped']),
        totalProducts,
        totalUsers,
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

/**
 * Super Admin order deletion, for orders where no money ever moved (e.g. abandoned or test orders).
 * Orders that were paid or refunded are kept, with their payment records, as the accounting trail.
 * Stock is given back unless the goods were delivered (and only once).
 */
const deleteOrder = asyncHandler(async (req: Request, res: Response) => {
    const { orderId } = req.body;

    if (!orderId || !mongoose.isValidObjectId(orderId)) {
        throw new ApiError(400, "Valid Order ID is required");
    }
    if (req.user?.role !== 'admin') {
        throw new ApiError(403, "Access denied: Only Super Admin can delete orders");
    }

    const order = await Order.findById(orderId);
    if (!order) {
        throw new ApiError(404, "Order not found");
    }
    if (order.paymentStatus === 'Paid') {
        throw new ApiError(409, "Paid orders can't be deleted.");
    }
    // Money has moved on this order (paid, then refunded): keep the order and its payment records as
    // the accounting trail. Cancelled orders already release their stock.
    const moneyMoved = order.paymentStatus === 'Refunded' || await Payment.exists({
        orderId: order._id,
        status: { $in: ['Success', 'Refunded'] }
    });
    if (moneyMoved) {
        throw new ApiError(409, "This order has a payment or refund history, so it is kept for your records. Cancelled orders don't hold any stock.");
    }
    // An online payment may still be completed; deleting its record would leave the money untracked
    const paymentWindowOpen = order.reservationExpiresAt && new Date(order.reservationExpiresAt).getTime() > Date.now();
    if (paymentWindowOpen && await Payment.exists({ orderId: order._id, status: 'Initiated' })) {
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

    if (order.fulfillmentStatus !== 'Delivered') {
        await releaseOrderStock(order._id);
    }
    await Payment.deleteMany({ orderId });
    await Order.deleteOne({ _id: orderId });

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
