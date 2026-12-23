import { asc, count, desc, eq, sql, type SQL } from 'drizzle-orm'
import type { Request } from 'express'
import { asyncHandler } from '../utils/asyncHandler.js'
import { db } from '../db/pool.js'
import { affectedRows, withTransaction, type Executor } from '../db/tx.js'
import { isValidId, newId } from '../db/ids.js'
import { derivedProductColumns, saveProductSearchTerms } from '../db/productDerived.js'
import { products, type NewProductRow, type ProductVariant as StoredVariant } from '../db/schema/products.js'
import { orders, orderItems, payments } from '../db/schema/commerce.js'
import { reviews } from '../db/schema/catalog.js'
import { ORDER_FULFILLMENT_STATUSES, ORDER_STAGES } from '../domain/orders.js'
import { findSubCategory } from '../utils/subCategories.js'
import { ApiResponse } from '../utils/ApiResponse.js'
import { ApiError } from '../utils/ApiError.js'
import { VARIANT_SEPARATOR, getEffectiveAttributes, type PricingProduct, type ProductAttribute, type VariantImageLink } from '../utils/variantPricing.js'
import { getPagination, buildPagination } from '../utils/validate.js'
import {
    DEFAULT_PRODUCT_SORT,
    PRODUCT_SORTS,
    offerFilters,
    productListFilter,
    productOrderBy,
    productSortKey,
    relevanceOrderBy,
    sortColumn,
    stockFilter,
    whereAll
} from '../utils/productListFilters.js'
import { cursorAfter, decodeCursor, sqlAfter } from '../utils/keysetPaging.js'
import { clearProductListCache, filterKey, productCounts, textSearchHits } from '../services/productListCache.js'
import { PRODUCT_CARD_COLUMNS, toProductCard, type ProductCardRow } from '../utils/productCard.js'
import {
    catalogSearchFilter,
    cleanSearchQuery,
    escapeLike,
    fullTextMatch,
    fullTextQuery,
    hasSku,
    looksLikeSku,
    normaliseSku,
    searchRankSql
} from '../utils/productSearch.js'
import { findCategoryWithSubs, findProduct, findProducts, productsWithSkus, type ProductJson } from '../repositories/products.js'
import { resolveRequestUser } from '../middlewares/auth.js'
import { extractToken } from '../utils/tokenBlacklist.js'
import {
    describeIssues,
    parseVariantList,
    resolveVariants,
    summarizeVariants,
    type CleanVariant,
    type ResolveVariantsResult,
    type VariantIssue
} from '../utils/productVariants.js'

// Variants each pick their own photos from the product's images, so a product can hold more of them
const MAX_IMAGES = 30;

interface CleanedAttribute {
    name: string;
    values: string[];
}

interface VariantPriceEntry {
    attribute: string;
    value: string;
    priceDelta: number;
}

/**
 * Validate the variant → image links sent by the admin form.
 * `image` must be one of the product's image URLs.
 * Links whose attribute/value no longer exist, or whose image isn't on the product, are dropped.
 */
const resolveVariantImages = (raw: unknown, attributes: ProductAttribute[], finalImages: unknown[]): VariantImageLink[] => {
    let parsed: unknown = raw;
    if (typeof raw === 'string') {
        try { parsed = JSON.parse(raw); } catch (e) { throw new ApiError(400, "Invalid JSON format for variantImages"); }
    }
    if (!Array.isArray(parsed)) return [];

    const imageSet = new Set(finalImages);
    const seen = new Set<string>();
    const resolved: VariantImageLink[] = [];
    for (const entry of parsed as unknown[]) {
        if (!entry || typeof entry !== 'object') continue;
        const link = entry as Record<string, unknown>;
        const attribute = String(link.attribute || '').trim();
        const value = String(link.value || '').trim();
        const image = String(link.image || '').trim();

        const attr = attributes.find((a) => a.name === attribute);
        const key = `${attribute}\u0000${value}`;
        if (!attr || !(attr.values as string[]).includes(value) || !imageSet.has(image) || seen.has(key)) continue;
        seen.add(key);
        resolved.push({ attribute, value, image });
    }
    return resolved;
};

/**
 * Option values become cart labels and sizeStock keys, and labels are joined with " / ", so " / " would corrupt
 * carts. "." and a leading "$" (MongoDB path characters when carts lived there) stay refused, so every stored
 * label keeps working with older clients and the CSV round trip.
 */
const assertSafeOptionText = (text: string, kind: string) => {
    if (text.includes('.') || text.startsWith('$') || text.includes(VARIANT_SEPARATOR.trim())) {
        throw new ApiError(400, `${kind} "${text}" can't contain ".", "/" or start with "$" (e.g. write "1,5L" or "1-5L" instead of "1.5L")`);
    }
};

/**
 * Validate per-option price adjustments: [{ attribute, value, priceDelta }].
 * Drops links to unknown options; rejects adjustments that would make the price negative.
 */
const resolveVariantPrices = (raw: unknown, attributes: ProductAttribute[], basePrice: unknown): VariantPriceEntry[] => {
    let parsed: unknown = raw;
    if (typeof raw === 'string') {
        try { parsed = JSON.parse(raw); } catch (e) { throw new ApiError(400, "Invalid JSON format for variantPrices"); }
    }
    if (!Array.isArray(parsed)) return [];

    const seen = new Set<string>();
    const resolved: VariantPriceEntry[] = [];
    for (const item of parsed as unknown[]) {
        if (!item || typeof item !== 'object') continue;
        const entry = item as Record<string, unknown>;
        const attribute = String(entry.attribute || '').trim();
        const value = String(entry.value || '').trim();
        const priceDelta = Math.round(Number(entry.priceDelta) * 100) / 100;
        const attr = attributes.find((a) => a.name === attribute);
        const key = `${attribute}\u0000${value}`;
        if (!attr || !(attr.values as string[]).includes(value) || !Number.isFinite(priceDelta) || priceDelta === 0 || seen.has(key)) continue;
        if (Number(basePrice) + priceDelta < 0) {
            throw new ApiError(400, `Price adjustment for ${attribute} "${value}" would make the price negative`);
        }
        seen.add(key);
        resolved.push({ attribute, value, priceDelta });
    }
    return resolved;
};

// ==========================================
// Input validation for product forms
// ==========================================

const MAX_PRICE = 10_000_000;

const isBlank = (v: unknown): boolean => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');

const parseJsonField = (raw: unknown, field: string, { expect = 'array' }: { expect?: 'array' | 'object' } = {}): unknown => {
    if (raw === undefined || raw === null || raw === '') return undefined;
    let parsed: unknown = raw;
    if (typeof raw === 'string') {
        try {
            parsed = JSON.parse(raw);
        } catch {
            throw new ApiError(400, `Invalid JSON format for ${field}`);
        }
    }
    if (expect === 'array' && !Array.isArray(parsed)) {
        throw new ApiError(400, `${field} must be a list`);
    }
    if (expect === 'object' && (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))) {
        throw new ApiError(400, `${field} must be an object`);
    }
    return parsed;
};

