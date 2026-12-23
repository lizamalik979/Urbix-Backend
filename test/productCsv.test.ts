import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseCsv, toCsv, csvToProducts, packLabel, templateCsv, placeholderImageUrl, isPlaceholderImageUrl, productsToCsv, fixHsn, exportVersion, CSV_COLUMNS, type ExportableProduct } from '../src/utils/productCsv.js';
import { resolveVariants } from '../src/utils/productVariants.js';

const header = 'handle,name,category,sellingPrice,mrp,stock,netWeight,netWeightUnit,option1Value,option2Name,option2Value,images,variantImages,isDefault,ingredients';
const csv = (...rows: string[]) => [header, ...rows].join('\n');

describe('parseCsv', () => {
    test('handles quotes, escaped quotes, commas and new lines inside fields, CRLF and a BOM', () => {
        const rows = parseCsv('﻿a,b,c\r\n"x, y","say ""hi""","line1\nline2"\r\n\r\nlast,,\n');
        assert.deepEqual(rows.map((r) => r.cells), [['a', 'b', 'c'], ['x, y', 'say "hi"', 'line1\nline2'], ['last', '', '']]);
        assert.deepEqual(rows.map((r) => r.line), [1, 2, 5]);
    });

    test('rejects an unclosed quote', () => {
        assert.throws(() => parseCsv('a,b\n"open,1\n'), /never closed/);
    });

    test('toCsv round-trips through parseCsv and neutralises spreadsheet formulas', () => {
        const rows = [['a,b', 'q"uote', 'multi\nline', '=HYPERLINK("x")', '-5', '']];
        assert.deepEqual(parseCsv(toCsv(rows))[0].cells, ['a,b', 'q"uote', 'multi\nline', '\'=HYPERLINK("x")', '-5', '']);
    });
});

describe('packLabel', () => {
    test('formats pack sizes without dots', () => {
        assert.equal(packLabel('500', 'g'), '500 g');
        assert.equal(packLabel('1.5', 'kg'), '1500 g');
        assert.equal(packLabel('2.5', 'g'), '2,5 g');
        assert.equal(packLabel('', 'g'), '');
    });
});

