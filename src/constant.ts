export const DB_NAME =  'ecommerceDB';

/**
 * Delivery: a flat fee, waived once the items come to the free-delivery threshold (both in rupees).
 * Used by checkout (order.controller), GET /order/delivery and the shopping assistant.
 */
export const DELIVERY_POLICY = Object.freeze({
    deliveryCharge: 10,
    freeDeliveryThreshold: 499
});