const readText = (value: unknown, field: string, { required = false, max = 200 }: { required?: boolean; max?: number } = {}): string | undefined => {
    if (isBlank(value)) {
        if (required) throw new ApiError(400, `${field} is required`);
        return undefined;
    }
    if (typeof value !== 'string' && typeof value !== 'number') {
        throw new ApiError(400, `${field} must be text`);
    }
    const out = String(value).trim();
    if (out.length > max) throw new ApiError(400, `${field} must be at most ${max} characters`);
    return out;
};

const readNumber = (
    value: unknown,
    field: string,
    { required = false, min = 0, max = Infinity, integer = false }: { required?: boolean; min?: number; max?: number; integer?: boolean } = {}
): number | undefined => {
    if (isBlank(value)) {
        if (required) throw new ApiError(400, `${field} is required`);
        return undefined;
    }
    const num = typeof value === 'number' ? value : (typeof value === 'string' ? Number(value.trim()) : NaN);
    if (!Number.isFinite(num)) throw new ApiError(400, `${field} must be a number`);
    if (integer && !Number.isInteger(num)) throw new ApiError(400, `${field} must be a whole number`);
    if (num < min) throw new ApiError(400, `${field} must be at least ${min}`);
    if (num > max) throw new ApiError(400, `${field} must be at most ${max}`);
    return num;
};

const readBoolean = (value: unknown): boolean | undefined => (isBlank(value) ? undefined : value === true || value === 'true');

const WEIGHT_UNITS = ['g', 'kg', 'ml', 'l', 'pcs'] as const;
type WeightUnit = typeof WEIGHT_UNITS[number];

interface ProductSpecifications {
    weight: number | null;
    weightUnit: WeightUnit;
    servings: string;
    shelfLife: string;
    ingredients: string[];
    benefits: string[];
}

/** A list of short texts: a JSON array, or one string split on commas (ingredients) or new lines (benefits). */
const readTextList = (value: unknown, field: string, { separator, maxItems, maxLength }: { separator: RegExp; maxItems: number; maxLength: number }): string[] => {
    if (isBlank(value)) return [];
    const raw: unknown[] = Array.isArray(value) ? value : (typeof value === 'string' ? value.split(separator) : [value]);
    const out: string[] = [];
    for (const item of raw) {
        const text = readText(item, `${field} item`, { max: maxLength });
        if (text && !out.some((t) => t.toLowerCase() === text.toLowerCase())) out.push(text);
    }
    if (out.length > maxItems) throw new ApiError(400, `${field} can have at most ${maxItems} items`);
    return out;
};

/** Clean and validate the product-level specifications (shared by every variant). */
const cleanSpecifications = (raw: unknown): ProductSpecifications => {
    const spec = (parseJsonField(raw, 'specifications', { expect: 'object' }) || {}) as Record<string, unknown>;
    const weightUnit = isBlank(spec.weightUnit) ? 'g' : String(spec.weightUnit).trim().toLowerCase();
    if (!(WEIGHT_UNITS as readonly string[]).includes(weightUnit)) {
        throw new ApiError(400, `specifications.weightUnit must be one of ${WEIGHT_UNITS.join(', ')}`);
    }
    return {
        weight: readNumber(spec.weight, 'specifications.weight', { min: 0, max: 1_000_000 }) ?? null,
        weightUnit: weightUnit as WeightUnit,
        servings: readText(spec.servings, 'specifications.servings', { max: 100 }) ?? '',
        shelfLife: readText(spec.shelfLife, 'specifications.shelfLife', { max: 200 }) ?? '',
        ingredients: readTextList(spec.ingredients, 'specifications.ingredients', { separator: /,/, maxItems: 100, maxLength: 200 }),
        benefits: readTextList(spec.benefits, 'specifications.benefits', { separator: /\r?\n/, maxItems: 20, maxLength: 300 })
    };
};

/** Clean and validate the dynamic attributes list. */
const cleanAttributes = (parsedAttributes: unknown): CleanedAttribute[] => {
    const cleaned: CleanedAttribute[] = [];
    for (const item of (Array.isArray(parsedAttributes) ? parsedAttributes : []) as unknown[]) {
        if (!item || typeof item !== 'object') continue;
        const attr = item as Record<string, unknown>;
        const attrName = typeof attr.name === 'string' ? attr.name.trim() : '';
        if (!attrName) continue;
        if (attrName.length > 50) throw new ApiError(400, `Attribute name "${attrName.slice(0, 20)}…" is too long (max 50)`);

        let rawValues: unknown[] = [];
        if (Array.isArray(attr.values)) rawValues = attr.values;
        else if (typeof attr.values === 'string') rawValues = attr.values.split(',');

        const values = Array.from(new Set(rawValues
            .filter((v) => typeof v === 'string' || typeof v === 'number')
            .map((v) => String(v).trim())
            .filter(Boolean)));

        if (values.length > 0) {
            assertSafeOptionText(attrName, 'Attribute name');
            values.forEach((v) => {
                assertSafeOptionText(v, 'Option');
                if (v.length > 60) throw new ApiError(400, `Option "${v.slice(0, 20)}…" is too long (max 60)`);
            });
            if (values.length > 50) throw new ApiError(400, `Attribute "${attrName}" has too many options (max 50)`);
            cleaned.push({ name: attrName, values });
        }
    }
    if (cleaned.length > 10) throw new ApiError(400, "A product can have at most 10 attributes");
    return cleaned;
};

const parseLegacySizes = (raw: unknown): string[] | undefined => {
    const sizes = parseJsonField(raw, 'sizes') as unknown[] | undefined;
    if (sizes === undefined) return undefined;
    const cleaned = Array.from(new Set(sizes
        .filter((s) => typeof s === 'string' || typeof s === 'number')
        .map((s) => String(s).trim())
        .filter(Boolean)));
    cleaned.forEach((s) => assertSafeOptionText(s, 'Size'));
    return cleaned;
};

const sizeValuesOf = (attributes: Iterable<ProductAttribute> | ArrayLike<ProductAttribute>): string[] => {
    const sizeAttr = getEffectiveAttributes({ attributes, sizes: [] })
        .find((a) => ['size', 'sizes'].includes(String(a.name).toLowerCase()));
    return sizeAttr?.values ? Array.from(sizeAttr.values) : [];
};

/**
 * sizeStock: { "<size value>": <whole number ≥ 0> }. Keys must be real size options.
 * Returns { map, total } or undefined when not provided.
 */
const parseSizeStock = (raw: unknown, sizeValues: string[]): { map: Record<string, number>; total: number } | undefined => {
    const parsed = parseJsonField(raw, 'sizeStock', { expect: 'object' }) as Record<string, unknown> | undefined;
    if (parsed === undefined) return undefined;
    const map: Record<string, number> = {};
    let total = 0;
    for (const [key, value] of Object.entries(parsed)) {
        const size = String(key).trim();
        if (!size || size.includes('.') || size.startsWith('$')) {
            throw new ApiError(400, `Invalid size "${size}" in sizeStock`);
        }
        if (!sizeValues.includes(size)) {
            throw new ApiError(400, `sizeStock has "${size}", which isn't one of this product's sizes (${sizeValues.join(', ') || 'none'})`);
        }
        const qty = readNumber(value, `sizeStock["${size}"]`, { required: true, min: 0, max: 1_000_000, integer: true }) as number;
        map[size] = qty;
        total += qty;
    }
    return { map, total };
};

