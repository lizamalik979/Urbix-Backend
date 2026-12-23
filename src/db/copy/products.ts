/**
 * Copy area "products": MongoDB `products` → MySQL `products` and `product_search_terms`.
 * See framework.ts for the rules. Transforms are pure functions exported for tests (test/copyProducts.test.ts,
 * test/db/copyProducts.test.ts).
 *
 * The JSON columns hold what the API returns for a product today (a hydrated Mongoose document's toObject):
 * the stored value, with the model's defaults filled in for fields a document doesn't have, nested `_id`s (none
 * exist: every sub-schema has `_id: false`) kept as hex text, and `sizeStock` (a Map) as a plain object. Fields
 * the model doesn't know about are kept inside nested objects (Mongoose returns them too); an unknown top-level
 * field has no column and is reported.
 *
 * The derived columns (search_*, max_active_variant_discount) and the search terms are recomputed with
 * utils/productSearch.ts, as the model's pre-validate hook does on every write; the stored `search`
 * sub-document is only compared, and a stale or missing one is reported as 'fixed'.
 */
import { sql, type SQL } from 'drizzle-orm';
import type { CopyArea, IssueLog, SourceDocument } from './framework.js';
import { dateOf, fits, intOf, numberOf, placeOf, plainJson, requiredIdOf, textOf, timestampsOf, type Place } from './fields.js';
import { products, productSearchTerms, type NewProductRow } from '../schema/products.js';
import type { Executor } from '../tx.js';
import { productSearchFields, type ProductSearchFields } from '../../utils/productSearch.js';

export type NewProductSearchTermRow = typeof productSearchTerms.$inferInsert;

const PRODUCTS = 'products';
const TERMS = 'product_search_terms';
const COLLECTION = 'products';

/** Column sizes (src/db/schema/products.ts). */
const NAME_MAX = 200;
const CATEGORY_MAX = 200;
const SUB_CATEGORY_MAX = 100;
const SEARCH_NAME_MAX = 400;
const TERM_MAX = 255;
/** A TEXT column holds 65,535 bytes. */
const TEXT_MAX_BYTES = 65_535;

/** Top-level fields of the old model. `search` is recomputed, `__v` is Mongoose bookkeeping. */
const KNOWN_FIELDS = new Set([
    '_id', 'name', 'description', 'price', 'image', 'category', 'subCategory', 'attributes', 'variantImages',
    'variantPrices', 'variants', 'specifications', 'sizes', 'stock', 'sizeStock', 'bestseller', 'date', 'discount',
    'ratingAverage', 'ratingCount', 'search', 'createdAt', 'updatedAt', '__v',
]);

// ---- Shape checks for nested values ----

type FieldType = 'string' | 'number' | 'number?' | 'boolean' | 'array' | 'object' | { enum: readonly unknown[] };

const typeOk = (type: FieldType, value: unknown): boolean => {
    if (typeof type === 'object') return type.enum.includes(value);
    switch (type) {
        case 'string':
            return typeof value === 'string';
        case 'number':
            return typeof value === 'number' && Number.isFinite(value);
        case 'number?':
            return value === null || (typeof value === 'number' && Number.isFinite(value));
        case 'boolean':
            return typeof value === 'boolean';
        case 'array':
            return Array.isArray(value);
        case 'object':
            return isPlainObject(value);
    }
};

const describe = (type: FieldType): string =>
    typeof type === 'object' ? `one of ${type.enum.map((v) => JSON.stringify(v)).join(', ')}` : type === 'number?' ? 'a number or null' : `a ${type}`;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date) &&
    (value as { _bsontype?: unknown })._bsontype === undefined;

const UNITS = ['g', 'kg', 'ml', 'l', 'pcs'] as const;

/** A sub-schema: each field's type and default, in the model's order. */
type SubSchema = ReadonlyArray<readonly [key: string, type: FieldType, defaultValue: () => unknown]>;

const DIMENSIONS: SubSchema = [
    ['length', 'number?', () => null],
    ['width', 'number?', () => null],
    ['height', 'number?', () => null],
];

const NUTRITION: SubSchema = [
    ['energyKcal', 'number?', () => null],
    ['protein', 'number?', () => null],
    ['carbohydrates', 'number?', () => null],
    ['sugar', 'number?', () => null],
    ['fat', 'number?', () => null],
    ['saturatedFat', 'number?', () => null],
    ['sodium', 'number?', () => null],
];

