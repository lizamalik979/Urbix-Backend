import { and, asc, eq, inArray, ne, type SQL } from 'drizzle-orm';
import { orders, orderItems } from '../db/schema/commerce.js';
import { products, type ProductAttribute, type ProductVariant } from '../db/schema/products.js';
import { isValidId } from '../db/ids.js';
import { withTransaction, affectedRows, type Tx } from '../db/tx.js';
import { ApiError } from './ApiError.js';
import { findVariant, getVariantLabelError, getVariantSizeValue } from './variantPricing.js';
import { clearProductListCache } from '../services/productListCache.js';

/**
 * Inventory rules
 *
 * 1. Stock is taken inside a transaction that first locks every product of the order (SELECT … FOR UPDATE,
 *    in id order so concurrent checkouts can't deadlock), then checks and writes each one:
 *      stock >= total, size_stock[size] >= qty per size, the variant's stock >= qty per variant label.
 *    Products with variants keep `stock` as the sum of their variants' stock and decrement both. Two
 *    shoppers can never both buy the last unit, and quantities for the same product across several cart
 *    lines are summed first.
 * 2. If any product can't be reserved, the transaction rolls back: inventory is untouched.
 * 3. An order gives its stock back at most once: releaseOrderStock flips `stock_released` and restocks in the
 *    same transaction, and only the caller whose update flipped it restores inventory. Cancel, refund, refund
 *    webhooks, deletion and reservation expiry all go through it.
 *
 * Stock changes never touch the derived product columns (search fields), which only depend on name and variants'
 * SKUs / statuses / discounts.
 */

/** An order line as stored on an order or sent by checkout (only the fields inventory needs). */
export interface StockLine {
    productId?: string | null;
    _id?: string | null;
    quantity?: number | string | null;
    size?: string | null;
    name?: string | null;
}

/** The product columns stock planning reads. */
export interface StockProduct {
    _id: string;
    name: string;
    stock: number;
    sizeStock: Record<string, number> | null;
    variants: ProductVariant[] | null;
    attributes: ProductAttribute[] | null;
    // Legacy apparel sizes (a list of size names)
    sizes: string[] | null;
}

export interface StockPlanEntry {
    product: StockProduct;
    total: number;
    sizes: Map<string, number>;
    /** Quantity per variant label, for products with variants. */
    variants: Map<string, number>;
}
export type StockPlan = Map<string, StockPlanEntry>;

interface TxOpts {
    /** Run inside this transaction (the caller's); otherwise a transaction of its own is used. */
    tx?: Tx | null;
}

const stockColumns = {
    _id: products._id,
    name: products.name,
    stock: products.stock,
    sizeStock: products.sizeStock,
    variants: products.variants,
    attributes: products.attributes,
    sizes: products.sizes,
};

const SAFE_KEY = (key: unknown): key is string => typeof key === 'string' && key.length > 0 && !key.includes('.') && !key.startsWith('$');

const getSizeStockValue = (product: StockProduct | null | undefined, sizeValue: string | null | undefined): number | undefined => {
    if (!product?.sizeStock || !sizeValue) return undefined;
    return Object.prototype.hasOwnProperty.call(product.sizeStock, sizeValue) ? product.sizeStock[sizeValue] : undefined;
};

const lineProductId = (item: StockLine): string => String(item.productId || item._id || '').toLowerCase();

/**
 * Validate the lines against the catalog and group them per product:
 * Map<productId, { product, total, sizes: Map<sizeValue, qty>, variants: Map<label, qty> }>
 */
export const planStockChanges = (items: StockLine[], productMap: Map<string, StockProduct>): StockPlan => {
    const plan: StockPlan = new Map();
    for (const item of items) {
        const pid = lineProductId(item);
        const product = productMap.get(pid);
        const qty = Math.max(1, Math.floor(Number(item.quantity)) || 1);

        if (!product) {
            throw new ApiError(404, `Product '${item.name || pid}' is no longer available`);
        }
        const optionError = getVariantLabelError(product, item.size);
        if (optionError) throw new ApiError(400, optionError);

        const entry = plan.get(pid) || { product, total: 0, sizes: new Map(), variants: new Map() };
        entry.total += qty;

        const variant = findVariant(product, item.size);
        if (variant) entry.variants.set(variant.label, (entry.variants.get(variant.label) || 0) + qty);

        const sizeValue = getVariantSizeValue(product, item.size);
        if (sizeValue && SAFE_KEY(sizeValue) && getSizeStockValue(product, sizeValue) !== undefined) {
            entry.sizes.set(sizeValue, (entry.sizes.get(sizeValue) || 0) + qty);
        }
        plan.set(pid, entry);
    }
    return plan;
};