const imageUrlOf = (img: unknown): string =>
    typeof img === 'object' && img !== null && 'src' in img ? String((img as { src: unknown }).src) : String(img);

/** The variants list from the request body, or undefined when it wasn't sent. */
const parseVariants = (raw: unknown): unknown[] | undefined => {
    try {
        return parseVariantList(raw);
    } catch (err) {
        throw new ApiError(400, err instanceof Error ? err.message : 'Invalid variants');
    }
};

/**
 * SKUs must be unique across the catalogue. Adds an issue for every variant whose SKU another product
 * already uses (compared case-insensitively).
 */
const checkSkusAcrossCatalogue = async (
    { variants, indexes, issues }: ResolveVariantsResult,
    excludeProductId: string | null,
    exec: Executor = db
): Promise<void> => {
    const skus = Array.from(new Set(variants.map((v) => v.sku).filter(Boolean)));
    if (skus.length === 0) return;
    const others = await productsWithSkus(skus, excludeProductId, exec);
    const owner = new Map<string, string>();
    for (const other of others) {
        for (const v of other.variants || []) if (v.sku) owner.set(v.sku.toLowerCase(), other.name);
    }
    variants.forEach((v, i) => {
        const taken = v.sku ? owner.get(v.sku.toLowerCase()) : undefined;
        if (taken) issues.push({ index: indexes[i], field: 'sku', message: `SKU "${v.sku}" is already used by "${taken}"` });
    });
};

/** Rejects the request with every variant problem, so the admin can show each under its field. */
const assertNoVariantIssues = (issues: VariantIssue[], sent: unknown[] | undefined): void => {
    if (issues.length > 0) throw new ApiError(400, describeIssues(issues, sent), issues);
};

/**
 * images: list of public image URLs (e.g. files hosted on the storefront's own domain), in display order.
 * Accepts a JSON array or a JSON string of one. Returns undefined when not provided.
 */
const parseImageUrls = (raw: unknown): string[] | undefined => {
    const parsed = parseJsonField(raw, 'images') as unknown[] | undefined;
    if (parsed === undefined) return undefined;
    const urls: string[] = [];
    for (const item of parsed) {
        if (typeof item !== 'string' || item.trim() === '') throw new ApiError(400, "images must be a list of URLs");
        const url = item.trim();
        if (url.length > 1000) throw new ApiError(400, "Image URLs must be at most 1000 characters");
        let protocol: string;
        try { protocol = new URL(url).protocol; } catch { throw new ApiError(400, `Invalid image URL: ${url.slice(0, 100)}`); }
        if (protocol !== 'https:' && protocol !== 'http:') throw new ApiError(400, `Image URLs must start with http(s): ${url.slice(0, 100)}`);
        if (!urls.includes(url)) urls.push(url);
    }
    if (urls.length > MAX_IMAGES) throw new ApiError(400, `A product can have at most ${MAX_IMAGES} images`);
    return urls;
};

/**
 * Checks a product's `subCategory` against the sub-categories of its category and returns the name to store
 * ('' = none; sending "" clears it). Accepts the sub-category's name in any case, or its slug.
 */
const resolveSubCategory = async (category: string, value: unknown, exec: Executor = db): Promise<string> => {
    const wanted = readText(value, 'subCategory', { max: 100 });
    if (!wanted) return '';
    const found = await findCategoryWithSubs(exec, category);
    if (!found) {
        throw new ApiError(400, `Category '${category}' doesn't exist, so it can't have the sub-category '${wanted}'`);
    }
    const sub = findSubCategory(found.subCategories, wanted);
    if (!sub) {
        throw new ApiError(400, `'${wanted}' is not a sub-category of '${found.name}'. Add it to the category first.`);
    }
    return sub.name;
};

/**
 * Validates an /add body and returns the product document to create, without saving it.
 * Shared by POST /product/add and the CSV bulk import (which also uses it to validate the replacement data of
 * a product it updates), so both apply exactly the same rules.
 * Throws ApiError(400); variant problems carry the issues (by index into `variants`) as `errors`.
 */
const prepareNewProduct = async (
    rawBody: unknown,
    { excludeProductId = null, exec = db }: { excludeProductId?: string | null; exec?: Executor } = {}
) => {
    const body = (rawBody && typeof rawBody === 'object' ? rawBody : {}) as Record<string, unknown>;

    const name = readText(body.name, 'name', { required: true, max: 200 });
    const description = readText(body.description, 'description', { max: 5000 }) || '';
    const sentVariants = parseVariants(body.variants);
    const variantsSent = (sentVariants ?? []).length > 0;
    // With variants the product price is derived from them, so a base price is optional
    let price = readNumber(body.price, 'price', { required: !variantsSent, min: 0, max: MAX_PRICE }) ?? 0;
    const category = readText(body.category, 'category', { required: true, max: 100 });
    const subCategory = await resolveSubCategory(category as string, body.subCategory, exec);
    const discount = readNumber(body.discount, 'discount', { min: 0, max: 100 }) ?? 0;
    const stockInput = readNumber(body.stock, 'stock', { min: 0, max: 10_000_000, integer: true });
    const bestseller = readBoolean(body.bestseller) ?? false;
    const specifications = cleanSpecifications(body.specifications);

    const cleanedAttributes = cleanAttributes(parseJsonField(body.attributes, 'attributes') || []);
    let legacySizes = parseLegacySizes(body.sizes) || [];

    const sizeAttr = cleanedAttributes.find((a) => ['size', 'sizes'].includes(a.name.toLowerCase()));
    if (!sizeAttr && legacySizes.length > 0) {
        cleanedAttributes.unshift({ name: 'Size', values: legacySizes });
    } else if (sizeAttr && legacySizes.length === 0) {
        legacySizes = sizeAttr.values;
    }

    const effectiveAttributes = getEffectiveAttributes({ attributes: cleanedAttributes, sizes: legacySizes });
    const sizeStockInput = parseSizeStock(body.sizeStock, sizeValuesOf(cleanedAttributes));

    let variantPrices = resolveVariantPrices(body.variantPrices, effectiveAttributes, price);

    const images = parseImageUrls(body.images) || [];
    if (images.length === 0) {
        throw new ApiError(400, "At least one image is required");
    }
    const resolved = resolveVariants(sentVariants, effectiveAttributes, images, { defaultPrice: price > 0 ? price : null });
    // excludeProductId: the CSV import replacing a product's data checks SKUs against every other product
    await checkSkusAcrossCatalogue(resolved, excludeProductId, exec);
    assertNoVariantIssues(resolved.issues, sentVariants);
    const variants: CleanVariant[] = resolved.variants;

    // Stock: per-size stock is the source of truth when given; otherwise split the total across sizes
    let totalStock: number;
    let sizeStock: Record<string, number> = {};
    if (sizeStockInput && Object.keys(sizeStockInput.map).length > 0) {
        sizeStock = sizeStockInput.map;
        totalStock = sizeStockInput.total;
    } else {
        totalStock = stockInput ?? 50;
        if (legacySizes.length > 0) {
            const perSize = Math.floor(totalStock / legacySizes.length);
            const rem = totalStock % legacySizes.length;
            legacySizes.forEach((sz, idx) => { sizeStock[sz] = perSize + (idx === 0 ? rem : 0); });
        }
    }

    // Variants carry their own price, stock and photos; the per-option fields would only disagree with them
    let variantImages = resolveVariantImages(body.variantImages, effectiveAttributes, images);
    if (variants.length > 0) {
        ({ price, stock: totalStock } = summarizeVariants(variants, price));
        sizeStock = {};
        variantPrices = [];
        variantImages = [];
    }

    return {
        name: name as string,
        description,
        category: category as string,
        subCategory,
        price,
        discount,
        bestseller,
        attributes: cleanedAttributes,
        variantImages,
        variantPrices,
        variants,
        specifications,
        sizes: legacySizes,
        stock: totalStock,
        sizeStock,
        image: images,
        date: Date.now()
    };
};

