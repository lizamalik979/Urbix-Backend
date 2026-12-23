/**
 * Razorpay webhooks on MySQL: the (provider, event_id) claim makes every event apply at most once, a failed or
 * abandoned claim is taken over by the next delivery, and the audit row records what happened.
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { and, eq } from 'drizzle-orm';
import { useTestDatabase } from './helpers.js';
import { checkoutBody, fakeRazorpay, installFakeRazorpay, insertProduct, sendWebhook } from './ordersFixtures.js';
import { createTestUser, useTestApp } from './http.js';
import { db } from '../../src/db/pool.js';
import { orders, paymentAttempts, payments, webhookEvents } from '../../src/db/schema/commerce.js';

const testDb = useTestDatabase();
const api = useTestApp();
const opts = { skip: testDb.skip };

beforeEach(() => {
    if (!testDb.skip) installFakeRazorpay().reset();
});

let eventSeq = 0;
const eventId = () => `evt_test_${Date.now()}_${++eventSeq}`;

const place = async () => {
    const user = await createTestUser();
    const p = await insertProduct({ stock: 5 });
    const res = await api.post('/api/v1/order/checkout', checkoutBody([{ productId: p._id }]), { token: user.token });
    assert.equal(res.status, 201);
    return { orderId: res.body.data.order._id as string, paymentId: res.body.data.payment._id as string, razorpayOrderId: res.body.data.id as string };
};

const paymentEvent = (event: string, entity: object) => ({ event, payload: { payment: { entity } } });
const eventRow = async (id: string) => (await db.select().from(webhookEvents).where(and(eq(webhookEvents.provider, 'Razorpay'), eq(webhookEvents.eventId, id))))[0];
const orderRow = async (id: string) => (await db.select().from(orders).where(eq(orders._id, id)))[0];
const paymentRow = async (id: string) => (await db.select().from(payments).where(eq(payments._id, id)))[0];

test('payment.captured settles the order once; a redelivery is acknowledged as a duplicate', opts, async () => {
    const placed = await place();
    const rp = fakeRazorpay.pay(placed.razorpayOrderId);
    const id = eventId();
    const res = await sendWebhook(api.baseUrl, paymentEvent('payment.captured', rp), { eventId: id });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.data, { received: true, outcome: 'payment_succeeded' });
    assert.equal(res.body.message, 'Webhook received');
    assert.equal((await orderRow(placed.orderId)).paymentStatus, 'Paid');

    const row = await eventRow(id);
    assert.equal(row.status, 'processed');
    assert.equal(row.outcome, 'payment_succeeded');
    assert.equal(row.eventType, 'payment.captured');
    assert.equal(row.attempts, 1);
    assert.equal(row.paymentRecordId, placed.paymentId);
    assert.equal(row.orderId, placed.orderId);
    assert.ok(row.processedAt);
    assert.match(row.payloadHash ?? '', /^[0-9a-f]{64}$/);
    assert.deepEqual(row.summary, { razorpayOrderId: placed.razorpayOrderId, razorpayPaymentId: rp.id, amountPaise: rp.amount, currency: 'INR', gatewayStatus: 'captured' });

    const again = await sendWebhook(api.baseUrl, paymentEvent('payment.captured', rp), { eventId: id });
    assert.equal(again.status, 200);
    assert.deepEqual(again.body.data, { received: true, duplicate: true });
    assert.equal(again.body.message, 'Webhook event already processed');

    // A different event for the same payment is applied, but changes nothing
    const other = await sendWebhook(api.baseUrl, { event: 'order.paid', payload: { payment: { entity: rp }, order: { entity: { id: placed.razorpayOrderId } } } }, { eventId: eventId() });
    assert.equal(other.body.data.outcome, 'already_settled');
});

test('parallel deliveries of the same event apply it once', opts, async () => {
    const placed = await place();
    const rp = fakeRazorpay.pay(placed.razorpayOrderId);
    const id = eventId();
    const results = await Promise.all(Array.from({ length: 5 }, () => sendWebhook(api.baseUrl, paymentEvent('payment.captured', rp), { eventId: id })));
    const applied = results.filter((r) => r.status === 200 && r.body.data.outcome);
    assert.equal(applied.length, 1, JSON.stringify(results.map((r) => [r.status, r.body.data ?? r.body.message])));
    for (const r of results) {
        if (r === applied[0]) continue;
        assert.ok(r.status === 409 || (r.status === 200 && r.body.data.duplicate === true), JSON.stringify(r.body));
        if (r.status === 409) assert.equal(r.body.message, 'This webhook event is already being processed');
    }
    const rows = await db.select().from(webhookEvents).where(eq(webhookEvents.eventId, id));
    assert.equal(rows.length, 1);
});

test('without an event id header the body hash is the event id', opts, async () => {
    const placed = await place();
    const rp = fakeRazorpay.pay(placed.razorpayOrderId);
    const body = paymentEvent('payment.captured', rp);
    const first = await sendWebhook(api.baseUrl, body);
    assert.equal(first.status, 200);
    const second = await sendWebhook(api.baseUrl, body);
    assert.equal(second.body.data.duplicate, true);
    const rows = await db.select().from(webhookEvents).where(eq(webhookEvents.paymentRecordId, placed.paymentId));
    assert.equal(rows.length, 1);
    assert.match(rows[0].eventId, /^sha256:[0-9a-f]{64}$/);
});

test('a claim in progress answers 409; an abandoned or failed one is taken over by the next delivery', opts, async () => {
    const placed = await place();
    const rp = fakeRazorpay.pay(placed.razorpayOrderId);
    const busy = eventId();
    await db.insert(webhookEvents).values({ provider: 'Razorpay', eventId: busy, status: 'processing', claimedAt: new Date() });
    let res = await sendWebhook(api.baseUrl, paymentEvent('payment.captured', rp), { eventId: busy });
    assert.equal(res.status, 409);
    assert.equal((await orderRow(placed.orderId)).paymentStatus, 'Unpaid');

    // Abandoned (older than 2 minutes)
    await db.update(webhookEvents).set({ claimedAt: new Date(Date.now() - 3 * 60 * 1000) }).where(eq(webhookEvents.eventId, busy));
    res = await sendWebhook(api.baseUrl, paymentEvent('payment.captured', rp), { eventId: busy });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.outcome, 'payment_succeeded');
    const row = await eventRow(busy);
    assert.equal(row.attempts, 2);
    assert.equal(row.status, 'processed');

    // Failed: Razorpay can't be reached while applying a refund → 5xx, the row is 'failed'; the retry takes it over
    const refundId = eventId();
    const refundBody = { event: 'refund.processed', payload: { refund: { entity: { id: 'rfnd_1', payment_id: rp.id, amount: rp.amount, currency: 'INR', status: 'processed' } } } };
    fakeRazorpay.failFetch = true;
    res = await sendWebhook(api.baseUrl, refundBody, { eventId: refundId });
    assert.ok(res.status >= 500, String(res.status));
    let failed = await eventRow(refundId);
    assert.equal(failed.status, 'failed');
    assert.ok(failed.lastError);
    fakeRazorpay.failFetch = false;
    const p = fakeRazorpay.payments.get(rp.id)!;
    p.amount_refunded = p.amount;
    p.refund_status = 'full';
    res = await sendWebhook(api.baseUrl, refundBody, { eventId: refundId });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.outcome, 'refunded_full');
    failed = await eventRow(refundId);
    assert.equal(failed.status, 'processed');
    assert.equal(failed.attempts, 2);
    assert.equal(failed.lastError, null);
    assert.equal((await paymentRow(placed.paymentId)).status, 'Refunded');
    assert.equal((await orderRow(placed.orderId)).paymentStatus, 'Refunded');
});

test('payment.failed records the attempt with Razorpay\'s reason; the order stays payable', opts, async () => {
    const placed = await place();
    const rp = fakeRazorpay.pay(placed.razorpayOrderId, {
        status: 'failed', method: 'card', error_code: 'BAD_REQUEST_ERROR', error_description: 'Your card was declined',
        error_reason: 'card_declined', error_source: 'bank', error_step: 'payment_authorization'
    });
    const res = await sendWebhook(api.baseUrl, paymentEvent('payment.failed', rp), { eventId: eventId() });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.outcome, 'attempt_failed');
    const pay = await paymentRow(placed.paymentId);
    assert.equal(pay.status, 'Initiated');
    assert.equal(pay.failedAttempts, 1);
    assert.equal(pay.errorMessage, 'Your card was declined');
    const [attempt] = await db.select().from(paymentAttempts).where(eq(paymentAttempts.paymentId, placed.paymentId));
    assert.equal(attempt.errorReason, 'card_declined');
    assert.equal(attempt.errorStep, 'payment_authorization');
    assert.equal(attempt.method, 'card');
    assert.equal(attempt.attempt, 1);
    assert.equal((await orderRow(placed.orderId)).paymentStatus, 'Unpaid');
});

test('rejected, ignored and unsigned events', opts, async () => {
    const placed = await place();
    const wrong = fakeRazorpay.pay(placed.razorpayOrderId, { amount: 1 });
    let id = eventId();
    let res = await sendWebhook(api.baseUrl, paymentEvent('payment.captured', wrong), { eventId: id });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.outcome, 'amount_mismatch');
    assert.equal((await eventRow(id)).status, 'rejected');
    assert.equal((await orderRow(placed.orderId)).paymentStatus, 'Unpaid');

    id = eventId();
    res = await sendWebhook(api.baseUrl, paymentEvent('payment.captured', { ...wrong, order_id: 'order_nobody' }), { eventId: id });
    assert.equal(res.body.data.outcome, 'no_matching_payment');
    assert.equal((await eventRow(id)).status, 'ignored');

    id = eventId();
    res = await sendWebhook(api.baseUrl, { event: 'subscription.charged', payload: {} }, { eventId: id });
    assert.equal(res.body.data.outcome, 'unhandled_event_type');

    res = await sendWebhook(api.baseUrl, paymentEvent('payment.captured', wrong), { eventId: eventId(), signature: 'a'.repeat(64) });
    assert.equal(res.status, 400);
    assert.equal(res.body.message, 'Webhook signature verification failed');
});

test('refund.processed: partial, then full; refunds of an extra payment move it to the refunded list', opts, async () => {
    const placed = await place();
    const t = Math.floor(Date.now() / 1000);
    const rp = fakeRazorpay.pay(placed.razorpayOrderId, { created_at: t });
    const extra = fakeRazorpay.pay(placed.razorpayOrderId, { created_at: t + 1 });
    assert.equal((await sendWebhook(api.baseUrl, paymentEvent('payment.captured', rp), { eventId: eventId() })).status, 200);
    let res = await sendWebhook(api.baseUrl, paymentEvent('payment.captured', extra), { eventId: eventId() });
    assert.equal(res.body.data.outcome, 'duplicate_payment');
    assert.deepEqual((await paymentRow(placed.paymentId)).extraPaymentIds, [extra.id]);

    const refund = (paymentId: string) => ({ event: 'refund.processed', payload: { refund: { entity: { id: `rfnd_${Math.random()}`, payment_id: paymentId, amount: 100, currency: 'INR', status: 'processed' } } } });
    fakeRazorpay.payments.get(rp.id)!.amount_refunded = 500;
    res = await sendWebhook(api.baseUrl, refund(rp.id), { eventId: eventId() });
    assert.equal(res.body.data.outcome, 'refunded_partial');
    let pay = await paymentRow(placed.paymentId);
    assert.equal(pay.refundedPaise, 500);
    assert.equal(pay.status, 'Success');

    const e = fakeRazorpay.payments.get(extra.id)!;
    e.amount_refunded = e.amount;
    e.refund_status = 'full';
    res = await sendWebhook(api.baseUrl, refund(extra.id), { eventId: eventId() });
    assert.equal(res.body.data.outcome, 'extra_payment_refunded');
    pay = await paymentRow(placed.paymentId);
    assert.deepEqual(pay.extraPaymentIds, []);
    assert.deepEqual(pay.refundedExtraPaymentIds, [extra.id]);
    // Still only partially refunded on the paying payment
    assert.equal(pay.status, 'Success');
});
