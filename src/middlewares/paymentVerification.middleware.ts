import crypto from 'crypto';
import { db } from '../db/pool.js';
import { loadOrder } from '../repositories/orders.js';
import { loadPaymentByRazorpayOrder } from '../repositories/payments.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { logger } from '../utils/logger.js';
import { isValidCheckoutSignature, isValidHmac } from '../services/razorpay.js';

const log = logger.child({ component: 'payment-verification' });

const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

/**
 * Razorpay checkout callback (POST /order/verifyRazorpay, /payment/verify).
 *
 * The payment is accepted only with a valid signature: HMAC-SHA256 of "order_id|payment_id" with the
 * key secret. There is no fallback and no test bypass. A valid signature proves the ids came from
 * Razorpay; the controller then fetches the payment from Razorpay to check its status, amount and currency.
 *
 * Also checks that the Razorpay order is the one created for this checkout and that the caller owns it.
 */
export const verifyRazorpayPayment = asyncHandler(async (req, _res, next) => {
    const { razorpay_order_id: gatewayOrderId, razorpay_payment_id: gatewayPaymentId, razorpay_signature: signature, orderId } = req.body;

    if (!nonEmpty(gatewayOrderId) || !nonEmpty(gatewayPaymentId) || !nonEmpty(signature)) {
        throw new ApiError(400, 'razorpay_order_id, razorpay_payment_id and razorpay_signature are required');
    }
    const secret = process.env.RAZORPAY_KEY_SECRET;
    if (!secret) {
        log.error('verify.not_configured', { reason: 'RAZORPAY_KEY_SECRET missing' });
        throw new ApiError(503, 'Razorpay payments are not available right now');
    }

    // Our record for this Razorpay order. Matching on the gateway order id means a valid signature for a
    // different (e.g. cheaper) order can never settle this one.
    const payment = await loadPaymentByRazorpayOrder(db, gatewayOrderId);
    if (!payment) throw new ApiError(404, 'No checkout was found for this Razorpay order');
    if (orderId !== undefined && orderId !== null && String(orderId).toLowerCase() !== payment.orderId) {
        throw new ApiError(400, 'Payment verification failed: payment does not belong to this order');
    }

    const order = await loadOrder(db, payment.orderId);
    if (!order) throw new ApiError(404, 'Order for this payment was not found');

    const isAdmin = req.user?.role === 'admin';
    if (!isAdmin && order.userId !== String(req.user?.id)) {
        throw new ApiError(403, 'Access denied: You do not have permission to verify payment for this order');
    }

    if (!isValidCheckoutSignature({ orderId: gatewayOrderId, paymentId: gatewayPaymentId, signature }, secret)) {
        log.warn('verify.signature_invalid', { orderId: order._id, paymentId: payment._id, gatewayOrderId, gatewayPaymentId, userId: req.user?.id });
        throw new ApiError(400, 'Payment verification failed: invalid signature');
    }

    req.paymentData = { order, payment, razorpayOrderId: gatewayOrderId, razorpayPaymentId: gatewayPaymentId };
    next();
});

/**
 * Razorpay webhook signature check. Must run on the raw request bytes: the webhook routes use
 * express.raw() (see app.ts), so req.body is a Buffer here.
 * x-razorpay-signature = HMAC-SHA256(raw body, RAZORPAY_WEBHOOK_SECRET), compared in constant time.
 *
 * Missing or invalid signature → 400. Secret not configured → 503 (the gateway retries later).
 */
export const verifyWebhookSignature = asyncHandler(async (req, _res, next) => {
    const raw = Buffer.isBuffer(req.body) ? req.body : null;
    if (!raw || raw.length === 0) throw new ApiError(400, 'Webhook body is empty');

    const razorpaySignature = req.headers['x-razorpay-signature'];
    const receivedAt = new Date();
    const payloadHash = crypto.createHash('sha256').update(raw).digest('hex');

    if (!razorpaySignature) throw new ApiError(400, 'Missing x-razorpay-signature header');

    const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
    if (!secret) {
        log.error('webhook.not_configured', { provider: 'Razorpay', reason: 'RAZORPAY_WEBHOOK_SECRET missing' });
        throw new ApiError(503, 'Razorpay webhooks are not configured');
    }
    if (!isValidHmac(raw, razorpaySignature, secret)) {
        log.warn('webhook.signature_invalid', { provider: 'Razorpay', ip: req.ip, payloadHash });
        throw new ApiError(400, 'Webhook signature verification failed');
    }
    let body: unknown;
    try {
        body = JSON.parse(raw.toString('utf8'));
    } catch {
        throw new ApiError(400, 'Webhook body is not valid JSON');
    }
    if (!body || typeof body !== 'object') throw new ApiError(400, 'Webhook body is not a JSON object');
    req.webhookData = { provider: 'Razorpay', receivedAt, payloadHash, razorpayBody: body as Record<string, unknown> };
    next();
});