export type NewProductData = Awaited<ReturnType<typeof prepareNewProduct>>;

/** The products row for new product data (with its derived search columns). */
const newProductRow = (id: string, data: NewProductData): NewProductRow => ({
    _id: id,
    ...data,
    variants: data.variants as unknown as StoredVariant[],
    ...derivedProductColumns(data.name, data.variants)
});

// Function for add product (Dynamic attributes & any product type)
const addProducts = asyncHandler(async (req, res) => {
    const data = await prepareNewProduct(req.body);
    const id = newId();
    const productData = await withTransaction(async (tx) => {
        await tx.insert(products).values(newProductRow(id, data));
        await saveProductSearchTerms(tx, id, data.name, data.variants);
        return findProduct(tx, id);
    });
    clearProductListCache();

    res.status(200).json(
        new ApiResponse(200, productData, "Product Added Successfully")
    );
});

/**
 * How deep numbered paging may go, in products (PRODUCT_LIST_MAX_OFFSET, default 5,000). Past it a client gets a
 * 400 and should switch to cursor paging: LIMIT/OFFSET reads and discards every row before the page.
 */
const MAX_LIST_OFFSET = Math.max(100, Number(process.env.PRODUCT_LIST_MAX_OFFSET) || 5000);

/**
 * Whether this list request gets full products. Only a signed-in admin does (the admin panel's list,
 * dashboard and categories pages need stock, SKUs and every variant field); everyone else gets card fields.
 * Requests without a token skip the lookup, and a bad token just means card fields, never an error.
 */
const wantsFullProducts = async (req: Request): Promise<boolean> => {
    if (!extractToken(req)) return false;
    const { user } = await resolveRequestUser(req, { preferAdmin: true });
    return user?.role === 'admin';
};

/** One page of products: full products (admins), or only the card fields (utils/productCard.ts). */
const findProductPage = async (
    where: SQL | undefined,
    orderBy: SQL[],
    { offset = 0, limit }: { offset?: number; limit: number },
    full: boolean
): Promise<Record<string, unknown>[]> => {
    if (full) return findProducts(db, { where, orderBy, limit, offset });
    const query = db.select(PRODUCT_CARD_COLUMNS).from(products).where(where).orderBy(...orderBy).limit(limit);
    const rows = offset > 0 ? await query.offset(offset) : await query;
    return (rows as unknown as ProductCardRow[]).map(toProductCard);
};

/** Products matching `where`, from the 60 s count cache. */
const countProducts = (where: SQL | undefined): Promise<number> =>
    productCounts.get(filterKey(where), async () => {
        const [row] = await db.select({ n: count() }).from(products).where(where);
        return Number(row?.n ?? 0);
    });

/** Whether any product matches `where`. */
const anyProduct = async (where: SQL | undefined): Promise<boolean> => {
    const rows = await db.select({ _id: products._id }).from(products).where(where).limit(1);
    return rows.length > 0;
};

/**
 * GET /product/list: the catalogue, filtered, searched and sorted on the server.
 *
 * Filters and sort keys: see productListFilter and PRODUCT_SORTS. Every sort ends with `_id`, so the order is
 * fixed even when products share a price or date.
 *
 * Three ways to page:
 *   ?page=N&limit=L   numbered pages (limit ≤ 100). `pagination` has total, totalPages and maxPage; pages past
 *                     maxPage (5,000 products deep by default) are a 400. The total comes from a 60 s cache.
 *   ?cursor=          "load more": pass the returned `pagination.nextCursor` to get the next page (empty for the
 *                     first). Costs the same at any depth, never counts unless withTotal=true is also sent. For
 *                     the newest, oldest, price and name sorts; with a search it orders by that sort, not relevance.
 *   neither           legacy: up to 500 products (PRODUCT_LIST_MAX). Deprecated; kept for old clients.
 *
 * Each product has only the card fields (utils/productCard.ts) unless the caller is a signed-in admin, who gets
 * full products (sent with Cache-Control: private, no-store).
 *
 * search=… uses the FULLTEXT index (utils/productSearch.ts fullTextQuery), falling back to a case-insensitive
 * name match when nothing matches. Without a sort, numbered and legacy pages come by relevance, newest first
 * among equals.
 *
 * search=…&searchMode=catalog (signed-in admins; others get the full-text search): name or SKU search instead
 * (utils/productSearch.ts). Every word must start a word of the name or be part of a SKU; a query that is exactly
 * one SKU returns only that product. With sort=relevance, or no sort, numbered and legacy pages come best match
 * first; any other sort orders the matches by it. Cursor paging always uses its sort.
 */
