/** Copy area "commerce": the pure transforms (no database). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ObjectId } from 'bson';
import { IssueLog, copyToMemory, type SourceDocument } from '../src/db/copy/framework.js';
import {
    commerceArea,
    transformJobLock,
    transformOrder,
    transformPayment,
    transformRateLimit,
    transformWebhookEvent,
} from '../src/db/copy/commerce.js';
import { idTimestamp } from '../src/db/ids.js';

const oid = (hex?: string) => new ObjectId(hex);

const address = {
    firstName: 'A', lastName: 'B', email: 'a@example.test', phone: '9000000000', street: '1 Road', city: 'City',
    state: 'State', zipcode: '110001', country: 'India',
};

const item = (over: Record<string, unknown> = {}) => ({
    _id: oid(), productId: oid(), variantId: 'v1', quantity: 2, priceAtTimeOfPurchase: 499.99, name: 'Shirt',
    category: 'Men', size: 'M', image: ['https://img/1.jpg'], ...over,
});

const order = (over: Record<string, unknown> = {}): SourceDocument => ({
    _id: oid(), userId: oid(), razorpayOrderId: 'order_Abc123', items: [item()], subTotal: 999.98, taxAmount: 0,
    shippingCost: 10, discountAmount: 0, grandTotal: 1009.98, shippingAddress: { ...address }, fulfillmentStatus: 'Placed',
    paymentStatus: 'Paid', coupon: '', notes: '', keepCart: false, stockReleased: false, reservationExpiresAt: null,
    cancelledBy: null, requiresRefund: false, deliveredAt: null, cancelledAt: null, cancellationReason: null,
    createdAt: new Date('2025-03-01T10:00:00.123Z'), updatedAt: new Date('2025-03-02T10:00:00.456Z'), __v: 0, ...over,
});

const payment = (over: Record<string, unknown> = {}): SourceDocument => ({
    _id: oid(), orderId: oid(), userId: oid(), razorpayOrderId: 'order_Abc123', razorpayPaymentId: 'pay_X1',
    paymentProvider: 'Razorpay', paymentMethod: 'upi', amount: 1009.98, amountPaise: 100998, currency: 'INR', status: 'Success',
    attempts: [], attemptsVersion: 0, failedAttempts: 0, succeededOnAttempt: 1, errorMessage: null, lastReconciledAt: null,
    createdAt: new Date('2025-03-01T10:00:00.123Z'), updatedAt: new Date('2025-03-01T10:05:00.000Z'), ...over,
});

const errors = (log: IssueLog) => log.issues.filter((i) => i.level === 'error').map((i) => i.message);
const fixed = (log: IssueLog) => log.issues.filter((i) => i.level === 'fixed').map((i) => i.message);

test('an order flattens its address and keeps every line, its id and its position', () => {
    const lines = [item({ priceAtTimeOfPurchase: 0.1 }), item({ quantity: 1, priceAtTimeOfPurchase: 0.2, size: null, variantId: null }), item({ image: ['a', 'b', 'c', 'd'] })];
    const doc = order({ items: lines, subTotal: 0.30000000000000004, grandTotal: 1234.5678 });
    const log = new IssueLog();
    const { order: row, items } = transformOrder(log, doc);
    assert.deepEqual(log.issues, []);
    assert.equal(row._id, (doc._id as ObjectId).toHexString());
    assert.equal(row.subTotal, 0.30000000000000004, 'money is never rounded');
    assert.equal(row.grandTotal, 1234.5678);
    assert.equal(row.shipFirstName, 'A');
    assert.equal(row.shipZipcode, '110001');
    assert.equal(row.shipEmail, 'a@example.test');
    assert.equal(row.razorpayOrderId, 'order_Abc123');
    assert.equal(row.idempotencyKey, null);
    assert.equal(row.orderNumber, null);
    assert.deepEqual(row.createdAt, new Date('2025-03-01T10:00:00.123Z'));
    assert.deepEqual(items.map((i) => i.position), [0, 1, 2]);
    assert.deepEqual(items.map((i) => i._id), lines.map((l) => l._id.toHexString()));
    assert.ok(items.every((i) => i.orderId === row._id));
    assert.equal(items[1].size, null);
    assert.equal(items[1].variantId, null);
    assert.equal(items[0].priceAtTimeOfPurchase, 0.1);
    assert.deepEqual(items[2].image, ['a', 'b', 'c', 'd']);
});

test('a legacy order: orderNumber, no razorpayOrderId, no timestamps, persisted virtuals that agree', () => {
    const id = oid();
    const doc = order({
        _id: id, razorpayOrderId: undefined, orderNumber: 'ORD-20240101-AB12', createdAt: undefined, updatedAt: undefined,
        keepCart: undefined, amount: 1009.98, status: 'Placed', payment: true, items: [item({ _id: undefined, category: undefined })],
    });
    const log = new IssueLog();
    const { order: row, items } = transformOrder(log, doc);
    assert.deepEqual(errors(log), []);
    assert.equal(row.razorpayOrderId, null);
    assert.equal(row.orderNumber, 'ORD-20240101-AB12');
    assert.deepEqual(row.createdAt, idTimestamp(id.toHexString()));
    assert.deepEqual(row.updatedAt, row.createdAt);
    assert.equal(row.keepCart, false);
    assert.match(items[0]._id ?? '', /^[0-9a-f]{24}$/);
    assert.equal(items[0].category, 'General');
    const f = fixed(log);
    assert.ok(f.some((m) => m.startsWith('createdAt missing')));
    assert.ok(f.some((m) => m.startsWith('updatedAt missing')));
    assert.ok(f.some((m) => m.startsWith('legacy amount')));
    assert.ok(f.some((m) => m.startsWith('legacy status')));
    assert.ok(f.some((m) => m.startsWith('legacy payment')));
    assert.ok(f.some((m) => m.startsWith('line had no _id')));
});

test("'' in a unique nullable column becomes NULL (fixed); other text is kept as stored", () => {
    const log = new IssueLog();
    const { order: row } = transformOrder(log, order({ razorpayOrderId: '', idempotencyKey: '', notes: '' }));
    assert.equal(row.razorpayOrderId, null);
    assert.equal(row.idempotencyKey, null);
    assert.equal(row.notes, '');
    assert.equal(fixed(log).length, 2);
    assert.deepEqual(errors(log), []);
});

test('bad order data is reported, not dropped', () => {
    const log = new IssueLog();
    const { items } = transformOrder(
        log,
        order({
            fulfillmentStatus: 'Order Placed', // pre-migration status
            grandTotal: undefined,
            shippingAddress: { ...address, zipcode: '1234567890123', city: undefined, landmark: 'x' },
            legacyField: 1,
            amount: 5, // differs from grandTotal
            items: [item({ quantity: 1.5 }), item({ productId: 'nope', colour: 'red' }), 'junk'],
        }),
    );
    const e = errors(log);
    assert.ok(e.some((m) => m.includes('fulfillmentStatus')));
    assert.ok(e.includes('grandTotal is missing'));
    assert.ok(e.some((m) => m.startsWith('shippingAddress.zipcode is 13 characters')));
    assert.ok(e.includes('shippingAddress.city is missing'));
    assert.ok(e.some((m) => m.startsWith('shippingAddress.landmark: no column')));
    assert.ok(e.some((m) => m.startsWith('legacyField: no column')));
    assert.ok(e.some((m) => m.startsWith('legacy amount')));
    assert.ok(e.some((m) => m.startsWith('quantity: 1.5')));
    assert.ok(e.some((m) => m.startsWith('productId')));
    assert.ok(e.some((m) => m.startsWith('colour: no column')));
    assert.ok(e.includes('the line is not an object'));
    assert.equal(items.length, 2);
});

test('a payment keeps its paise and doubles exactly and lists its attempts in order', () => {
    const attempts = [
        { attempt: 1, razorpayPaymentId: 'pay_A', status: 'failed', method: 'card', amountPaise: 100998, errorCode: 'BAD_REQUEST_ERROR', errorDescription: 'Declined', errorReason: 'card_declined', errorSource: 'bank', errorStep: 'payment_authorization', createdAt: new Date('2025-03-01T10:01:00.001Z'), recordedAt: new Date('2025-03-01T10:01:02.002Z') },
        { attempt: 2, razorpayPaymentId: 'pay_X1', status: 'captured', method: 'upi', amountPaise: 100998, errorCode: null, errorDescription: null, errorReason: null, errorSource: null, errorStep: null, createdAt: new Date('2025-03-01T10:02:00.000Z'), recordedAt: new Date('2025-03-01T10:02:01.000Z') },
    ];
    const doc = payment({
        attempts, failedAttempts: 1, succeededOnAttempt: 2, refundedPaise: 50000, amountRefunded: 500,
        extraPaymentIds: ['pay_Extra'], gatewayResponse: { migratedFromLegacy: true, at: new Date('2024-01-01T00:00:00Z'), ref: oid('65a1b2c3d4e5f60718293a4b') },
    });
    const log = new IssueLog();
    const { payment: row, attempts: rows } = transformPayment(log, doc);
    assert.deepEqual(log.issues, []);
    assert.equal(row.amount, 1009.98);
    assert.equal(row.amountPaise, 100998);
    assert.equal(row.refundedPaise, 50000);
    assert.equal(row.amountRefunded, 500);
    assert.deepEqual(row.extraPaymentIds, ['pay_Extra']);
    assert.equal(row.refundedExtraPaymentIds, null);
    assert.deepEqual(row.gatewayResponse, { migratedFromLegacy: true, at: '2024-01-01T00:00:00.000Z', ref: '65a1b2c3d4e5f60718293a4b' });
    assert.deepEqual(rows.map((r) => [r.position, r.razorpayPaymentId, r.paymentId]), [[0, 'pay_A', row._id], [1, 'pay_X1', row._id]]);
    assert.equal(rows[0].errorReason, 'card_declined');
    assert.deepEqual(rows[0].createdAt, new Date('2025-03-01T10:01:00.001Z'));
});

test('payment problems: duplicate / missing attempt ids, fractional paise, unknown status are reported', () => {
    const log = new IssueLog();
    transformPayment(
        log,
        payment({
            status: 'Completed',
            amountPaise: 100998.5,
            attempts: [
                { razorpayPaymentId: 'pay_A', status: 'failed' },
                { razorpayPaymentId: 'pay_A', status: 'captured', recordedAt: new Date() },
                { status: 'created', recordedAt: new Date() },
            ],
        }),
    );
    const e = errors(log);
    assert.ok(e.some((m) => m.startsWith('status: "Completed"')));
    assert.ok(e.some((m) => m.startsWith('amountPaise: 100998.5')));
    assert.ok(e.some((m) => m.includes('"pay_A" is already used')));
    assert.ok(e.includes('razorpayPaymentId is missing'));
    assert.ok(fixed(log).some((m) => m.startsWith('recordedAt missing')));
});

test('legacy payment: no razorpayOrderId / amountPaise, gatewayPaymentId renamed, derivable transactionId left out', () => {
    const id = oid();
    const log = new IssueLog();
    const { payment: row } = transformPayment(
        log,
        payment({ _id: id, razorpayOrderId: undefined, razorpayPaymentId: null, amountPaise: undefined, gatewayPaymentId: 'pay_Old', transactionId: `LEGACY-TXN-${id.toHexString()}`, paymentProvider: 'COD', paymentMethod: 'Cash', currency: 'USD', attempts: undefined }),
    );
    assert.deepEqual(errors(log), []);
    assert.equal(row.razorpayOrderId, null);
    assert.equal(row.razorpayPaymentId, 'pay_Old');
    assert.equal(row.amountPaise, null);
    assert.equal(row.currency, 'USD');
    assert.equal(row.paymentProvider, 'COD');
    assert.equal(fixed(log).length, 2);

    const log2 = new IssueLog();
    transformPayment(log2, payment({ transactionId: 'TXN-made-up' }));
    assert.ok(errors(log2).some((m) => m.startsWith('legacy transactionId')));
});

test('webhook events, job locks and rate limits', () => {
    const log = new IssueLog();
    const id = oid();
    const event = transformWebhookEvent(log, { _id: id, provider: 'razorpay', eventId: 'evt_1', eventType: 'payment.captured', status: 'processed', summary: { razorpayOrderId: 'order_1', amountPaise: 100 }, paymentRecordId: oid('65a1b2c3d4e5f60718293a4b') });
    assert.deepEqual(event.summary, { razorpayOrderId: 'order_1', razorpayPaymentId: null, amountPaise: 100, currency: null, gatewayStatus: null });
    assert.equal(event.paymentRecordId, '65a1b2c3d4e5f60718293a4b');
    assert.equal(event.orderId, null);
    assert.equal(event.attempts, 1);
    assert.deepEqual(event.receivedAt, idTimestamp(id.toHexString()));
    assert.equal(fixed(log).length, 2);

    const lock = transformJobLock(log, { _id: 'payment-reconcile', owner: 'host:1:abcd', lockedUntil: new Date(0), acquiredAt: new Date('2025-01-01T00:00:00.5Z') });
    assert.deepEqual(lock, { name: 'payment-reconcile', owner: 'host:1:abcd', lockedUntil: new Date(0), acquiredAt: new Date('2025-01-01T00:00:00.5Z') });
    const limit = transformRateLimit(log, { _id: 'rl:Login:1.2.3.4', hits: 3, resetTime: new Date('2025-01-01T00:01:00Z') });
    assert.equal(limit.key, 'rl:Login:1.2.3.4', 'case is kept');
    assert.deepEqual(errors(log), []);

    transformJobLock(log, { _id: 'x', owner: 'o' });
    assert.deepEqual(errors(log), ['lockedUntil is missing', 'acquiredAt is missing']);
});

test('copy: row counts, and duplicate unique keys across documents are reported', async () => {
    const a = order({ items: [item(), item()], idempotencyKey: 'u:1' });
    const b = order({ razorpayOrderId: 'order_Abc123 ', idempotencyKey: 'u:2' }); // same key under MySQL's PAD SPACE
    const { counts, issues } = await copyToMemory(commerceArea, {
        orders: [a, b],
        payments: [payment({ attempts: [{ razorpayPaymentId: 'pay_1', status: 'captured', recordedAt: new Date() }] })],
        joblocks: [{ _id: 'j', owner: 'o', lockedUntil: new Date(), acquiredAt: new Date() }],
    });
    assert.deepEqual(counts, { orders: 2, order_items: 3, payments: 1, payment_attempts: 1, job_locks: 1 });
    assert.deepEqual(issues.filter((i) => i.level === 'error').map((i) => i.message), ['razorpayOrderId "order_Abc123 " is already used by ' + (a._id as ObjectId).toHexString()]);
});

test('stockReleased missing on a cancelled order means its stock was already put back', () => {
    const cancelled = order({ fulfillmentStatus: 'Cancelled' });
    delete (cancelled as Record<string, unknown>).stockReleased;
    const log = new IssueLog();
    assert.equal(transformOrder(log, cancelled).order.stockReleased, true);
    assert.ok(log.issues.some((i) => i.level === 'fixed' && /stockReleased missing/.test(i.message)));

    const placed = order({ fulfillmentStatus: 'Placed' });
    delete (placed as Record<string, unknown>).stockReleased;
    assert.equal(transformOrder(new IssueLog(), placed).order.stockReleased, false);
    assert.equal(transformOrder(new IssueLog(), order({ fulfillmentStatus: 'Cancelled', stockReleased: false })).order.stockReleased, false);
});
