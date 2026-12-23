import { products } from '../db/schema/products.js';

/**
 * The fields a product card needs, for GET /product/list.
 *
 * Shoppers get only these: the main fields (image, name, description, category, with subCategory and bestseller
 * as the card's labels), plus what the storefront card shows or computes from (price, discount, stock, rating,
 * the size/weight picker built from attributes and variants). Everything else stays out of the listing: variant
 * nutrition, specs, tax, SKU, barcode, cost price, dimensions, product specifications, sizeStock and timestamps.
 * The product page loads the full record separately (POST /product/single).
 *
 * Sort fields that cursor paging reads (name, price, date) must stay in this list: see PRODUCT_SORTS.
 * The storefront reads these in urbix-frontend src/lib/catalog-api.ts (normalizeProduct) and variant-api.ts.
 */
export const PRODUCT_CARD_FIELDS = [
    // Main card fields (_id is always returned)
    'name',
    'description',
    'image',
    'category',
    'subCategory',
    'bestseller',

    // Price, offer, availability and rating
    'price',
    'discount',
    'stock',
    'ratingAverage',
    'ratingCount',
    'date',

    // The card's option picker (attributes, or legacy sizes) and per-option prices
    'attributes',
    'sizes',
    'variantPrices',

    // Each variant: only what the card's picker, price and stock badge use
    'variants.label',
    'variants.options',
    'variants.status',
    'variants.isDefault',
    'variants.price',
    'variants.mrp',
    'variants.stock',
    'variants.trackInventory',
    'variants.allowBackorder',
    'variants.images',
    'variants.netWeight',
    'variants.netWeightUnit'
] as const;

type TopField = Exclude<(typeof PRODUCT_CARD_FIELDS)[number], `variants.${string}`>;

const TOP_FIELDS = PRODUCT_CARD_FIELDS.filter((f): f is TopField => !f.startsWith('variants.'));
const VARIANT_FIELDS = PRODUCT_CARD_FIELDS.filter((f) => f.startsWith('variants.')).map((f) => f.slice('variants.'.length));

/** The columns a card is built from (select these, then pass the row to toProductCard). */
export const PRODUCT_CARD_COLUMNS = {
    _id: products._id,
    ...Object.fromEntries(TOP_FIELDS.map((field) => [field, products[field]])),
    variants: products.variants
} as { _id: typeof products._id; variants: typeof products.variants } & { [K in TopField]: (typeof products)[K] };

export type ProductCardRow = { _id: string; variants: unknown[] } & Record<TopField, unknown>;

/**
 * A card: `_id`, the card fields, and each variant with only its card fields (those it has), as MongoDB's
 * projection returned them.
 */
export function toProductCard(row: ProductCardRow): Record<string, unknown> {
    const card: Record<string, unknown> = { _id: row._id };
    for (const field of TOP_FIELDS) card[field] = row[field];
    card.variants = (Array.isArray(row.variants) ? row.variants : []).map((variant) => {
        const out: Record<string, unknown> = {};
        if (!variant || typeof variant !== 'object') return out;
        for (const key of VARIANT_FIELDS) {
            if (key in variant) out[key] = (variant as Record<string, unknown>)[key];
        }
        return out;
    });
    return card;
}