const listProducts = asyncHandler(async (req, res) => {
    const q = (req.query || {}) as Record<string, unknown>;
    const conditions: SQL[] = productListFilter(q);
    const cursorMode = q.cursor !== undefined;
    const full = await wantsFullProducts(req);
    if (full) res.setHeader('Cache-Control', 'private, no-store');

    const sortKey = productSortKey(q.sort);
    const sort = PRODUCT_SORTS[sortKey ?? DEFAULT_PRODUCT_SORT];
    let orderBy: SQL[] = productOrderBy(sort);

    const search = cleanSearchQuery(q.search);
    if (search && q.searchMode === 'catalog' && full) {
        // Nothing searchable (only punctuation): match nothing rather than everything
        let condition: SQL = catalogSearchFilter(search) ?? sql`FALSE`;
        if (looksLikeSku(search)) {
            const exact = hasSku(normaliseSku(search));
            if (await anyProduct(whereAll([...conditions, exact]))) condition = exact;
        }
        conditions.push(condition);
        if ((q.sort === 'relevance' || !sortKey) && !cursorMode) {
            orderBy = [sql`${searchRankSql(search)} ASC`, desc(products.date), desc(products._id)];
        }
    } else if (search) {
        const textQuery = fullTextQuery(search);
        const match = textQuery ? fullTextMatch(textQuery) : null;
        let textHits = false;
        if (match) {
            const textWhere = whereAll([...conditions, match]);
            textHits = await textSearchHits.get(filterKey(textWhere), () => anyProduct(textWhere));
        }
        if (match && textHits) {
            conditions.push(match);
            if (!sortKey && !cursorMode) orderBy = relevanceOrderBy(match);
        } else {
            conditions.push(sql`${products.name} LIKE ${`%${escapeLike(search)}%`}`);
        }
    }
    const where = whereAll(conditions);

    // Cursor ("load more") mode: limit+1 rows tell us whether there is a next page, so no count is needed
    if (cursorMode) {
        if (!sort.keyset) {
            throw new ApiError(400, "Cursor paging supports sort=newest, oldest, low-high, high-low, name-asc or name-desc");
        }
        const { limit } = getPagination(q, { defaultLimit: 20, maxLimit: 100 });
        const after = decodeCursor(q.cursor, sortKey ?? DEFAULT_PRODUCT_SORT);
        const pageWhere = after ? whereAll([where, sqlAfter(sortColumn(sort), products._id, sort.direction, after)]) : where;

        const [rows, total] = await Promise.all([
            findProductPage(pageWhere, orderBy, { limit: limit + 1 }, full),
            q.withTotal === 'true' ? countProducts(where) : Promise.resolve(undefined)
        ]);
        const hasNextPage = rows.length > limit;
        const page = hasNextPage ? rows.slice(0, limit) : rows;
        const pagination = {
            limit,
            hasNextPage,
            nextCursor: hasNextPage ? cursorAfter(page.at(-1), sort, sortKey ?? DEFAULT_PRODUCT_SORT) : null,
            ...(total !== undefined && { total })
        };
        return res.status(200).json(
            new ApiResponse(200, page, page.length === 0 ? "No products found" : "Products fetched successfully", pagination)
        );
    }

    // Numbered pages
    if (q.page !== undefined || q.paginate === 'true') {
        const { page, limit, skip } = getPagination(q, { defaultLimit: 20, maxLimit: 100 });
        const maxPage = Math.max(1, Math.floor(MAX_LIST_OFFSET / limit));
        if (page > maxPage) {
            throw new ApiError(400, `page can be at most ${maxPage} with limit=${limit}. Use cursor paging to go further.`);
        }

        const [total, list] = await Promise.all([
            countProducts(where),
            findProductPage(where, orderBy, { offset: skip, limit }, full)
        ]);
        const meta = buildPagination(total, page, limit);
        const pagination = { ...meta, currentPage: page, pageSize: limit, maxPage };

        const responsePayload = q.paginate === 'true'
            ? { products: list, total, totalPages: meta.totalPages, currentPage: page, pageSize: limit }
            : list;

        return res.status(200).json(
            new ApiResponse(200, responsePayload, list.length === 0 ? "No products found" : "Products fetched successfully", pagination)
        );
    }

    // Legacy mode (no page, no cursor): capped so one request can't load the whole catalogue. Deprecated.
    const cap = Math.max(1, Number(process.env.PRODUCT_LIST_MAX) || 500);
    const [total, list] = await Promise.all([
        countProducts(where),
        findProductPage(where, orderBy, { limit: cap }, full)
    ]);
    const pagination = {
        ...buildPagination(total, 1, cap),
        currentPage: 1,
        pageSize: list.length,
        truncated: total > list.length
    };

    res.setHeader('Deprecation', 'true');
    res.status(200).json(
        new ApiResponse(200, list, list.length === 0 ? "Products list is empty" : "Products Fetched Successfully", pagination)
    );
});

/** The product id sent in a body or URL, lowercased; a 400 with `message` when it isn't one. */
const productIdOf = (value: unknown, message: string): string => {
    if (typeof value !== 'string' || !isValidId(value)) throw new ApiError(400, message);
    return value.toLowerCase();
};

/**
 * GET /product/:id/edit (admin): one product with every field the edit form needs. Never cached.
 */
const getProductForEdit = asyncHandler(async (req, res) => {
    const id = productIdOf(req.params.id, "Invalid Product ID");
    const product = await findProduct(db, id);
    if (!product) throw new ApiError(404, "Product not found");

    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json(new ApiResponse(200, product, "Product fetched successfully"));
});

/** A JSON value from raw SQL (MariaDB returns JSON columns as text). */
const parsedJson = (value: unknown): unknown => {
    if (typeof value !== 'string') return value;
    try {
        return JSON.parse(value);
    } catch {
        return value;
    }
};

/** Rows of a raw `db.execute` result. */
const rawRows = <T>(result: unknown): T[] => (Array.isArray(result) && Array.isArray(result[0]) ? result[0] : []) as T[];

/**
 * GET /product/stats?lowStock=10 (admin): catalogue counts for the admin's quick views and categories page.
 *
 *   totals      all, in stock (above lowStock), low (1..lowStock), out (0 or less), on sale, bestsellers.
 *               Built from the same filters as /product/list (minStock, maxStock, minDiscount=1, bestseller),
 *               so a count always equals the total of the list it opens.
 *   byCategory  per category name (including names no category has; names that differ only in case are
 *               separate, as before): products, in/low/out, units on hand, lowest and highest sale price, and up
 *               to 4 products (name order) for preview thumbnails.
 */
const getProductStats = asyncHandler(async (req, res) => {
    const lowStock = Math.min(10_000, Math.max(1, Math.floor(Number(req.query.lowStock)) || 10));
    const filters: Record<string, SQL[]> = {
        all: [],
        inStock: stockFilter({ minStock: String(lowStock + 1) }),
        lowStock: stockFilter({ minStock: '1', maxStock: String(lowStock) }),
        outOfStock: [sql`${products.stock} <= 0`],
        onSale: offerFilters({ minDiscount: '1' }),
        bestseller: offerFilters({ bestseller: 'true' })
    };
    // Category names compare byte for byte, as MongoDB grouped and sorted them
    const categoryKey = sql`${products.category} COLLATE utf8mb4_bin`;
    const salePrice = sql`FLOOR(${products.price} * (1 - ${products.discount} / 100) + 0.5)`;

    const [totalsList, groups, previewResult] = await Promise.all([
        Promise.all(Object.entries(filters).map(async ([key, f]) => [key, await countProducts(whereAll(f))] as const)),
        // Grouped on a derived table: MariaDB's ONLY_FULL_GROUP_BY doesn't match a GROUP BY expression to the same
        // expression in the select list
        db.execute(sql`
            SELECT category_key AS category, COUNT(*) AS total,
                   SUM(stock > ${lowStock}) AS inStock,
                   SUM(stock > 0 AND stock <= ${lowStock}) AS lowStock,
                   SUM(stock <= 0) AS outOfStock,
                   SUM(GREATEST(stock, 0)) AS units,
                   MIN(sale_price) AS minPrice,
                   MAX(sale_price) AS maxPrice
            FROM (
                SELECT ${categoryKey} AS category_key, ${products.stock} AS stock, ${salePrice} AS sale_price FROM ${products}
            ) priced
            GROUP BY category_key
            ORDER BY category_key`),
        // The first 4 products of each category in name order (then id)
        db.execute(sql`
            SELECT id, name, image, category_key FROM (
                SELECT ${products._id} AS id, ${products.name} AS name, ${products.image} AS image,
                       ${categoryKey} AS category_key,
                       ROW_NUMBER() OVER (PARTITION BY ${categoryKey} ORDER BY ${products.name} COLLATE utf8mb4_bin, ${products._id}) AS rn
                FROM ${products}
            ) ranked
            WHERE rn <= 4
            ORDER BY rn`)
    ]);

    const previews = new Map<string, Record<string, unknown>[]>();
    for (const row of rawRows<{ id: string; name: string; image: unknown; category_key: string }>(previewResult)) {
        const images = parsedJson(row.image);
        const item: Record<string, unknown> = { _id: row.id, name: row.name };
        if (Array.isArray(images) && images.length > 0) item.image = images[0];
        const key = String(row.category_key);
        previews.set(key, [...(previews.get(key) ?? []), item]);
    }
    type CategoryGroup = { category: string; total: number; inStock: number; lowStock: number; outOfStock: number; units: number; minPrice: number; maxPrice: number };
    const byCategory = rawRows<CategoryGroup>(groups).map((g) => ({
        category: g.category,
        total: Number(g.total),
        inStock: Number(g.inStock),
        lowStock: Number(g.lowStock),
        outOfStock: Number(g.outOfStock),
        units: Number(g.units),
        minPrice: Number(g.minPrice),
        maxPrice: Number(g.maxPrice),
        preview: previews.get(String(g.category)) ?? []
    }));

    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json(new ApiResponse(200, {
        lowStock,
        totals: Object.fromEntries(totalsList),
        byCategory
    }, "Product stats fetched successfully"));
});

