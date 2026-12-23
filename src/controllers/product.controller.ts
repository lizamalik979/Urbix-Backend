import { asyncHandler } from '../utils/asyncHandler.js'
import { Product } from '../models/product.model.js'
import { Order, ORDER_FULFILLMENT_STATUSES, ORDER_STAGES } from '../models/order.model.js'
import { Payment } from '../models/payment.model.js'
import { Review } from '../models/review.model.js'
import { Category, slugify } from '../models/category.model.js'
import { findSubCategory } from '../utils/subCategories.js'
import { ApiResponse } from '../utils/ApiResponse.js'
import { ApiError } from '../utils/ApiError.js'
import mongoose, { isValidObjectId, type SortOrder } from 'mongoose'
import { VARIANT_SEPARATOR, getEffectiveAttributes, type ProductAttribute, type VariantImageLink } from '../utils/variantPricing.js'
import { escapeRegex, getPagination, buildPagination } from '../utils/validate.js'
import {
    DEFAULT_PRODUCT_SORT,
    PRODUCT_SORTS,
    RELEVANCE_SORT,
    offerFilters,
    productListFilter,
    productSortKey,
    stockFilter,
    toMongoSort
} from '../utils/productListFilters.js'
import { afterCondition, andFilter, cursorAfter, decodeCursor } from '../utils/keysetPaging.js'
import { filterKey, productCounts, textSearchHits } from '../services/productListCache.js'
import { PRODUCT_CARD_PROJECTION } from '../utils/productCard.js'
import { catalogSearchFilter, cleanSearchQuery, looksLikeSku, normaliseSku, searchRankStages } from '../utils/productSearch.js'
import { resolveRequestUser } from '../middlewares/auth.js'
import { extractToken } from '../utils/tokenBlacklist.js'
import type { Request } from 'express'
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

