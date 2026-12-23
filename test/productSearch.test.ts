import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { SQL } from 'drizzle-orm';
import { MySqlDialect } from 'drizzle-orm/mysql-core';
import {
    SEARCH_VERSION,
    catalogSearchFilter,
    cleanSearchQuery,
    escapeLike,
    fullTextQuery,
    looksLikeSku,
    normaliseText,
    productSearchFields,
    searchRankSql
} from '../src/utils/productSearch.js';

// What these conditions select is checked against a database in test/db/productsList.test.ts
const dialect = new MySqlDialect();
const render = (condition: SQL | null) => {
    if (!condition) return null;
    const { sql, params } = dialect.sqlToQuery(condition);
    return { sql, params };
};

describe('normaliseText', () => {
    test('lower-cases, drops apostrophes and accents, splits on punctuation', () => {
        assert.equal(normaliseText("Nanima's Harvest Orange"), 'nanimas harvest orange');
        assert.equal(normaliseText('  Crème-Brûlée  (500g) '), 'creme brulee 500g');
        assert.equal(normaliseText('Kala_Khatta/Candies'), 'kala khatta candies');
    });

    test('keeps other scripts, including their vowel signs', () => {
        assert.equal(normaliseText('मूंग दाल'), 'मूंग दाल');
    });

    test('non-strings are empty', () => {
        assert.equal(normaliseText(undefined), '');
        assert.equal(normaliseText(42), '');
    });
});

describe('productSearchFields', () => {
    test('distinct name words and upper-cased SKUs', () => {
        const fields = productSearchFields('Hill Harvest Agra Petha Harvest', [
            { sku: ' dmy-swt-01199-500g ' },
            { sku: 'DMY-SWT-01199-500G' },
            { sku: '' },
            {},
            null
        ]);
        assert.deepEqual(fields, {
            v: SEARCH_VERSION,
            name: 'hill harvest agra petha harvest',
            tokens: ['hill', 'harvest', 'agra', 'petha'],
            skus: ['DMY-SWT-01199-500G'],
            skuText: 'DMY-SWT-01199-500G'
        });
    });

    test('missing name and variants', () => {
        assert.deepEqual(productSearchFields(undefined, undefined), { v: SEARCH_VERSION, name: '', tokens: [], skus: [], skuText: '' });
    });
});

describe('cleanSearchQuery / looksLikeSku', () => {
    test('trims, collapses spaces and caps the length', () => {
        assert.equal(cleanSearchQuery('  hill   harvest \n'), 'hill harvest');
        assert.equal(cleanSearchQuery('x'.repeat(150)).length, 100);
        assert.equal(cleanSearchQuery(['a']), '');
    });

    test('one word with a digit looks like a SKU', () => {
        assert.equal(looksLikeSku('DMY-SWT-01199-500G'), true);
        assert.equal(looksLikeSku('01199'), true);
        assert.equal(looksLikeSku('harvest'), false);
        assert.equal(looksLikeSku('dmy 01199'), false);
        assert.equal(looksLikeSku('-01199'), false);
    });
});

describe('catalogSearchFilter', () => {
    test('every word must start a name word or be part of a SKU', () => {
        const { sql, params } = render(catalogSearchFilter('village harv'))!;
        assert.deepEqual(params, ['token', 'village%', '%VILLAGE%', 'token', 'harv%', '%HARV%']);
        assert.equal((sql.match(/ or /g) ?? []).length, 2);
        assert.match(sql, /`product_search_terms`\.`value` LIKE \?/);
        assert.match(sql, /`products`\.`search_sku_text` COLLATE utf8mb4_bin LIKE \?/);
    });

    test('a hyphenated word needs each part in the name, or the whole of it in a SKU', () => {
        assert.deepEqual(render(catalogSearchFilter('dmy-swt-01199'))!.params, [
            'token', 'dmy%', 'token', 'swt%', 'token', '01199%', '%DMY-SWT-01199%'
        ]);
    });

    test('LIKE wildcards are escaped', () => {
        assert.equal(escapeLike('50%_off\\'), '50\\%\\_off\\\\');
        assert.deepEqual(render(catalogSearchFilter('a_b%'))!.params.at(-1), '%A\\_B\\%%');
    });

    test('repeated words are matched once', () => {
        assert.equal(render(catalogSearchFilter('dal dal'))!.params.length, 3);
    });

    test('nothing searchable is null', () => {
        assert.equal(catalogSearchFilter('!!! ---'), null);
        assert.equal(catalogSearchFilter(''), null);
    });
});

describe('searchRankSql', () => {
    test('ranks SKU, then name matches, then the rest', () => {
        const { sql, params } = render(searchRankSql("Nanima's Harvest"))!;
        assert.deepEqual(sql.match(/THEN \d/g), ['THEN 0', 'THEN 1', 'THEN 2', 'THEN 3', 'THEN 4']);
        assert.match(sql, /ELSE 5 END/);
        assert.deepEqual(params, [
            'sku', "NANIMA'S HARVEST", 'sku', "NANIMA'S HARVEST%", 'nanimas harvest', 'nanimas harvest%', '% nanimas harvest%'
        ]);
    });

    test('a query with no name words only ranks by SKU', () => {
        const { sql } = render(searchRankSql('---'))!;
        assert.deepEqual(sql.match(/THEN \d/g), ['THEN 0', 'THEN 1']);
    });
});

describe('fullTextQuery', () => {
    test('words are prefix alternatives; plurals also match their singular', () => {
        assert.equal(fullTextQuery('Choco chips'), 'choco* chips* chip*');
        assert.equal(fullTextQuery('candies boxes glass'), 'candies* candy* boxes* box* glass*');
    });

    test('punctuation and apostrophes split words', () => {
        assert.equal(fullTextQuery("Nanima's peri-peri (500g)!"), 'nanima* peri* 500g*');
    });

    test('phrases are required, -word excludes', () => {
        assert.equal(fullTextQuery('"Green Tea" honey -sugar'), '+"green tea" honey* -sugar');
    });

    test('operators in the input are not passed through', () => {
        assert.equal(fullTextQuery('+tea* ~milk <x> @3 (oat)'), 'tea* milk* oat*');
    });

    test('stop words and one-letter words are dropped; nothing left is null', () => {
        assert.equal(fullTextQuery('the best of tea'), 'best* tea*');
        assert.equal(fullTextQuery('a the of'), null);
        assert.equal(fullTextQuery('!!!'), null);
        assert.equal(fullTextQuery('-tea'), null);
    });
});
