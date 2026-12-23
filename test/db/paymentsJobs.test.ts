/**
 * Background payment jobs on MySQL: reconciliation settles payments the verify call and webhook missed; the
 * reservation sweeper cancels unpaid orders past their window (asking Razorpay first) and repairs stuck ones.
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { eq } from 'drizzle-orm';
import { useTestDatabase } from './helpers.js';
import { fakeRazorpay, installFakeRazorpay, insertProduct, productRow } from './ordersFixtures.js';
import { createTestUser } from './http.js';
import { db } from '../../src/db/pool.js';
import { newId } from '../../src/db/ids.js';
import { jobLocks } from '../../src/db/schema/infra.js';
import { orderItems, orders, payments } from '../../src/db/schema/commerce.js';
import { reconcileRazorpayPayments, runPaymentJobs } from '../../src/services/paymentJobs.js';
import { releaseExpiredReservations } from '../../src/services/paymentLifecycle.js';

const testDb = useTestDatabase();
const opts = { skip: testDb.skip };

beforeEach(async () => {
    if (testDb.skip) return;
    installFakeRazorpay().reset();
    await testDb.truncate('payment_attempts', 'payments', 'order_items', 'orders', 'job_locks');
});

let rzpSeq = 0;

/** An unpaid online order as checkout leaves it (stock already taken), with its Razorpay order in the fake. */
const unpaidOrder = async ({ qty = 1, stock = 0, expired = true, createdAgoMs = 10 * 60 * 1000 } = {}) => {
    const user = await createTestUser();
    const p = await insertProduct({ stock });
    const orderId = newId();
    const paymentId = newId();
    const razorpayOrderId = `order_job${++rzpSeq}${Date.now()}`;
    const createdAt = new Date(Date.now() - createdAgoMs);
    await db.insert(orders).values({
        _id: orderId, userId: user.row._id, razorpayOrderId, subTotal: 100, grandTotal: 100, shipFirstName: 'A',
        shipPhone: '9876543210', shipStreet: 'S', shipCity: 'C', shipState: 'S', shipZipcode: '1', shipCountry: 'India',
        reservationExpiresAt: new Date(Date.now() + (expired ? -60_000 : 30 * 60_000)), createdAt,
    });
    await db.insert(orderItems).values({ orderId, position: 0, productId: p._id, quantity: qty, priceAtTimeOfPurchase: 100, size: 'Standard', name: 'x' });
    await db.insert(payments).values({ _id: paymentId, orderId, userId: user.row._id, razorpayOrderId, amount: 100, amountPaise: 10000, createdAt });
    fakeRazorpay.orders.set(razorpayOrderId, { amount: 10000, currency: 'INR', receipt: orderId });
    return { orderId, paymentId, razorpayOrderId, productId: p._id };
};

const orderRow = async (id: string) => (await db.select().from(orders).where(eq(orders._id, id)))[0];
const paymentRow = async (id: string) => (await db.select().from(payments).where(eq(payments._id, id)))[0];

test('sweeper: an expired unpaid order is cancelled and its stock released; open ones are left alone', opts, async () => {
    const expired = await unpaidOrder({ qty: 2 });
    const open = await unpaidOrder({ expired: false });
    const result = await runPaymentJobs();
    assert.equal(result.releaseExpired.ran, true);
    const order = await orderRow(expired.orderId);
    assert.equal(order.fulfillmentStatus, 'Cancelled');
    assert.equal(order.cancelledBy, 'system');
    assert.equal(order.cancellationReason, 'Payment not completed in time');
    assert.equal(order.stockReleased, true);
    assert.equal((await productRow(expired.productId)).stock, 2);
    assert.equal((await paymentRow(expired.paymentId)).status, 'Failed');
    assert.equal((await orderRow(open.orderId)).fulfillmentStatus, 'Pending');
    assert.equal((await productRow(open.productId)).stock, 0);
});

