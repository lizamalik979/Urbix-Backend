/**
 * Categories and sub-categories on MySQL: the public reads, the admin writes, the cascades to products'
 * category / subCategory text, and the uniqueness checks.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { eq } from 'drizzle-orm';
import { useTestDatabase } from './helpers.js';
import { createTestAdmin, createTestUser, useTestApp, type TestUser } from './http.js';
import { db } from '../../src/db/pool.js';
import { newId } from '../../src/db/ids.js';
import { categories, subCategories } from '../../src/db/schema/catalog.js';
import { products } from '../../src/db/schema/products.js';

const testDb = useTestDatabase();
const api = useTestApp();
const opts = { skip: testDb.skip };

let adminUser: TestUser | null = null;
const admin = async () => (adminUser ??= await createTestAdmin());
const asAdmin = async () => ({ token: (await admin()).adminToken });

const insertProduct = async (category: string, subCategory = '') => {
    const _id = newId();
    await db.insert(products).values({ _id, name: `Product ${_id.slice(-4)}`, price: 100, image: [], category, subCategory, date: Date.now() });
    return _id;
};

const createCategory = async (body: Record<string, unknown>) => {
    const res = await api.post('/api/v1/category', body, await asAdmin());
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.data;
};

test('create: slug from the name, defaults, the JSON shape (with id), and a 409 on a taken slug', opts, async () => {
    const cat = await createCategory({ name: '  Tea & Coffee ', description: 'Hot drinks', emoji: '☕' });
    assert.match(cat._id, /^[0-9a-f]{24}$/);
    assert.equal(cat.id, cat._id);
    assert.equal(cat.name, 'Tea & Coffee');
    assert.equal(cat.slug, 'tea-coffee');
    assert.equal(cat.description, 'Hot drinks');
    assert.equal(cat.image, '');
    assert.equal(cat.emoji, '☕');
    assert.deepEqual(cat.subCategories, []);
    assert.ok(!Number.isNaN(Date.parse(cat.createdAt)));
    assert.ok(!Number.isNaN(Date.parse(cat.updatedAt)));

    const dup = await api.post('/api/v1/category', { name: 'Tea Coffee' }, await asAdmin());
    assert.equal(dup.status, 409);
    assert.equal(dup.body.message, "A category with slug 'tea-coffee' already exists. Please provide a unique slug.");

    const legacy = await api.post('/api/v1/category/add', { name: 'Legacy Alias', slug: 'Legacy Route!' }, await asAdmin());
    assert.equal(legacy.status, 201);
    assert.equal(legacy.body.data.slug, 'legacy-route');
});

test('create: validation and auth', opts, async () => {
    const noName = await api.post('/api/v1/category', {}, await asAdmin());
    assert.equal(noName.status, 400);
    const badSlug = await api.post('/api/v1/category', { name: '!!!' }, await asAdmin());
    assert.equal(badSlug.status, 400);
    assert.equal(badSlug.body.message, 'Valid category slug could not be generated');
    const anon = await api.post('/api/v1/category', { name: 'Nope' });
    assert.equal(anon.status, 401);
    const shopper = await createTestUser();
    const notAdmin = await api.post('/api/v1/category', { name: 'Nope' }, { token: shopper.adminToken });
    assert.equal(notAdmin.status, 403);
});

test('concurrent creates with one slug: one 201, the rest 409', opts, async () => {
    const auth = await asAdmin();
    const results = await Promise.all(Array.from({ length: 5 }, () => api.post('/api/v1/category', { name: 'Race Slug' }, auth)));
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 409, 409, 409, 409]);
    const rows = await db.select().from(categories).where(eq(categories.slug, 'race-slug'));
    assert.equal(rows.length, 1);
});

test('list: sorted by name, search on name / slug / description, LIKE wildcards are literal', opts, async () => {
    await createCategory({ name: 'Zeta Search', description: '100% natural' });
    await createCategory({ name: 'Alpha Search' });
    const all = await api.get('/api/v1/category');
    assert.equal(all.status, 200);
    const names = all.body.data.map((c: { name: string }) => c.name);
    assert.deepEqual(names, [...names].sort((a: string, b: string) => a.localeCompare(b, 'en', { sensitivity: 'base' })));

    const found = await api.get('/api/v1/category/list?search=search');
    assert.deepEqual(found.body.data.map((c: { name: string }) => c.name), ['Alpha Search', 'Zeta Search']);
    const percent = await api.get(`/api/v1/category?search=${encodeURIComponent('100%')}`);
    assert.deepEqual(percent.body.data.map((c: { name: string }) => c.name), ['Zeta Search']);
    const wildcard = await api.get(`/api/v1/category?search=${encodeURIComponent('%')}`);
    assert.deepEqual(wildcard.body.data.map((c: { name: string }) => c.name), ['Zeta Search']);
});

test('get by id: 400 invalid, 404 missing, 200 with sub-categories in list order', opts, async () => {
    const cat = await createCategory({ name: 'Snacks Get' });
    for (const name of ['Namkeen', 'Chips & Crisps']) {
        const res = await api.post(`/api/v1/category/${cat._id}/subcategories`, { name }, await asAdmin());
        assert.equal(res.status, 201);
    }
    const res = await api.get(`/api/v1/category/${cat._id.toUpperCase()}`);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.data.subCategories.map((s: { name: string }) => s.name), ['Namkeen', 'Chips & Crisps']);
    assert.equal(res.body.data.subCategories[1].id, res.body.data.subCategories[1]._id);

    assert.equal((await api.get('/api/v1/category/not-an-id')).status, 400);
    const missing = await api.get(`/api/v1/category/${newId()}`);
    assert.equal(missing.status, 404);
    assert.equal(missing.body.message, 'Category not found');
});

test('update: rename cascades to products, slug clash is 409, no-op keeps updatedAt', opts, async () => {
    const cat = await createCategory({ name: 'Old Drinks' });
    await createCategory({ name: 'Taken Slug' });
    const p1 = await insertProduct('Old Drinks');
    const p2 = await insertProduct('Old Drinks');
    const other = await insertProduct('Something Else');

    const res = await api.put(`/api/v1/category/${cat._id}`, { name: 'New Drinks', description: 'Fresh' }, await asAdmin());
    assert.equal(res.status, 200);
    assert.equal(res.body.message, 'Category updated successfully. 2 product(s) moved to the new name.');
    assert.equal(res.body.data.name, 'New Drinks');
    assert.equal(res.body.data.slug, 'old-drinks');
    assert.equal(res.body.data.description, 'Fresh');
    const rows = await db.select({ _id: products._id, category: products.category }).from(products);
    const byId = new Map(rows.map((r) => [r._id, r.category]));
    assert.equal(byId.get(p1), 'New Drinks');
    assert.equal(byId.get(p2), 'New Drinks');
    assert.equal(byId.get(other), 'Something Else');

    const clash = await api.put(`/api/v1/category/${cat._id}`, { slug: 'taken-slug' }, await asAdmin());
    assert.equal(clash.status, 409);
    assert.equal(clash.body.message, "Slug 'taken-slug' is already taken by another category.");

    const before = res.body.data.updatedAt;
    const same = await api.post('/api/v1/category/update', { id: cat._id, name: 'New Drinks' }, await asAdmin());
    assert.equal(same.status, 200);
    assert.equal(same.body.message, 'Category updated successfully');
    assert.equal(same.body.data.updatedAt, before);

    assert.equal((await api.put('/api/v1/category/xyz', { name: 'A' }, await asAdmin())).status, 400);
    assert.equal((await api.put(`/api/v1/category/${newId()}`, { name: 'A' }, await asAdmin())).status, 404);
});

test('delete: refused while products use the name or slug; deleting removes its sub-categories', opts, async () => {
    const cat = await createCategory({ name: 'Doomed' });
    const sub = await api.post(`/api/v1/category/${cat._id}/subcategories`, { name: 'Doomed Sub' }, await asAdmin());
    assert.equal(sub.status, 201);
    const productId = await insertProduct('doomed'); // the slug

    const refused = await api.delete(`/api/v1/category/${cat._id}`, undefined, await asAdmin());
    assert.equal(refused.status, 400);
    assert.equal(
        refused.body.message,
        "Cannot delete category 'Doomed': 1 product(s) are actively linked to it. Please reassign or delete those products first."
    );

    await db.delete(products).where(eq(products._id, productId));
    const ok = await api.post('/api/v1/category/delete', { id: cat._id }, await asAdmin());
    assert.equal(ok.status, 200);
    assert.equal(ok.body.message, "Category 'Doomed' deleted successfully");
    assert.deepEqual(ok.body.data, { id: cat._id });
    assert.equal((await db.select().from(categories).where(eq(categories._id, cat._id))).length, 0);
    assert.equal((await db.select().from(subCategories).where(eq(subCategories.categoryId, cat._id))).length, 0);

    assert.equal((await api.delete(`/api/v1/category/${cat._id}`, undefined, await asAdmin())).status, 404);
    assert.equal((await api.post('/api/v1/category/delete', {}, await asAdmin())).status, 400);
});

test('sub-categories: create, clash 409, list sorted by name, get, 400 / 404', opts, async () => {
    const cat = await createCategory({ name: 'Bakery Subs' });
    const a = await api.post(`/api/v1/category/${cat._id}/subcategories`, { name: 'Cakes', emoji: '🍰' }, await asAdmin());
    assert.equal(a.status, 201);
    assert.equal(a.body.message, 'Sub-category created successfully');
    assert.equal(a.body.data.slug, 'cakes');
    assert.equal(a.body.data.id, a.body.data._id);
    assert.ok(a.body.data.createdAt);
    await api.post(`/api/v1/category/${cat._id}/subcategories`, { name: 'Bread' }, await asAdmin());

    const clash = await api.post(`/api/v1/category/${cat._id}/subcategories`, { name: 'CAKES' }, await asAdmin());
    assert.equal(clash.status, 409);
    assert.equal(clash.body.message, "'Bakery Subs' already has a sub-category 'Cakes' with that name or slug.");

    const list = await api.get(`/api/v1/category/${cat._id}/subcategories`);
    assert.equal(list.status, 200);
    assert.deepEqual(list.body.data.map((s: { name: string }) => s.name), ['Bread', 'Cakes']);

    const one = await api.get(`/api/v1/category/${cat._id}/subcategories/${a.body.data._id}`);
    assert.equal(one.status, 200);
    assert.equal(one.body.data.emoji, '🍰');

    assert.equal((await api.get(`/api/v1/category/${cat._id}/subcategories/bad`)).status, 400);
    const missing = await api.get(`/api/v1/category/${cat._id}/subcategories/${newId()}`);
    assert.equal(missing.status, 404);
    assert.equal(missing.body.message, 'Sub-category not found in this category');
    assert.equal((await api.get(`/api/v1/category/${newId()}/subcategories`)).status, 404);
    assert.equal((await api.post(`/api/v1/category/${cat._id}/subcategories`, {}, await asAdmin())).status, 400);
});

test('sub-categories: parallel creates of one name add it once', opts, async () => {
    const cat = await createCategory({ name: 'Parallel Subs' });
    const auth = await asAdmin();
    const results = await Promise.all(
        Array.from({ length: 4 }, () => api.post(`/api/v1/category/${cat._id}/subcategories`, { name: 'Only Once' }, auth))
    );
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 409, 409, 409]);
    const rows = await db.select().from(subCategories).where(eq(subCategories.categoryId, cat._id));
    assert.equal(rows.length, 1);
});

test('sub-categories: rename cascades to products of the category only; delete refused while used', opts, async () => {
    const cat = await createCategory({ name: 'Sweets Subs' });
    const sub = (await api.post(`/api/v1/category/${cat._id}/subcategories`, { name: 'Toffee' }, await asAdmin())).body.data;
    await api.post(`/api/v1/category/${cat._id}/subcategories`, { name: 'Fudge' }, await asAdmin());
    const mine = await insertProduct('Sweets Subs', 'Toffee');
    const elsewhere = await insertProduct('Other Category', 'Toffee');

    const clash = await api.put(`/api/v1/category/${cat._id}/subcategories/${sub._id}`, { name: 'fudge' }, await asAdmin());
    assert.equal(clash.status, 409);

    const res = await api.put(`/api/v1/category/${cat._id}/subcategories/${sub._id}`, { name: 'Toffees', slug: 'Toffee Bars' }, await asAdmin());
    assert.equal(res.status, 200);
    assert.equal(res.body.message, 'Sub-category updated successfully. 1 product(s) moved to the new name.');
    assert.equal(res.body.data.name, 'Toffees');
    assert.equal(res.body.data.slug, 'toffee-bars');
    const rows = await db.select({ _id: products._id, sub: products.subCategory }).from(products);
    const byId = new Map(rows.map((r) => [r._id, r.sub]));
    assert.equal(byId.get(mine), 'Toffees');
    assert.equal(byId.get(elsewhere), 'Toffee');

    const refused = await api.delete(`/api/v1/category/${cat._id}/subcategories/${sub._id}`, undefined, await asAdmin());
    assert.equal(refused.status, 400);
    assert.equal(
        refused.body.message,
        "Cannot delete sub-category 'Toffees': 1 product(s) are linked to it. Please move or delete those products first."
    );

    await db.delete(products).where(eq(products._id, mine));
    const ok = await api.delete(`/api/v1/category/${cat._id}/subcategories/${sub._id}`, undefined, await asAdmin());
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body.data, { id: sub._id, categoryId: cat._id });
    assert.equal(ok.body.message, "Sub-category 'Toffees' deleted successfully");
    const left = await api.get(`/api/v1/category/${cat._id}`);
    assert.deepEqual(left.body.data.subCategories.map((s: { name: string }) => s.name), ['Fudge']);

    // A new sub-category goes to the end of the list
    await api.post(`/api/v1/category/${cat._id}/subcategories`, { name: 'Brittle' }, await asAdmin());
    const after = await api.get(`/api/v1/category/${cat._id}`);
    assert.deepEqual(after.body.data.subCategories.map((s: { name: string }) => s.name), ['Fudge', 'Brittle']);
});
