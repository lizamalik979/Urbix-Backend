/**
 * Product reads shared by the product controller (products area). Rows come back in the API's shape: the
 * columns below, keyed and ordered as the old Product documents' JSON (`_id` first, nested data from the JSON
 * columns as stored). The derived search columns and max_active_variant_discount are never selected for clients.
 */
import { and, asc, eq, inArray, ne, or, type SQL } from 'drizzle-orm';
import { db } from '../db/pool.js';
import type { Executor } from '../db/tx.js';
import { products, productSearchTerms } from '../db/schema/products.js';
import { categories, subCategories } from '../db/schema/catalog.js';
import { slugify } from '../domain/categories.js';
import { normaliseSku } from '../utils/productSearch.js';

/** Every column a client sees, in the old document order. */
export const PRODUCT_COLUMNS = {
    _id: products._id,
    name: products.name,
    description: products.description,
    price: products.price,
    image: products.image,
    category: products.category,
    subCategory: products.subCategory,
    attributes: products.attributes,
    variantImages: products.variantImages,
    variantPrices: products.variantPrices,
    variants: products.variants,
    specifications: products.specifications,
    sizes: products.sizes,
    stock: products.stock,
    sizeStock: products.sizeStock,
    bestseller: products.bestseller,
    date: products.date,
    discount: products.discount,
    ratingAverage: products.ratingAverage,
    ratingCount: products.ratingCount,
    createdAt: products.createdAt,
    updatedAt: products.updatedAt,
};

export type ProductJson = {
    [K in keyof typeof PRODUCT_COLUMNS]: (typeof PRODUCT_COLUMNS)[K]['_']['data'];
};

/** One product as the API returns it, or null. `forUpdate` locks the row until the transaction ends. */
export const findProduct = async (exec: Executor, id: string, { forUpdate = false } = {}): Promise<ProductJson | null> => {
    const query = exec.select(PRODUCT_COLUMNS).from(products).where(eq(products._id, id)).limit(1);
    const [row] = forUpdate ? await query.for('update') : await query;
    return (row as ProductJson | undefined) ?? null;
};

/** A page of full products (admin lists). */
export const findProducts = async (
    exec: Executor,
    { where, orderBy, limit, offset = 0 }: { where?: SQL; orderBy: SQL[]; limit: number; offset?: number },
): Promise<ProductJson[]> => {
    const query = exec.select(PRODUCT_COLUMNS).from(products).where(where).orderBy(...orderBy).limit(limit);
    return (offset > 0 ? await query.offset(offset) : await query) as ProductJson[];
};

/**
 * The category a product's `category` names, with its sub-categories in list order: found by exact name or by
 * slug, as before (the first created when several qualify). Null when there is none.
 */
export const findCategoryWithSubs = async (
    exec: Executor,
    category: string,
): Promise<{ _id: string; name: string; subCategories: { _id: string; name: string; slug: string }[] } | null> => {
    const [found] = await exec
        .select({ _id: categories._id, name: categories.name })
        .from(categories)
        .where(or(eq(categories.name, category), eq(categories.slug, slugify(category))))
        .orderBy(asc(categories._id))
        .limit(1);
    if (!found) return null;
    const subs = await exec
        .select({ _id: subCategories._id, name: subCategories.name, slug: subCategories.slug })
        .from(subCategories)
        .where(eq(subCategories.categoryId, found._id))
        .orderBy(asc(subCategories.position));
    return { ...found, subCategories: subs };
};

/**
 * Products other than `excludeProductId` that have a variant with one of these SKUs (compared without case, as
 * the old collation-strength-2 query did): their names and variant SKUs.
 */
export const productsWithSkus = async (
    skus: readonly string[],
    excludeProductId: string | null,
    exec: Executor = db,
): Promise<{ name: string; variants: { sku?: string }[] }[]> => {
    const wanted = [...new Set(skus.map(normaliseSku).filter(Boolean))];
    if (wanted.length === 0) return [];
    const ids = exec
        .selectDistinct({ id: productSearchTerms.productId })
        .from(productSearchTerms)
        .where(and(eq(productSearchTerms.kind, 'sku'), inArray(productSearchTerms.value, wanted)));
    const rows = await exec
        .select({ name: products.name, variants: products.variants })
        .from(products)
        .where(and(inArray(products._id, ids), excludeProductId ? ne(products._id, excludeProductId) : undefined));
    return rows as { name: string; variants: { sku?: string }[] }[];
};
