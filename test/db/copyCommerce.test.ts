/** Copy area "commerce" against a real database: rows round-trip exactly and verify() passes. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ObjectId } from 'bson';
import { asc, eq } from 'drizzle-orm';
import { useTestDatabase } from './helpers.js';
import { db } from '../../src/db/pool.js';
import { withTransaction } from '../../src/db/tx.js';
import { IssueLog, RowWriter, memorySource, type SourceDocument } from '../../src/db/copy/framework.js';
import { commerceArea } from '../../src/db/copy/commerce.js';
import { orders, orderItems, payments, paymentAttempts, webhookEvents } from '../../src/db/schema/commerce.js';
import { jobLocks, rateLimits } from '../../src/db/schema/infra.js';
import { idTimestamp } from '../../src/db/ids.js';

const testDb = useTestDatabase();

const address = { firstName: 'A', lastName: '', email: 'a@example.test', phone: '9000000000', street: '1 Road', city: 'C', state: 'S', zipcode: '110001', country: 'India' };
const line = (over: Record<string, unknown> = {}) => ({ _id: new ObjectId(), productId: new ObjectId(), variantId: 'v', quantity: 1, priceAtTimeOfPurchase: 10, name: 'N', category: 'General', size: 'M', image: ['i.jpg'], ...over });

const modern = {
    _id: new ObjectId(), userId: new ObjectId(), razorpayOrderId: 'order_Mixed_Case1', idempotencyKey: 'u:Key-1',
    items: [line({ priceAtTimeOfPurchase: 0.1, quantity: 3 }), line({ priceAtTimeOfPurchase: 1299.99, size: null, variantId: null, image: [] }), line({ priceAtTimeOfPurchase: 0.30000000000000004 })],
    subTotal: 0.30000000000000004, taxAmount: 12.345678901234567, shippingCost: 49, discountAmount: 0, grandTotal: 1311.6456789012346,
    shippingAddress: address, fulfillmentStatus: 'Delivered', paymentStatus: 'Paid', coupon: '', notes: 'leave at door', keepCart: true,
    stockReleased: false, reservationExpiresAt: null, cancelledBy: null, requiresRefund: false, deliveredAt: new Date('2025-04-02T08:09:10.987Z'),
    cancelledAt: null, cancellationReason: null, createdAt: new Date('2025-04-01T01:02:03.004Z'), updatedAt: new Date('2025-04-02T08:09:10.999Z'),
};
const legacy = {
    _id: new ObjectId('65a1b2c3d4e5f60718293a4b'), userId: new ObjectId(), orderNumber: 'ORD-20240112-3A4B', items: [line()], subTotal: 10,
    grandTotal: 10, shippingAddress: address, fulfillmentStatus: 'Cancelled', paymentStatus: 'Refunded', cancelledBy: 'admin',
    cancelledAt: new Date('2024-01-13T00:00:00.001Z'), cancellationReason: 'Customer asked', amount: 10, status: 'Cancelled', payment: false,
};
const paid = {
    _id: new ObjectId(), orderId: modern._id, userId: modern.userId, razorpayOrderId: 'order_Mixed_Case1', razorpayPaymentId: 'pay_B',
    paymentProvider: 'Razorpay', paymentMethod: 'upi', amount: 1311.6456789012346, amountPaise: 9007199254740991, currency: 'INR', status: 'Success',
    attempts: [
        { attempt: 1, razorpayPaymentId: 'pay_A', status: 'failed', method: 'card', amountPaise: 131165, errorCode: 'X', errorDescription: 'Declined', errorReason: 'r', errorSource: 's', errorStep: 'st', createdAt: new Date('2025-04-01T01:03:00.123Z'), recordedAt: new Date('2025-04-01T01:03:01.456Z') },
        { attempt: 2, razorpayPaymentId: 'pay_B', status: 'captured', method: 'upi', amountPaise: 131165, createdAt: null, recordedAt: new Date('2025-04-01T01:04:00.000Z') },
    ],
    attemptsVersion: 2, failedAttempts: 1, succeededOnAttempt: 2, extraPaymentIds: ['pay_C'], gatewayResponse: { nested: { ok: true, n: 1.5 } },
    errorMessage: null, lastReconciledAt: null, createdAt: new Date('2025-04-01T01:02:03.500Z'), updatedAt: new Date('2025-04-01T01:04:00.001Z'),
};
const refunded = {
    _id: new ObjectId(), orderId: legacy._id, userId: legacy.userId, paymentProvider: 'COD', paymentMethod: 'Cash', amount: 10, currency: 'USD',
    status: 'Refunded', refundedPaise: 1000, attempts: [], createdAt: new Date('2024-01-12T00:00:00Z'), updatedAt: new Date('2024-01-13T00:00:00Z'),
};

const source: Record<string, SourceDocument[]> = {
    orders: [legacy, modern],
    payments: [refunded, paid],
    webhookevents: [{ _id: new ObjectId(), provider: 'razorpay', eventId: 'evt_Case', eventType: 'payment.captured', status: 'processed', summary: { razorpayOrderId: 'order_Mixed_Case1', amountPaise: 131165 }, paymentRecordId: paid._id, receivedAt: new Date('2025-04-01T01:04:00.010Z'), claimedAt: new Date('2025-04-01T01:04:00.011Z'), processedAt: new Date('2025-04-01T01:04:00.200Z') }],
    joblocks: [{ _id: 'payment-reconcile', owner: 'host:1:ab', lockedUntil: new Date(0), acquiredAt: new Date('2025-04-01T00:00:00.007Z') }],
    ratelimithits: [{ _id: 'rl:Auth:1.2.3.4', hits: 4, resetTime: new Date('2025-04-01T00:15:00.250Z') }],
};

test('commerce copies into MySQL, values round-trip and verify passes', { skip: testDb.skip }, async () => {
    const issues = new IssueLog();
    const counts = await withTransaction(async (tx) => {
        const writer = new RowWriter(tx, 2);
        await commerceArea.copy({ source: memorySource(source), writer, issues });
        await writer.flush();
        return writer.counts();
    });
    assert.deepEqual(issues.errors(), []);
    assert.deepEqual(counts, { orders: 2, order_items: 4, payments: 2, payment_attempts: 2, webhook_events: 1, job_locks: 1, rate_limits: 1 });

    const checks = await commerceArea.verify({ source: memorySource(source), exec: db });
    const failed = checks.filter((c) => String(c.expected) !== String(c.actual));
    assert.deepEqual(failed, []);
    assert.ok(checks.length > 15);

    const [o] = await db.select().from(orders).where(eq(orders._id, modern._id.toHexString()));
    assert.equal(o.subTotal, 0.30000000000000004);
    assert.equal(o.taxAmount, 12.345678901234567);
    assert.equal(o.grandTotal, 1311.6456789012346);
    assert.equal(o.razorpayOrderId, 'order_Mixed_Case1');
    assert.equal(o.idempotencyKey, 'u:Key-1');
    assert.equal(o.orderNumber, null);
    assert.equal(o.shipLastName, '');
    assert.equal(o.keepCart, true);
    assert.deepEqual(o.createdAt, modern.createdAt);
    assert.deepEqual(o.updatedAt, modern.updatedAt);
    assert.deepEqual(o.deliveredAt, modern.deliveredAt);
    assert.equal(o.reservationExpiresAt, null);

    const [l] = await db.select().from(orders).where(eq(orders._id, '65a1b2c3d4e5f60718293a4b'));
    assert.equal(l.razorpayOrderId, null);
    assert.equal(l.idempotencyKey, null);
    assert.equal(l.orderNumber, 'ORD-20240112-3A4B');
    assert.equal(l.cancelledBy, 'admin');
    assert.deepEqual(l.createdAt, idTimestamp('65a1b2c3d4e5f60718293a4b'));

    const lines = await db.select().from(orderItems).where(eq(orderItems.orderId, modern._id.toHexString())).orderBy(asc(orderItems.position));
    assert.deepEqual(lines.map((r) => r._id), modern.items.map((i) => i._id.toHexString()));
    assert.deepEqual(lines.map((r) => r.priceAtTimeOfPurchase), [0.1, 1299.99, 0.30000000000000004]);
    assert.deepEqual(lines.map((r) => r.quantity), [3, 1, 1]);
    assert.equal(lines[1].size, null);
    assert.equal(lines[1].variantId, null);
    assert.deepEqual(lines[1].image, []);
    assert.deepEqual(lines[0].image, ['i.jpg']);

    const [p] = await db.select().from(payments).where(eq(payments._id, paid._id.toHexString()));
    assert.equal(p.amount, 1311.6456789012346);
    assert.equal(p.amountPaise, 9007199254740991);
    assert.deepEqual(p.extraPaymentIds, ['pay_C']);
    assert.equal(p.refundedExtraPaymentIds, null);
    assert.deepEqual(p.gatewayResponse, { nested: { ok: true, n: 1.5 } });
    assert.equal(p.attemptsVersion, 2);
    assert.deepEqual(p.createdAt, paid.createdAt);
    const [r] = await db.select().from(payments).where(eq(payments._id, refunded._id.toHexString()));
    assert.equal(r.razorpayOrderId, null);
    assert.equal(r.amountPaise, null);
    assert.equal(r.refundedPaise, 1000);
    assert.equal(r.gatewayResponse, null);
    assert.equal(r.currency, 'USD');

    const attempts = await db.select().from(paymentAttempts).orderBy(asc(paymentAttempts.position));
    assert.deepEqual(attempts.map((a) => a.razorpayPaymentId), ['pay_A', 'pay_B']);
    assert.deepEqual(attempts[0].createdAt, new Date('2025-04-01T01:03:00.123Z'));
    assert.deepEqual(attempts[0].recordedAt, new Date('2025-04-01T01:03:01.456Z'));
    assert.equal(attempts[1].createdAt, null);
    assert.equal(attempts[1].errorCode, null);

    const [w] = await db.select().from(webhookEvents);
    assert.deepEqual(w.summary, { razorpayOrderId: 'order_Mixed_Case1', razorpayPaymentId: null, amountPaise: 131165, currency: null, gatewayStatus: null });
    assert.equal(w.paymentRecordId, paid._id.toHexString());
    const [j] = await db.select().from(jobLocks);
    assert.deepEqual(j, { name: 'payment-reconcile', owner: 'host:1:ab', lockedUntil: new Date(0), acquiredAt: new Date('2025-04-01T00:00:00.007Z') });
    const [k] = await db.select().from(rateLimits);
    assert.deepEqual(k, { key: 'rl:Auth:1.2.3.4', hits: 4, resetTime: new Date('2025-04-01T00:15:00.250Z') });
});

test('verify notices a money value that changed after the copy', { skip: testDb.skip }, async () => {
    await db.update(orderItems).set({ priceAtTimeOfPurchase: 0.1 + 1e-12 }).where(eq(orderItems._id, modern.items[0]._id.toHexString()));
    const checks = await commerceArea.verify({ source: memorySource(source), exec: db });
    const failed = checks.filter((c) => String(c.expected) !== String(c.actual)).map((c) => c.name);
    // Far below a paisa: the sums agree, the row-by-row comparison doesn't
    assert.deepEqual(failed, ['order_items quantities / prices differing from MongoDB']);
});