describe('csvToProducts', () => {
    test('groups rows by handle into one product with a variant per row', () => {
        const { products, errors } = csvToProducts(csv(
            'rice,Basmati Rice,Staples,149,175,10,1,kg,,,,,,,Rice',
            'other,Salt,Staples,20,,5,1,kg,,,,,,,',
            'rice,,,699,825,4,5,kg,,,,,,,'
        ));
        assert.deepEqual(errors, []);
        assert.equal(products.length, 2);
        const rice = products[0];
        assert.deepEqual(rice.rows, [2, 4]);
        assert.deepEqual(rice.input.attributes, [{ name: 'Pack Size', values: ['1 kg', '5 kg'] }]);
        assert.equal(rice.input.variants.length, 2);
        assert.equal(rice.input.variants[0].isDefault, true);
        assert.equal(rice.input.variants[1].isDefault, false);
        assert.deepEqual(rice.input.specifications.ingredients, ['Rice']);
        assert.equal(rice.placeholderImages, true);
        assert.ok(isPlaceholderImageUrl(rice.input.images[0]));
    });

    test('a second option, explicit default and variant photos', () => {
        const { products, errors } = csvToProducts(csv(
            'chips,Chips,Snacks,30,30,5,50,g,50 g,Flavour,Salted,,https://x.test/salted.jpg,,',
            'chips,,,30,30,5,50,g,50 g,,Masala,,https://x.test/masala.jpg,true,'
        ));
        assert.deepEqual(errors, []);
        const p = products[0];
        assert.deepEqual(p.input.attributes, [{ name: 'Pack Size', values: ['50 g'] }, { name: 'Flavour', values: ['Salted', 'Masala'] }]);
        assert.deepEqual(p.input.images, ['https://x.test/salted.jpg', 'https://x.test/masala.jpg']);
        assert.equal(p.placeholderImages, false);
        assert.deepEqual(p.input.variants.map((v) => v.isDefault), [false, true]);
        assert.deepEqual(p.input.variants[1].optionValues, { 'Pack Size': '50 g', Flavour: 'Masala' });
    });

    test('a single row without options or pack weight is a simple product; variant-only fields need a variant', () => {
        const { products } = csvToProducts(csv('gift,Gift Box,Hampers,999,,3,,,,,,,,,'));
        assert.deepEqual(products[0].input.attributes, []);
        assert.deepEqual(products[0].input.variants, []);
        assert.equal(products[0].input.price, '999');
        assert.equal(products[0].input.stock, '3');
        const { errors } = csvToProducts(csv('gift,Gift Box,Hampers,999,1200,3,,,,,,,,,'));
        assert.match(errors[0].message, /mrp needs a variant/);
    });

    test('a third option, and HSN codes that a spreadsheet stripped of their leading 0', () => {
        const text = 'name,category,sellingPrice,option1Value,option2Name,option2Value,option3Name,option3Value,hsnCode\n' +
            'Tea,Drinks,10,100 g,Type,Green,Pack,Box,902\nTea,Drinks,12,100 g,Type,Green,Pack,Tin,90230\n';
        const { products, errors } = csvToProducts(text);
        assert.deepEqual(errors, []);
        assert.deepEqual(products[0].input.attributes.map((a) => a.name), ['Pack Size', 'Type', 'Pack']);
        assert.deepEqual(products[0].input.variants.map((v) => v.hsnCode), ['0902', '090230']);
        assert.equal(fixHsn('1006'), '1006');
    });

    test('productId and version are checked, with a hint when a spreadsheet mangled them', () => {
        const head = 'productId,version,name,category,sellingPrice,sku\n';
        assert.equal(csvToProducts(head + '675a1b2c3d4e5f6a7b8c9d0e,v1765790430123,Tea,Drinks,10,\n').products[0].version, 1765790430123);
        assert.match(csvToProducts(head + '6.75E+23,,Tea,Drinks,10,\n').errors[0].message, /turned it into a number/);
        assert.match(csvToProducts(head + ',v123,Tea,Drinks,10,\n').errors[0].message, /version/);
        assert.match(csvToProducts('name,category,sellingPrice,netWeight,sku\nTea,Drinks,10,100,8.90123E+12\n').errors[0].message, /sku .* turned into a number/);
    });

    test('reports header and row problems with spreadsheet row numbers', () => {
        assert.match(csvToProducts('name,category,price\nA,B,1').errors[0].message, /missing column: sellingPrice; unknown column: price/);
        const { errors } = csvToProducts(csv(
            'a,A,Cat,10,,1,,,,,,,,,',
            'a,A,Other,12,,1,,,,,,,,,',
            'b,B,Cat,10,,1,100,g,,,,,,maybe,'
        ));
        assert.deepEqual(errors.map((e) => e.rows), [[3], [2], [3], [4]]);
        assert.match(errors[0].message, /"category" is "Other" here but "Cat"/);
        assert.match(errors[1].message, /option1Value is required/);
        assert.match(errors[3].message, /isDefault must be true or false/);
    });

    test('column names are matched loosely ("Selling Price", "SKU")', () => {
        const { products, errors } = csvToProducts('Name,Category,Selling Price,SKU,Net Weight\nTea,Drinks,120,T-1,250\n');
        assert.deepEqual(errors, []);
        assert.equal(products[0].input.variants[0].sku, 'T-1');
    });
});

describe('templates and samples', () => {
    const variantsAreValid = (text: string) => {
        const { products, errors } = csvToProducts(text);
        assert.deepEqual(errors, []);
        for (const p of products) {
            const { issues } = resolveVariants(p.input.variants, p.input.attributes, p.input.images);
            assert.deepEqual(issues, [], `${p.handle}: ${JSON.stringify(issues)}`);
        }
        return products;
    };

    test('the template has every column and valid example rows', () => {
        const text = templateCsv();
        assert.deepEqual(parseCsv(text)[0].cells, CSV_COLUMNS.map((c) => c.key));
        assert.equal(variantsAreValid(text).length, 2);
    });

    test('the dummy food catalogue is valid, with dummy SKUs that are unique', () => {
        const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../samples/dummy-food-products.csv');
        const products = variantsAreValid(fs.readFileSync(file, 'utf8'));
        assert.ok(products.length >= 30);
        const skus = products.flatMap((p) => p.input.variants.map((v) => String(v.sku)));
        assert.ok(skus.every((s) => s.startsWith('DMY-')));
        assert.equal(new Set(skus).size, skus.length);
        assert.ok(products.every((p) => p.placeholderImages));
    });

    test('placeholder URLs are stable per category and encode the name', () => {
        const url = placeholderImageUrl('Toor Dal & Rice', 'Pulses');
        assert.equal(url, placeholderImageUrl('Toor Dal & Rice', 'pulses'));
        assert.match(url, /^https:\/\/placehold\.co\/800x800\/[0-9A-F]{6}\/[0-9A-F]{6}\/png\?text=Toor%20Dal%20%26%20Rice/);
    });
});