const variantStockOf = (product: StockProduct, label: string): number => {
    const variant = findVariant(product, label);
    return variant ? Number(variant.stock) || 0 : 0;
};

const describeShortage = (product: StockProduct, { total, sizes, variants }: StockPlanEntry): string => {
    const available = product.stock ?? 0;
    if (available < total) {
        return `Insufficient stock for '${product.name}'. Available: ${available}, Requested: ${total}`;
    }
    for (const [label, qty] of variants) {
        const perVariant = variantStockOf(product, label);
        if (perVariant < qty) {
            return `Insufficient stock for '${product.name}' (${label}). Available: ${perVariant}, Requested: ${qty}`;
        }
    }
    for (const [size, qty] of sizes) {
        const perSize = getSizeStockValue(product, size) ?? 0;
        if (perSize < qty) {
            return `Insufficient stock for '${product.name}' (Size ${size}). Available: ${perSize}, Requested: ${qty}`;
        }
    }
    return `'${product.name}' just sold out. Please review your bag.`;
};

/**
 * Whether the locked product can cover the entry (the conditions of the old conditional update): total stock,
 * each size's stock, and for each variant label some variant with that label holding enough.
 */
const covers = (product: StockProduct, { total, sizes, variants }: StockPlanEntry): boolean => {
    if ((product.stock ?? 0) < total) return false;
    for (const [size, qty] of sizes) {
        const perSize = getSizeStockValue(product, size);
        if (perSize === undefined || Number(perSize) < qty) return false;
    }
    const list = product.variants ?? [];
    for (const [label, qty] of variants) {
        if (!list.some((v) => v.label === label && Number(v.stock) >= qty)) return false;
    }
    return true;
};

/**
 * Write one product's stock change: `stock`, every planned size of size_stock and every variant with a planned
 * label (as the old $inc with arrayFilters did). The row must be locked by the caller's transaction.
 */
const applyEntry = async (tx: Tx, entry: StockPlanEntry, sign: 1 | -1): Promise<void> => {
    const { product, total, sizes, variants } = entry;
    const set: { stock: number; sizeStock?: Record<string, number>; variants?: ProductVariant[] } = {
        stock: (product.stock ?? 0) + sign * total,
    };
    if (sizes.size > 0) {
        const sizeStock = { ...(product.sizeStock ?? {}) };
        for (const [size, qty] of sizes) sizeStock[size] = (Number(sizeStock[size]) || 0) + sign * qty;
        set.sizeStock = sizeStock;
    }
    if (variants.size > 0 && Array.isArray(product.variants)) {
        set.variants = product.variants.map((v) => {
            const qty = variants.get(v.label);
            return qty === undefined ? v : { ...v, stock: (Number(v.stock) || 0) + sign * qty };
        });
    }
    await tx.update(products).set(set).where(eq(products._id, product._id));
    // Product lists cache counts for 60 s (services/productListCache.ts); the old model hooks cleared them on every write
    clearProductListCache();
    // Keep the in-memory copy in step, in case the same transaction plans this product again
    product.stock = set.stock;
    if (set.sizeStock) product.sizeStock = set.sizeStock;
    if (set.variants) product.variants = set.variants;
};

/** The distinct, valid product ids of these lines, sorted (the lock order). */
const productIdsOf = (items: StockLine[]): string[] =>
    [...new Set(items.map(lineProductId).filter((id) => isValidId(id)))].sort();

/** Locks and loads the products (in id order, so concurrent transactions lock in the same order). */
const lockProducts = async (tx: Tx, ids: string[]): Promise<Map<string, StockProduct>> => {
    if (ids.length === 0) return new Map();
    const rows = await tx
        .select(stockColumns)
        .from(products)
        .where(inArray(products._id, ids))
        .orderBy(asc(products._id))
        .for('update');
    return new Map(rows.map((p) => [p._id, p as StockProduct]));
};

const inTx = <T>(tx: Tx | null | undefined, fn: (tx: Tx) => Promise<T>): Promise<T> => (tx ? fn(tx) : withTransaction(fn));

