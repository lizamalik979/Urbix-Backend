/**
 * Orders in MySQL: loading an order with its lines (order_items, in `position` order) and turning rows back
 * into the JSON the storefront and admin panel have always received (what Order.toJSON() produced, virtuals
 * included, with `idempotencyKey` left out).
 */
import { asc, eq, inArray } from 'drizzle-orm';
import { orderItems, orders, type OrderItemRow, type OrderRow } from '../db/schema/commerce.js';
import { products } from '../db/schema/products.js';
import type { Executor } from '../db/tx.js';

/** An order row with its lines. */
export type OrderRecord = OrderRow & { items: OrderItemRow[] };

export interface ShippingAddressJson {
    firstName: string;
    lastName: string;
    email?: string;
    phone: string;
    street: string;
    city: string;
    state: string;
    zipcode: string;
    country: string;
}

/** orders.ship_* re-nested as shippingAddress (email is optional and left out when absent, as before). */
export const shippingAddressOf = (o: OrderRow): ShippingAddressJson => ({
    firstName: o.shipFirstName,
    lastName: o.shipLastName,
    ...(o.shipEmail !== null && o.shipEmail !== undefined && { email: o.shipEmail }),
    phone: o.shipPhone,
    street: o.shipStreet,
    city: o.shipCity,
    state: o.shipState,
    zipcode: o.shipZipcode,
    country: o.shipCountry,
});

/** The lines of these orders, one query, grouped per order in list order. */
export const loadOrderItems = async (exec: Executor, orderIds: string[]): Promise<Map<string, OrderItemRow[]>> => {
    const byOrder = new Map<string, OrderItemRow[]>();
    if (orderIds.length === 0) return byOrder;
    const rows = await exec
        .select()
        .from(orderItems)
        .where(inArray(orderItems.orderId, [...new Set(orderIds)]))
        .orderBy(asc(orderItems.orderId), asc(orderItems.position));
    for (const row of rows) {
        const list = byOrder.get(row.orderId) ?? [];
        list.push(row);
        byOrder.set(row.orderId, list);
    }
    return byOrder;
};

/** Attaches the lines to a page of order rows (one query). */
export const withItems = async (exec: Executor, rows: OrderRow[]): Promise<OrderRecord[]> => {
    const items = await loadOrderItems(exec, rows.map((r) => r._id));
    return rows.map((row) => ({ ...row, items: items.get(row._id) ?? [] }));
};

/** One order with its lines, or null. `forUpdate` locks the order row (inside a transaction). */
export const loadOrder = async (exec: Executor, orderId: string, { forUpdate = false } = {}): Promise<OrderRecord | null> => {
    const query = exec.select().from(orders).where(eq(orders._id, orderId)).limit(1);
    const [row] = forUpdate ? await query.for('update') : await query;
    if (!row) return null;
    const items = await loadOrderItems(exec, [row._id]);
    return { ...row, items: items.get(row._id) ?? [] };
};

/** Product fields shown for each line in order lists (populate('items.productId') before). */
export type PopulatedProduct = { _id: string; category: string; name: string; price: number; image: unknown; stock?: number };

/** The products of these orders' lines, for the order lists (one query). Deleted products are missing. */
export const loadLineProducts = async (
    exec: Executor,
    records: OrderRecord[],
    { withStock = false } = {}
): Promise<Map<string, PopulatedProduct>> => {
    const ids = [...new Set(records.flatMap((o) => o.items.map((i) => i.productId)))];
    const map = new Map<string, PopulatedProduct>();
    if (ids.length === 0) return map;
    const rows = await exec
        .select({
            _id: products._id,
            category: products.category,
            name: products.name,
            price: products.price,
            image: products.image,
            stock: products.stock,
        })
        .from(products)
        .where(inArray(products._id, ids));
    for (const { stock, ...rest } of rows) map.set(rest._id, withStock ? { ...rest, stock } : rest);
    return map;
};

/** An order line as Order.toJSON() gave it. With `products`, productId is the populated product (null if deleted). */
export const orderItemJson = (item: OrderItemRow, productsById?: Map<string, PopulatedProduct>) => ({
    productId: productsById ? productsById.get(item.productId) ?? null : item.productId,
    variantId: item.variantId ?? null,
    quantity: item.quantity,
    priceAtTimeOfPurchase: item.priceAtTimeOfPurchase,
    ...(item.name !== null && item.name !== undefined && { name: item.name }),
    category: item.category,
    size: item.size ?? null,
    image: item.image ?? [],
    _id: item._id,
});

interface LinkedPayment {
    paymentProvider?: string | null;
    paymentMethod?: string | null;
}