describe('productsToCsv (export)', () => {
    const cover = 'https://cdn.test/cover.jpg';
    const variant = (over: Record<string, unknown>) => ({
        options: [{ name: 'Pack Size', value: '250 g' }], label: '250 g', title: '250 g', sku: '', barcode: '', status: 'active',
        isDefault: false, position: 0, images: [cover], price: 100, mrp: 120, costPrice: null, discountPercent: 17, gstRate: 5,
        hsnCode: '0902', priceIncludesTax: true, stock: 10, netWeight: 250, netWeightUnit: 'g',
        nutrition: { energyKcal: 1, protein: null, carbohydrates: null, sugar: null, fat: null, saturatedFat: null, sodium: null },
        ...over
    });
    const products: ExportableProduct[] = [
        {
            _id: '675a1b2c3d4e5f6a7b8c9d0e', name: 'Assam Tea', category: 'Drinks', description: 'Strong, "malty" tea,\nfrom Assam',
            price: 100, stock: 30, discount: 0, bestseller: true, image: [cover, 'https://cdn.test/back.jpg'],
            attributes: [{ name: 'Pack Size', values: ['250 g', '500 g'] }],
            variants: [
                variant({ isDefault: true, sku: 'TEA-250' }),
                variant({ options: [{ name: 'Pack Size', value: '500 g' }], label: '500 g', sku: 'TEA-500', price: 190, mrp: 220, stock: 20, netWeight: 500, images: ['https://cdn.test/back.jpg'] })
            ],
            specifications: { weight: 250, weightUnit: 'g', servings: '', shelfLife: '18 months', ingredients: ['Black tea'], benefits: ['Strong', 'Malty'] },
            updatedAt: new Date('2026-12-15T10:00:00.123Z')
        },
        { _id: '675a1b2c3d4e5f6a7b8c9d0f', name: '-Salted Chips', category: 'Snacks', price: 50, stock: 40, discount: 10, image: [cover], updatedAt: '2026-12-01T00:00:00.000Z' },
        { _id: '675a1b2c3d4e5f6a7b8c9d10', name: 'Old Tee', category: 'Fashion', price: 300, image: [cover], sizes: ['S', 'M'], attributes: [{ name: 'Size', values: ['S', 'M'] }] }
    ];

    test('exports products in the upload format, and uploading it reads back the same data', () => {
        const { csv: text, exported, skipped } = productsToCsv(products);
        assert.equal(exported, 2);
        assert.deepEqual(skipped, ['Old Tee']); // old per-size product without variants: no CSV form
        const { products: back, errors } = csvToProducts(text);
        assert.deepEqual(errors, []);
        const [tea, chips] = back;

        assert.equal(tea.productId, '675a1b2c3d4e5f6a7b8c9d0e');
        assert.equal(tea.version, new Date('2026-12-15T10:00:00.123Z').getTime());
        assert.equal(tea.input.description, 'Strong, "malty" tea,\nfrom Assam');
        assert.deepEqual(tea.input.images, [cover, 'https://cdn.test/back.jpg']);
        assert.deepEqual(tea.input.attributes, [{ name: 'Pack Size', values: ['250 g', '500 g'] }]);
        assert.deepEqual(tea.input.specifications.benefits, ['Strong', 'Malty']);
        assert.deepEqual(tea.input.variants.map((v) => [v.sku, v.sellingPrice, v.mrp, v.stock, v.isDefault, v.hsnCode]),
            [['TEA-250', '100', '120', '10', true, '0902'], ['TEA-500', '190', '220', '20', false, '0902']]);
        assert.deepEqual(tea.input.variants.map((v) => v.images), [[cover], ['https://cdn.test/back.jpg']]);
        assert.equal((tea.input.variants[0].nutrition as Record<string, string>).energyKcal, '1');
        assert.equal(tea.placeholderImages, false);

        // A simple product stays simple, and a name that looks like a formula survives the spreadsheet guard
        assert.equal(chips.input.name, '-Salted Chips');
        assert.deepEqual(chips.input.variants, []);
        assert.equal(chips.input.price, '50');
        assert.equal(chips.input.discount, '10');

        const { issues } = resolveVariants(tea.input.variants, tea.input.attributes, tea.input.images);
        assert.deepEqual(issues, []);
    });

    test('exportVersion is text a spreadsheet leaves alone', () => {
        assert.equal(exportVersion(new Date(1765790430123)), 'v1765790430123');
        assert.equal(exportVersion(null), '');
    });
});
