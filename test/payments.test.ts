import { test, describe, before, mock } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import mongoose from 'mongoose';
import type { Request, Response } from 'express';
import { CURRENCY, toPaise, fromPaise, expectedPaise, isStoreCurrency } from '../src/utils/money.js';
import { withRetry, isTransientError, backoffDelay, TimeoutError } from '../src/utils/retry.js';
import { isValidHmac, isValidCheckoutSignature, mismatchReason, refundStateOf, summarizeAttempts, toAttempt } from '../src/services/razorpay.js';
import { verifyWebhookSignature, verifyRazorpayPayment } from '../src/middlewares/paymentVerification.middleware.js';
import { Payment, toPublicPayment } from '../src/models/payment.model.js';
import { Order, ORDER_STAGES, ORDER_TRANSITIONS, toPublicOrder } from '../src/models/order.model.js';
import { User } from '../src/models/user.model.js';
import { removeOrderedItemsFromCart } from '../src/services/paymentLifecycle.js';

before(() => {
    process.env.LOG_LEVEL = 'silent';
});

const hmac = (payload: string | Buffer, secret: string) => crypto.createHmac('sha256', secret).update(payload).digest('hex');

/** Runs a middleware and resolves with whatever it passed to next() (undefined on success). */
const runMiddleware = (mw: (req: Request, res: Response, next: (err?: unknown) => void) => void, req: Partial<Request>) =>
    new Promise<{ err: unknown; req: Request }>((resolve) => {
        mw(req as Request, {} as Response, (err?: unknown) => resolve({ err, req: req as Request }));
    });

const statusOf = (err: unknown) => (err as { statusCode?: number } | undefined)?.statusCode;

describe('money', () => {
    test('the store currency is INR', () => {
        assert.equal(CURRENCY, 'INR');
        assert.ok(isStoreCurrency('INR'));
        assert.ok(isStoreCurrency('inr'));
        assert.ok(!isStoreCurrency('USD'));
        assert.ok(!isStoreCurrency(undefined));
    });

    test('rupees to paise is exact, including float edge cases', () => {
        assert.equal(toPaise(499), 49900);
        assert.equal(toPaise('1099.5'), 109950);
        assert.equal(toPaise(0.1 + 0.2), 30);
        assert.equal(toPaise(1.005), 101);
        assert.equal(toPaise(19.99), 1999);
        assert.throws(() => toPaise('abc'), RangeError);
    });

    test('paise to rupees', () => {
        assert.equal(fromPaise(109950), 1099.5);
        assert.throws(() => fromPaise(10.5), RangeError);
    });

    test('expected paise prefers amountPaise and falls back to amount for older records', () => {
        assert.equal(expectedPaise({ amountPaise: 50000, amount: 1 }), 50000);
        assert.equal(expectedPaise({ amountPaise: null, amount: 509 }), 50900);
        assert.equal(expectedPaise({ amount: 509.1 }), 50910);
    });
});

describe('signatures', () => {
    const secret = 'test_key_secret';

    test('a correct checkout signature is accepted', () => {
        const signature = hmac('order_A|pay_B', secret);
        assert.ok(isValidCheckoutSignature({ orderId: 'order_A', paymentId: 'pay_B', signature }, secret));
    });

    test('a signature for other ids, another secret, or malformed input is rejected', () => {
        const signature = hmac('order_A|pay_B', secret);
        assert.ok(!isValidCheckoutSignature({ orderId: 'order_X', paymentId: 'pay_B', signature }, secret));
        assert.ok(!isValidCheckoutSignature({ orderId: 'order_A', paymentId: 'pay_B', signature }, 'other_secret'));
        assert.ok(!isValidHmac('x', 'mock_signature', secret));
        assert.ok(!isValidHmac('x', 'sandbox_verified', secret));
        assert.ok(!isValidHmac('x', signature.slice(0, 63), secret));
        assert.ok(!isValidHmac('x', undefined, secret));
        assert.ok(!isValidHmac('x', hmac('x', secret), ''));
    });
});

