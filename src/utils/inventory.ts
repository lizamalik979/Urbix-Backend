import mongoose, { type ClientSession, type Types } from 'mongoose';
import { Product, type ProductDocument } from '../models/product.model.js';
import { Order } from '../models/order.model.js';
import { ApiError } from './ApiError.js';
import { findVariant, getVariantLabelError, getVariantSizeValue } from './variantPricing.js';

/**
 * Inventory rules
 *
 * 1. Stock is deducted with ONE conditional update per product:
 *      updateOne({ _id, stock >= totalQty, sizeStock.<size> >= sizeQty, variants has { label, stock >= qty } ... }, { $inc: -qty })
 *    Products with variants keep `stock` as the sum of their variants' stock and decrement both.
 *    The check and the decrement are a single atomic operation, so two shoppers can never both buy
 *    the last unit, and quantities for the same product across several cart lines are summed first.
 * 2. If any product can't be reserved, everything reserved so far is put back (or the transaction aborts).
 * 3. An order gives its stock back at most once: releaseOrderStock flips `stockReleased` atomically and
 *    only the caller that flipped it restores inventory. Cancel, refund, refund webhooks, deletion and
 *    reservation expiry all go through it.
 */

type Id = string | Types.ObjectId;

/** An order line as stored on an order or sent by checkout (only the fields inventory needs). */
export interface StockLine {
    productId?: Id | null;
    _id?: Id | null;
    quantity?: number | string | null;
    size?: string | null;
    name?: string | null;
}

export interface StockPlanEntry {
    product: ProductDocument;
    total: number;
    sizes: Map<string, number>;
    /** Quantity per variant label, for products with variants. */
    variants: Map<string, number>;
}
export type StockPlan = Map<string, StockPlanEntry>;

interface SessionOpts {
    session?: ClientSession | null;
}

const SAFE_KEY = (key: unknown): key is string => typeof key === 'string' && key.length > 0 && !key.includes('.') && !key.startsWith('$');

const getSizeStockValue = (product: ProductDocument | null | undefined, sizeValue: string | null | undefined): number | undefined => {
    if (!product?.sizeStock || !sizeValue) return undefined;
    const stock = product.sizeStock as unknown;
    return stock instanceof Map ? stock.get(sizeValue) : (stock as Record<string, number | undefined>)[sizeValue];
};

/**
 * Validate the lines against the catalog and group them per product:
 * Map<productId, { product, total, sizes: Map<sizeValue, qty> }>
 */