test('sweeper: an expired order that Razorpay says was paid is settled, not cancelled', opts, async () => {
    const placed = await unpaidOrder();
    fakeRazorpay.pay(placed.razorpayOrderId, { amount: 10000 });
    const result = await releaseExpiredReservations({
        beforeCancel: async (orderId) => {
            const { isOrderPaidAtGateway } = await import('../../src/services/paymentJobs.js');
            return isOrderPaidAtGateway(orderId);
        },
    });
    assert.deepEqual(result, { checked: 1, released: 0, paidLate: 1, deferred: 0 });
    const order = await orderRow(placed.orderId);
    assert.equal(order.paymentStatus, 'Paid');
    assert.equal(order.fulfillmentStatus, 'Placed');
});

test('sweeper: Razorpay unreachable keeps the stock held (deferred)', opts, async () => {
    const placed = await unpaidOrder();
    fakeRazorpay.failFetch = true;
    const result = await runPaymentJobs();
    assert.equal(result.releaseExpired.ran, true);
    if (result.releaseExpired.ran) assert.equal(result.releaseExpired.result.deferred, 1);
    assert.equal((await orderRow(placed.orderId)).fulfillmentStatus, 'Pending');
});

test('sweeper: a cancelled order still holding its stock is repaired', opts, async () => {
    const placed = await unpaidOrder({ qty: 3 });
    await db.update(orders).set({ fulfillmentStatus: 'Cancelled', cancelledAt: new Date(Date.now() - 5 * 60_000), reservationExpiresAt: null })
        .where(eq(orders._id, placed.orderId));
    const result = await releaseExpiredReservations();
    assert.equal(result.released, 1);
    assert.equal((await productRow(placed.productId)).stock, 3);
    assert.equal((await releaseExpiredReservations()).released, 0);
    assert.equal((await productRow(placed.productId)).stock, 3);
});

test('reconcile: a payment captured at Razorpay but never verified is settled; recent ones wait', opts, async () => {
    const old = await unpaidOrder({ expired: false });
    const recent = await unpaidOrder({ expired: false, createdAgoMs: 10_000 });
    const failedAttempt = fakeRazorpay.pay(old.razorpayOrderId, { status: 'failed', amount: 10000, created_at: Math.floor(Date.now() / 1000) - 60, error_description: 'Declined' });
    fakeRazorpay.pay(old.razorpayOrderId, { amount: 10000 });
    fakeRazorpay.pay(recent.razorpayOrderId, { amount: 10000 });
    const result = await reconcileRazorpayPayments();
    assert.deepEqual(result, { checked: 1, settled: 1, errors: 0 });
    const pay = await paymentRow(old.paymentId);
    assert.equal(pay.status, 'Success');
    assert.equal(pay.failedAttempts, 1);
    assert.equal(pay.succeededOnAttempt, 2);
    assert.ok(pay.lastReconciledAt);
    assert.equal((await orderRow(old.orderId)).paymentStatus, 'Paid');
    assert.equal((await paymentRow(recent.paymentId)).status, 'Initiated');
    void failedAttempt;
    // Checked records wait RECONCILE_RECHECK_MS before being asked again
    const second = await unpaidOrder({ expired: false });
    await db.update(payments).set({ lastReconciledAt: new Date() }).where(eq(payments._id, second.paymentId));
    assert.equal((await reconcileRazorpayPayments()).checked, 0);
});

test('jobs held by another instance are skipped', opts, async () => {
    await db.insert(jobLocks).values([
        { name: 'payments:reconcile', owner: 'other', lockedUntil: new Date(Date.now() + 60_000), acquiredAt: new Date() },
        { name: 'orders:release-expired', owner: 'other', lockedUntil: new Date(Date.now() + 60_000), acquiredAt: new Date() },
    ]);
    const placed = await unpaidOrder();
    const result = await runPaymentJobs();
    assert.deepEqual(result, { reconcile: { ran: false, reason: 'locked' }, releaseExpired: { ran: false, reason: 'locked' } });
    assert.equal((await orderRow(placed.orderId)).fulfillmentStatus, 'Pending');
});