const VARIANT: SubSchema = [
    ['options', 'array', () => []],
    ['label', 'string', () => ''],
    ['title', 'string', () => ''],
    ['sku', 'string', () => ''],
    ['barcode', 'string', () => ''],
    ['status', { enum: ['active', 'draft', 'hidden'] }, () => 'active'],
    ['isDefault', 'boolean', () => false],
    ['position', 'number', () => 0],
    ['images', 'array', () => []],
    ['price', 'number?', () => null],
    ['mrp', 'number?', () => null],
    ['costPrice', 'number?', () => null],
    ['discountPercent', 'number', () => 0],
    ['gstRate', { enum: [0, 5, 12, 18, 28, null] }, () => null],
    ['hsnCode', 'string', () => ''],
    ['priceIncludesTax', 'boolean', () => true],
    ['stock', 'number', () => 0],
    ['lowStockThreshold', 'number', () => 5],
    ['trackInventory', 'boolean', () => true],
    ['allowBackorder', 'boolean', () => false],
    ['minOrderQty', 'number', () => 1],
    ['maxOrderQty', 'number?', () => null],
    ['warehouse', 'string', () => ''],
    ['netWeight', 'number?', () => null],
    ['netWeightUnit', { enum: UNITS }, () => 'g'],
    ['shippingWeight', 'number?', () => null],
    ['dimensions', 'object', () => ({})],
    ['packSize', 'number?', () => null],
    ['shortDescription', 'string', () => ''],
    ['highlights', 'array', () => []],
    ['specs', 'array', () => []],
    ['nutrition', 'object', () => ({})],
];

const SPECIFICATIONS: SubSchema = [
    ['weight', 'number?', () => null],
    ['weightUnit', { enum: UNITS }, () => 'g'],
    ['servings', 'string', () => ''],
    ['shelfLife', 'string', () => ''],
    ['ingredients', 'array', () => []],
    ['benefits', 'array', () => []],
];

/** Sub-schemas nested inside a sub-schema's object fields. */
const NESTED: Record<string, SubSchema> = { dimensions: DIMENSIONS, nutrition: NUTRITION };

/**
 * A nested object as the API returns it: the model's fields in order (stored value, or the default when the
 * document lacks it), then any other stored fields. Values of the wrong type are reported and kept as they are.
 */
const withDefaults = (place: Place, path: string, schema: SubSchema, value: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [key, type, defaultValue] of schema) {
        const stored = value[key];
        if (stored === undefined) {
            out[key] = NESTED[key] ? withDefaults(place, `${path}.${key}`, NESTED[key], {}) : defaultValue();
            continue;
        }
        if (!typeOk(type, stored)) {
            place.issues.add('error', place.table, place.at, `${path}.${key}: ${JSON.stringify(plainJson(stored))} is not ${describe(type)}`);
        }
        out[key] = NESTED[key] && isPlainObject(stored) ? withDefaults(place, `${path}.${key}`, NESTED[key], stored) : plainJson(stored);
    }
    for (const [key, stored] of Object.entries(value)) {
        if (!(key in out) && key !== '__v') out[key] = plainJson(stored);
    }
    return out;
};

/** An array field of the product: absent → [], anything but an array is reported (and stored as []). */
const arrayOf = (place: Place, field: string, value: unknown): unknown[] => {
    if (value === undefined || value === null) return [];
    if (Array.isArray(value)) return value;
    place.issues.add('error', place.table, place.at, `${field}: ${JSON.stringify(plainJson(value))} is not an array`);
    return [];
};

/** Each element must be an object whose listed fields have the given types; elements are copied as they are. */
const objectsOf = (place: Place, field: string, value: unknown, shape: Record<string, FieldType>): unknown[] =>
    arrayOf(place, field, value).map((item, i) => {
        if (!isPlainObject(item)) {
            place.issues.add('error', place.table, place.at, `${field}[${i}]: ${JSON.stringify(plainJson(item))} is not an object`);
        } else {
            for (const [key, type] of Object.entries(shape)) {
                if (!typeOk(type, item[key])) {
                    place.issues.add('error', place.table, place.at, `${field}[${i}].${key}: ${JSON.stringify(plainJson(item[key]) ?? null)} is not ${describe(type)}`);
                }
            }
        }
        return plainJson(item);
    });

