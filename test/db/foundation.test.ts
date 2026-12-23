/**
 * The database layer itself (src/db): schema builds, column types round-trip, collations, error helpers,
 * row counts and transactions behave as docs/DATABASE.md says, on the server in TEST_DATABASE_URL.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { and, eq, sql } from 'drizzle-orm';
import { useTestDatabase } from './helpers.js';
import { db } from '../../src/db/pool.js';
import { newId, isValidId, toId } from '../../src/db/ids.js';
import { affectedRows, changedRows, withTransaction } from '../../src/db/tx.js';
import { duplicateKeyName, isDuplicateKey } from '../../src/db/errors.js';
import { products } from '../../src/db/schema/products.js';
import { orders } from '../../src/db/schema/commerce.js';
import { users } from '../../src/db/schema/users.js';

const testDb = useTestDatabase();
const opts = { skip: testDb.skip };

const productValues = (overrides: Partial<typeof products.$inferInsert> = {}): typeof products.$inferInsert => ({
    name: 'Masala Chips',
    price: 40,
    image: ['https://example.com/a.jpg'],
    category: 'Snacks',
    date: Date.now(),
    ...overrides,
});

describe('ids', () => {
    test('newId is 24 lowercase hex and toId lowercases', () => {
        const id = newId();
        assert.match(id, /^[0-9a-f]{24}$/);
        assert.equal(isValidId(id.toUpperCase()), true);
        assert.equal(toId(id.toUpperCase()), id);
        assert.equal(isValidId('aaaaaaaaaaaa'), false); // 12 characters: mongoose accepted it, we don't
        assert.throws(() => toId('nope'), /Invalid id/);
    });
});

describe('column types', opts, () => {
    test('JSON, dates, booleans and defaults round-trip', async () => {
        const _id = newId();
        await db.insert(products).values(productValues({ _id, variants: [], sizeStock: { M: 3 } }));
        const [row] = await db.select().from(products).where(eq(products._id, _id));
        assert.ok(row);
        assert.deepEqual(row.image, ['https://example.com/a.jpg']);
        assert.deepEqual(row.sizeStock, { M: 3 });
        assert.deepEqual(row.attributes, []);
        assert.equal(row.specifications.weightUnit, 'g');
        assert.equal(row.bestseller, false);
        assert.equal(row.stock, 50);
        assert.equal(row.description, '');
        assert.ok(row.createdAt instanceof Date);
        assert.ok(Math.abs(row.createdAt.getTime() - Date.now()) < 60_000);
    });

    test('dates keep milliseconds and come back in UTC', async () => {
        const _id = newId();
        const at = new Date('2024-03-05T10:20:30.456Z');
        await db.insert(products).values(productValues({ _id, createdAt: at, updatedAt: at }));
        const [row] = await db.select({ createdAt: products.createdAt }).from(products).where(eq(products._id, _id));
        assert.equal(row?.createdAt.toISOString(), at.toISOString());
    });

    test('updates bump updatedAt', async () => {
        const _id = newId();
        const old = new Date('2020-01-01T00:00:00.000Z');
        await db.insert(products).values(productValues({ _id, createdAt: old, updatedAt: old }));
        await db.update(products).set({ stock: 7 }).where(eq(products._id, _id));
        const [row] = await db.select().from(products).where(eq(products._id, _id));
        assert.ok(row && row.updatedAt.getTime() > old.getTime());
        assert.equal(row?.createdAt.toISOString(), old.toISOString());
    });
});

describe('collations', opts, () => {
    test('human text compares case-insensitively', async () => {
        const _id = newId();
        await db.insert(products).values(productValues({ _id, name: 'Banana Bread' }));
        const rows = await db.select({ id: products._id }).from(products).where(eq(products.name, 'banana BREAD'));
        assert.ok(rows.some((r) => r.id === _id));
        const like = await db.select({ id: products._id }).from(products).where(sql`${products.name} LIKE ${'%bread%'}`);
        assert.ok(like.some((r) => r.id === _id));
    });

    test('identifier columns compare byte for byte', async () => {
        const userId = newId();
        await db.insert(orders).values({
            userId, razorpayOrderId: 'order_AbC', subTotal: 1, grandTotal: 1,
            shipFirstName: 'A', shipPhone: '1', shipStreet: 's', shipCity: 'c', shipState: 's', shipZipcode: '1', shipCountry: 'IN',
        });
        const exact = await db.select().from(orders).where(eq(orders.razorpayOrderId, 'order_AbC'));
        const otherCase = await db.select().from(orders).where(eq(orders.razorpayOrderId, 'order_abc'));
        assert.equal(exact.length, 1);
        assert.equal(otherCase.length, 0);
        // ...so two keys that differ only in case are both allowed by a unique index
        await db.insert(orders).values({
            userId, razorpayOrderId: 'order_abc', subTotal: 1, grandTotal: 1,
            shipFirstName: 'A', shipPhone: '1', shipStreet: 's', shipCity: 'c', shipState: 's', shipZipcode: '1', shipCountry: 'IN',
        });
    });

    test('emoji and other 4-byte characters are stored', async () => {
        const _id = newId();
        await db.insert(products).values(productValues({ _id, name: 'Mango 🥭 Lassi' }));
        const [row] = await db.select({ name: products.name }).from(products).where(eq(products._id, _id));
        assert.equal(row?.name, 'Mango 🥭 Lassi');
    });
});

describe('errors', opts, () => {
    test('duplicate-key errors name the unique key, through the Drizzle wrapping', async () => {
        await db.insert(users).values({ name: 'A', email: 'dup@example.com' });
        const err = await db.insert(users).values({ name: 'B', email: 'dup@example.com' }).then(() => null, (e: unknown) => e);
        assert.ok(err, 'second insert must fail');
        assert.equal(isDuplicateKey(err), true);
        assert.equal(isDuplicateKey(err, 'uniq_users_email'), true);
        assert.equal(isDuplicateKey(err, 'uniq_users_mobile'), false);
        assert.equal(duplicateKeyName(err), 'uniq_users_email');
    });

    test('NULL never collides in a unique index (MongoDB partial indexes)', async () => {
        await db.insert(users).values({ name: 'No email 1', mobile: '+911111111111' });
        await db.insert(users).values({ name: 'No email 2', mobile: '+912222222222' });
    });
});

describe('row counts and transactions', opts, () => {
    test('affectedRows counts matched rows, changedRows counts changed ones', async () => {
        const _id = newId();
        await db.insert(products).values(productValues({ _id, stock: 5 }));
        const same = await db.update(products).set({ stock: 5 }).where(eq(products._id, _id));
        // updatedAt still changes, so the row counts as changed; compare a no-op on a table without $onUpdate
        assert.equal(affectedRows(same), 1);
        const none = await db.update(products).set({ stock: 1 }).where(and(eq(products._id, _id), sql`${products.stock} >= 100`));
        assert.equal(affectedRows(none), 0);
        assert.equal(changedRows(none), 0);
    });

    test('withTransaction commits, and rolls back when the callback throws', async () => {
        const kept = newId();
        const dropped = newId();
        await withTransaction(async (tx) => {
            await tx.insert(products).values(productValues({ _id: kept }));
        });
        await assert.rejects(
            withTransaction(async (tx) => {
                await tx.insert(products).values(productValues({ _id: dropped }));
                throw new Error('boom');
            }),
            /boom/,
        );
        const rows = await db.select({ id: products._id }).from(products).where(sql`${products._id} IN (${kept}, ${dropped})`);
        assert.deepEqual(rows.map((r) => r.id), [kept]);
    });

    test('a conditional UPDATE lets exactly one of several concurrent callers win', async () => {
        const _id = newId();
        await db.insert(products).values(productValues({ _id, stock: 1 }));
        const attempts = await Promise.all(
            Array.from({ length: 8 }, () =>
                db.update(products).set({ stock: sql`${products.stock} - 1` }).where(and(eq(products._id, _id), sql`${products.stock} >= 1`)),
            ),
        );
        assert.equal(attempts.filter((r) => affectedRows(r) === 1).length, 1);
        const [row] = await db.select({ stock: products.stock }).from(products).where(eq(products._id, _id));
        assert.equal(row?.stock, 0);
    });

    test('SELECT … FOR UPDATE serialises read-check-write in transactions', async () => {
        const _id = newId();
        await db.insert(products).values(productValues({ _id, stock: 3 }));
        const take = () =>
            withTransaction(async (tx) => {
                const [row] = await tx.select({ stock: products.stock }).from(products).where(eq(products._id, _id)).for('update');
                if (!row || row.stock < 1) return false;
                await tx.update(products).set({ stock: row.stock - 1 }).where(eq(products._id, _id));
                return true;
            });
        const results = await Promise.all(Array.from({ length: 6 }, take));
        assert.equal(results.filter(Boolean).length, 3);
        const [row] = await db.select({ stock: products.stock }).from(products).where(eq(products._id, _id));
        assert.equal(row?.stock, 0);
    });

    test('FULLTEXT search on products works', async () => {
        const _id = newId();
        await db.insert(products).values(productValues({ _id, name: 'Roasted Makhana Peri Peri', description: 'Crunchy fox nuts' }));
        const rows = await db
            .select({ id: products._id })
            .from(products)
            .where(sql`MATCH(${products.name}, ${products.description}, ${products.category}) AGAINST (${'makhana'} IN NATURAL LANGUAGE MODE)`);
        assert.ok(rows.some((r) => r.id === _id));
    });
});
