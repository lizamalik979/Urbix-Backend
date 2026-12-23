import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { generateDummyCatalog, toCsvParts } from '../src/utils/dummyCatalog.js';
import { csvToProducts, MAX_IMPORT_ROWS } from '../src/utils/productCsv.js';
import { resolveVariants } from '../src/utils/productVariants.js';

describe('dummy catalogue generator', () => {
    const catalog = generateDummyCatalog({ count: 1200, seed: 42 });
    const parts = toCsvParts(catalog, 1000);

    test('every part is a valid import file within the row and size limits', () => {
        let products = 0;
        for (const part of parts) {
            assert.ok(part.rows <= 1000);
            assert.ok(Buffer.byteLength(part.csv) < 2 * 1024 * 1024);
            const parsed = csvToProducts(part.csv);
            assert.deepEqual(parsed.errors, []);
            for (const p of parsed.products) {
                const { issues } = resolveVariants(p.input.variants, p.input.attributes, p.input.images);
                assert.deepEqual(issues, [], `${p.handle}: ${JSON.stringify(issues)}`);
            }
            products += parsed.products.length;
        }
        assert.equal(products, 1200);
    });

    test('names (per category), handles and SKUs are unique, and every SKU is a DMY- SKU', () => {
        const products = parts.flatMap((p) => csvToProducts(p.csv).products);
        const names = new Set(products.map((p) => `${p.input.category}|${p.input.name.toLowerCase()}`));
        assert.equal(names.size, products.length);
        const skus = products.flatMap((p) => p.input.variants.map((v) => String(v.sku)));
        assert.equal(new Set(skus.map((s) => s.toLowerCase())).size, skus.length);
        assert.ok(skus.every((s) => s.startsWith('DMY-')));
    });

    test('is deterministic for a seed and different across seeds', () => {
        assert.equal(toCsvParts(generateDummyCatalog({ count: 1200, seed: 42 }), 1000)[0].csv, parts[0].csv);
        assert.notEqual(toCsvParts(generateDummyCatalog({ count: 1200, seed: 7 }), 1000)[0].csv, parts[0].csv);
    });

    test('rejects counts beyond what the item and brand lists can make', () => {
        assert.throws(() => generateDummyCatalog({ count: catalog.poolSize + 1 }), /count must be between/);
    });

    test('defaults to files the import accepts', () => {
        assert.ok(toCsvParts(catalog).every((p) => p.rows <= MAX_IMPORT_ROWS));
    });
});
