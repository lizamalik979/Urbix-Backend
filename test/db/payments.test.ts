/**
 * Payment verification (Razorpay Checkout callback), the payment ledger routes, and how late payments,
 * refunds and attempts end up in MySQL.
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { asc, count, eq } from 'drizzle-orm';
import { useTestDatabase } from './helpers.js';
import { checkoutBody, fakeRazorpay, installFakeRazorpay, insertProduct, productRow, verifyBody } from './ordersFixtures.js';
import { createTestAdmin, createTestUser, useTestApp, type TestUser } from './http.js';
import { db } from '../../src/db/pool.js';
import { newId } from '../../src/db/ids.js';
import { cartItems, orders, paymentAttempts, payments } from '../../src/db/schema/commerce.js';
import { cancelUnpaidOrder, markPaymentRefunded } from '../../src/services/paymentLifecycle.js';
import { recordAttempts } from '../../src/services/razorpay.js';

const testDb = useTestDatabase();
const api = useTestApp();
const opts = { skip: testDb.skip };

let admin: TestUser;

beforeEach(async () => {
    if (testDb.skip) return;
    installFakeRazorpay().reset();
    admin ??= await createTestAdmin();
});

interface Placed {
    user: TestUser;
    orderId: string;
    paymentId: string;
    razorpayOrderId: string;
    productId: string;
}

const place = async ({ stock = 5, qty = 1, keepCart = false, user }: { stock?: number; qty?: number; keepCart?: boolean; user?: TestUser } = {}): Promise<Placed> => {
    const buyer = user ?? await createTestUser();
    const p = await insertProduct({ stock });
    const res = await api.post('/api/v1/order/checkout', checkoutBody([{ productId: p._id, quantity: qty }], { keepCart }), { token: buyer.token });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return { user: buyer, orderId: res.body.data.order._id, paymentId: res.body.data.payment._id, razorpayOrderId: res.body.data.id, productId: p._id };
};

const verify = (user: TestUser, body: unknown, path = '/api/v1/order/verifyRazorpay') => api.post(path, body, { token: user.token });

const orderRow = async (id: string) => (await db.select().from(orders).where(eq(orders._id, id)))[0];
const paymentRow = async (id: string) => (await db.select().from(payments).where(eq(payments._id, id)))[0];
const attemptsOf = (paymentId: string) =>
    db.select().from(paymentAttempts).where(eq(paymentAttempts.paymentId, paymentId)).orderBy(asc(paymentAttempts.position));

// ---------- Verification ----------

test('verify: a captured payment marks the order paid and placed, records the attempt and clears the cart lines', opts, async () => {
    const placed = await place();
    const unrelated = newId();
    await db.insert(cartItems).values([
        { userId: placed.user.row._id, productId: placed.productId, label: 'Standard', quantity: 1 },
        { userId: placed.user.row._id, productId: unrelated, label: 'Standard', quantity: 2 },
    ]);
    const rp = fakeRazorpay.pay(placed.razorpayOrderId);

    const res = await verify(placed.user, verifyBody(placed.razorpayOrderId, rp.id, { orderId: placed.orderId }));
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.message, 'Payment verified successfully');
    assert.equal(res.body.data.order.paymentStatus, 'Paid');
    assert.equal(res.body.data.order.fulfillmentStatus, 'Placed');
    assert.equal(res.body.data.order.reservationExpiresAt, null);
    assert.equal(res.body.data.payment.status, 'Success');
    assert.equal(res.body.data.payment.razorpayPaymentId, rp.id);
    assert.equal(res.body.data.payment.paymentMethod, 'upi');
    assert.equal(res.body.data.payment.succeededOnAttempt, 1);

    const pay = await paymentRow(placed.paymentId);
    assert.equal(pay.status, 'Success');
    assert.equal(pay.errorMessage, null);
    const attempts = await attemptsOf(placed.paymentId);
    assert.deepEqual(attempts.map((a) => [a.razorpayPaymentId, a.status, a.attempt]), [[rp.id, 'captured', 1]]);
    const cart = await db.select().from(cartItems).where(eq(cartItems.userId, placed.user.row._id));
    assert.deepEqual(cart.map((c) => c.productId), [unrelated]);
    // Stock stays taken
    assert.equal((await productRow(placed.productId)).stock, 4);

    // Again (a retried call): already verified, nothing changes
    const again = await verify(placed.user, verifyBody(placed.razorpayOrderId, rp.id), '/api/v1/payment/verify');
    assert.equal(again.status, 200);
    assert.equal(again.body.message, 'Payment already verified');
});

test('verify: a "Buy now" order leaves the cart alone', opts, async () => {
    const placed = await place({ keepCart: true });
    await db.insert(cartItems).values({ userId: placed.user.row._id, productId: placed.productId, label: 'Standard', quantity: 1 });
    const rp = fakeRazorpay.pay(placed.razorpayOrderId);
    assert.equal((await verify(placed.user, verifyBody(placed.razorpayOrderId, rp.id))).status, 200);
    assert.equal((await db.select().from(cartItems).where(eq(cartItems.userId, placed.user.row._id))).length, 1);
});

test('verify: an authorized payment is captured for the exact amount first', opts, async () => {
    const placed = await place();
    const rp = fakeRazorpay.pay(placed.razorpayOrderId, { status: 'authorized' });
    const res = await verify(placed.user, verifyBody(placed.razorpayOrderId, rp.id));
    assert.equal(res.status, 200);
    assert.deepEqual(fakeRazorpay.captured, [rp.id]);
    assert.equal((await orderRow(placed.orderId)).paymentStatus, 'Paid');
});

test('verify: signature, ownership and lookups are checked before anything is settled', opts, async () => {
    const placed = await place();
    const rp = fakeRazorpay.pay(placed.razorpayOrderId);
    const stranger = await createTestUser();

    let res = await verify(placed.user, { razorpay_order_id: placed.razorpayOrderId, razorpay_payment_id: rp.id });
    assert.equal(res.status, 400);
    res = await verify(placed.user, { ...verifyBody(placed.razorpayOrderId, rp.id), razorpay_signature: 'f'.repeat(64) });
    assert.equal(res.status, 400);
    assert.equal(res.body.message, 'Payment verification failed: invalid signature');
    res = await verify(stranger, verifyBody(placed.razorpayOrderId, rp.id));
    assert.equal(res.status, 403);
    assert.equal(res.body.message, 'Access denied: You do not have permission to verify payment for this order');
    res = await verify(placed.user, verifyBody('order_unknown', rp.id));
    assert.equal(res.status, 404);
    assert.equal(res.body.message, 'No checkout was found for this Razorpay order');
    res = await verify(placed.user, verifyBody(placed.razorpayOrderId, rp.id, { orderId: newId() }));
    assert.equal(res.status, 400);
    assert.equal(res.body.message, 'Payment verification failed: payment does not belong to this order');
    assert.equal((await api.post('/api/v1/order/verifyRazorpay', verifyBody(placed.razorpayOrderId, rp.id))).status, 401);
    assert.equal((await orderRow(placed.orderId)).paymentStatus, 'Unpaid');
});

test('verify: a payment for another amount is rejected and recorded; a failed one is a 400; a pending one a 409', opts, async () => {
    const placed = await place();
    const wrong = fakeRazorpay.pay(placed.razorpayOrderId, { amount: 100 });
    let res = await verify(placed.user, verifyBody(placed.razorpayOrderId, wrong.id));
    assert.equal(res.status, 400);
    assert.equal(res.body.message, 'Payment verification failed: the payment does not match this order');
    let pay = await paymentRow(placed.paymentId);
    assert.equal(pay.status, 'Initiated');
    assert.equal(pay.errorMessage, `Razorpay payment ${wrong.id} rejected: amount_mismatch`);
    assert.equal((await orderRow(placed.orderId)).paymentStatus, 'Unpaid');

    const failed = fakeRazorpay.pay(placed.razorpayOrderId, {
        status: 'failed', error_code: 'BAD_REQUEST_ERROR', error_description: 'Card declined', error_reason: 'payment_failed',
        created_at: Math.floor(Date.now() / 1000) + 5
    });
    res = await verify(placed.user, verifyBody(placed.razorpayOrderId, failed.id));
    assert.equal(res.status, 400);
    assert.equal(res.body.message, 'The payment failed. Please try again.');
    pay = await paymentRow(placed.paymentId);
    assert.equal(pay.failedAttempts, 1);
    assert.equal(pay.errorMessage, 'Card declined');

    const created = fakeRazorpay.pay(placed.razorpayOrderId, { status: 'created', created_at: Math.floor(Date.now() / 1000) + 10 });
    res = await verify(placed.user, verifyBody(placed.razorpayOrderId, created.id));
    assert.equal(res.status, 409);
    assert.equal(res.body.message, 'The payment is not complete yet (status: created). Please wait a moment and check your orders.');

    // Razorpay unreachable: 502
    fakeRazorpay.failFetch = true;
    res = await verify(placed.user, verifyBody(placed.razorpayOrderId, created.id));
    assert.equal(res.status, 502);
});

test('verify: a second captured payment on a paid order is flagged for a refund', opts, async () => {
    const placed = await place();
    const t = Math.floor(Date.now() / 1000);
    const first = fakeRazorpay.pay(placed.razorpayOrderId, { created_at: t });
    const second = fakeRazorpay.pay(placed.razorpayOrderId, { created_at: t + 1 });
    assert.equal((await verify(placed.user, verifyBody(placed.razorpayOrderId, first.id))).status, 200);
    const res = await verify(placed.user, verifyBody(placed.razorpayOrderId, second.id));
    assert.equal(res.status, 200);
    assert.equal(res.body.message, 'This order was already paid. The extra payment has been flagged for a refund.');
    const pay = await paymentRow(placed.paymentId);
    assert.equal(pay.razorpayPaymentId, first.id);
    assert.deepEqual(pay.extraPaymentIds, [second.id]);
    assert.equal(pay.succeededOnAttempt, 1);
    // Flagging twice keeps one entry
    await verify(placed.user, verifyBody(placed.razorpayOrderId, second.id));
    assert.deepEqual((await paymentRow(placed.paymentId)).extraPaymentIds, [second.id]);
});

// ---------- Late payments ----------

test('a payment after a system cancellation revives the order and takes the stock again', opts, async () => {
    const placed = await place({ stock: 2, qty: 2 });
    assert.ok(await cancelUnpaidOrder(placed.orderId, 'Payment not completed in time'));
    assert.equal((await productRow(placed.productId)).stock, 2);
    assert.equal((await paymentRow(placed.paymentId)).status, 'Failed');

    const rp = fakeRazorpay.pay(placed.razorpayOrderId);
    const res = await verify(placed.user, verifyBody(placed.razorpayOrderId, rp.id));
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const order = await orderRow(placed.orderId);
    assert.equal(order.paymentStatus, 'Paid');
    assert.equal(order.fulfillmentStatus, 'Placed');
    assert.equal(order.cancelledBy, null);
    assert.equal(order.stockReleased, false);
    assert.equal((await productRow(placed.productId)).stock, 0);
});

test('a late payment whose items sold out meanwhile is flagged for a refund', opts, async () => {
    const placed = await place({ stock: 1 });
    await cancelUnpaidOrder(placed.orderId, 'Payment not completed in time');
    const { products } = await import('../../src/db/schema/products.js');
    await db.update(products).set({ stock: 0 }).where(eq(products._id, placed.productId));
    const rp = fakeRazorpay.pay(placed.razorpayOrderId);
    const res = await verify(placed.user, verifyBody(placed.razorpayOrderId, rp.id));
    assert.equal(res.status, 200);
    const order = await orderRow(placed.orderId);
    assert.equal(order.fulfillmentStatus, 'Cancelled');
    assert.equal(order.paymentStatus, 'Paid');
    assert.equal(order.requiresRefund, true);
    assert.equal(order.stockReleased, true);
    assert.equal((await productRow(placed.productId)).stock, 0);
});

test('a payment after an admin cancellation is not revived: flagged for a refund, stock stays released', opts, async () => {
    const placed = await place({ stock: 3 });
    await cancelUnpaidOrder(placed.orderId, 'Out of area', { source: 'admin' });
    const rp = fakeRazorpay.pay(placed.razorpayOrderId);
    const res = await verify(placed.user, verifyBody(placed.razorpayOrderId, rp.id));
    assert.equal(res.status, 200);
    const order = await orderRow(placed.orderId);
    assert.equal(order.fulfillmentStatus, 'Cancelled');
    assert.equal(order.requiresRefund, true);
    assert.match(order.cancellationReason ?? '', /cancelled by the store/);
    assert.equal((await productRow(placed.productId)).stock, 3);
});

// ---------- Refunds and attempts (services) ----------

test('refunds only add up; a full refund marks payment and order Refunded', opts, async () => {
    const placed = await place();
    const rp = fakeRazorpay.pay(placed.razorpayOrderId);
    await verify(placed.user, verifyBody(placed.razorpayOrderId, rp.id));
    let r = await markPaymentRefunded(placed.paymentId, { refundedPaise: 5000, full: false });
    assert.equal(r.changed, true);
    assert.equal(r.payment.refundedPaise, 5000);
    assert.equal(r.payment.amountRefunded, 50);
    r = await markPaymentRefunded(placed.paymentId, { refundedPaise: 3000, full: false });
    assert.equal(r.changed, false);
    assert.equal(r.payment.refundedPaise, 5000);
    r = await markPaymentRefunded(placed.paymentId, { refundedPaise: 11000, full: true });
    assert.equal(r.payment.status, 'Refunded');
    assert.equal(r.order?.paymentStatus, 'Refunded');
    assert.equal(r.order?.requiresRefund, false);
});

test('attempts: concurrent recordings keep every attempt, numbered by time, with a consistent summary', opts, async () => {
    const placed = await place();
    const t = Math.floor(Date.now() / 1000);
    const entities = Array.from({ length: 6 }, (_, i) => fakeRazorpay.pay(placed.razorpayOrderId, {
        status: 'failed', created_at: t + i, error_description: `fail ${i}`
    }));
    await Promise.all(entities.map((e) => recordAttempts(placed.paymentId, [e])));
    const attempts = await attemptsOf(placed.paymentId);
    assert.deepEqual(attempts.map((a) => [a.razorpayPaymentId, a.attempt, a.position]), entities.map((e, i) => [e.id, i + 1, i]));
    const pay = await paymentRow(placed.paymentId);
    assert.equal(pay.failedAttempts, 6);
    assert.equal(pay.errorMessage, 'fail 5');
    // A later status replaces an earlier one, never the other way round
    await recordAttempts(placed.paymentId, [{ ...entities[0], status: 'captured' }]);
    await recordAttempts(placed.paymentId, [{ ...entities[0], status: 'failed' }]);
    assert.equal((await attemptsOf(placed.paymentId))[0].status, 'captured');
    assert.equal((await paymentRow(placed.paymentId)).failedAttempts, 5);
});

// ---------- Ledger routes ----------

test('payment list (admin): populated order and customer, stats, filters and search', opts, async () => {
    const buyer = await createTestUser({ name: 'Ledger Buyer', phone: '9000000001' });
    const a = await place({ user: buyer });
    const b = await place({ user: buyer });
    const rp = fakeRazorpay.pay(a.razorpayOrderId);
    await verify(buyer, verifyBody(a.razorpayOrderId, rp.id));

    assert.equal((await api.get('/api/v1/payment/list', { token: buyer.adminToken })).status, 403);
    // A substring of the Razorpay order id (unique to this order), in another case
    let res = await api.get(`/api/v1/payment/list?search=${a.razorpayOrderId.slice(6).toUpperCase()}`, { token: admin.adminToken });
    assert.equal(res.status, 200);
    assert.equal(res.body.message, 'Transactions retrieved successfully');
    assert.deepEqual(res.body.data.payments.map((p: { _id: string }) => p._id), [a.paymentId]);
    const p = res.body.data.payments[0];
    assert.equal(p.status, 'Success');
    assert.equal(p.attempts.length, 1);
    assert.ok(!('attemptsVersion' in p) && !('gatewayResponse' in p));
    assert.deepEqual(p.userId, { _id: buyer.row._id, name: 'Ledger Buyer', email: buyer.row.email, phone: '9000000001' });
    assert.equal(p.orderId._id, a.orderId);
    assert.equal(p.orderId.razorpayOrderId, a.razorpayOrderId);
    assert.equal(p.orderId.payment, true);
    assert.equal(p.orderId.items.length, 1);
    assert.ok(!('userId' in p.orderId) && !('notes' in p.orderId));

    res = await api.get(`/api/v1/payment/list?search=${rp.id}`, { token: admin.adminToken });
    assert.deepEqual(res.body.data.payments.map((x: { _id: string }) => x._id), [a.paymentId]);
    res = await api.get(`/api/v1/payment/list?search=${b.orderId}`, { token: admin.adminToken });
    assert.deepEqual(res.body.data.payments.map((x: { _id: string }) => x._id), [b.paymentId]);
    res = await api.get('/api/v1/payment/list?status=Initiated&limit=1', { token: admin.adminToken });
    assert.equal(res.body.data.payments.length, 1);
    assert.equal(res.body.data.payments[0].status, 'Initiated');
    assert.equal(res.body.pagination.limit, 1);
    assert.ok(res.body.data.stats.successCount >= 1);
    assert.ok(res.body.data.stats.initiatedCount >= 1);
    const [{ n }] = await db.select({ n: count() }).from(payments);
    assert.equal(res.body.data.stats.totalTransactions, n);
    res = await api.get('/api/v1/payment/list?status=Bogus', { token: admin.adminToken });
    assert.equal(res.status, 400);
    res = await api.get('/api/v1/payment/admin/all?provider=COD', { token: admin.adminToken });
    assert.deepEqual(res.body.data.payments, []);
    assert.equal(res.body.data.stats.totalTransactions, 0);
});

test('payment by id: owner sees the public fields with the order; others 403; admins the whole record', opts, async () => {
    const placed = await place();
    const stranger = await createTestUser();
    let res = await api.get(`/api/v1/payment/${placed.paymentId}`, { token: placed.user.token });
    assert.equal(res.status, 200);
    assert.deepEqual(Object.keys(res.body.data).sort(), [
        '_id', 'amount', 'amountRefunded', 'createdAt', 'currency', 'failedAttempts', 'orderId', 'paymentMethod',
        'razorpayOrderId', 'razorpayPaymentId', 'status', 'succeededOnAttempt', 'updatedAt'
    ]);
    assert.equal(res.body.data.orderId._id, placed.orderId);
    res = await api.get(`/api/v1/payment/${placed.paymentId}`, { token: stranger.token });
    assert.equal(res.status, 403);
    res = await api.get(`/api/v1/payment/${placed.paymentId}`, { token: admin.token });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.userId._id, placed.user.row._id);
    assert.equal(res.body.data.amountPaise, res.body.data.amount * 100);
    assert.deepEqual(res.body.data.attempts, []);
    assert.equal((await api.get('/api/v1/payment/nope', { token: admin.token })).status, 400);
    res = await api.get(`/api/v1/payment/${newId()}`, { token: admin.token });
    assert.equal(res.status, 404);
    assert.equal(res.body.message, 'Payment record not found');
});

test('payments of an order: owner gets public records, admins whole ones', opts, async () => {
    const placed = await place();
    const stranger = await createTestUser();
    let res = await api.get(`/api/v1/payment/order/${placed.orderId}`, { token: placed.user.token });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.length, 1);
    assert.equal(res.body.data[0]._id, placed.paymentId);
    assert.ok(!('attempts' in res.body.data[0]));
    res = await api.get(`/api/v1/payment/order/${placed.orderId}`, { token: admin.token });
    assert.deepEqual(res.body.data[0].attempts, []);
    assert.equal(res.body.data[0].id, placed.paymentId);
    assert.equal((await api.get(`/api/v1/payment/order/${placed.orderId}`, { token: stranger.token })).status, 403);
    assert.equal((await api.get(`/api/v1/payment/order/${newId()}`, { token: admin.token })).status, 404);
    assert.equal((await api.get('/api/v1/payment/order/zz', { token: admin.token })).status, 400);
});
