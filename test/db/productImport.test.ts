/**
 * CSV bulk import / export on MySQL: POST /product/bulk-upload, GET /product/bulk-export, GET /product/bulk-template.
 * The upload is all or nothing, creates and updates products (with their derived search columns and
 * product_search_terms), creates missing categories on request, and refuses stale or concurrently changed rows.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { asc, eq, inArray } from 'drizzle-orm';
import { useTestDatabase } from './helpers.js';
import { createTestAdmin, createTestUser, useTestApp, type TestResponse } from './http.js';
import { db } from '../../src/db/pool.js';
import { newId } from '../../src/db/ids.js';
import { products, productSearchTerms } from '../../src/db/schema/products.js';
import { categories } from '../../src/db/schema/catalog.js';
import { parseCsv, toCsv, CSV_COLUMNS } from '../../src/utils/productCsv.js';
import { normaliseSku } from '../../src/utils/productSearch.js';

const testDb = useTestDatabase();
const api = useTestApp();
const opts = { skip: testDb.skip };

const HEADER = CSV_COLUMNS.map((c) => c.key);

/** A CSV in the import format from rows of { column: value }. */
const csvOf = (rows: Record<string, string | number>[]): string =>
    toCsv([HEADER, ...rows.map((r) => HEADER.map((k) => r[k] ?? ''))]);

let skuCounter = 0;
/** One single-variant product row. */
const productRow = (name: string, category: string, extra: Record<string, string | number> = {}): Record<string, string | number> => ({
    name,
    category,
    description: `${name} description`,
    images: 'https://example.com/img/a.jpg',
    sku: `TST-${++skuCounter}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`,
    sellingPrice: 100,
    mrp: 120,
    stock: 10,
    netWeight: 500,
    netWeightUnit: 'g',
    ...extra
});

