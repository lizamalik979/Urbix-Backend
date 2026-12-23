/** Order statuses and the allowed status changes (shared by MongoDB and MySQL code). */

/**
 * Fulfillment status of an order:
 *   Pending     awaiting payment (internal: created at checkout; never chosen by an admin)
 *   Placed      paid: the order is placed (set automatically when the payment is captured)
 *   Processing  being packed (admin)
 *   Shipped     on its way (admin)
 *   Delivered   final (admin)
 *   Cancelled   final (admin, from any stage before Delivered; or automatically when an unpaid order's
 *               payment window expires)
 */
export const ORDER_FULFILLMENT_STATUSES = ['Pending', 'Placed', 'Processing', 'Shipped', 'Delivered', 'Cancelled'] as const;
export type OrderFulfillmentStatus = (typeof ORDER_FULFILLMENT_STATUSES)[number];

/** The stages of a placed order, in order; the statuses an admin can set (see ORDER_TRANSITIONS). */
export const ORDER_STAGES = ['Placed', 'Processing', 'Shipped', 'Delivered', 'Cancelled'] as const satisfies readonly OrderFulfillmentStatus[];

/**
 * Allowed fulfillment moves. While an order is Placed, Processing or Shipped an admin can set any of those
 * stages (forward, or back to correct a mistake) or Delivered, or cancel it. Delivered and Cancelled are
 * final. Pending → Placed is normally done by the payment itself; an admin can make it only for an older
 * cash-on-delivery order.
 */
export const ORDER_TRANSITIONS: Record<OrderFulfillmentStatus, readonly OrderFulfillmentStatus[]> = {
    Pending: ['Placed', 'Cancelled'],
    Placed: ['Processing', 'Shipped', 'Delivered', 'Cancelled'],
    Processing: ['Placed', 'Shipped', 'Delivered', 'Cancelled'],
    Shipped: ['Placed', 'Processing', 'Delivered', 'Cancelled'],
    Delivered: [],
    Cancelled: []
};

// Unpaid: created at checkout, waiting for payment (and on older cash-on-delivery orders until delivery).
// Paid: the payment was captured. Refunded: the whole amount was refunded (refund.processed webhook).
// A partial refund leaves the order Paid; the refunded amount is on its Payment record.
export const ORDER_PAYMENT_STATUSES = ['Unpaid', 'Paid', 'Refunded'] as const;
export type OrderPaymentStatus = (typeof ORDER_PAYMENT_STATUSES)[number];