// Function for updating product (Full CRUD Support)
const updateProduct = asyncHandler(async (req, res) => {
    const body = req.body || {};
    const id = productIdOf(body.id || body.productId, "Invalid Product ID");

    // The row stays locked from the read to the write, so a stock reservation made meanwhile isn't overwritten
    const updated = await withTransaction(async (tx) => {
        const stored = await findProduct(tx, id, { forUpdate: true });
        if (!stored) {
            throw new ApiError(404, "Product not found");
        }
        const product: ProductJson = { ...stored, sizeStock: { ...(stored.sizeStock || {}) } };

        const name = readText(body.name, 'name', { max: 200 });
        const description = body.description !== undefined ? (readText(body.description, 'description', { max: 5000 }) ?? '') : undefined;
        const price = readNumber(body.price, 'price', { min: 0, max: MAX_PRICE });
        const category = readText(body.category, 'category', { max: 100 });
        const discount = readNumber(body.discount, 'discount', { min: 0, max: 100 });
        const stockInput = readNumber(body.stock, 'stock', { min: 0, max: 10_000_000, integer: true });
        const bestseller = readBoolean(body.bestseller);
        const parsedAttributes = parseJsonField(body.attributes, 'attributes');
        const legacySizes = parseLegacySizes(body.sizes);
        const images = parseImageUrls(body.images);
        // When sent, replaces all specifications (fields left out are cleared); otherwise they're kept
        const specifications = body.specifications !== undefined ? cleanSpecifications(body.specifications) : undefined;

        // Apply field updates to the product (not saved yet)
        if (name) product.name = name;
        if (description !== undefined) product.description = description;
        if (price !== undefined) product.price = price;
        const previousCategory = product.category;
        if (category) product.category = category;
        if (body.subCategory !== undefined) {
            product.subCategory = await resolveSubCategory(product.category, body.subCategory, tx);
        } else if (product.category !== previousCategory) {
            // The old sub-category belongs to the old category
            product.subCategory = '';
        }
        if (bestseller !== undefined) product.bestseller = bestseller;
        if (discount !== undefined) product.discount = discount;
        if (parsedAttributes !== undefined) product.attributes = cleanAttributes(parsedAttributes);
        if (legacySizes !== undefined) product.sizes = legacySizes;
        if (specifications !== undefined) product.specifications = specifications;

        const effectiveAttributes = getEffectiveAttributes(product as PricingProduct);
        const sizeValues = sizeValuesOf(product.attributes?.length ? product.attributes : [{ name: 'Size', values: (product.sizes || []) as string[] }]);
        const sizeStockInput = parseSizeStock(body.sizeStock, sizeValues);

        if (sizeStockInput && Object.keys(sizeStockInput.map).length > 0) {
            // Per-size stock wins; the total is their sum so the two never disagree
            product.sizeStock = { ...sizeStockInput.map };
            product.stock = sizeStockInput.total;
        } else {
            if (sizeStockInput) product.sizeStock = {};
            if (stockInput !== undefined) product.stock = stockInput;
            // Drop per-size counts for sizes the product no longer has
            for (const key of Object.keys(product.sizeStock)) {
                if (!sizeValues.includes(key)) delete product.sizeStock[key];
            }
        }

        const variantPrices = resolveVariantPrices(
            body.variantPrices !== undefined ? body.variantPrices : (product.variantPrices || []),
            effectiveAttributes,
            product.price
        );

        // images, when sent, replaces the whole list (in order); otherwise the current images are kept
        const finalImages: unknown[] = images !== undefined ? images : (product.image || []);
        if (finalImages.length === 0) {
            throw new ApiError(400, "At least one product image is required");
        }
        product.image = finalImages as ProductJson['image'];

        product.variantImages = resolveVariantImages(
            body.variantImages !== undefined ? body.variantImages : (product.variantImages || []),
            effectiveAttributes,
            finalImages
        );
        product.variantPrices = variantPrices;

        // Variants: replaced when sent; otherwise the stored ones are re-checked against the new attributes and images
        const sentVariants = body.variants !== undefined ? (parseVariants(body.variants) ?? []) : undefined;
        let variants: CleanVariant[];
        if (sentVariants !== undefined) {
            const resolved = resolveVariants(sentVariants, effectiveAttributes, finalImages, { defaultPrice: price ?? null });
            await checkSkusAcrossCatalogue(resolved, id, tx);
            assertNoVariantIssues(resolved.issues, sentVariants);
            variants = resolved.variants;
        } else {
            variants = resolveVariants((product.variants || []) as unknown[], effectiveAttributes, finalImages, { strict: false }).variants;
        }
        product.variants = variants as unknown as StoredVariant[];
        if (variants.length > 0 && body.variants === undefined && stockInput !== undefined) {
            // The total is the sum of the variants' stock, so a bare total would be silently overwritten
            throw new ApiError(400, "This product's stock is set per variant. Restock its variants instead.");
        }
        if (variants.length > 0) {
            const summary = summarizeVariants(variants, price ?? product.price);
            product.price = summary.price;
            product.stock = summary.stock;
            product.sizeStock = {};
            product.variantPrices = [];
            product.variantImages = [];
        }

        await tx.update(products).set({
            name: product.name,
            description: product.description,
            price: product.price,
            image: product.image,
            category: product.category,
            subCategory: product.subCategory,
            attributes: product.attributes,
            variantImages: product.variantImages,
            variantPrices: product.variantPrices,
            variants: product.variants,
            specifications: product.specifications,
            sizes: product.sizes,
            stock: product.stock,
            sizeStock: product.sizeStock,
            bestseller: product.bestseller,
            discount: product.discount,
            ...derivedProductColumns(product.name, product.variants)
        }).where(eq(products._id, id));
        await saveProductSearchTerms(tx, id, product.name, product.variants);
        return findProduct(tx, id);
    });
    clearProductListCache();

    res.status(200).json(
        new ApiResponse(200, updated, "Product Updated Successfully")
    );
});