const upload = async (csv: string, token: string, query = '', filename = 'products.csv'): Promise<TestResponse> => {
    const form = new FormData();
    form.append('file', new Blob([csv], { type: 'text/csv' }), filename);
    const res = await fetch(`${api.baseUrl}/api/v1/product/bulk-upload${query}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        body: form
    });
    const text = await res.text();
    let body: unknown = text;
    try { body = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, headers: res.headers, body };
};

const exportCsv = async (token: string, query = ''): Promise<TestResponse<string>> => {
    const res = await fetch(`${api.baseUrl}/api/v1/product/bulk-export${query}`, { headers: { authorization: `Bearer ${token}` } });
    return { status: res.status, headers: res.headers, body: await res.text() };
};

/** The export's rows as { column: value } objects. */
const rowsOf = (csv: string): Record<string, string>[] => {
    const [header, ...rest] = parseCsv(csv.replace(/^\uFEFF/, ''));
    return rest.map(({ cells }) => Object.fromEntries(header.cells.map((k, i) => [k, cells[i] ?? ''])));
};

const insertCategory = async (name: string, slug: string) => {
    await db.insert(categories).values({ _id: newId(), name, slug });
};

const productByName = async (name: string) => (await db.select().from(products).where(eq(products.name, name)))[0];
const termsOf = async (productId: string) =>
    (await db.select().from(productSearchTerms).where(eq(productSearchTerms.productId, productId)).orderBy(asc(productSearchTerms.kind), asc(productSearchTerms.value)))
        .map((t) => `${t.kind}:${t.value}`);

let admin: Awaited<ReturnType<typeof createTestAdmin>>;
const adminToken = async () => (admin ??= await createTestAdmin()).adminToken;

test('the routes are admin only', opts, async () => {
    const csv = csvOf([productRow('Guarded Rice', 'Staples')]);
    const none = await fetch(`${api.baseUrl}/api/v1/product/bulk-upload`, { method: 'POST' });
    assert.equal(none.status, 401);
    const shopper = await createTestUser();
    assert.equal((await upload(csv, shopper.adminToken)).status, 403);
    assert.equal((await exportCsv(shopper.adminToken)).status, 403);
});

test('upload validation: missing file, wrong type', opts, async () => {
    const token = await adminToken();
    const form = new FormData();
    form.append('dryRun', 'true');
    const res = await fetch(`${api.baseUrl}/api/v1/product/bulk-upload`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: form });
    assert.equal(res.status, 400);
    assert.match(((await res.json()) as any).message, /Attach a CSV file/);

    const form2 = new FormData();
    form2.append('file', new Blob(['%PDF'], { type: 'application/pdf' }), 'list.pdf');
    const res2 = await fetch(`${api.baseUrl}/api/v1/product/bulk-upload`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: form2 });
    assert.equal(res2.status, 400);
    assert.match(((await res2.json()) as any).message, /Upload a \.csv file/);
});

test('the template downloads as CSV', opts, async () => {
    const res = await fetch(`${api.baseUrl}/api/v1/product/bulk-template`, { headers: { authorization: `Bearer ${await adminToken()}` } });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /text\/csv/);
    const rows = rowsOf(await res.text());
    assert.equal(rows.length, 3);
});

test('an unknown category is an error unless createCategories; nothing is written', opts, async () => {
    const token = await adminToken();
    const csv = csvOf([productRow('Lonely Lentils', 'Brand New Pulses')]);
    const res = await upload(csv, token);
    assert.equal(res.status, 400);
    assert.match(res.body.message, /^1 problem found; nothing was imported\. Row 2 \(Lonely Lentils\): Unknown category "Brand New Pulses"/);
    assert.equal(res.body.errors.length, 1);
    assert.deepEqual(res.body.errors[0].rows, [2]);
    assert.match(res.body.errors[0].text, /^Row 2/);
    assert.equal(await productByName('Lonely Lentils'), undefined);
    assert.equal((await db.select().from(categories).where(eq(categories.slug, 'brand-new-pulses'))).length, 0);
});

test('dry run reports what would happen and writes nothing', opts, async () => {
    const token = await adminToken();
    const csv = csvOf([productRow('Dry Run Dal', 'Dry Run Pulses')]);
    const res = await upload(csv, token, '?dryRun=true&createCategories=true');
    assert.equal(res.status, 200);
    assert.equal(res.body.message, 'Dry run: 1 product to create, 0 to update');
    assert.equal(res.body.data.dryRun, true);
    assert.deepEqual(res.body.data.categoriesCreated, ['Dry Run Pulses']);
    assert.equal(res.body.data.created[0].name, 'Dry Run Dal');
    assert.equal(res.body.data.created[0].id, undefined);
    assert.equal(await productByName('Dry Run Dal'), undefined);
    assert.equal((await db.select().from(categories).where(eq(categories.slug, 'dry-run-pulses'))).length, 0);
});

test('creates products, missing categories (with their emoji) and search terms; a second upload skips them', opts, async () => {
    const token = await adminToken();
    await insertCategory('Snacks & Namkeen', 'snacks-namkeen');
    const rows = [
        productRow('Masala Peanuts', 'snacks namkeen'), // matched by slug → stored with the canonical name
        { ...productRow('Cold Coffee', 'Tea & Coffee'), option1Name: 'Pack Size', option1Value: '200 ml', netWeight: 200, netWeightUnit: 'ml' },
        { handle: 'cold-coffee', option1Value: '500 ml', sku: 'TST-COFFEE-500', sellingPrice: 180, mrp: 200, stock: 4, netWeight: 500, netWeightUnit: 'ml' }
    ];
    rows[1].handle = 'cold-coffee';
    // createCategories as a form field
    const form = new FormData();
    form.append('createCategories', 'true');
    form.append('file', new Blob([csvOf(rows)], { type: 'text/csv' }), 'p.csv');
    const raw = await fetch(`${api.baseUrl}/api/v1/product/bulk-upload`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: form });
    const res = { status: raw.status, body: (await raw.json()) as any };
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.message, '2 products created, 0 updated');
    const report = res.body.data;
    assert.equal(report.rows, 3);
    assert.deepEqual(report.categoriesCreated, ['Tea & Coffee']);
    assert.deepEqual(report.created.map((c: { name: string }) => c.name), ['Masala Peanuts', 'Cold Coffee']);
    assert.match(report.created[0].id, /^[0-9a-f]{24}$/);
    assert.equal(report.created[1].variants, 2);
    assert.deepEqual(report.created[1].rows, [3, 4]);

    const [cat] = await db.select().from(categories).where(eq(categories.slug, 'tea-coffee'));
    assert.equal(cat.name, 'Tea & Coffee');
    assert.equal(cat.emoji, '☕');

    const peanuts = await productByName('Masala Peanuts');
    assert.equal(peanuts._id, report.created[0].id);
    assert.equal(peanuts.category, 'Snacks & Namkeen');
    assert.equal(peanuts.subCategory, '');
    assert.equal(peanuts.ratingCount, 0);
    const coffee = await productByName('Cold Coffee');
    assert.equal(coffee.variants.length, 2);
    assert.equal(coffee.price, 100); // the default (first) variant's price
    assert.equal(coffee.stock, 14);
    assert.equal(coffee.searchName, 'cold coffee');
    assert.ok(coffee.searchSkuText.includes(normaliseSku('TST-COFFEE-500')));
    assert.ok(coffee.maxActiveVariantDiscount > 0);
    const terms = await termsOf(coffee._id);
    assert.ok(terms.includes('token:cold') && terms.includes('token:coffee'), terms.join());
    assert.ok(terms.includes(`sku:${normaliseSku('TST-COFFEE-500')}`), terms.join());

    // Same file again: both already in their category → skipped, nothing written
    const again = await upload(csvOf(rows), token, '?createCategories=true');
    assert.equal(again.status, 200);
    assert.equal(again.body.message, '0 products created, 0 updated, 2 skipped (already in the catalogue)');
    assert.equal(again.body.data.skipped[0].reason, 'Already in the catalogue');
    assert.equal((await db.select().from(products).where(inArray(products.name, ['Masala Peanuts', 'Cold Coffee']))).length, 2);
});

test('all or nothing: one invalid row and nothing is created', opts, async () => {
    const token = await adminToken();
    await insertCategory('Atomic Grains', 'atomic-grains');
    const csv = csvOf([
        productRow('Good Grain', 'Atomic Grains'),
        productRow('Bad Grain', 'Atomic Grains', { sellingPrice: 300, mrp: 200 })
    ]);
    const res = await upload(csv, token);
    assert.equal(res.status, 400);
    assert.match(res.body.message, /nothing was imported/);
    assert.ok(res.body.errors.some((e: { rows: number[]; product: string }) => e.rows[0] === 3 && e.product === 'Bad Grain'), JSON.stringify(res.body.errors));
    assert.equal(await productByName('Good Grain'), undefined);
});

test('SKUs must be unique within the file and across the catalogue', opts, async () => {
    const token = await adminToken();
    await insertCategory('Sku Things', 'sku-things');
    const inFile = await upload(csvOf([
        productRow('Sku One', 'Sku Things', { sku: 'DUP-1' }),
        productRow('Sku Two', 'Sku Things', { sku: 'dup-1' })
    ]), token);
    assert.equal(inFile.status, 400);
    assert.ok(inFile.body.errors.some((e: { message: string }) => /SKU "dup-1" is also used by Sku One in this file/.test(e.message)), JSON.stringify(inFile.body.errors));

    assert.equal((await upload(csvOf([productRow('Sku Owner', 'Sku Things', { sku: 'OWN-1' })]), token)).status, 200);
    const taken = await upload(csvOf([productRow('Sku Thief', 'Sku Things', { sku: 'own-1' })]), token);
    assert.equal(taken.status, 400);
    assert.ok(taken.body.errors.some((e: { message: string }) => /already used by "Sku Owner"/.test(e.message)), JSON.stringify(taken.body.errors));
    assert.equal(await productByName('Sku Thief'), undefined);
});

test('export → edit → upload updates the product; unchanged products are left alone', opts, async () => {
    const token = await adminToken();
    await insertCategory('Export Aisle', 'export-aisle');
    assert.equal((await upload(csvOf([
        productRow('Export Oats', 'Export Aisle', { sku: 'EXP-OATS' }),
        productRow('Export Bran', 'Export Aisle', { sku: 'EXP-BRAN' })
    ]), token)).status, 200);
    const before = await productByName('Export Oats');
    // Fields the CSV has no column for are kept on update
    const variants = before.variants.map((v) => ({ ...v, highlights: ['Kept highlight'] }));
    await db.update(products).set({ variants, subCategory: 'Rolled' }).where(eq(products._id, before._id));

    const exported = await exportCsv(token, `?category=${encodeURIComponent('export aisle')}`);
    assert.equal(exported.status, 200);
    assert.equal(exported.headers.get('x-export-count'), '2');
    assert.equal(exported.headers.get('x-export-skipped'), '0');
    assert.match(exported.headers.get('content-disposition') ?? '', /products-\d{4}-\d{2}-\d{2}\.csv/);
    const rows = rowsOf(exported.body);
    assert.deepEqual(rows.map((r) => r.name), ['Export Bran', 'Export Oats']); // sorted by name
    const oats = rows.find((r) => r.name === 'Export Oats')!;
    assert.equal(oats.productId, before._id);
    const stored = await productByName('Export Oats');
    assert.equal(oats.version, `v${stored.updatedAt.getTime()}`);

    // Unchanged file → unchanged
    const same = await upload(exported.body, token);
    assert.equal(same.status, 200);
    assert.equal(same.body.message, '0 products created, 0 updated, 2 unchanged');

    oats.sellingPrice = '95';
    oats.name = 'Export Rolled Oats';
    const edited = toCsv([HEADER, ...rows.map((r) => HEADER.map((k) => r[k] ?? ''))]);
    const res = await upload(edited, token);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.message, '0 products created, 1 updated, 1 unchanged');
    assert.equal(res.body.data.updated[0].id, before._id);
    assert.deepEqual(res.body.data.updated[0].changes.sort(), ['name', 'price', 'variants']);

    const after = (await db.select().from(products).where(eq(products._id, before._id)))[0];
    assert.equal(after.name, 'Export Rolled Oats');
    assert.equal(after.price, 95);
    assert.equal(after.variants[0].price, 95);
    assert.deepEqual(after.variants[0].highlights, ['Kept highlight']);
    assert.equal(after.subCategory, 'Rolled'); // same category: kept
    assert.equal(after.searchName, 'export rolled oats');
    assert.ok(after.updatedAt.getTime() > stored.updatedAt.getTime());
    assert.ok((await termsOf(before._id)).includes('token:rolled'));
    // The untouched product kept its version
    const bran = await productByName('Export Bran');
    assert.equal(`v${bran.updatedAt.getTime()}`, rows.find((r) => r.name === 'Export Bran')!.version);
});

test('a product that changed after the export is refused', opts, async () => {
    const token = await adminToken();
    await insertCategory('Stale Aisle', 'stale-aisle');
    assert.equal((await upload(csvOf([productRow('Stale Salt', 'Stale Aisle', { sku: 'STALE-1' })]), token)).status, 200);
    const exported = (await exportCsv(token, '?category=Stale%20Aisle')).body;
    await new Promise((r) => setTimeout(r, 5));
    const p = await productByName('Stale Salt');
    await db.update(products).set({ stock: 1 }).where(eq(products._id, p._id)); // e.g. an order
    const rows = rowsOf(exported);
    rows[0].stock = '50';
    const res = await upload(toCsv([HEADER, ...rows.map((r) => HEADER.map((k) => r[k] ?? ''))]), token);
    assert.equal(res.status, 400);
    assert.match(res.body.errors[0].message, /"Stale Salt" changed after this file was exported/);
    assert.equal((await productByName('Stale Salt')).stock, 1);
});

test('a productId this database lacks creates the product (with a note); an uppercase id still updates', opts, async () => {
    const token = await adminToken();
    await insertCategory('Id Aisle', 'id-aisle');
    const res = await upload(csvOf([productRow('Foreign Ghee', 'Id Aisle', { productId: newId() })]), token);
    assert.equal(res.status, 200);
    assert.match(res.body.data.created[0].note, /isn't in this database/);

    const rows = rowsOf((await exportCsv(token, '?category=Id%20Aisle')).body);
    rows[0].productId = rows[0].productId.toUpperCase();
    rows[0].stock = '77';
    const up = await upload(toCsv([HEADER, ...rows.map((r) => HEADER.map((k) => r[k] ?? ''))]), token);
    assert.equal(up.status, 200, JSON.stringify(up.body));
    assert.equal(up.body.data.updated.length, 1);
    assert.equal((await productByName('Foreign Ghee')).stock, 77);
});

test('two uploads of the same edit at once: one updates, the other is refused', opts, async () => {
    const token = await adminToken();
    await insertCategory('Race Aisle', 'race-aisle');
    assert.equal((await upload(csvOf([productRow('Race Rice', 'Race Aisle', { sku: 'RACE-1' })]), token)).status, 200);
    const rows = rowsOf((await exportCsv(token, '?category=Race%20Aisle')).body);
    const versions = ['11', '22', '33', '44'];
    const results = await Promise.all(versions.map((stock) => {
        const copy: Record<string, string>[] = rows.map((r) => ({ ...r, stock }));
        return upload(toCsv([HEADER, ...copy.map((r) => HEADER.map((k) => r[k] ?? ''))]), token);
    }));
    const ok = results.filter((r) => r.status === 200);
    assert.equal(ok.length, 1, JSON.stringify(results.map((r) => [r.status, r.body.message])));
    for (const r of results.filter((x) => x.status !== 200)) {
        assert.ok([400, 409].includes(r.status), String(r.status));
        assert.match(r.body.message, /changed (after this file was exported|while the import was running)/);
    }
    const final = await productByName('Race Rice');
    assert.ok(versions.includes(String(final.stock)));
    const winner = versions[results.findIndex((r) => r.status === 200)];
    assert.equal(String(final.stock), winner);
});

test('moving a product to another category clears its sub-category', opts, async () => {
    const token = await adminToken();
    await insertCategory('Move From', 'move-from');
    await insertCategory('Move To', 'move-to');
    assert.equal((await upload(csvOf([productRow('Moving Millet', 'Move From', { sku: 'MOVE-1' })]), token)).status, 200);
    const p = await productByName('Moving Millet');
    await db.update(products).set({ subCategory: 'Whole' }).where(eq(products._id, p._id));
    const rows = rowsOf((await exportCsv(token, '?category=Move%20From')).body);
    rows[0].category = 'move-to';
    const res = await upload(toCsv([HEADER, ...rows.map((r) => HEADER.map((k) => r[k] ?? ''))]), token);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const after = await productByName('Moving Millet');
    assert.equal(after.category, 'Move To');
    assert.equal(after.subCategory, '');
});
