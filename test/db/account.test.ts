/**
 * Storefront "My account" on MySQL: the wishlist (user_wishlist) and the address book (user_addresses), with
 * their limits holding under parallel requests.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { asc, eq } from 'drizzle-orm';
import { useTestDatabase } from './helpers.js';
import { createTestAdmin, createTestUser, useTestApp } from './http.js';
import { db } from '../../src/db/pool.js';
import { newId } from '../../src/db/ids.js';
import { userAddresses, userWishlist, users } from '../../src/db/schema/users.js';
import { products } from '../../src/db/schema/products.js';
import { MAX_ADDRESSES, MAX_WISHLIST } from '../../src/domain/users.js';

const testDb = useTestDatabase();
const api = useTestApp();
const opts = { skip: testDb.skip };

const createProduct = async (name = 'Masala Chai') => {
    const _id = newId();
    await db.insert(products).values({ _id, name, price: 120, image: ['https://img.test/a.jpg'], category: 'Tea', date: Date.now(), searchName: 'hidden' });
    return _id;
};

const ADDRESS = {
    firstName: 'Priya',
    phone: '9876543210',
    street: 'Flat 402, Sea Breeze Apartments, Carter Road',
    city: 'Mumbai',
    state: 'Maharashtra',
    zipcode: '400050',
};

const addressRows = (userId: string) =>
    db.select().from(userAddresses).where(eq(userAddresses.userId, userId)).orderBy(asc(userAddresses.position));

// ---------------------------------------------------------------- wishlist

test('wishlist: add, add again (no duplicate), ids newest first, products, remove', opts, async () => {
    const u = await createTestUser();
    const a = await createProduct('Assam Tea');
    const b = await createProduct('Darjeeling Tea');

    const first = await api.post('/api/v1/user/wishlist/add', { productId: a }, { token: u.token });
    assert.equal(first.status, 200);
    assert.equal(first.body.message, 'Saved to your wishlist');
    assert.deepEqual(first.body.data, [a]);
    await api.post('/api/v1/user/wishlist/add', { productId: b.toUpperCase() }, { token: u.token });
    const again = await api.post('/api/v1/user/wishlist/add', { productId: a }, { token: u.token });
    assert.deepEqual(again.body.data, [b, a], 'saving again keeps the product where it was');

    const ids = await api.get('/api/v1/user/wishlist/ids', { token: u.token });
    assert.equal(ids.status, 200);
    assert.deepEqual(ids.body.data, [b, a]);

    const list = await api.get('/api/v1/user/wishlist', { token: u.token });
    assert.equal(list.status, 200);
    assert.equal(list.body.message, 'Wishlist fetched');
    assert.deepEqual(list.body.data.map((p: { _id: string }) => p._id), [b, a]);
    const product = list.body.data[0];
    assert.equal(product.name, 'Darjeeling Tea');
    assert.deepEqual(product.image, ['https://img.test/a.jpg']);
    assert.deepEqual(product.variants, []);
    assert.deepEqual(product.sizeStock, {});
    assert.equal(product.stock, 50);
    assert.equal(typeof product.createdAt, 'string');
    for (const key of ['searchName', 'searchVersion', 'searchSkuText', 'maxActiveVariantDiscount', 'search']) {
        assert.equal(key in product, false, `${key} is never sent`);
    }

    // A product deleted since it was saved is left out of the list (its id stays saved)
    await db.delete(products).where(eq(products._id, b));
    const afterDelete = await api.get('/api/v1/user/wishlist', { token: u.token });
    assert.deepEqual(afterDelete.body.data.map((p: { _id: string }) => p._id), [a]);
    assert.deepEqual((await api.get('/api/v1/user/wishlist/ids', { token: u.token })).body.data, [b, a]);

    const removed = await api.post('/api/v1/user/wishlist/remove', { productId: b }, { token: u.token });
    assert.equal(removed.status, 200);
    assert.equal(removed.body.message, 'Removed from your wishlist');
    assert.deepEqual(removed.body.data, [a]);
    // Removing something not saved is fine
    const noop = await api.post('/api/v1/user/wishlist/remove', { productId: newId() }, { token: u.token });
    assert.deepEqual(noop.body.data, [a]);
});

test('wishlist: unknown product 404, bad id 400, admins 403, no token 401', opts, async () => {
    const u = await createTestUser();
    const unknown = await api.post('/api/v1/user/wishlist/add', { productId: newId() }, { token: u.token });
    assert.equal(unknown.status, 404);
    assert.equal(unknown.body.message, 'Product not found');
    const bad = await api.post('/api/v1/user/wishlist/add', { productId: 'nope' }, { token: u.token });
    assert.equal(bad.status, 400);
    const admin = await createTestAdmin();
    const denied = await api.get('/api/v1/user/wishlist', { token: admin.token });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.message, 'Admins do not have a wishlist or address book');
    assert.equal((await api.get('/api/v1/user/wishlist/ids')).status, 401);
});

test(`wishlist: at most ${MAX_WISHLIST} products, also under parallel adds`, opts, async () => {
    const u = await createTestUser();
    await db.insert(userWishlist).values(Array.from({ length: MAX_WISHLIST - 1 }, () => ({ userId: u.row._id, productId: newId() })));
    const candidates = await Promise.all(Array.from({ length: 5 }, (_, i) => createProduct(`P${i}`)));
    const results = await Promise.all(candidates.map((productId) => api.post('/api/v1/user/wishlist/add', { productId }, { token: u.token })));
    assert.equal(results.filter((r) => r.status === 200).length, 1);
    for (const r of results.filter((x) => x.status !== 200)) {
        assert.equal(r.status, 400);
        assert.equal(r.body.message, `Your wishlist can hold up to ${MAX_WISHLIST} products. Remove some to save more.`);
    }
    assert.equal((await db.select().from(userWishlist).where(eq(userWishlist.userId, u.row._id))).length, MAX_WISHLIST);

    // An already saved product can still be "added" when full
    const saved = results.findIndex((r) => r.status === 200);
    const again = await api.post('/api/v1/user/wishlist/add', { productId: candidates[saved] }, { token: u.token });
    assert.equal(again.status, 200);
    assert.equal(again.body.data[0], candidates[saved]);
});

// ---------------------------------------------------------------- address book

test('addresses: the first is the default; isDefault moves it; list is default first', opts, async () => {
    const u = await createTestUser();
    const before = (await db.select().from(users).where(eq(users._id, u.row._id)))[0].updatedAt;
    const first = await api.post('/api/v1/user/addresses/add', { ...ADDRESS, label: 'Work' }, { token: u.token });
    assert.equal(first.status, 201);
    assert.equal(first.body.message, 'Address saved');
    assert.equal(first.body.data.length, 1);
    const one = first.body.data[0];
    assert.deepEqual(Object.keys(one), ['id', 'label', 'firstName', 'lastName', 'phone', 'street', 'city', 'state', 'zipcode', 'country', 'isDefault']);
    assert.equal(one.label, 'Work');
    assert.equal(one.lastName, '');
    assert.equal(one.country, 'India');
    assert.equal(one.isDefault, true);
    assert.ok((await db.select().from(users).where(eq(users._id, u.row._id)))[0].updatedAt >= before);

    const second = await api.post('/api/v1/user/addresses/add', { ...ADDRESS, firstName: 'Second' }, { token: u.token });
    assert.deepEqual(second.body.data.map((a: { firstName: string; isDefault: boolean }) => [a.firstName, a.isDefault]), [['Priya', true], ['Second', false]]);

    const third = await api.post('/api/v1/user/addresses/add', { ...ADDRESS, firstName: 'Third', isDefault: true }, { token: u.token });
    assert.deepEqual(third.body.data.map((a: { firstName: string; isDefault: boolean }) => [a.firstName, a.isDefault]), [['Third', true], ['Priya', false], ['Second', false]]);

    const rows = await addressRows(u.row._id);
    assert.deepEqual(rows.map((r) => [r.firstName, r.position, r.isDefault]), [['Priya', 0, false], ['Second', 1, false], ['Third', 2, true]]);

    const list = await api.get('/api/v1/user/addresses', { token: u.token });
    assert.equal(list.status, 200);
    assert.equal(list.body.message, 'Addresses fetched');
    assert.deepEqual(list.body.data, third.body.data);
});

test('addresses: update, set default, delete (positions renumbered, a new default chosen)', opts, async () => {
    const u = await createTestUser();
    for (const firstName of ['A', 'B', 'C']) await api.post('/api/v1/user/addresses/add', { ...ADDRESS, firstName }, { token: u.token });
    const [a, b, c] = await addressRows(u.row._id);

    const updated = await api.post('/api/v1/user/addresses/update', { ...ADDRESS, addressId: b._id, firstName: 'Bee', city: 'Pune', isDefault: false }, { token: u.token });
    assert.equal(updated.status, 200);
    assert.equal(updated.body.message, 'Address updated');
    const bee = updated.body.data.find((x: { id: string }) => x.id === b._id);
    assert.equal(bee.firstName, 'Bee');
    assert.equal(bee.city, 'Pune');
    assert.equal(updated.body.data[0].id, a._id, 'A stays the default');

    // Unticking default on the default address doesn't leave the book without one
    const untick = await api.post('/api/v1/user/addresses/update', { ...ADDRESS, addressId: a._id, isDefault: false }, { token: u.token });
    assert.equal(untick.body.data[0].id, a._id);
    assert.equal(untick.body.data[0].isDefault, true);

    const makeC = await api.post('/api/v1/user/addresses/default', { addressId: c._id.toUpperCase() }, { token: u.token });
    assert.equal(makeC.status, 200);
    assert.equal(makeC.body.message, 'Default address updated');
    assert.deepEqual(makeC.body.data.filter((x: { isDefault: boolean }) => x.isDefault).map((x: { id: string }) => x.id), [c._id]);

    // Delete the default (C): the first left (A) becomes the default
    const delC = await api.post('/api/v1/user/addresses/delete', { addressId: c._id }, { token: u.token });
    assert.equal(delC.status, 200);
    assert.equal(delC.body.message, 'Address deleted');
    assert.deepEqual(delC.body.data.map((x: { id: string; isDefault: boolean }) => [x.id, x.isDefault]), [[a._id, true], [b._id, false]]);

    // Delete the first: positions are renumbered, B becomes the default
    const delA = await api.post('/api/v1/user/addresses/delete', { addressId: a._id }, { token: u.token });
    assert.deepEqual(delA.body.data.map((x: { id: string; isDefault: boolean }) => [x.id, x.isDefault]), [[b._id, true]]);
    assert.deepEqual((await addressRows(u.row._id)).map((r) => [r._id, r.position]), [[b._id, 0]]);

    const delB = await api.post('/api/v1/user/addresses/delete', { addressId: b._id }, { token: u.token });
    assert.deepEqual(delB.body.data, []);
});

test("addresses: someone else's or unknown address 404; validation 400; admins 403", opts, async () => {
    const owner = await createTestUser();
    const other = await createTestUser();
    await api.post('/api/v1/user/addresses/add', ADDRESS, { token: owner.token });
    const [mine] = await addressRows(owner.row._id);
    const NOT_FOUND = "That address isn't in your address book any more";

    for (const path of ['/api/v1/user/addresses/delete', '/api/v1/user/addresses/default']) {
        const res = await api.post(path, { addressId: mine._id }, { token: other.token });
        assert.equal(res.status, 404, path);
        assert.equal(res.body.message, NOT_FOUND);
    }
    const update = await api.post('/api/v1/user/addresses/update', { ...ADDRESS, addressId: mine._id, firstName: 'Hacker' }, { token: other.token });
    assert.equal(update.status, 404);
    assert.equal((await addressRows(owner.row._id))[0].firstName, 'Priya');

    const unknown = await api.post('/api/v1/user/addresses/default', { addressId: newId() }, { token: owner.token });
    assert.equal(unknown.status, 404);
    const invalid = await api.post('/api/v1/user/addresses/add', { ...ADDRESS, zipcode: '4000' }, { token: owner.token });
    assert.equal(invalid.status, 400);
    const badId = await api.post('/api/v1/user/addresses/delete', { addressId: 'x' }, { token: owner.token });
    assert.equal(badId.status, 400);
    const admin = await createTestAdmin();
    assert.equal((await api.post('/api/v1/user/addresses/add', ADDRESS, { token: admin.token })).status, 403);
});

test(`addresses: at most ${MAX_ADDRESSES}, also under parallel adds; exactly one default`, opts, async () => {
    const u = await createTestUser();
    const results = await Promise.all(
        Array.from({ length: MAX_ADDRESSES + 4 }, (_, i) => api.post('/api/v1/user/addresses/add', { ...ADDRESS, firstName: `N${i}`, isDefault: i % 3 === 0 }, { token: u.token })),
    );
    assert.equal(results.filter((r) => r.status === 201).length, MAX_ADDRESSES);
    for (const r of results.filter((x) => x.status !== 201)) {
        assert.equal(r.status, 400);
        assert.equal(r.body.message, `You can save up to ${MAX_ADDRESSES} addresses. Delete one to add another.`);
    }
    const rows = await addressRows(u.row._id);
    assert.equal(rows.length, MAX_ADDRESSES);
    assert.deepEqual(rows.map((r) => r.position), Array.from({ length: MAX_ADDRESSES }, (_, i) => i));
    assert.equal(rows.filter((r) => r.isDefault).length, 1);
});
