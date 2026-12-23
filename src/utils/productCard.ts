/**
 * The fields a product card needs, as a MongoDB projection for GET /product/list.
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

export const PRODUCT_CARD_PROJECTION: Readonly<Record<string, 1>> = Object.freeze(
    Object.fromEntries(PRODUCT_CARD_FIELDS.map((field) => [field, 1 as const]))
);