/** `attributes`: [{ name, values: [string] }]. */
export const attributesOf = (place: Place, value: unknown): unknown[] => {
    const list = objectsOf(place, 'attributes', value, { name: 'string', values: 'array' });
    list.forEach((attr, i) => {
        const values = (attr as { values?: unknown }).values;
        if (Array.isArray(values) && values.some((v) => typeof v !== 'string')) {
            place.issues.add('error', place.table, place.at, `attributes[${i}].values: not every value is a string`);
        }
    });
    return list;
};

/** `variants`, each with the model's defaults filled in. */
export const variantsOf = (place: Place, value: unknown): Record<string, unknown>[] =>
    arrayOf(place, 'variants', value).map((variant, i) => {
        if (isPlainObject(variant)) return withDefaults(place, `variants[${i}]`, VARIANT, variant);
        place.issues.add('error', place.table, place.at, `variants[${i}]: ${JSON.stringify(plainJson(variant))} is not an object`);
        return withDefaults(place, `variants[${i}]`, VARIANT, {});
    });

/** `specifications`, with the model's defaults (absent → all defaults, as Mongoose returns it). */
export const specificationsOf = (place: Place, value: unknown): Record<string, unknown> => {
    if (value === undefined) return withDefaults(place, 'specifications', SPECIFICATIONS, {});
    if (value === null) {
        place.issues.add('fixed', place.table, place.at, 'specifications: null replaced by the defaults');
        return withDefaults(place, 'specifications', SPECIFICATIONS, {});
    }
    if (!isPlainObject(value)) {
        place.issues.add('error', place.table, place.at, `specifications: ${JSON.stringify(plainJson(value))} is not an object`);
        return withDefaults(place, 'specifications', SPECIFICATIONS, {});
    }
    return withDefaults(place, 'specifications', SPECIFICATIONS, value);
};

/** `image`: required; URLs, or `{ src }` objects on older records. A lone value is wrapped, as Mongoose casts it. */
export const imagesOf = (place: Place, value: unknown): unknown[] => {
    if (value === undefined || value === null) {
        place.issues.add('error', place.table, place.at, 'image is missing');
        return [];
    }
    let list: unknown[];
    if (Array.isArray(value)) list = value;
    else {
        list = [value];
        place.issues.add('fixed', place.table, place.at, 'image: a single value, stored as a one-element list');
    }
    list.forEach((image, i) => {
        if (typeof image !== 'string' && !isPlainObject(image)) {
            place.issues.add('error', place.table, place.at, `image[${i}]: ${JSON.stringify(plainJson(image))} is neither a URL nor an object`);
        }
    });
    return list.map(plainJson);
};

/** `sizeStock` (a Map of numbers) as a plain object. */
export const sizeStockOf = (place: Place, value: unknown): Record<string, number> => {
    if (value === undefined || value === null) return {};
    const entries = value instanceof Map ? [...value.entries()] : isPlainObject(value) ? Object.entries(value) : null;
    if (!entries) {
        place.issues.add('error', place.table, place.at, `sizeStock: ${JSON.stringify(plainJson(value))} is not a map`);
        return {};
    }
    const out: Record<string, number> = {};
    for (const [size, qty] of entries) out[String(size)] = numberOf(place, `sizeStock.${String(size)}`, qty, 0);
    return out;
};

/** `date`: epoch milliseconds (a Date on a legacy record is converted, as Mongoose's Number cast does). */
export const dateMsOf = (place: Place, value: unknown): number => {
    if (value === undefined || value === null || value === '') {
        place.issues.add('error', place.table, place.at, 'date is missing');
        return 0;
    }
    if (value instanceof Date) {
        const d = dateOf(place, 'date', value);
        place.issues.add('fixed', place.table, place.at, 'date: a Date, stored as epoch milliseconds');
        return d ? d.getTime() : 0;
    }
    return intOf(place, 'date', value, 0);
};

/** Highest discountPercent among active variants (0 without any): the "discount at least x%" filter's variant branch. */
export const maxActiveVariantDiscount = (variants: ReadonlyArray<Record<string, unknown>>): number => {
    let max = 0;
    for (const v of variants) {
        if (v.status === 'active' && typeof v.discountPercent === 'number' && v.discountPercent > max) max = v.discountPercent;
    }
    return max;
};