/**
 * The order as the admin panel and order history have always received it (Order.toJSON() with virtuals):
 * every stored field except idempotencyKey, plus amount / status / payment / address / date / paymentMethod /
 * paymentProvider / id, and `payments` when the caller loaded them (populate('payments') before).
 */
export const orderJson = (
    o: OrderRecord,
    { payments, products: productsById }: { payments?: LinkedPayment[]; products?: Map<string, PopulatedProduct> } = {}
) => {
    const shippingAddress = shippingAddressOf(o);
    const first = payments && payments.length > 0 ? payments[0] : undefined;
    return {
        _id: o._id,
        userId: o.userId,
        ...(o.razorpayOrderId !== null && { razorpayOrderId: o.razorpayOrderId }),
        ...(o.orderNumber !== null && { orderNumber: o.orderNumber }),
        items: o.items.map((item) => orderItemJson(item, productsById)),
        subTotal: o.subTotal,
        taxAmount: o.taxAmount,
        shippingCost: o.shippingCost,
        discountAmount: o.discountAmount,
        grandTotal: o.grandTotal,
        shippingAddress,
        fulfillmentStatus: o.fulfillmentStatus,
        paymentStatus: o.paymentStatus,
        coupon: o.coupon,
        notes: o.notes,
        keepCart: o.keepCart,
        stockReleased: o.stockReleased,
        reservationExpiresAt: o.reservationExpiresAt ?? null,
        cancelledBy: o.cancelledBy ?? null,
        requiresRefund: o.requiresRefund,
        deliveredAt: o.deliveredAt ?? null,
        cancelledAt: o.cancelledAt ?? null,
        cancellationReason: o.cancellationReason ?? null,
        createdAt: o.createdAt,
        updatedAt: o.updatedAt,
        // Backward-compatible virtuals
        amount: o.grandTotal,
        status: o.fulfillmentStatus,
        payment: o.paymentStatus === 'Paid',
        address: shippingAddress,
        date: o.createdAt ? new Date(o.createdAt).getTime() : Date.now(),
        paymentMethod: first ? first.paymentMethod || first.paymentProvider || 'Razorpay' : 'Razorpay',
        paymentProvider: first ? first.paymentProvider || 'Razorpay' : 'Razorpay',
        ...(payments && { payments }),
        id: o._id,
    };
};

/**
 * The order as it appears inside a payment (populate('orderId') with
 * 'razorpayOrderId orderNumber grandTotal fulfillmentStatus paymentStatus items shippingAddress createdAt').
 */
export const linkedOrderJson = (o: OrderRecord) => {
    const shippingAddress = shippingAddressOf(o);
    return {
        _id: o._id,
        ...(o.razorpayOrderId !== null && { razorpayOrderId: o.razorpayOrderId }),
        ...(o.orderNumber !== null && { orderNumber: o.orderNumber }),
        items: o.items.map((item) => orderItemJson(item)),
        grandTotal: o.grandTotal,
        shippingAddress,
        fulfillmentStatus: o.fulfillmentStatus,
        paymentStatus: o.paymentStatus,
        createdAt: o.createdAt,
        amount: o.grandTotal,
        status: o.fulfillmentStatus,
        payment: o.paymentStatus === 'Paid',
        address: shippingAddress,
        date: o.createdAt ? new Date(o.createdAt).getTime() : Date.now(),
        paymentMethod: 'Razorpay',
        paymentProvider: 'Razorpay',
        id: o._id,
    };
};

/** The fields of an order that checkout and payment responses return to the customer. */
export const toPublicOrder = (order: OrderRecord) => ({
    _id: order._id,
    razorpayOrderId: order.razorpayOrderId ?? null,
    ...(order.orderNumber && { orderNumber: order.orderNumber }), // older orders only
    items: order.items.map((item) => ({
        productId: item.productId,
        variantId: item.variantId ?? null,
        size: item.size ?? null,
        ...(item.name !== null && item.name !== undefined && { name: item.name }),
        image: item.image ?? [],
        quantity: item.quantity,
        priceAtTimeOfPurchase: item.priceAtTimeOfPurchase,
    })),
    subTotal: order.subTotal,
    taxAmount: order.taxAmount,
    shippingCost: order.shippingCost,
    discountAmount: order.discountAmount,
    grandTotal: order.grandTotal,
    shippingAddress: shippingAddressOf(order),
    fulfillmentStatus: order.fulfillmentStatus,
    paymentStatus: order.paymentStatus,
    notes: order.notes,
    reservationExpiresAt: order.reservationExpiresAt ?? null,
    createdAt: order.createdAt,
});

/** LIKE pattern text with %, _ and \ escaped (the default LIKE escape character is \). */
export const escapeLike = (text: string): string => text.replace(/[\\%_]/g, (c) => `\\${c}`);