// Function for removing product. Its reviews, cart lines, wishlist entries and order lines are left as they
// are (as before): orders keep their snapshot, and carts / wishlists skip products that no longer exist.
const removeProduct = asyncHandler(async(req, res) => {
    const { id, productId } = req.body || {};
    const targetId = productIdOf(id || productId, "Invalid ProductId");

    // product_search_terms rows go with it (ON DELETE CASCADE)
    const result = await db.delete(products).where(eq(products._id, targetId));
    if (affectedRows(result) === 0) {
        throw new ApiError(404, "Product Not Found");
    }
    clearProductListCache();

    res.status(200).json(
        new ApiResponse(200, {}, "Product Removed Successfully")
    );
});

// Function for single product info
const singleProduct = asyncHandler(async (req, res) => {

    const {productId, id} = req.body || {};
    const targetId = productIdOf(productId || id, "Invalid product Id");

    const product = await findProduct(db, targetId);

    if(!product){
        throw new ApiError(404, "Product Not Found");
    }

    res
    .status(200)
    .json(
        new ApiResponse(200, product, "Product Fetched Successfully")
    );
});

// Function for updating product discount specifically (Admin only)
const updateDiscount = asyncHandler(async (req, res) => {
    const { id, productId, discount } = req.body || {};
    const targetId = productIdOf(id || productId, "Invalid Product ID");

    if (discount === undefined || isNaN(Number(discount))) {
        throw new ApiError(400, "Discount value is required");
    }

    const numDiscount = Math.min(100, Math.max(0, Number(discount)));

    const result = await db.update(products).set({ discount: numDiscount }).where(eq(products._id, targetId));
    if (affectedRows(result) === 0) {
        throw new ApiError(404, "Product not found");
    }
    clearProductListCache();
    const product = await findProduct(db, targetId);

    res.status(200).json(
        new ApiResponse(200, product, `Discount updated to ${numDiscount}% successfully`)
    );
});

/** Rounds half to even, like MongoDB's $round. */
const roundHalfEven = (n: number): number => {
    const floor = Math.floor(n);
    const diff = n - floor;
    if (diff > 0.5) return floor + 1;
    if (diff < 0.5) return floor;
    return floor % 2 === 0 ? floor : floor + 1;
};

interface InsightOrder {
    _id: string;
    razorpayOrderId: string | null;
    orderNumber: string | null;
    createdAt: Date;
    address: { firstName: string; lastName: string; email: string | null; phone: string; city: string; country: string };
    status: string;
    paymentStatus: string;
    provider: string;
    isPaid: boolean;
    quantity: number;
    subtotal: number;
    lines: { size: string | null; quantity: number }[];
}

