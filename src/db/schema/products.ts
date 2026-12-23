/**
 * Products (was src/models/product.model.ts). Owner: products area.
 *
 * Nested product data that is always read and written whole (variants, attributes, images, specifications,
 * per-size stock, ...) is kept in JSON columns, in exactly the shape the API returns. What list filters, sorts
 * and catalogue search need is kept in real columns and in `product_search_terms`, all derived on every write
 * (the job MongoDB's pre-validate hook did): see docs/DATABASE.md.
 */
import { bigint, boolean, double, index, int, mysqlTable, primaryKey, text, varchar, foreignKey } from 'drizzle-orm/mysql-core';
import { binaryVarchar, idColumn, jsonColumn, timestampColumns } from '../columns.js';
import { newId } from '../ids.js';

// ---- Shapes of the JSON columns (as the API returns them) ----

export interface ProductAttribute {
    name: string;
    values: string[];
}

export interface VariantImageLink {
    attribute: string;
    value: string;
    image: string;
}

export interface VariantPriceDelta {
    attribute: string;
    value: string;
    priceDelta: number;
}

export type WeightUnit = 'g' | 'kg' | 'ml' | 'l' | 'pcs';

export interface ProductSpecifications {
    weight: number | null;
    weightUnit: WeightUnit;
    servings: string;
    shelfLife: string;
    ingredients: string[];
    benefits: string[];
}

export interface ProductVariant {
    options: Array<{ name: string; value: string }>;
    label: string;
    title: string;
    sku: string;
    barcode: string;
    status: 'active' | 'draft' | 'hidden';
    isDefault: boolean;
    position: number;
    images: string[];
    price: number | null;
    mrp: number | null;
    costPrice: number | null;
    discountPercent: number;
    gstRate: 0 | 5 | 12 | 18 | 28 | null;
    hsnCode: string;
    priceIncludesTax: boolean;
    stock: number;
    lowStockThreshold: number;
    trackInventory: boolean;
    allowBackorder: boolean;
    minOrderQty: number;
    maxOrderQty: number | null;
    warehouse: string;
    netWeight: number | null;
    netWeightUnit: WeightUnit;
    shippingWeight: number | null;
    dimensions: { length: number | null; width: number | null; height: number | null };
    packSize: number | null;
    shortDescription: string;
    highlights: string[];
    specs: Array<{ key: string; value: string }>;
    nutrition: {
        energyKcal: number | null;
        protein: number | null;
        carbohydrates: number | null;
        sugar: number | null;
        fat: number | null;
        saturatedFat: number | null;
        sodium: number | null;
    };
}

/** `image` is untyped in the old model: URLs, or `{ src }` objects on some older records. */
export type ProductImage = string | { src?: string; [key: string]: unknown };

export const products = mysqlTable(
    'products',
    {
        _id: idColumn('id').primaryKey().$defaultFn(newId),
        name: varchar('name', { length: 200 }).notNull(),
        description: text('description').notNull().$default(() => ''),
        price: double('price').notNull(),
        image: jsonColumn<ProductImage[]>()('image').notNull(),
        category: varchar('category', { length: 200 }).notNull(),
        // Sub-category NAME within `category` ('' = none)
        subCategory: varchar('sub_category', { length: 100 }).notNull().default(''),
        attributes: jsonColumn<ProductAttribute[]>()('attributes').notNull().$default(() => []),
        variantImages: jsonColumn<VariantImageLink[]>()('variant_images').notNull().$default(() => []),
        variantPrices: jsonColumn<VariantPriceDelta[]>()('variant_prices').notNull().$default(() => []),
        variants: jsonColumn<ProductVariant[]>()('variants').notNull().$default(() => []),
        specifications: jsonColumn<ProductSpecifications>()('specifications')
            .notNull()
            .$default(() => ({ weight: null, weightUnit: 'g', servings: '', shelfLife: '', ingredients: [], benefits: [] })),
        // Legacy apparel sizes
        sizes: jsonColumn<unknown[]>()('sizes').notNull().$default(() => []),
        stock: int('stock').notNull().default(50),
        // Legacy per-size stock: { "<size>": <qty> } (a Map in the old model)
        sizeStock: jsonColumn<Record<string, number>>()('size_stock').notNull().$default(() => ({})),
        bestseller: boolean('bestseller').notNull().default(false),
        // Milliseconds since the epoch (sort key "newest")
        date: bigint('date', { mode: 'number' }).notNull(),
        discount: double('discount').notNull().default(0),
        ratingAverage: double('rating_average').notNull().default(0),
        ratingCount: int('rating_count').notNull().default(0),

        // ---- Derived on every write; never sent to clients ----
        // Version of the derivation (search.v in the old model)
        searchVersion: int('search_version').notNull().default(0),
        // Normalised name used to rank catalogue search results (search.name)
        searchName: varchar('search_name', { length: 400 }).notNull().default(''),
        // Every variant SKU, normalised and joined, for partial SKU matches (search.skuText)
        searchSkuText: text('search_sku_text').notNull().$default(() => ''),
        // Highest discountPercent among active variants (the "discount at least x%" filter's variant branch)
        maxActiveVariantDiscount: double('max_active_variant_discount').notNull().default(0),

        ...timestampColumns(),
    },
    (t) => [
        index('idx_products_name').on(t.name),
        index('idx_products_stock').on(t.stock),
        // List sorts end with the id as the tiebreaker, like the MongoDB indexes
        index('idx_products_date').on(t.date, t._id),
        index('idx_products_price').on(t.price, t._id),
        index('idx_products_category_date').on(t.category, t.date, t._id),
        index('idx_products_category_price').on(t.category, t.price, t._id),
        index('idx_products_bestseller_date').on(t.bestseller, t.date, t._id),
        index('idx_products_category_sub').on(t.category, t.subCategory),
    ],
);

/**
 * Catalogue search terms (search.tokens and search.skus in the old model): one row per name token ('token')
 * and per variant SKU ('sku'), normalised as utils/productSearch.ts does. Replaced whenever a product is written.
 */
export const productSearchTerms = mysqlTable(
    'product_search_terms',
    {
        productId: idColumn('product_id').notNull(),
        kind: binaryVarchar('kind', { length: 8 }).notNull(),
        // Stored already normalised and compared byte for byte, as MongoDB did: name tokens with normaliseText
        // (lowercase, accents removed), SKUs with normaliseSku (trimmed, UPPER-case). Queries must be normalised
        // with the same functions, or nothing matches
        value: binaryVarchar('value', { length: 255 }).notNull(),
    },
    (t) => [
        primaryKey({ name: 'pk_product_search_terms', columns: [t.productId, t.kind, t.value] }),
        index('idx_product_search_terms_lookup').on(t.kind, t.value),
        foreignKey({ name: 'fk_product_search_terms_product', columns: [t.productId], foreignColumns: [products._id] }).onDelete('cascade'),
    ],
);

export type ProductRow = typeof products.$inferSelect;
export type NewProductRow = typeof products.$inferInsert;
export type ProductSearchTermRow = typeof productSearchTerms.$inferSelect;

/** Statements drizzle-kit can't express, applied after the tables (see ddl.ts). */
export const productsExtraDdl: string[] = [
    // Shopper search ($text in the old code): name, description and category
    'ALTER TABLE `products` ADD FULLTEXT INDEX `ft_products_text` (`name`, `description`, `category`)',
];