export const planStockChanges = (items: StockLine[], productMap: Map<string, ProductDocument>): StockPlan => {
    const plan: StockPlan = new Map();
    for (const item of items) {
        const pid = (item.productId || item._id)?.toString() ?? '';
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

const describeShortage = (product: ProductDocument, { total, sizes, variants }: StockPlanEntry): string => {
    const available = product.stock ?? 0;
    if (available < total) {
        return `Insufficient stock for '${product.name}'. Available: ${available}, Requested: ${total}`;
    }
    for (const [label, qty] of variants) {
        const variant = findVariant(product, label);
        const perVariant = variant ? Number(variant.stock) || 0 : 0;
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
 * The $inc for one product's plan entry, plus the arrayFilters that address its variants
 * (`variants.$[v0].stock` → the variant whose label is the first planned one, and so on).
 */
const buildStockUpdate = ({ total, sizes, variants }: StockPlanEntry, sign: 1 | -1) => {
    const inc: Record<string, number> = { stock: sign * total };
    for (const [size, qty] of sizes) inc[`sizeStock.${size}`] = sign * qty;
    const arrayFilters: Record<string, string>[] = [];
    [...variants].forEach(([label, qty], i) => {
        inc[`variants.$[v${i}].stock`] = sign * qty;
        arrayFilters.push({ [`v${i}.label`]: label });
    });
    return { inc, arrayFilters };
};

const applyPlan = async (plan: StockPlan, sign: 1 | -1, session: ClientSession | null): Promise<void> => {
    for (const [pid, entry] of plan) {
        const { inc, arrayFilters } = buildStockUpdate(entry, sign);
        await Product.updateOne(
            { _id: pid },
            { $inc: inc },
            { ...(session ? { session } : {}), ...(arrayFilters.length > 0 && { arrayFilters }) }
        );
    }
};

/**
 * Atomically reserve stock for order lines. Throws ApiError(400) if any line can't be covered,
 * leaving inventory untouched.
 */
export const reserveStock = async (items: StockLine[], { session = null }: SessionOpts = {}): Promise<void> => {
    if (!Array.isArray(items) || items.length === 0) return;

    const productIds = [...new Set(items
        .map((i) => (i.productId || i._id)?.toString())
        .filter((id): id is string => Boolean(id) && mongoose.isValidObjectId(id)))];

    // Very old products may have no stock field in the database; treat them as the schema default (50)
    await Product.updateMany(
        { _id: { $in: productIds }, stock: { $exists: false } },
        { $set: { stock: 50 } },
        session ? { session } : {}
    );

    const products = await Product.find({ _id: { $in: productIds } }).session(session);
    const productMap = new Map(products.map((p) => [p._id.toString(), p]));
    const plan = planStockChanges(items, productMap);

    const done: StockPlan = new Map();
    try {
        for (const [pid, entry] of plan) {
            const { total, sizes, variants } = entry;
            const filter: Record<string, unknown> = { _id: pid, stock: { $gte: total } };
            for (const [size, qty] of sizes) filter[`sizeStock.${size}`] = { $gte: qty };
            if (variants.size > 0) {
                filter.$and = [...variants].map(([label, qty]) => ({
                    variants: { $elemMatch: { label, stock: { $gte: qty } } }
                }));
            }
            const { inc, arrayFilters } = buildStockUpdate(entry, -1);
            const result = await Product.updateOne(
                filter,
                { $inc: inc },
                { ...(session ? { session } : {}), ...(arrayFilters.length > 0 && { arrayFilters }) }
            );
            if (result.modifiedCount !== 1) {
                const fresh = await Product.findById(pid).session(session);
                throw new ApiError(400, fresh ? describeShortage(fresh, entry) : `Product '${entry.product.name}' is no longer available`);
            }
            done.set(pid, entry);
        }
    } catch (err) {
        // Inside a transaction the abort undoes everything; without one, put back what was taken
        if (!session && done.size > 0) {
            await applyPlan(done, +1, null).catch((restoreErr) =>
                console.error('[inventory] failed to roll back partial reservation:', restoreErr));
        }
        throw err;
    }
};

/** Put stock back for order lines (no once-only guard; use releaseOrderStock for orders). */
export const restoreItems = async (items: StockLine[] | null | undefined, { session = null }: SessionOpts = {}): Promise<void> => {
    if (!Array.isArray(items) || items.length === 0) return;
    const productIds = [...new Set(items
        .map((i) => (i.productId || i._id)?.toString())
        .filter((id): id is string => Boolean(id) && mongoose.isValidObjectId(id)))];
    const products = await Product.find({ _id: { $in: productIds } }).session(session);
    const productMap = new Map(products.map((p) => [p._id.toString(), p]));

    // Deleted products or options can't be restocked; skip those lines instead of failing
    const restorable = items.filter((item) => {
        const product = productMap.get((item.productId || item._id)?.toString() ?? '');
        return Boolean(product) && !getVariantLabelError(product as ProductDocument, item.size);
    });
    if (restorable.length === 0) return;
    await applyPlan(planStockChanges(restorable, productMap), +1, session);
};

/**
 * Give an order's stock back exactly once. Returns true if this call released it.
 * Safe to call from concurrent cancel / refund / webhook / expiry paths.
 *
 * `onlyIfCancelled`: release only while the order is still cancelled.
 * `unlessPaid`: release only while the order isn't marked paid. Cancelling an unpaid order and releasing
 * its stock are two steps; a payment that arrives in between claims the order (marks it paid) and
 * keeps its stock for the revived order, so the release must not go ahead after that.
 */
export const releaseOrderStock = async (
    orderId: Id,
    { session = null, onlyIfCancelled = false, unlessPaid = false }: SessionOpts & { onlyIfCancelled?: boolean; unlessPaid?: boolean } = {}
): Promise<boolean> => {
    const order = await Order.findOneAndUpdate(
        {
            _id: orderId,
            ...(onlyIfCancelled && { fulfillmentStatus: 'Cancelled' }),
            ...(unlessPaid && { paymentStatus: { $ne: 'Paid' } }),
            $or: [
                { stockReleased: false },
                // Orders created before stockReleased existed: older code already restocked cancelled ones
                { stockReleased: { $exists: false }, fulfillmentStatus: { $ne: 'Cancelled' } }
            ]
        },
        { $set: { stockReleased: true } },
        { returnDocument: 'after', ...(session ? { session } : {}) }
    );
    if (!order) return false;

    // Restock all products in one transaction when the server supports it, so a failure can't leave
    // some products restocked and others not
    let restored = false;
    if (!session) {
        let txSession: ClientSession | null = null;
        try {
            txSession = await mongoose.startSession();
            await txSession.withTransaction(async () => {
                await restoreItems(order.items, { session: txSession });
            });
            restored = true;
        } catch (err) {
            if (!isTransactionUnsupportedError(err)) {
                flagRestoreFailure(orderId, err);
                throw err;
            }
        } finally {
            if (txSession) await txSession.endSession();
        }
    }
    if (!restored) {
        try {
            await restoreItems(order.items, { session });
        } catch (err) {
            // Never reset the flag here: some products may already be restocked, and a retry would
            // restock them twice. The order is flagged for manual inventory repair instead.
            flagRestoreFailure(orderId, err);
            throw err;
        }
    }
    return true;
};

const flagRestoreFailure = (orderId: Id, err: unknown): void => {
    const message = err instanceof Error ? err.message : String(err);
    // stockReleased stays true, so nothing will restock this order again automatically
    console.error(`[inventory] RESTOCK FAILED for order ${String(orderId)}; check its products' stock manually:`, message);
};

/**
 * Take stock again for an order whose stock was released (e.g. payment arrived after the reservation
 * expired). Returns true on success, false if the items are no longer available.
 */
export const reReserveOrderStock = async (orderId: Id): Promise<boolean> => {
    const order = await Order.findOneAndUpdate(
        { _id: orderId, stockReleased: true },
        { $set: { stockReleased: false } },
        { returnDocument: 'after' }
    );
    if (!order) return true; // stock is still held
    try {
        await reserveStock(order.items);
        return true;
    } catch (err) {
        await Order.updateOne({ _id: orderId }, { $set: { stockReleased: true } });
        if (err instanceof ApiError) return false;
        throw err;
    }
};

/** True for errors caused by MongoDB running without a replica set (no transactions). */
export const isTransactionUnsupportedError = (err: unknown): boolean => {
    const e = err as { message?: unknown; code?: unknown; codeName?: unknown } | null | undefined;
    const msg = String(e?.message || '');
    return e?.code === 20 // IllegalOperation
        || e?.codeName === 'IllegalOperation'
        || /Transaction numbers are only allowed on a replica set member or mongos/i.test(msg)
        || /does not support transactions/i.test(msg);
};
