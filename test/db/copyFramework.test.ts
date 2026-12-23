/** The copy framework's writer against a real database: batches keep parents ahead of children. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'drizzle-orm';
import { useTestDatabase } from './helpers.js';
import { db } from '../../src/db/pool.js';
import { withTransaction } from '../../src/db/tx.js';
import { RowWriter } from '../../src/db/copy/framework.js';
import { orders, orderItems } from '../../src/db/schema/commerce.js';
import { newId } from '../../src/db/ids.js';

const testDb = useTestDatabase();

const order = (id: string) => ({
    _id: id, userId: newId(), subTotal: 10, grandTotal: 10, shipFirstName: 'A', shipPhone: '1', shipStreet: 's',
    shipCity: 'c', shipState: 's', shipZipcode: '1', shipCountry: 'India',
});

test('a child batch that fills first does not reach MySQL before its parents', { skip: testDb.skip }, async () => {
    await withTransaction(async (tx) => {
        const writer = new RowWriter(tx, 3);
        for (let i = 0; i < 2; i++) {
            const id = newId();
            await writer.add(orders, order(id));
            // 3 lines for the first order fill the order_items batch while the orders batch holds 1 row
            for (let p = 0; p < 3; p++) await writer.add(orderItems, { orderId: id, position: p, productId: newId(), quantity: 1, priceAtTimeOfPurchase: 5 });
        }
        await writer.flush();
        assert.deepEqual(writer.counts(), { orders: 2, order_items: 6 });
    });
    const [rows] = (await db.execute(sql`SELECT COUNT(*) AS n FROM order_items`)) as unknown as [Array<{ n: number }>];
    assert.equal(Number(rows[0].n), 6);
});