describe('gateway payment must match our record exactly', () => {
    const record = { razorpayOrderId: 'order_123', amount: 1099, amountPaise: 109900 };
    const entity = { order_id: 'order_123', currency: 'INR', amount: 109900 };

    test('exact match', () => {
        assert.equal(mismatchReason(record, entity), null);
    });
    test('another Razorpay order', () => {
        assert.equal(mismatchReason(record, { ...entity, order_id: 'order_999' }), 'order_mismatch');
        assert.equal(mismatchReason(record, { ...entity, order_id: null }), 'order_mismatch');
    });
    test('a currency other than INR', () => {
        assert.equal(mismatchReason(record, { ...entity, currency: 'USD' }), 'currency_mismatch');
    });
    test('too little or too much', () => {
        assert.equal(mismatchReason(record, { ...entity, amount: 109899 }), 'amount_mismatch');
        assert.equal(mismatchReason(record, { ...entity, amount: 109901 }), 'amount_mismatch');
        assert.equal(mismatchReason(record, { ...entity, amount: '1099.00' }), 'amount_mismatch');
    });
    test('older records without amountPaise are checked against amount', () => {
        assert.equal(mismatchReason({ razorpayOrderId: 'order_123', amount: 1099 }, entity), null);
    });
});

describe('retry with backoff', () => {
    const noWait = () => Promise.resolve();

    test('retries temporary failures, then succeeds', async () => {
        let calls = 0;
        const result = await withRetry(async () => {
            calls += 1;
            if (calls < 3) throw { statusCode: 503, error: { description: 'unavailable' } };
            return 'ok';
        }, { label: 'test', wait: noWait });
        assert.equal(result, 'ok');
        assert.equal(calls, 3);
    });

    test('does not retry a 4xx', async () => {
        let calls = 0;
        await assert.rejects(withRetry(async () => {
            calls += 1;
            throw { statusCode: 400, error: { description: 'already captured' } };
        }, { label: 'test', wait: noWait }));
        assert.equal(calls, 1);
    });

    test('gives up after the configured retries', async () => {
        let calls = 0;
        await assert.rejects(withRetry(async () => {
            calls += 1;
            throw Object.assign(new Error('reset'), { code: 'ECONNRESET' });
        }, { label: 'test', retries: 2, wait: noWait }));
        assert.equal(calls, 3);
    });

    test('times out a hanging call', async () => {
        await assert.rejects(
            withRetry(() => new Promise(() => {}), { label: 'hang', retries: 0, timeoutMs: 20 }),
            TimeoutError
        );
    });

    test('classifies errors', () => {
        assert.ok(isTransientError({ statusCode: 429 }));
        assert.ok(isTransientError({ statusCode: 502 }));
        assert.ok(!isTransientError({ statusCode: 400 }));
        assert.ok(!isTransientError({ statusCode: 401 }));
        assert.ok(isTransientError(new TypeError("Cannot read properties of undefined (reading 'status')")));
        assert.ok(!isTransientError(new Error('bug')));
    });

    test('backoff grows exponentially and is capped', () => {
        const mid = () => 0.5;
        assert.equal(backoffDelay(0, 300, 5000, mid), 225);
        assert.equal(backoffDelay(2, 300, 5000, mid), 900);
        assert.ok(backoffDelay(10, 300, 5000, () => 1) <= 5000);
        assert.ok(backoffDelay(10, 300, 5000, () => 0) >= 2500);
    });
});

