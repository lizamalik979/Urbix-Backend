import mongoose from 'mongoose';
import { Product } from '../../models/product.model.js';
import { ProductEmbedding } from '../../models/productEmbedding.model.js';
import {
    fuseRankings,
    matchesConstraints,
    summarizeProduct,
    type Allergen,
    type CatalogProduct,
    type DietTag,
    type ProductSummary
} from '../../utils/assistantCatalog.js';
import { escapeRegex } from '../../utils/validate.js';
import { logger } from '../../utils/logger.js';
import { assistantConfig } from './config.js';
import { embedTexts } from './gemini.js';

/**
 * Product search for the assistant: keyword search ($text index) and meaning search (Atlas Vector Search on
 * productembeddings), merged by reciprocal rank fusion. Fusing in code instead of $rankFusion means it works on
 * any Atlas cluster version, and the two sides can live in different collections.
 *
 * Price, stock and category are always filtered on the live product documents; allergen and diet constraints on
 * facts derived from them (utils/assistantCatalog.ts). The vector side is optional: if it fails, or is off, the
 * keyword side still answers.
 */

export const SEARCH_SORTS = ['relevance', 'price_low', 'price_high', 'rating', 'newest'] as const;
export type SearchSort = (typeof SEARCH_SORTS)[number];

export interface SearchArgs {
    query?: string;
    category?: string;
    subCategory?: string;
    minPrice?: number;
    maxPrice?: number;
    excludeAllergens?: Allergen[];
    dietTags?: DietTag[];
    includeOutOfStock?: boolean;
    sort?: SearchSort;
    limit?: number;
}

export interface SearchResult {
    products: ProductSummary[];
    /** Set when the search was widened or found nothing, to explain to the shopper */
    note?: string;
}

/** Fields the assistant reads; internal ones (cost price, SKU, barcode, HSN, warehouse) never leave the database. */
export const ASSISTANT_PRODUCT_PROJECTION = Object.freeze({
    'variants.costPrice': 0,
    'variants.sku': 0,
    'variants.barcode': 0,
    'variants.hsnCode': 0,
    'variants.gstRate': 0,
    'variants.warehouse': 0,
    'variants.dimensions': 0,
    'variants.shippingWeight': 0,
    'variants.specs': 0,
    // Kept: variantPrices (older products price their options with it) and sizeStock (their stock)
    variantImages: 0
} as const);

const CANDIDATES = 60;
const exactName = (value: string) => ({ $regex: `^${escapeRegex(value.trim())}$`, $options: 'i' });

/** The Mongo filter for the live constraints (category, price, stock). */
export function liveFilter(args: SearchArgs): Record<string, unknown> {
    const filter: Record<string, unknown> = {};
    if (args.category?.trim()) filter.category = exactName(args.category);
    if (args.subCategory?.trim()) filter.subCategory = exactName(args.subCategory);
    const price: Record<string, number> = {};
    if (typeof args.minPrice === 'number' && args.minPrice > 0) price.$gte = args.minPrice;
    if (typeof args.maxPrice === 'number' && args.maxPrice > 0) price.$lte = args.maxPrice;
    if (Object.keys(price).length) filter.price = price;
    if (!args.includeOutOfStock) filter.stock = { $gt: 0 };
    return filter;
}

const textRanking = async (query: string, filter: Record<string, unknown>): Promise<string[]> => {
    const rows = await Product.find({ ...filter, $text: { $search: query } }, { _id: 1, score: { $meta: 'textScore' } })
        .sort({ score: { $meta: 'textScore' } })
        .limit(CANDIDATES)
        .lean();
    if (rows.length > 0) return rows.map((r) => String(r._id));
    // Nothing for the whole phrase: any product whose name contains one of its words
    const words = query.split(/\s+/).filter((w) => w.length >= 3).slice(0, 5);
    if (words.length === 0) return [];
    const byName = await Product.find({ ...filter, $or: words.map((w) => ({ name: { $regex: escapeRegex(w), $options: 'i' } })) }, { _id: 1 })
        .limit(CANDIDATES)
        .lean();
    return byName.map((r) => String(r._id));
};