// Function for Product Dashboard & Insights (Orders, Units, Revenue, Sizes, Reviews, Inventory)
const getProductInsights = asyncHandler(async (req, res) => {
    const targetId = req.params.productId || req.query.productId || req.body?.productId;
    const id = productIdOf(targetId, "Invalid Product ID");

    const product = await findProduct(db, id);
    if (!product) {
        throw new ApiError(404, "Product not found");
    }

    const twelveMonthsAgo = (() => {
        const d = new Date();
        return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 11, 1));
    })();

    // Every order line of this product (uses the order_items product index), with its order and the provider of
    // the order's first payment
    const firstProvider = sql<string | null>`(SELECT ${payments.paymentProvider} FROM ${payments} WHERE ${payments.orderId} = ${orders._id} ORDER BY ${payments.createdAt} ASC, ${payments._id} ASC LIMIT 1)`;
    const [lines, ratingRows, latestReviews] = await Promise.all([
        db.select({
            orderId: orders._id,
            razorpayOrderId: orders.razorpayOrderId,
            orderNumber: orders.orderNumber,
            createdAt: orders.createdAt,
            fulfillmentStatus: orders.fulfillmentStatus,
            paymentStatus: orders.paymentStatus,
            firstName: orders.shipFirstName,
            lastName: orders.shipLastName,
            email: orders.shipEmail,
            phone: orders.shipPhone,
            city: orders.shipCity,
            country: orders.shipCountry,
            provider: firstProvider,
            quantity: orderItems.quantity,
            price: orderItems.priceAtTimeOfPurchase,
            size: orderItems.size
        })
            .from(orderItems)
            .innerJoin(orders, eq(orders._id, orderItems.orderId))
            .where(eq(orderItems.productId, id))
            .orderBy(asc(orderItems.orderId), asc(orderItems.position)),
        // Reviews: statistics over all reviews, plus the latest 20 for display
        db.select({ rating: reviews.rating, count: count(), sum: sql<number>`SUM(${reviews.rating})` })
            .from(reviews)
            .where(eq(reviews.productId, id))
            .groupBy(reviews.rating),
        db.select({
            _id: reviews._id,
            userName: reviews.userName,
            userId: reviews.userId,
            rating: reviews.rating,
            title: reviews.title,
            comment: reviews.comment,
            verifiedPurchase: reviews.verifiedPurchase,
            status: reviews.status,
            createdAt: reviews.createdAt
        })
            .from(reviews)
            .where(eq(reviews.productId, id))
            .orderBy(desc(reviews.createdAt), desc(reviews._id))
            .limit(20)
    ]);

    const totals = { orderIds: new Set<string>(), unitsOrdered: 0, unitsSold: 0, pendingUnits: 0, revenue: 0, potentialRevenue: 0 };
    const orderStatus = new Map<string, string>();
    const sizeUnits = new Map<string, number>();
    const providers = new Map<string, { orders: Set<string>; units: number; revenue: number }>();
    const monthly = new Map<string, { units: number; revenue: number; orders: Set<string> }>();
    const byOrder = new Map<string, InsightOrder>();

    for (const line of lines) {
        const isCancelled = line.fulfillmentStatus === 'Cancelled';
        // Sold = paid for (or delivered COD), and not fully refunded
        const isPaid = line.paymentStatus === 'Paid' || (line.fulfillmentStatus === 'Delivered' && line.paymentStatus !== 'Refunded');
        const provider = line.provider ?? 'Razorpay';
        const quantity = Number(line.quantity) || 0;
        const lineTotal = line.price * quantity;
        const paidLineTotal = isPaid ? lineTotal : 0;

        totals.orderIds.add(line.orderId);
        if (!isCancelled) totals.unitsOrdered += quantity;
        if (isPaid) totals.unitsSold += quantity;
        if (!isPaid && !isCancelled) totals.pendingUnits += quantity;
        totals.revenue += paidLineTotal;
        if (!isCancelled) totals.potentialRevenue += lineTotal;

        orderStatus.set(line.orderId, line.fulfillmentStatus);

        if (!isCancelled) {
            const size = line.size ?? 'Standard';
            sizeUnits.set(size, (sizeUnits.get(size) ?? 0) + quantity);
        }

        const prov = providers.get(provider) ?? { orders: new Set<string>(), units: 0, revenue: 0 };
        prov.orders.add(line.orderId);
        prov.units += quantity;
        prov.revenue += paidLineTotal;
        providers.set(provider, prov);

        if (line.createdAt >= twelveMonthsAgo && !isCancelled) {
            const month = line.createdAt.toISOString().slice(0, 7);
            const m = monthly.get(month) ?? { units: 0, revenue: 0, orders: new Set<string>() };
            m.units += quantity;
            m.revenue += paidLineTotal;
            m.orders.add(line.orderId);
            monthly.set(month, m);
        }

        let order = byOrder.get(line.orderId);
        if (!order) {
            order = {
                _id: line.orderId,
                razorpayOrderId: line.razorpayOrderId,
                orderNumber: line.orderNumber,
                createdAt: line.createdAt,
                address: { firstName: line.firstName, lastName: line.lastName, email: line.email, phone: line.phone, city: line.city, country: line.country },
                status: line.fulfillmentStatus,
                paymentStatus: line.paymentStatus,
                provider,
                isPaid,
                quantity: 0,
                subtotal: 0,
                lines: []
            };
            byOrder.set(line.orderId, order);
        }
        order.quantity += quantity;
        order.subtotal += lineTotal;
        order.lines.push({ size: line.size, quantity });
    }

    const totalUnitsOrdered = totals.unitsOrdered;

    // statusBreakdown: the order stages (Placed … Cancelled); fulfillmentBreakdown: every stored status,
    // including Pending (awaiting payment)
    const fulfillmentBreakdown: Record<string, number> = Object.fromEntries(ORDER_FULFILLMENT_STATUSES.map((s) => [s, 0]));
    for (const status of orderStatus.values()) {
        fulfillmentBreakdown[status] = (fulfillmentBreakdown[status] || 0) + 1;
    }
    const statusBreakdown: Record<string, number> = Object.fromEntries(ORDER_STAGES.map((s) => [s, fulfillmentBreakdown[s] || 0]));

    const sizeBreakdown = Object.fromEntries(sizeUnits);

    const paymentBreakdown: Record<string, { count: number; units: number; revenue: number }> = {
        Razorpay: { count: 0, units: 0, revenue: 0 },
        Stripe: { count: 0, units: 0, revenue: 0 },
        COD: { count: 0, units: 0, revenue: 0 }
    };
    for (const [provider, row] of providers) {
        paymentBreakdown[provider] = { count: row.orders.size, units: row.units, revenue: Math.round(row.revenue * 100) / 100 };
    }

    const monthlySales = [...monthly.entries()]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([month, row]) => ({
            month,
            units: row.units,
            revenue: Math.round(row.revenue * 100) / 100,
            orders: row.orders.size
        }));

    const recentOrders = [...byOrder.values()]
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a._id < b._id ? 1 : a._id > b._id ? -1 : 0))
        .slice(0, 15)
        .map((o) => ({
            orderId: o._id,
            razorpayOrderId: o.razorpayOrderId ?? null,
            orderNumber: o.orderNumber,   // older orders only
            date: o.createdAt,
            customer: {
                name: `${o.address.firstName || ''} ${o.address.lastName || ''}`.trim() || 'Valued Customer',
                email: o.address.email || '',
                phone: o.address.phone || '',
                city: o.address.city || '',
                country: o.address.country || ''
            },
            sizes: o.lines.map((l) => `${l.size || 'Standard'} (x${l.quantity || 1})`).join(', '),
            quantity: o.quantity,
            subtotal: Math.round(o.subtotal * 100) / 100,
            status: o.status,
            paymentStatus: o.paymentStatus,
            paymentMethod: o.provider,
            payment: Boolean(o.isPaid)
        }));

    const reviewBreakdown: Record<number, number> = { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 };
    let totalReviews = 0;
    let ratingSum = 0;
    for (const row of ratingRows) {
        const star = roundHalfEven(row.rating);
        const n = Number(row.count);
        if (reviewBreakdown[star] !== undefined) reviewBreakdown[star] += n;
        totalReviews += n;
        ratingSum += Number(row.sum);
    }
    const averageRating = totalReviews > 0 ? Math.round((ratingSum / totalReviews) * 10) / 10 : (product.ratingAverage || 0);
    const breakdownPercentages: Record<number, number> = {};
    for (let star = 1; star <= 5; star++) {
        breakdownPercentages[star] = totalReviews > 0 ? Math.round((reviewBreakdown[star] / totalReviews) * 100) : 0;
    }

    // Inventory
    const currentStock = product.stock;
    const sizeStockObj: Record<string, number> = product.sizeStock && typeof product.sizeStock === 'object' ? product.sizeStock : {};
    const stockStatus = currentStock === 0 ? "Out of Stock" : currentStock <= 10 ? "Low Stock" : "In Stock";
    const totalInventoryHandled = currentStock + totalUnitsOrdered;
    const sellThroughRate = totalInventoryHandled > 0 ? Math.round((totalUnitsOrdered / totalInventoryHandled) * 100) : 0;

    const insightsData = {
        product: {
            _id: product._id,
            name: product.name,
            description: product.description,
            price: product.price,
            discount: product.discount || 0,
            discountedPrice: product.discount > 0 ? Math.round(product.price * (1 - product.discount / 100) * 100) / 100 : product.price,
            category: product.category,
            attributes: product.attributes || [],
            variants: product.variants || [],
            specifications: product.specifications || null,
            sizes: product.sizes || [],
            image: product.image || [],
            bestseller: !!product.bestseller,
            date: product.date,
            createdAt: product.createdAt
        },
        sales: {
            totalOrders: totals.orderIds.size,
            totalUnitsOrdered,
            totalUnitsSold: totals.unitsSold,
            pendingUnits: totals.pendingUnits,
            totalRevenue: Math.round(totals.revenue * 100) / 100,
            potentialRevenue: Math.round(totals.potentialRevenue * 100) / 100,
            statusBreakdown,
            fulfillmentBreakdown,
            sizeBreakdown,
            paymentBreakdown,
            recentOrders,
            monthlySales
        },
        inventory: {
            currentStock,
            sizeStock: sizeStockObj,
            variantStock: (product.variants || []).map((v) => ({
                label: v.label,
                title: v.title || v.label,
                sku: v.sku || '',
                status: v.status || 'active',
                price: v.price,
                stock: v.stock,
                lowStockThreshold: v.lowStockThreshold ?? 5
            })),
            stockStatus,
            sellThroughRate,
            totalInventoryHandled
        },
        reviews: {
            stats: {
                totalReviews,
                averageRating,
                breakdown: reviewBreakdown,
                breakdownPercentages
            },
            items: latestReviews.map((r) => ({
                _id: r._id,
                userName: r.userName,
                userId: r.userId,
                rating: r.rating,
                title: r.title,
                comment: r.comment,
                verifiedPurchase: r.verifiedPurchase,
                status: r.status,
                createdAt: r.createdAt
            }))
        }
    };

    res.status(200).json(
        new ApiResponse(200, insightsData, "Product insights fetched successfully")
    );
});

export {
    prepareNewProduct,
    addProducts,
    listProducts,
    getProductForEdit,
    getProductStats,
    updateProduct,
    removeProduct,
    singleProduct,
    updateDiscount,
    getProductInsights
}