describe('webhook signature (raw body)', () => {
    const secret = 'whsec_test_razorpay';
    const body = Buffer.from(JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { id: 'pay_1' } } } }));

    before(() => {
        process.env.RAZORPAY_WEBHOOK_SECRET = secret;
    });

    test('a valid Razorpay signature passes and the body is parsed', async () => {
        const { err, req } = await runMiddleware(verifyWebhookSignature, {
            body, headers: { 'x-razorpay-signature': hmac(body, secret) }
        });
        assert.equal(err, undefined);
        assert.equal(req.webhookData?.provider, 'Razorpay');
        assert.ok(req.webhookData?.provider === 'Razorpay' && req.webhookData.razorpayBody.event === 'payment.captured');
    });

    test('a bad Razorpay signature is a 400', async () => {
        const { err } = await runMiddleware(verifyWebhookSignature, {
            body, headers: { 'x-razorpay-signature': hmac(body, 'wrong') }
        });
        assert.equal(statusOf(err), 400);
    });

    test('a body changed after signing is a 400 (signature is over the exact bytes)', async () => {
        const signature = hmac(body, secret);
        const reformatted = Buffer.from(JSON.stringify(JSON.parse(body.toString()), null, 2));
        const { err } = await runMiddleware(verifyWebhookSignature, { body: reformatted, headers: { 'x-razorpay-signature': signature } });
        assert.equal(statusOf(err), 400);
    });

    test('no signature header is a 400; there is no unsigned bypass', async () => {
        process.env.ALLOW_UNSIGNED_WEBHOOKS = 'true';
        const { err } = await runMiddleware(verifyWebhookSignature, { body, headers: {} });
        delete process.env.ALLOW_UNSIGNED_WEBHOOKS;
        assert.equal(statusOf(err), 400);
    });

    test('a parsed (non-raw) body is refused', async () => {
        const { err } = await runMiddleware(verifyWebhookSignature, {
            body: JSON.parse(body.toString()), headers: { 'x-razorpay-signature': hmac(body, secret) }
        });
        assert.equal(statusOf(err), 400);
    });

    test('missing webhook secret is a 503', async () => {
        delete process.env.RAZORPAY_WEBHOOK_SECRET;
        const { err } = await runMiddleware(verifyWebhookSignature, { body, headers: { 'x-razorpay-signature': hmac(body, secret) } });
        process.env.RAZORPAY_WEBHOOK_SECRET = secret;
        assert.equal(statusOf(err), 503);
    });

    test('a Stripe-signed request is refused (Razorpay is the only gateway)', async () => {
        const { err } = await runMiddleware(verifyWebhookSignature, { body, headers: { 'stripe-signature': 't=1,v1=deadbeef' } });
        assert.equal(statusOf(err), 400);
    });
});

describe('checkout verification needs all three Razorpay fields', () => {
    test('missing signature is a 400 before anything else happens', async () => {
        process.env.ALLOW_MOCK_PAYMENTS = 'true';
        const { err } = await runMiddleware(verifyRazorpayPayment, {
            body: { razorpay_order_id: 'order_1', razorpay_payment_id: 'pay_1' }, headers: {}
        });
        delete process.env.ALLOW_MOCK_PAYMENTS;
        assert.equal(statusOf(err), 400);
    });
});

describe('attempt history', () => {
    const at = (sec: number) => sec;
    const failed = (id: string, sec: number, reason: string) => toAttempt({
        id, order_id: 'order_1', amount: 109900, currency: 'INR', status: 'failed', method: 'upi', created_at: at(sec),
        error_code: 'BAD_REQUEST_ERROR', error_description: reason, error_reason: 'payment_failed', error_source: 'customer', error_step: 'payment_authentication'
    });
    const captured = (id: string, sec: number) => toAttempt({ id, order_id: 'order_1', amount: 109900, currency: 'INR', status: 'captured', method: 'card', created_at: at(sec) });

    test('stores Razorpay ids, method and failure details', () => {
        const a = failed('pay_A', 1_700_000_000, 'Payment was cancelled by the user');
        assert.equal(a.razorpayPaymentId, 'pay_A');
        assert.equal(a.method, 'upi');
        assert.equal(a.errorCode, 'BAD_REQUEST_ERROR');
        assert.equal(a.errorDescription, 'Payment was cancelled by the user');
        assert.equal(a.errorReason, 'payment_failed');
        assert.equal(a.errorSource, 'customer');
        assert.equal(a.errorStep, 'payment_authentication');
        assert.equal(a.createdAt?.toISOString(), new Date(1_700_000_000 * 1000).toISOString());
    });

    test('two failures then a success: paid on attempt 3, 2 failed', () => {
        // Delivered out of order (webhooks don't arrive in sequence)
        const attempts = [captured('pay_C', 300), failed('pay_A', 100, 'Card declined'), failed('pay_B', 200, 'UPI request expired')];
        const summary = summarizeAttempts(attempts, 'pay_C');
        assert.deepEqual(summary.attempts.map((a) => [a.attempt, a.razorpayPaymentId]), [[1, 'pay_A'], [2, 'pay_B'], [3, 'pay_C']]);
        assert.equal(summary.failedAttempts, 2);
        assert.equal(summary.succeededOnAttempt, 3);
        assert.equal(summary.lastFailureReason, 'UPI request expired');
    });

    test('paid on the first try', () => {
        const summary = summarizeAttempts([captured('pay_A', 100)], 'pay_A');
        assert.equal(summary.failedAttempts, 0);
        assert.equal(summary.succeededOnAttempt, 1);
        assert.equal(summary.lastFailureReason, null);
    });

    test('not paid yet: no succeeding attempt, failures counted', () => {
        const summary = summarizeAttempts([failed('pay_A', 100, 'Card declined')], null);
        assert.equal(summary.failedAttempts, 1);
        assert.equal(summary.succeededOnAttempt, null);
    });
});