const vectorRanking = async (query: string, args: SearchArgs, signal?: AbortSignal): Promise<string[]> => {
    if (!assistantConfig.vectorSearch) return [];
    try {
        const [vector] = await embedTexts([query], 'RETRIEVAL_QUERY', signal);
        const filter: Record<string, unknown> = {};
        // Vector pre-filters match exactly, so only use the category when it is spelt like the stored one
        if (args.category?.trim()) filter.category = { $eq: args.category.trim() };
        const rows = await ProductEmbedding.aggregate<{ _id: mongoose.Types.ObjectId }>([
            {
                $vectorSearch: {
                    index: assistantConfig.vectorIndexName,
                    path: 'embedding',
                    queryVector: vector,
                    numCandidates: CANDIDATES * 4,
                    limit: CANDIDATES,
                    ...(Object.keys(filter).length && { filter })
                }
            },
            { $project: { _id: 1 } }
        ]);
        return rows.map((r) => String(r._id));
    } catch (err) {
        if (signal?.aborted) throw err;
        logger.warn('assistant.vector_search_failed', { err });
        return [];
    }
};

const SORT_FIELDS: Record<Exclude<SearchSort, 'relevance'>, Record<string, 1 | -1>> = {
    price_low: { price: 1, _id: 1 },
    price_high: { price: -1, _id: -1 },
    rating: { ratingAverage: -1, ratingCount: -1, _id: -1 },
    newest: { date: -1, _id: -1 }
};

const sortSummaries = (rows: ProductSummary[], sort: SearchSort): ProductSummary[] => {
    const price = (s: ProductSummary) => s.priceFrom ?? Number.MAX_SAFE_INTEGER;
    switch (sort) {
        case 'price_low': return [...rows].sort((a, b) => price(a) - price(b));
        case 'price_high': return [...rows].sort((a, b) => price(b) - price(a));
        case 'rating': return [...rows].sort((a, b) => b.rating.average - a.rating.average || b.rating.reviews - a.rating.reviews);
        default: return rows;
    }
};

export async function searchProducts(args: SearchArgs, signal?: AbortSignal): Promise<SearchResult> {
    const limit = Math.min(10, Math.max(1, Math.floor(args.limit ?? 6)));
    const sort: SearchSort = args.sort ?? 'relevance';
    const filter = liveFilter(args);
    const query = args.query?.trim().slice(0, 200) ?? '';

    let docs: CatalogProduct[];
    if (query) {
        const [byText, byMeaning] = await Promise.all([textRanking(query, filter), vectorRanking(query, args, signal)]);
        const ids = fuseRankings([byText, byMeaning]).slice(0, CANDIDATES);
        const found = await Product.find({ ...filter, _id: { $in: ids } }, ASSISTANT_PRODUCT_PROJECTION).lean<CatalogProduct[]>();
        const byId = new Map(found.map((d) => [String(d._id), d]));
        docs = ids.map((id) => byId.get(id)).filter((d): d is CatalogProduct => Boolean(d));
    } else {
        const order = sort === 'relevance' ? { bestseller: -1 as const, ratingAverage: -1 as const, _id: -1 as const } : SORT_FIELDS[sort];
        docs = await Product.find(filter, ASSISTANT_PRODUCT_PROJECTION).sort(order).limit(CANDIDATES).lean<CatalogProduct[]>();
    }

    const constraints = { excludeAllergens: args.excludeAllergens ?? [], dietTags: args.dietTags ?? [] };
    const summaries = docs.map(summarizeProduct).filter((s) => matchesConstraints(s, constraints));
    const products = sortSummaries(summaries, query ? sort : 'relevance').slice(0, limit);

    if (products.length > 0) return { products };
    const hints: string[] = [];
    if (constraints.excludeAllergens.length) hints.push('products without a listed ingredient list are left out when avoiding allergens');
    if (!args.includeOutOfStock) hints.push('out-of-stock products are hidden');
    if (args.category) hints.push(`only category "${args.category}" was searched`);
    return { products, note: `No matching products.${hints.length ? ` Note: ${hints.join('; ')}.` : ''}` };
}
