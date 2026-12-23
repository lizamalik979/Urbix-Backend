import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { Types } from 'mongoose';
import { DUMMY_EMAIL, DUMMY_ORDER_NUMBER, generateDummyActivity, type SourceProduct } from '../src/utils/dummyActivity.js';

const products: SourceProduct[] = Array.from({ length: 300 }, (_, i) => ({
    _id: new Types.ObjectId(),
    name: `Product ${i}`,
    category: ['Drinks', 'Spices and Masalas', 'Biscuits & Bakery'][i % 3],
    image: [`https://placehold.co/800x800/png?text=${i}`],
    price: 40 + i,
    variants: i % 4 === 0 ? [] : [{ label: '200 g', price: 40 + i }, { label: '500 g', price: 90 + i * 2 }]
}));
const now = new Date('2026-12-15T12:00:00Z');
const activity = generateDummyActivity(products, { users: 80, seed: 11, now });
const { users, orders, payments, reviews } = activity;

describe('dummy activity generator', () => {
    test('is deterministic for a seed (apart from ObjectIds)', () => {
        const again = generateDummyActivity(products, { users: 80, seed: 11, now });
        assert.deepEqual(again.users.map((u) => u.email), users.map((u) => u.email));
        assert.deepEqual(again.reviews.map((r) => r.rating), reviews.map((r) => r.rating));
        assert.deepEqual(again.orders.map((o) => o.grandTotal), orders.map((o) => o.grandTotal));
    });

    test('everything is marked as dummy and nothing is dated in the future', () => {
        assert.equal(new Set(users.map((u) => u.email)).size, users.length);
        for (const u of users) assert.match(u.email, DUMMY_EMAIL);
        for (const o of orders) {
            assert.match(o.orderNumber, DUMMY_ORDER_NUMBER);
            assert.equal('razorpayOrderId' in o, false);
            assert.equal(o.stockReleased, true);
        }
        assert.equal(new Set(orders.map((o) => o.orderNumber)).size, orders.length);
        for (const row of [...users, ...orders, ...payments, ...reviews]) {
            assert.ok(row.createdAt <= now && row.updatedAt <= now && row.createdAt <= row.updatedAt);
        }
    });

    test('order totals follow the checkout rules, and every order has one matching payment', () => {
        for (const o of orders) {
            const sub = o.items.reduce((s, i) => s + i.priceAtTimeOfPurchase * i.quantity, 0);
            assert.equal(o.subTotal, Math.round(sub * 100) / 100);
            assert.equal(o.shippingCost, o.subTotal >= 499 ? 0 : 10);
            assert.equal(o.grandTotal, o.subTotal + o.shippingCost);
            assert.equal(new Set(o.items.map((i) => `${i.productId}|${i.variantId}`)).size, o.items.length);

            const p = payments.filter((x) => x.orderId.equals(o._id));
            assert.equal(p.length, 1);
            assert.equal(p[0].amountPaise, Math.round(o.grandTotal * 100));
            const expected = { Paid: 'Success', Unpaid: 'Failed', Refunded: 'Refunded' }[o.paymentStatus];
            assert.equal(p[0].status, expected);
            if (o.fulfillmentStatus === 'Cancelled') assert.ok(o.cancelledAt && o.cancellationReason);
            else assert.equal(o.paymentStatus, 'Paid');
            assert.equal(o.fulfillmentStatus === 'Delivered', o.deliveredAt !== null);
        }
    });

    test('reviews come only from shoppers who received the product, once per product', () => {
        const delivered = new Set(orders.filter((o) => o.fulfillmentStatus === 'Delivered')
            .flatMap((o) => o.items.map((i) => `${o.userId}|${i.productId}`)));
        const seen = new Set<string>();
        for (const r of reviews) {
            const key = `${r.userId}|${r.productId}`;
            assert.ok(delivered.has(key), 'review without a delivered order');
            assert.ok(!seen.has(key), 'two reviews of one product by one shopper');
            seen.add(key);
            assert.ok(Number.isInteger(r.rating) && r.rating >= 1 && r.rating <= 5);
            assert.equal(r.isApproved, r.status === 'approved');
        }
    });

    test('the data has variety: every rating, every order stage, shoppers without orders', () => {
        assert.deepEqual([...new Set(reviews.map((r) => r.rating))].sort(), [1, 2, 3, 4, 5]);
        assert.deepEqual([...new Set(orders.map((o) => o.fulfillmentStatus))].sort(), ['Cancelled', 'Delivered', 'Placed', 'Processing', 'Shipped']);
        assert.ok(users.some((u) => !orders.some((o) => o.userId.equals(u._id))));
        assert.ok(new Set(reviews.map((r) => String(r.productId))).size >= 30);
    });
});