describe('refunds', () => {
    const paid = { amount: 109900 };

    test('nothing refunded', () => {
        assert.equal(refundStateOf({ ...paid, amount_refunded: 0, refund_status: null }), null);
        assert.equal(refundStateOf({ ...paid }), null);
        assert.equal(refundStateOf({ ...paid, amount_refunded: 'abc' }), null);
    });

    test('a partial refund keeps the payment paid', () => {
        assert.deepEqual(refundStateOf({ ...paid, amount_refunded: 50000, refund_status: 'partial' }), { refundedPaise: 50000, full: false });
    });

    test('a full refund, by status or by amount', () => {
        assert.deepEqual(refundStateOf({ ...paid, amount_refunded: 109900, refund_status: 'full' }), { refundedPaise: 109900, full: true });
        assert.deepEqual(refundStateOf({ ...paid, amount_refunded: '109900' }), { refundedPaise: 109900, full: true });
    });
});

describe('payment statuses', () => {
    const id = () => new mongoose.Types.ObjectId();
    const payment = (status: string) => new Payment({ orderId: id(), userId: id(), amount: 10, status });
    const order = (paymentStatus: string) => new Order({
        userId: id(), subTotal: 10, grandTotal: 10, paymentStatus,
        items: [{ productId: id(), quantity: 1, priceAtTimeOfPurchase: 10, name: 'Tee' }],
        shippingAddress: { firstName: 'A', phone: '9876543210', street: 'S', city: 'C', state: 'S', zipcode: '1', country: 'India' }
    });

    test('payments: Initiated, Success, Failed, Refunded', () => {
        for (const s of ['Initiated', 'Success', 'Failed', 'Refunded']) assert.equal(payment(s).validateSync(), undefined, s);
        for (const s of ['Authorized', 'Partially_Refunded']) assert.ok(payment(s).validateSync()?.errors.status, s);
    });

    test('orders: Unpaid, Paid, Refunded', () => {
        for (const s of ['Unpaid', 'Paid', 'Refunded']) assert.equal(order(s).validateSync(), undefined, s);
        for (const s of ['Partially_Paid', 'Partially_Refunded']) assert.ok(order(s).validateSync()?.errors.paymentStatus, s);
    });
});

describe('order stages', () => {
    test('Placed, Processing and Shipped can move to each other (back or forward) or to Delivered', () => {
        assert.deepEqual(ORDER_STAGES, ['Placed', 'Processing', 'Shipped', 'Delivered', 'Cancelled']);
        assert.deepEqual(ORDER_TRANSITIONS.Placed, ['Processing', 'Shipped', 'Delivered', 'Cancelled']);
        assert.deepEqual(ORDER_TRANSITIONS.Processing, ['Placed', 'Shipped', 'Delivered', 'Cancelled']);
        assert.deepEqual(ORDER_TRANSITIONS.Shipped, ['Placed', 'Processing', 'Delivered', 'Cancelled']);
    });

    test('any stage before Delivered can be cancelled; Delivered and Cancelled are final', () => {
        for (const s of ['Pending', 'Placed', 'Processing', 'Shipped'] as const) assert.ok(ORDER_TRANSITIONS[s].includes('Cancelled'), s);
        assert.deepEqual(ORDER_TRANSITIONS.Delivered, []);
        assert.deepEqual(ORDER_TRANSITIONS.Cancelled, []);
    });

    test('nothing moves back to Pending or to its own stage', () => {
        for (const [from, to] of Object.entries(ORDER_TRANSITIONS)) {
            assert.ok(!to.includes('Pending'), from);
            assert.ok(!to.includes(from as never), `${from} → itself`);
        }
        assert.deepEqual(ORDER_TRANSITIONS.Pending, ['Placed', 'Cancelled']);
    });
});