/** The product's search terms: one row per name token and per SKU, de-duplicated on the table's key. */
export const searchTermsOf = (place: Place, productId: string, fields: ProductSearchFields): NewProductSearchTermRow[] => {
    const terms: NewProductSearchTermRow[] = [];
    const seen = new Set<string>();
    const termPlace: Place = { ...place, table: TERMS };
    const add = (kind: 'token' | 'sku', values: readonly string[]) => {
        for (const value of values) {
            if (!value) continue;
            const key = `${kind}\u0000${value}`;
            if (seen.has(key)) continue;
            seen.add(key);
            fits(termPlace, `search ${kind} ${JSON.stringify(value.slice(0, 40))}`, value, TERM_MAX);
            terms.push({ productId, kind, value });
        }
    };
    add('token', fields.tokens);
    add('sku', fields.skus);
    return terms;
};

const sameSearch = (stored: unknown, fresh: ProductSearchFields): boolean => {
    if (!isPlainObject(stored)) return false;
    return (
        stored.v === fresh.v &&
        stored.name === fresh.name &&
        stored.skuText === fresh.skuText &&
        JSON.stringify(stored.tokens) === JSON.stringify(fresh.tokens) &&
        JSON.stringify(stored.skus) === JSON.stringify(fresh.skus)
    );
};

const bytes = (place: Place, field: string, value: string): string => {
    const n = Buffer.byteLength(value, 'utf8');
    if (n > TEXT_MAX_BYTES) place.issues.add('error', place.table, place.at, `${field} is ${n} bytes, the column holds ${TEXT_MAX_BYTES}`);
    return value;
};

/** Text the model trims on save: trimmed here too, reported as 'fixed' when that changed it. */
const trimmed = (place: Place, field: string, value: unknown): string => {
    const text = textOf(value);
    const clean = text.trim();
    if (clean !== text) place.issues.add('fixed', place.table, place.at, `${field}: surrounding spaces trimmed (the model trims it)`);
    return clean;
};

export interface ProductRows {
    product: NewProductRow;
    terms: NewProductSearchTermRow[];
}

/** One MongoDB product → its `products` row and `product_search_terms` rows. Problems go to `issues`. */
export const transformProduct = (doc: SourceDocument, issues: IssueLog): ProductRows => {
    const place = placeOf(issues, PRODUCTS, doc);
    const id = requiredIdOf(place, '_id', doc._id);

    for (const key of Object.keys(doc)) {
        if (!KNOWN_FIELDS.has(key)) {
            issues.add('error', PRODUCTS, place.at, `${key}: a field the model doesn't have (no column for it)`);
        }
    }

    const name = fits(place, 'name', trimmed(place, 'name', doc.name), NAME_MAX);
    if (!name) issues.add('error', PRODUCTS, place.at, 'name is missing');
    const category = fits(place, 'category', textOf(doc.category), CATEGORY_MAX);
    if (!category) issues.add('error', PRODUCTS, place.at, 'category is missing');
    if (doc.price === undefined || doc.price === null || doc.price === '') issues.add('error', PRODUCTS, place.at, 'price is missing');

    const variants = variantsOf(place, doc.variants);
    const search = productSearchFields(name, variants);
    if (!sameSearch(doc.search, search)) {
        issues.add('fixed', PRODUCTS, place.at, doc.search === undefined ? 'search fields missing: computed' : 'search fields out of date: recomputed');
    }

    const product: NewProductRow = {
        _id: id,
        name,
        description: bytes(place, 'description', textOf(doc.description)),
        price: numberOf(place, 'price', doc.price, 0),
        image: imagesOf(place, doc.image) as NewProductRow['image'],
        category,
        subCategory: fits(place, 'subCategory', trimmed(place, 'subCategory', doc.subCategory), SUB_CATEGORY_MAX),
        attributes: attributesOf(place, doc.attributes) as NewProductRow['attributes'],
        variantImages: objectsOf(place, 'variantImages', doc.variantImages, { attribute: 'string', value: 'string', image: 'string' }) as NewProductRow['variantImages'],
        variantPrices: objectsOf(place, 'variantPrices', doc.variantPrices, { attribute: 'string', value: 'string', priceDelta: 'number' }) as NewProductRow['variantPrices'],
        variants: variants as unknown as NewProductRow['variants'],
        specifications: specificationsOf(place, doc.specifications) as unknown as NewProductRow['specifications'],
        sizes: arrayOf(place, 'sizes', doc.sizes).map(plainJson),
        stock: intOf(place, 'stock', doc.stock, 50),
        sizeStock: sizeStockOf(place, doc.sizeStock),
        bestseller: typeof doc.bestseller === 'boolean' ? doc.bestseller : reportBool(place, doc.bestseller),
        date: dateMsOf(place, doc.date),
        discount: numberOf(place, 'discount', doc.discount, 0),
        ratingAverage: numberOf(place, 'ratingAverage', doc.ratingAverage, 0),
        ratingCount: intOf(place, 'ratingCount', doc.ratingCount, 0),
        searchVersion: search.v,
        searchName: fits(place, 'search name', search.name, SEARCH_NAME_MAX),
        searchSkuText: bytes(place, 'search SKU text', search.skuText),
        maxActiveVariantDiscount: maxActiveVariantDiscount(variants),
        ...timestampsOf(place, doc),
    };

    return { product, terms: searchTermsOf(place, id, search) };
};