type Filter = Record<string, unknown>;
type SortSpec = Record<string, SortOrder | { $meta: 'textScore' }>;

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
 * Option values become cart keys (`cartData.<productId>.<label>`) and sizeStock keys, and labels are
 * joined with " / ", so "." (Mongo path separator), a leading "$" and " / " would corrupt carts.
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
    excludeProductId: mongoose.Types.ObjectId | null
): Promise<void> => {
    const skus = Array.from(new Set(variants.map((v) => v.sku).filter(Boolean)));
    if (skus.length === 0) return;
    const filter: Filter = { 'variants.sku': { $in: skus } };
    if (excludeProductId) filter._id = { $ne: excludeProductId };
    const others = await Product.find(filter)
        .collation({ locale: 'en', strength: 2 })
        .select('name variants.sku')
        .lean<{ name: string; variants?: { sku?: string }[] }[]>();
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
const resolveSubCategory = async (category: string, value: unknown): Promise<string> => {
    const wanted = readText(value, 'subCategory', { max: 100 });
    if (!wanted) return '';
    const found = await Category.findOne({ $or: [{ name: category }, { slug: slugify(category) }] })
        .select('name subCategories')
        .lean();
    if (!found) {
        throw new ApiError(400, `Category '${category}' doesn't exist, so it can't have the sub-category '${wanted}'`);
    }
    const sub = findSubCategory(found.subCategories ?? [], wanted);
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
const prepareNewProduct = async (rawBody: unknown, { excludeProductId = null }: { excludeProductId?: mongoose.Types.ObjectId | null } = {}) => {
    const body = (rawBody && typeof rawBody === 'object' ? rawBody : {}) as Record<string, unknown>;

    const name = readText(body.name, 'name', { required: true, max: 200 });
    const description = readText(body.description, 'description', { max: 5000 }) || '';
    const sentVariants = parseVariants(body.variants);
    const variantsSent = (sentVariants ?? []).length > 0;
    // With variants the product price is derived from them, so a base price is optional
    let price = readNumber(body.price, 'price', { required: !variantsSent, min: 0, max: MAX_PRICE }) ?? 0;
    const category = readText(body.category, 'category', { required: true, max: 100 });
    const subCategory = await resolveSubCategory(category as string, body.subCategory);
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
    await checkSkusAcrossCatalogue(resolved, excludeProductId);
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

// Function for add product (Dynamic attributes & any product type)
const addProducts = asyncHandler(async (req, res) => {
    const productData = await Product.create(await prepareNewProduct(req.body));

    res.status(200).json(
        new ApiResponse(200, productData, "Product Added Successfully")
    );
});

/**
 * How deep numbered paging may go, in products (PRODUCT_LIST_MAX_OFFSET, default 5,000). Past it a client gets a
 * 400 and should switch to cursor paging: skip/limit reads and discards every row before the page.
 */
const MAX_LIST_OFFSET = Math.max(100, Number(process.env.PRODUCT_LIST_MAX_OFFSET) || 5000);

/**
 * Whether this list request gets full product documents. Only a signed-in admin does (the admin panel's list,
 * dashboard and categories pages need stock, SKUs and every variant field); everyone else gets card fields.
 * Requests without a token skip the lookup, and a bad token just means card fields, never an error.
 */
const wantsFullProducts = async (req: Request): Promise<boolean> => {
    if (!extractToken(req)) return false;
    const { user } = await resolveRequestUser(req, { preferAdmin: true });
    return user?.role === 'admin';
};

/**
 * One page of products. Card mode selects PRODUCT_CARD_PROJECTION and skips building Mongoose documents
 * (lean), which is most of the cost of a listing; full mode returns documents as before.
 */
const findProductPage = async (
    filter: Filter,
    sort: SortSpec,
    { skip = 0, limit, rankBy }: { skip?: number; limit: number; rankBy?: string | null },
    full: boolean
) => {
    // Catalogue search, best match first (admin only, so always full documents). Hydrated, so the JSON is the
    // same as Product.find's: no `search` fields and no rank.
    if (rankBy) {
        const rows = await Product.aggregate([
            { $match: filter },
            ...searchRankStages(rankBy),
            { $skip: skip },
            { $limit: limit },
            { $project: { search: 0, _searchRank: 0 } }
        ]);
        return rows.map((row) => Product.hydrate(row));
    }
    const query = Product.find(filter).sort(sort).skip(skip).limit(limit);
    return full ? query.exec() : query.select(PRODUCT_CARD_PROJECTION).lean().exec();
};

/** A list row as a plain object, whether it came back as a document or lean. */
const plainRow = (row: unknown): Record<string, unknown> | undefined => {
    if (!row || typeof row !== 'object') return undefined;
    const withToObject = row as { toObject?: () => Record<string, unknown> };
    return typeof withToObject.toObject === 'function' ? withToObject.toObject() : (row as Record<string, unknown>);
};

/** Products matching `filter`, from the 60 s count cache. */
const countProducts = (filter: Filter): Promise<number> =>
    productCounts.get(filterKey(filter), () => Product.countDocuments(filter));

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
 * full documents (sent with Cache-Control: private, no-store).
 *
 * search=… uses the full-text index, falling back to a case-insensitive name match when nothing matches.
 *
 * search=…&searchMode=catalog (signed-in admins; others get the full-text search): name or SKU search instead
 * (utils/productSearch.ts). Every word must start a word of the name or be part of a SKU; a query that is exactly
 * one SKU returns only that product. With sort=relevance, or no sort, numbered and legacy pages come best match
 * first; any other sort orders the matches by it. Cursor paging always uses its sort.
 */
const listProducts = asyncHandler(async (req, res) => {
    const q = (req.query || {}) as Record<string, unknown>;
    const filter: Filter = productListFilter(q);
    const cursorMode = q.cursor !== undefined;
    const full = await wantsFullProducts(req);
    if (full) res.setHeader('Cache-Control', 'private, no-store');

    const sortKey = productSortKey(q.sort);
    const sort = PRODUCT_SORTS[sortKey ?? DEFAULT_PRODUCT_SORT];
    let sortSpec: SortSpec = toMongoSort(sort);

    const search = cleanSearchQuery(q.search);
    // Set when the page is ranked by catalogue-search relevance rather than a sort
    let rankBy: string | null = null;
    if (search && q.searchMode === 'catalog' && full) {
        // Nothing searchable (only punctuation): match nothing rather than everything
        let condition: Filter = catalogSearchFilter(search) ?? { _id: null };
        if (looksLikeSku(search)) {
            const exact = { 'search.skus': normaliseSku(search) };
            if (await Product.exists({ ...filter, ...exact })) condition = exact;
        }
        Object.assign(filter, condition);
        if ((q.sort === 'relevance' || !sortKey) && !cursorMode) rankBy = search;
    } else if (search) {
        const textFilter = { ...filter, $text: { $search: search } };
        const textHits = await textSearchHits.get(filterKey(textFilter), async () => Boolean(await Product.exists(textFilter)));
        if (textHits) {
            Object.assign(filter, textFilter);
            if (!sortKey && !cursorMode) sortSpec = RELEVANCE_SORT;
        } else {
            filter.name = { $regex: escapeRegex(search), $options: 'i' };
        }
    }

    // Cursor ("load more") mode: limit+1 rows tell us whether there is a next page, so no count is needed
    if (cursorMode) {
        if (!sort.keyset) {
            throw new ApiError(400, "Cursor paging supports sort=newest, oldest, low-high, high-low, name-asc or name-desc");
        }
        const { limit } = getPagination(q, { defaultLimit: 20, maxLimit: 100 });
        const after = decodeCursor(q.cursor, sortKey ?? DEFAULT_PRODUCT_SORT);
        const pageFilter = after ? andFilter(filter, afterCondition(sort, after)) : filter;

        const [rows, total] = await Promise.all([
            findProductPage(pageFilter, sortSpec, { limit: limit + 1 }, full),
            q.withTotal === 'true' ? countProducts(filter) : Promise.resolve(undefined)
        ]);
        const hasNextPage = rows.length > limit;
        const products = hasNextPage ? rows.slice(0, limit) : rows;
        const pagination = {
            limit,
            hasNextPage,
            nextCursor: hasNextPage ? cursorAfter(plainRow(products.at(-1)), sort, sortKey ?? DEFAULT_PRODUCT_SORT) : null,
            ...(total !== undefined && { total })
        };
        return res.status(200).json(
            new ApiResponse(200, products, products.length === 0 ? "No products found" : "Products fetched successfully", pagination)
        );
    }

    // Numbered pages
    if (q.page !== undefined || q.paginate === 'true') {
        const { page, limit, skip } = getPagination(q, { defaultLimit: 20, maxLimit: 100 });
        const maxPage = Math.max(1, Math.floor(MAX_LIST_OFFSET / limit));
        if (page > maxPage) {
            throw new ApiError(400, `page can be at most ${maxPage} with limit=${limit}. Use cursor paging to go further.`);
        }

        const [total, products] = await Promise.all([
            countProducts(filter),
            findProductPage(filter, sortSpec, { skip, limit, rankBy }, full)
        ]);
        const meta = buildPagination(total, page, limit);
        const pagination = { ...meta, currentPage: page, pageSize: limit, maxPage };

        const responsePayload = q.paginate === 'true'
            ? { products, total, totalPages: meta.totalPages, currentPage: page, pageSize: limit }
            : products;

        return res.status(200).json(
            new ApiResponse(200, responsePayload, products.length === 0 ? "No products found" : "Products fetched successfully", pagination)
        );
    }

    // Legacy mode (no page, no cursor): capped so one request can't load the whole catalogue. Deprecated.
    const cap = Math.max(1, Number(process.env.PRODUCT_LIST_MAX) || 500);
    const [total, products] = await Promise.all([
        countProducts(filter),
        findProductPage(filter, sortSpec, { limit: cap, rankBy }, full)
    ]);
    const pagination = {
        ...buildPagination(total, 1, cap),
        currentPage: 1,
        pageSize: products.length,
        truncated: total > products.length
    };

    res.setHeader('Deprecation', 'true');
    res.status(200).json(
        new ApiResponse(200, products, products.length === 0 ? "Products list is empty" : "Products Fetched Successfully", pagination)
    );
});

/**
 * GET /product/:id/edit (admin): one product with every field the edit form needs. Never cached.
 */
const getProductForEdit = asyncHandler(async (req, res) => {
    const id = req.params.id;
    if (typeof id !== 'string' || !isValidObjectId(id)) {
        throw new ApiError(400, "Invalid Product ID");
    }
    const product = await Product.findById(id);
    if (!product) throw new ApiError(404, "Product not found");

    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json(new ApiResponse(200, product, "Product fetched successfully"));
});

/**
 * GET /product/stats?lowStock=10 (admin): catalogue counts for the admin's quick views and categories page.
 *
 *   totals      all, in stock (above lowStock), low (1..lowStock), out (0 or less), on sale, bestsellers.
 *               Built from the same filters as /product/list (minStock, maxStock, minDiscount=1, bestseller),
 *               so a count always equals the total of the list it opens.
 *   byCategory  per category name (including names no category has): products, in/low/out, units on hand,
 *               lowest and highest sale price, and up to 4 products (name order) for preview thumbnails.
 */
const getProductStats = asyncHandler(async (req, res) => {
    const lowStock = Math.min(10_000, Math.max(1, Math.floor(Number(req.query.lowStock)) || 10));
    const filters = {
        all: {},
        inStock: stockFilter({ minStock: String(lowStock + 1) }),
        lowStock: stockFilter({ minStock: '1', maxStock: String(lowStock) }),
        outOfStock: { stock: { $lte: 0 } },
        onSale: offerFilters({ minDiscount: '1' }),
        bestseller: offerFilters({ bestseller: 'true' })
    };
    const salePrice = {
        $floor: { $add: [{ $multiply: ['$price', { $subtract: [1, { $divide: [{ $ifNull: ['$discount', 0] }, 100] }] }] }, 0.5] }
    };
    const countIf = (condition: unknown) => ({ $sum: { $cond: [condition, 1, 0] } });

    const [totalsList, byCategory] = await Promise.all([
        Promise.all(Object.entries(filters).map(async ([key, f]) => [key, await countProducts(f)] as const)),
        Product.aggregate([
            { $sort: { name: 1, _id: 1 } },
            {
                $group: {
                    _id: '$category',
                    total: { $sum: 1 },
                    inStock: countIf({ $gt: ['$stock', lowStock] }),
                    lowStock: countIf({ $and: [{ $gt: ['$stock', 0] }, { $lte: ['$stock', lowStock] }] }),
                    outOfStock: countIf({ $lte: ['$stock', 0] }),
                    units: { $sum: { $max: [{ $ifNull: ['$stock', 0] }, 0] } },
                    minPrice: { $min: salePrice },
                    maxPrice: { $max: salePrice },
                    preview: { $firstN: { n: 4, input: { _id: '$_id', name: '$name', image: { $first: '$image' } } } }
                }
            },
            { $project: { _id: 0, category: '$_id', total: 1, inStock: 1, lowStock: 1, outOfStock: 1, units: 1, minPrice: 1, maxPrice: 1, preview: 1 } },
            { $sort: { category: 1 } }
        ])
    ]);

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
    const targetId = body.id || body.productId;

    if (typeof targetId !== 'string' || !isValidObjectId(targetId)) {
        throw new ApiError(400, "Invalid Product ID");
    }

    const product = await Product.findById(targetId);
    if (!product) {
        throw new ApiError(404, "Product not found");
    }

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

    // Apply field updates to the document (not saved yet)
    if (name) product.name = name;
    if (description !== undefined) product.description = description;
    if (price !== undefined) product.price = price;
    const previousCategory = product.category;
    if (category) product.category = category;
    if (body.subCategory !== undefined) {
        product.subCategory = await resolveSubCategory(product.category, body.subCategory);
    } else if (product.category !== previousCategory) {
        // The old sub-category belongs to the old category
        product.subCategory = '';
    }
    if (bestseller !== undefined) product.bestseller = bestseller;
    if (discount !== undefined) product.discount = discount;
    if (parsedAttributes !== undefined) product.attributes = cleanAttributes(parsedAttributes) as unknown as typeof product.attributes;
    if (legacySizes !== undefined) product.sizes = legacySizes;
    if (specifications !== undefined) product.specifications = specifications as unknown as typeof product.specifications;

    const effectiveAttributes = getEffectiveAttributes(product);
    const sizeValues = sizeValuesOf(product.attributes?.length ? product.attributes : [{ name: 'Size', values: (product.sizes || []) as string[] }]);
    const sizeStockInput = parseSizeStock(body.sizeStock, sizeValues);

    if (sizeStockInput && Object.keys(sizeStockInput.map).length > 0) {
        // Per-size stock wins; the total is their sum so the two never disagree
        product.sizeStock = new Map(Object.entries(sizeStockInput.map));
        product.stock = sizeStockInput.total;
    } else {
        if (sizeStockInput) product.sizeStock = new Map<string, number>();
        if (stockInput !== undefined) product.stock = stockInput;
        // Drop per-size counts for sizes the product no longer has
        if (product.sizeStock instanceof Map) {
            for (const key of [...product.sizeStock.keys()]) {
                if (!sizeValues.includes(key)) product.sizeStock.delete(key);
            }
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
    product.image = finalImages;

    product.variantImages = resolveVariantImages(
        body.variantImages !== undefined ? body.variantImages : (product.variantImages || []),
        effectiveAttributes,
        finalImages
    ) as unknown as typeof product.variantImages;
    product.variantPrices = variantPrices as unknown as typeof product.variantPrices;

    // Variants: replaced when sent; otherwise the stored ones are re-checked against the new attributes and images
    const sentVariants = body.variants !== undefined ? (parseVariants(body.variants) ?? []) : undefined;
    let variants: CleanVariant[];
    if (sentVariants !== undefined) {
        const resolved = resolveVariants(sentVariants, effectiveAttributes, finalImages, { defaultPrice: price ?? null });
        await checkSkusAcrossCatalogue(resolved, product._id);
        assertNoVariantIssues(resolved.issues, sentVariants);
        variants = resolved.variants;
    } else {
        const stored = (product.toObject().variants || []) as unknown[];
        variants = resolveVariants(stored, effectiveAttributes, finalImages, { strict: false }).variants;
    }
    product.variants = variants as unknown as typeof product.variants;
    if (variants.length > 0 && body.variants === undefined && stockInput !== undefined) {
        // The total is the sum of the variants' stock, so a bare total would be silently overwritten
        throw new ApiError(400, "This product's stock is set per variant. Restock its variants instead.");
    }
    if (variants.length > 0) {
        const summary = summarizeVariants(variants, price ?? product.price);
        product.price = summary.price;
        product.stock = summary.stock;
        product.sizeStock = new Map<string, number>();
        product.variantPrices = [] as unknown as typeof product.variantPrices;
        product.variantImages = [] as unknown as typeof product.variantImages;
    }

    await product.save();

    res.status(200).json(
        new ApiResponse(200, product, "Product Updated Successfully")
    );
});

// Function for removing product
const removeProduct = asyncHandler(async(req, res) => {
    const { id, productId } = req.body;
    const targetId = id || productId;

    if (!isValidObjectId(targetId)) {
        throw new ApiError(400, "Invalid ProductId");
    }

    const product = await Product.findById(targetId);
    if (!product) {
        throw new ApiError(404, "Product Not Found");
    }

    await Product.findByIdAndDelete(targetId);

    res.status(200).json(
        new ApiResponse(200, {}, "Product Removed Successfully")
    );
});

// Function for single product info
const singleProduct = asyncHandler(async (req, res) => {

    const {productId, id} = req.body;
    const targetId = productId || id;

    if(!isValidObjectId(targetId)){
        throw new ApiError(400, "Invalid product Id");
    }

    const product = await Product.findById(targetId);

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
    const { id, productId, discount } = req.body;
    const targetId = id || productId;

    if (!isValidObjectId(targetId)) {
        throw new ApiError(400, "Invalid Product ID");
    }

    if (discount === undefined || isNaN(Number(discount))) {
        throw new ApiError(400, "Discount value is required");
    }

    const numDiscount = Math.min(100, Math.max(0, Number(discount)));

    const product = await Product.findById(targetId);
    if (!product) {
        throw new ApiError(404, "Product not found");
    }

    product.discount = numDiscount;
    await product.save();

    res.status(200).json(
        new ApiResponse(200, product, `Discount updated to ${numDiscount}% successfully`)
    );
});

// Legacy admin-panel labels for fulfillment statuses
interface InsightAddress {
    firstName?: string;
    lastName?: string;
    email?: string | null;
    phone?: string;
    city?: string;
    country?: string;
}

interface InsightFacets {
    totals?: { unitsOrdered?: number; unitsSold?: number; pendingUnits?: number; revenue?: number; potentialRevenue?: number; orderIds?: unknown[] }[];
    statuses?: { _id: string; count: number }[];
    sizes?: { _id: string; units: number }[];
    providers?: { _id: string; orders: unknown[]; units: number; revenue: number }[];
    monthly?: { _id: string; units: number; revenue: number; orders: unknown[] }[];
    recent?: {
        _id: mongoose.Types.ObjectId;
        razorpayOrderId?: string;
        orderNumber?: string;
        createdAt?: Date;
        address?: InsightAddress;
        status?: string;
        paymentStatus?: string;
        provider?: string;
        isPaid?: boolean;
        quantity: number;
        subtotal: number;
        lines: { size?: string | null; quantity?: number }[];
    }[];
}

// Function for Product Dashboard & Insights (Orders, Units, Revenue, Sizes, Reviews, Inventory)
const getProductInsights = asyncHandler(async (req, res) => {
    const targetId = req.params.productId || req.query.productId || req.body?.productId;

    if (typeof targetId !== 'string' || !isValidObjectId(targetId)) {
        throw new ApiError(400, "Invalid Product ID");
    }

    const product = await Product.findById(targetId);
    if (!product) {
        throw new ApiError(404, "Product not found");
    }

    const pid = new mongoose.Types.ObjectId(targetId);
    const twelveMonthsAgo = (() => {
        const d = new Date();
        return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 11, 1));
    })();

    const lineTotal = { $multiply: ['$items.priceAtTimeOfPurchase', '$items.quantity'] };
    const paidLineTotal = { $cond: ['$isPaid', lineTotal, 0] };

    // One aggregation over the orders that contain this product (uses the items.productId index)
    const [facets = {}] = await Order.aggregate<InsightFacets>([
        { $match: { 'items.productId': pid } },
        {
            $lookup: {
                from: Payment.collection.name,
                let: { oid: '$_id' },
                pipeline: [
                    { $match: { $expr: { $eq: ['$orderId', '$$oid'] } } },
                    { $sort: { createdAt: 1 } },
                    { $limit: 1 },
                    { $project: { paymentProvider: 1 } }
                ],
                as: 'pay'
            }
        },
        {
            $addFields: {
                provider: { $ifNull: [{ $arrayElemAt: ['$pay.paymentProvider', 0] }, 'Razorpay'] },
                isCancelled: { $eq: ['$fulfillmentStatus', 'Cancelled'] },
                // Sold = paid for (or delivered COD), and not fully refunded
                isPaid: {
                    $or: [
                        { $eq: ['$paymentStatus', 'Paid'] },
                        { $and: [{ $eq: ['$fulfillmentStatus', 'Delivered'] }, { $ne: ['$paymentStatus', 'Refunded'] }] }
                    ]
                }
            }
        },
        { $unwind: '$items' },
        { $match: { 'items.productId': pid } },
        {
            $facet: {
                totals: [
                    {
                        $group: {
                            _id: null,
                            orderIds: { $addToSet: '$_id' },
                            unitsOrdered: { $sum: { $cond: ['$isCancelled', 0, '$items.quantity'] } },
                            unitsSold: { $sum: { $cond: ['$isPaid', '$items.quantity', 0] } },
                            pendingUnits: { $sum: { $cond: [{ $or: ['$isPaid', '$isCancelled'] }, 0, '$items.quantity'] } },
                            revenue: { $sum: paidLineTotal },
                            potentialRevenue: { $sum: { $cond: ['$isCancelled', 0, lineTotal] } }
                        }
                    }
                ],
                statuses: [
                    { $group: { _id: '$_id', status: { $first: '$fulfillmentStatus' } } },
                    { $group: { _id: '$status', count: { $sum: 1 } } }
                ],
                sizes: [
                    { $match: { isCancelled: false } },
                    { $group: { _id: { $ifNull: ['$items.size', 'Standard'] }, units: { $sum: '$items.quantity' } } }
                ],
                providers: [
                    {
                        $group: {
                            _id: '$provider',
                            orders: { $addToSet: '$_id' },
                            units: { $sum: '$items.quantity' },
                            revenue: { $sum: paidLineTotal }
                        }
                    }
                ],
                monthly: [
                    { $match: { createdAt: { $gte: twelveMonthsAgo }, isCancelled: false } },
                    {
                        $group: {
                            _id: { $dateToString: { format: '%Y-%m', date: '$createdAt' } },
                            units: { $sum: '$items.quantity' },
                            revenue: { $sum: paidLineTotal },
                            orders: { $addToSet: '$_id' }
                        }
                    },
                    { $sort: { _id: 1 } }
                ],
                recent: [
                    {
                        $group: {
                            _id: '$_id',
                            razorpayOrderId: { $first: '$razorpayOrderId' },
                            orderNumber: { $first: '$orderNumber' },
                            createdAt: { $first: '$createdAt' },
                            address: { $first: '$shippingAddress' },
                            status: { $first: '$fulfillmentStatus' },
                            paymentStatus: { $first: '$paymentStatus' },
                            provider: { $first: '$provider' },
                            isPaid: { $first: '$isPaid' },
                            quantity: { $sum: '$items.quantity' },
                            subtotal: { $sum: lineTotal },
                            lines: { $push: { size: '$items.size', quantity: '$items.quantity' } }
                        }
                    },
                    { $sort: { createdAt: -1 } },
                    { $limit: 15 }
                ]
            }
        }
    ]);

    const totals = facets.totals?.[0] || {};
    const totalUnitsOrdered = totals.unitsOrdered || 0;

    // statusBreakdown: the order stages (Placed … Cancelled); fulfillmentBreakdown: every stored status,
    // including Pending (awaiting payment)
    const fulfillmentBreakdown: Record<string, number> = Object.fromEntries(ORDER_FULFILLMENT_STATUSES.map((s) => [s, 0]));
    for (const row of facets.statuses || []) {
        fulfillmentBreakdown[row._id] = (fulfillmentBreakdown[row._id] || 0) + row.count;
    }
    const statusBreakdown: Record<string, number> = Object.fromEntries(ORDER_STAGES.map((s) => [s, fulfillmentBreakdown[s] || 0]));

    const sizeBreakdown = Object.fromEntries((facets.sizes || []).map((row) => [row._id, row.units]));

    const paymentBreakdown: Record<string, { count: number; units: number; revenue: number }> = {
        Razorpay: { count: 0, units: 0, revenue: 0 },
        Stripe: { count: 0, units: 0, revenue: 0 },
        COD: { count: 0, units: 0, revenue: 0 }
    };
    for (const row of facets.providers || []) {
        paymentBreakdown[row._id] = { count: row.orders.length, units: row.units, revenue: Math.round(row.revenue * 100) / 100 };
    }

    const monthlySales = (facets.monthly || []).map((row) => ({
        month: row._id,
        units: row.units,
        revenue: Math.round(row.revenue * 100) / 100,
        orders: row.orders.length
    }));

    const recentOrders = (facets.recent || []).map((o) => ({
        orderId: o._id,
        razorpayOrderId: o.razorpayOrderId ?? null,
        orderNumber: o.orderNumber,   // older orders only
        date: o.createdAt,
        customer: {
            name: `${o.address?.firstName || ''} ${o.address?.lastName || ''}`.trim() || 'Valued Customer',
            email: o.address?.email || '',
            phone: o.address?.phone || '',
            city: o.address?.city || '',
            country: o.address?.country || ''
        },
        sizes: o.lines.map((l) => `${l.size || 'Standard'} (x${l.quantity || 1})`).join(', '),
        quantity: o.quantity,
        subtotal: Math.round(o.subtotal * 100) / 100,
        status: o.status,
        paymentStatus: o.paymentStatus,
        paymentMethod: o.provider,
        payment: Boolean(o.isPaid)
    }));

    // Reviews: statistics over all reviews, plus the latest 20 for display
    const [ratingRows, latestReviews] = await Promise.all([
        Review.aggregate<{ _id: number; count: number; sum: number }>([
            { $match: { productId: pid } },
            { $group: { _id: { $round: ['$rating', 0] }, count: { $sum: 1 }, sum: { $sum: '$rating' } } }
        ]),
        Review.find({ productId: pid })
            .select('userName userId rating title comment verifiedPurchase status createdAt')
            .sort({ createdAt: -1, _id: -1 })
            .limit(20)
            .lean()
    ]);

    const reviewBreakdown: Record<number, number> = { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 };
    let totalReviews = 0;
    let ratingSum = 0;
    for (const row of ratingRows) {
        if (reviewBreakdown[row._id] !== undefined) reviewBreakdown[row._id] += row.count;
        totalReviews += row.count;
        ratingSum += row.sum;
    }
    const averageRating = totalReviews > 0 ? Math.round((ratingSum / totalReviews) * 10) / 10 : (product.ratingAverage || 0);
    const breakdownPercentages: Record<number, number> = {};
    for (let star = 1; star <= 5; star++) {
        breakdownPercentages[star] = totalReviews > 0 ? Math.round((reviewBreakdown[star] / totalReviews) * 100) : 0;
    }

    // Inventory
    const currentStock = product.stock !== undefined ? product.stock : 50;
    let sizeStockObj: Record<string, number> = {};
    if (product.sizeStock instanceof Map) {
        sizeStockObj = Object.fromEntries(product.sizeStock);
    } else if (typeof product.sizeStock === 'object' && product.sizeStock !== null) {
        sizeStockObj = product.sizeStock;
    }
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
            totalOrders: totals.orderIds?.length || 0,
            totalUnitsOrdered,
            totalUnitsSold: totals.unitsSold || 0,
            pendingUnits: totals.pendingUnits || 0,
            totalRevenue: Math.round((totals.revenue || 0) * 100) / 100,
            potentialRevenue: Math.round((totals.potentialRevenue || 0) * 100) / 100,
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