describe('responses do not leak internal data', () => {
    const id = () => new mongoose.Types.ObjectId();

    test('payment JSON never includes raw gateway data or legacy ids', () => {
        const payment = new Payment({
            orderId: id(), userId: id(), razorpayOrderId: 'order_1', amount: 1099, amountPaise: 109900,
            gatewayResponse: { order: { id: 'order_1' } }
        });
        payment.set('transactionId', 'COD-ABC123', { strict: false });
        assert.equal(payment.currency, 'INR');
        assert.equal(payment.paymentProvider, 'Razorpay');
        const json = payment.toJSON() as Record<string, unknown>;
        for (const key of ['gatewayResponse', 'transactionId', 'attemptsVersion']) assert.ok(!(key in json), `${key} should not be serialized`);
        const pub = toPublicPayment(payment);
        assert.ok(pub);
        assert.deepEqual(Object.keys(pub).sort(), [
            '_id', 'amount', 'amountRefunded', 'createdAt', 'currency', 'failedAttempts', 'orderId', 'paymentMethod',
            'razorpayOrderId', 'razorpayPaymentId', 'status', 'succeededOnAttempt', 'updatedAt'
        ]);
    });

    test('new orders get no generated order number; the Razorpay order id is the reference', async () => {
        const order = new Order({
            userId: id(), razorpayOrderId: 'order_1', subTotal: 10, grandTotal: 20, idempotencyKey: 'user:key',
            items: [{ productId: id(), quantity: 1, priceAtTimeOfPurchase: 10, name: 'Tee' }],
            shippingAddress: { firstName: 'A', phone: '9876543210', street: 'S', city: 'C', state: 'S', zipcode: '1', country: 'India' }
        });
        await order.validate();
        assert.equal(order.orderNumber, undefined);
        assert.ok(!('idempotencyKey' in order.toJSON()));
        const pub = toPublicOrder(order) as Record<string, unknown>;
        assert.equal(pub.razorpayOrderId, 'order_1');
        for (const key of ['orderNumber', 'idempotencyKey', 'stockReleased', 'requiresRefund', 'cancelledBy', 'userId']) {
            assert.ok(!(key in pub), `${key} should not be public`);
        }
    });
});

describe('clearing the cart after payment', () => {
    const userId = new mongoose.Types.ObjectId();
    const productId = new mongoose.Types.ObjectId();
    const items = [{ productId, size: '150 g', quantity: 1 }];

    const unsetsFor = async (order: Parameters<typeof removeOrderedItemsFromCart>[0]) => {
        const updateOne = mock.method(User, 'updateOne', async () => ({ acknowledged: true }));
        try {
            await removeOrderedItemsFromCart(order);
            return updateOne.mock.calls.map((call) => call.arguments[1]);
        } finally {
            updateOne.mock.restore();
        }
    };

    test('a cart order removes its lines from the cart', async () => {
        const updates = await unsetsFor({ userId, items } as unknown as Parameters<typeof removeOrderedItemsFromCart>[0]);
        assert.deepEqual(updates, [{ $unset: { [`cartData.${productId}.150 g`]: '' } }]);
    });

    test('a "Buy now" order (keepCart) leaves the cart alone', async () => {
        const updates = await unsetsFor({ userId, items, keepCart: true } as unknown as Parameters<typeof removeOrderedItemsFromCart>[0]);
        assert.deepEqual(updates, []);
    });

    test('keepCart is stored on the order and defaults to false', () => {
        assert.equal(new Order({}).keepCart, false);
        assert.equal(new Order({ keepCart: true }).keepCart, true);
    });
});