/**
 * Reserve stock for order lines, all or nothing. Throws ApiError(400) (404 for a product that no longer exists)
 * if any line can't be covered; inside the caller's transaction the caller must let that error roll it back.
 */
export const reserveStock = async (items: StockLine[], { tx = null }: TxOpts = {}): Promise<void> => {
    if (!Array.isArray(items) || items.length === 0) return;
    await inTx(tx, async (t) => {
        const productMap = await lockProducts(t, productIdsOf(items));
        const plan = planStockChanges(items, productMap);
        for (const entry of plan.values()) {
            if (!covers(entry.product, entry)) throw new ApiError(400, describeShortage(entry.product, entry));
            await applyEntry(t, entry, -1);
        }
    });
};

/** Put stock back for order lines (no once-only guard; use releaseOrderStock for orders). */
export const restoreItems = async (items: StockLine[] | null | undefined, { tx = null }: TxOpts = {}): Promise<void> => {
    if (!Array.isArray(items) || items.length === 0) return;
    await inTx(tx, async (t) => {
        const productMap = await lockProducts(t, productIdsOf(items));
        // Deleted products or options can't be restocked; skip those lines instead of failing
        const restorable = items.filter((item) => {
            const product = productMap.get(lineProductId(item));
            return Boolean(product) && !getVariantLabelError(product as StockProduct, item.size);
        });
        if (restorable.length === 0) return;
        for (const entry of planStockChanges(restorable, productMap).values()) await applyEntry(t, entry, +1);
    });
};

const loadStockLines = async (tx: Tx, orderId: string): Promise<StockLine[]> =>
    tx
        .select({ productId: orderItems.productId, quantity: orderItems.quantity, size: orderItems.size, name: orderItems.name })
        .from(orderItems)
        .where(eq(orderItems.orderId, orderId))
        .orderBy(asc(orderItems.position));

/**
 * Give an order's stock back exactly once. Returns true if this call released it.
 * Safe to call from concurrent cancel / refund / webhook / expiry paths: the flag and the restock are written in
 * one transaction, so either both happen or neither does (a failed restock can simply be tried again).
 *
 * `onlyIfCancelled`: release only while the order is still cancelled.
 * `unlessPaid`: release only while the order isn't marked paid. A payment that arrives after a cancellation
 * claims the order (marks it paid) and keeps its stock for the revived order, so the release must not go ahead
 * after that.
 */
export const releaseOrderStock = async (
    orderId: string,
    { tx = null, onlyIfCancelled = false, unlessPaid = false }: TxOpts & { onlyIfCancelled?: boolean; unlessPaid?: boolean } = {}
): Promise<boolean> => {
    try {
        return await inTx(tx, async (t) => {
            const conditions: SQL[] = [eq(orders._id, orderId), eq(orders.stockReleased, false)];
            if (onlyIfCancelled) conditions.push(eq(orders.fulfillmentStatus, 'Cancelled'));
            if (unlessPaid) conditions.push(ne(orders.paymentStatus, 'Paid'));
            const flipped = await t.update(orders).set({ stockReleased: true }).where(and(...conditions));
            if (affectedRows(flipped) !== 1) return false;
            await restoreItems(await loadStockLines(t, orderId), { tx: t });
            return true;
        });
    } catch (err) {
        // Rolled back: the order still holds its stock and stock_released is still false, so the reservation
        // sweeper's repair pass (or the next caller) tries again
        console.error(`[inventory] restock failed for order ${orderId}; nothing was changed:`, err instanceof Error ? err.message : String(err));
        throw err;
    }
};

/**
 * Take stock again for an order whose stock was released (e.g. payment arrived after the reservation
 * expired). Returns true on success (or if the stock is still held), false if the items are no longer available.
 */
export const reReserveOrderStock = async (orderId: string): Promise<boolean> => {
    try {
        return await withTransaction(async (tx) => {
            const flipped = await tx
                .update(orders)
                .set({ stockReleased: false })
                .where(and(eq(orders._id, orderId), eq(orders.stockReleased, true)));
            if (affectedRows(flipped) !== 1) return true; // stock is still held
            // Out of stock throws and rolls the flag back with it
            await reserveStock(await loadStockLines(tx, orderId), { tx });
            return true;
        });
    } catch (err) {
        if (err instanceof ApiError) return false;
        throw err;
    }
};
