/**
 * Stock reservation and release on MySQL (utils/inventory.ts), called directly: all-or-nothing reservations
 * under concurrency, and an order's stock given back exactly once however many paths try.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { eq } from 'drizzle-orm';
import { useTestDatabase } from './helpers.js';
import { insertProduct, productRow, variantProduct } from './ordersFixtures.js';
import { createTestUser } from './http.js';
import { db } from '../../src/db/pool.js';
import { newId } from '../../src/db/ids.js';
import { withTransaction } from '../../src/db/tx.js';
import { orderItems, orders } from '../../src/db/schema/commerce.js';
import { releaseOrderStock, reReserveOrderStock, reserveStock, restoreItems } from '../../src/utils/inventory.js';
import { ApiError } from '../../src/utils/ApiError.js';

const testDb = useTestDatabase();
const opts = { skip: testDb.skip };

/** An order row with lines, stock already taken (as checkout leaves it). */
const insertOrder = async (lines: Array<{ productId: string; size?: string; quantity: number }>, overrides: Partial<typeof orders.$inferInsert> = {}) => {
    const user = await createTestUser();
    const _id = newId();
    await db.insert(orders).values({
        _id, userId: user.row._id, subTotal: 1, grandTotal: 1, shipFirstName: 'A', shipPhone: '9876543210', shipStreet: 'S',
        shipCity: 'C', shipState: 'S', shipZipcode: '1', shipCountry: 'India', ...overrides,
    });
    await db.insert(orderItems).values(lines.map((l, position) => ({
        orderId: _id, position, productId: l.productId, quantity: l.quantity, priceAtTimeOfPurchase: 1, size: l.size ?? 'Standard', name: 'x',
    })));
    return _id;
};

test('parallel reservations never sell more than the stock', opts, async () => {
    const p = await insertProduct({ stock: 4 });
    const results = await Promise.allSettled(Array.from({ length: 10 }, () => reserveStock([{ productId: p._id, size: 'Standard', quantity: 1 }])));
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 4);
    for (const r of results) {
        if (r.status === 'rejected') {
            assert.ok(r.reason instanceof ApiError);
            assert.equal(r.reason.statusCode, 400);
        }
    }
    assert.equal((await productRow(p._id)).stock, 0);
});

test('a reservation inside a transaction rolls back with it', opts, async () => {
    const p = await insertProduct({ stock: 4 });
    await assert.rejects(withTransaction(async (tx) => {
        await reserveStock([{ productId: p._id, size: 'Standard', quantity: 3 }], { tx });
        throw new Error('later step failed');
    }), /later step failed/);
    assert.equal((await productRow(p._id)).stock, 4);
});

test('restoreItems skips deleted products and options that no longer exist', opts, async () => {
    const v = await variantProduct({ M: 1 });
    await restoreItems([
        { productId: v._id, size: 'M', quantity: 2 },
        { productId: v._id, size: 'XXL', quantity: 5 },
        { productId: newId(), size: 'Standard', quantity: 1 },
    ]);
    const row = await productRow(v._id);
    assert.equal(row.stock, 3);
    assert.equal(row.variants[0].stock, 3);
});

test('releaseOrderStock gives the stock back exactly once, also when called in parallel', opts, async () => {
    const p = await insertProduct({ stock: 0 });
    const orderId = await insertOrder([{ productId: p._id, quantity: 3 }], { fulfillmentStatus: 'Cancelled' });
    const results = await Promise.all(Array.from({ length: 6 }, () => releaseOrderStock(orderId, { onlyIfCancelled: true })));
    assert.equal(results.filter(Boolean).length, 1);
    assert.equal((await productRow(p._id)).stock, 3);
    const [row] = await db.select().from(orders).where(eq(orders._id, orderId));
    assert.equal(row.stockReleased, true);
});

test('releaseOrderStock respects onlyIfCancelled and unlessPaid', opts, async () => {
    const p = await insertProduct({ stock: 0 });
    const open = await insertOrder([{ productId: p._id, quantity: 1 }]);
    assert.equal(await releaseOrderStock(open, { onlyIfCancelled: true }), false);
    const paid = await insertOrder([{ productId: p._id, quantity: 1 }], { fulfillmentStatus: 'Cancelled', paymentStatus: 'Paid' });
    assert.equal(await releaseOrderStock(paid, { onlyIfCancelled: true, unlessPaid: true }), false);
    assert.equal((await productRow(p._id)).stock, 0);
    assert.equal(await releaseOrderStock(newId()), false);
});

test('reReserveOrderStock takes released stock again, or reports that it is gone (and changes nothing)', opts, async () => {
    const p = await insertProduct({ stock: 2 });
    const a = await insertOrder([{ productId: p._id, quantity: 2 }], { stockReleased: true });
    const b = await insertOrder([{ productId: p._id, quantity: 1 }], { stockReleased: true });
    assert.equal(await reReserveOrderStock(a), true);
    assert.equal((await productRow(p._id)).stock, 0);
    assert.equal(await reReserveOrderStock(a), true); // already held
    assert.equal(await reReserveOrderStock(b), false);
    const [row] = await db.select().from(orders).where(eq(orders._id, b));
    assert.equal(row.stockReleased, true);
    assert.equal((await productRow(p._id)).stock, 0);
});