const reportBool = (place: Place, value: unknown): boolean => {
    if (value !== undefined && value !== null) {
        place.issues.add('error', place.table, place.at, `bestseller: ${JSON.stringify(plainJson(value))} is not true or false`);
    }
    return false;
};

// ---- verify ----

const scalar = async (exec: Executor, query: SQL): Promise<number> => {
    const [rows] = (await exec.execute(query)) as unknown as [Array<{ n: unknown }>];
    return Number(rows[0]?.n ?? 0);
};

const fixed2 = (n: number): string => n.toFixed(2);

export const productsArea: CopyArea = {
    name: 'products',
    tables: [products, productSearchTerms],
    collections: [COLLECTION],

    async copy({ source, writer, issues }) {
        for await (const doc of source.documents(COLLECTION)) {
            const { product, terms } = transformProduct(doc, issues);
            await writer.add(products, product);
            await writer.addAll(productSearchTerms, terms);
        }
    },

    async verify({ source, exec }) {
        // Expectations straight from the MongoDB documents (model defaults where a field is absent)
        const e = {
            count: 0, stock: 0, price: 0, bestsellers: 0, variants: 0, variantStock: 0, activeVariants: 0,
            attributes: 0, images: 0, tokens: 0, skus: 0, nameChars: 0, descriptionChars: 0, dateSum: 0,
            ratingCount: 0, discountedActive: 0, withSubCategory: 0, searchable: 0, maxDiscountSum: 0, categories: new Set<string>(),
        };
        let minId = '';
        let maxId = '';
        for await (const doc of source.documents(COLLECTION)) {
            e.count++;
            const id = String(doc._id).toLowerCase();
            if (!minId || id < minId) minId = id;
            if (!maxId || id > maxId) maxId = id;
            e.stock += typeof doc.stock === 'number' ? doc.stock : 50;
            e.price += Number(doc.price) || 0;
            if (doc.bestseller === true) e.bestsellers++;
            const variants = Array.isArray(doc.variants) ? (doc.variants as Array<Record<string, unknown>>) : [];
            e.variants += variants.length;
            let maxDiscount = 0;
            for (const v of variants) {
                if ((v.status ?? 'active') === 'active' && typeof v.discountPercent === 'number') maxDiscount = Math.max(maxDiscount, v.discountPercent);
                e.variantStock += typeof v.stock === 'number' ? v.stock : 0;
                if ((v.status ?? 'active') === 'active') {
                    e.activeVariants++;
                    if (typeof v.discountPercent === 'number' && v.discountPercent > 0) e.discountedActive++;
                }
            }
            e.attributes += Array.isArray(doc.attributes) ? doc.attributes.length : 0;
            e.images += Array.isArray(doc.image) ? doc.image.length : doc.image == null ? 0 : 1;
            const fields = productSearchFields(typeof doc.name === 'string' ? doc.name.trim() : doc.name, variants);
            e.maxDiscountSum += maxDiscount;
            if (fields.name !== '') e.searchable++;
            e.tokens += new Set(fields.tokens).size;
            e.skus += new Set(fields.skus).size;
            e.nameChars += [...String(doc.name ?? '').trim()].length;
            e.descriptionChars += [...String(doc.description ?? '')].length;
            e.dateSum += doc.date instanceof Date ? doc.date.getTime() : Number(doc.date) || 0;
            e.ratingCount += Number(doc.ratingCount) || 0;
            if (typeof doc.subCategory === 'string' && doc.subCategory.trim() !== '') e.withSubCategory++;
            e.categories.add(String(doc.category ?? ''));
        }

        const variantRows = sql`FROM products p, JSON_TABLE(p.variants, '$[*]' COLUMNS (
            v_stock DOUBLE PATH '$.stock', v_status VARCHAR(16) PATH '$.status', v_discount DOUBLE PATH '$.discountPercent')) AS v`;

        return [
            { name: 'products', expected: e.count, actual: await scalar(exec, sql`SELECT COUNT(*) AS n FROM products`) },
            { name: 'lowest product id', expected: minId, actual: await text(exec, sql`SELECT MIN(id) AS n FROM products`) },
            { name: 'highest product id', expected: maxId, actual: await text(exec, sql`SELECT MAX(id) AS n FROM products`) },
            { name: 'total product stock', expected: e.stock, actual: await scalar(exec, sql`SELECT COALESCE(SUM(stock), 0) AS n FROM products`) },
            { name: 'sum of prices', expected: fixed2(e.price), actual: fixed2(await scalar(exec, sql`SELECT COALESCE(SUM(price), 0) AS n FROM products`)) },
            { name: 'bestsellers', expected: e.bestsellers, actual: await scalar(exec, sql`SELECT COUNT(*) AS n FROM products WHERE bestseller`) },
            { name: 'products with a sub-category', expected: e.withSubCategory, actual: await scalar(exec, sql`SELECT COUNT(*) AS n FROM products WHERE sub_category <> ''`) },
            { name: 'distinct categories', expected: e.categories.size, actual: await scalar(exec, sql`SELECT COUNT(DISTINCT BINARY category) AS n FROM products`) },
            { name: 'sum of dates (ms)', expected: e.dateSum, actual: await scalar(exec, sql`SELECT COALESCE(SUM(date), 0) AS n FROM products`) },
            { name: 'sum of rating counts', expected: e.ratingCount, actual: await scalar(exec, sql`SELECT COALESCE(SUM(rating_count), 0) AS n FROM products`) },
            { name: 'name characters', expected: e.nameChars, actual: await scalar(exec, sql`SELECT COALESCE(SUM(CHAR_LENGTH(name)), 0) AS n FROM products`) },
            { name: 'description characters', expected: e.descriptionChars, actual: await scalar(exec, sql`SELECT COALESCE(SUM(CHAR_LENGTH(description)), 0) AS n FROM products`) },
            { name: 'images', expected: e.images, actual: await scalar(exec, sql`SELECT COALESCE(SUM(JSON_LENGTH(image)), 0) AS n FROM products`) },
            { name: 'attributes', expected: e.attributes, actual: await scalar(exec, sql`SELECT COALESCE(SUM(JSON_LENGTH(attributes)), 0) AS n FROM products`) },
            { name: 'variants', expected: e.variants, actual: await scalar(exec, sql`SELECT COALESCE(SUM(JSON_LENGTH(variants)), 0) AS n FROM products`) },
            { name: 'total variant stock', expected: e.variantStock, actual: await scalar(exec, sql`SELECT COALESCE(SUM(v.v_stock), 0) AS n ${variantRows}`) },
            { name: 'active variants', expected: e.activeVariants, actual: await scalar(exec, sql`SELECT COUNT(*) AS n ${variantRows} WHERE v.v_status = 'active'`) },
            { name: 'active variants with a discount', expected: e.discountedActive, actual: await scalar(exec, sql`SELECT COUNT(*) AS n ${variantRows} WHERE v.v_status = 'active' AND v.v_discount > 0`) },
            { name: 'search name tokens', expected: e.tokens, actual: await scalar(exec, sql`SELECT COUNT(*) AS n FROM product_search_terms WHERE kind = 'token'`) },
            { name: 'search SKUs', expected: e.skus, actual: await scalar(exec, sql`SELECT COUNT(*) AS n FROM product_search_terms WHERE kind = 'sku'`) },
            { name: 'sum of max active variant discounts', expected: fixed2(e.maxDiscountSum), actual: fixed2(await scalar(exec, sql`SELECT COALESCE(SUM(max_active_variant_discount), 0) AS n FROM products`)) },
            { name: 'products searchable by name', expected: e.searchable, actual: await scalar(exec, sql`SELECT COUNT(*) AS n FROM products WHERE search_version = ${productSearchFields('', []).v} AND search_name <> ''`) },
        ];
    },
};

const text = async (exec: Executor, query: SQL): Promise<string> => {
    const [rows] = (await exec.execute(query)) as unknown as [Array<{ n: unknown }>];
    return String(rows[0]?.n ?? '');
};
