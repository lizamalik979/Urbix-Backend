export const DB_NAME =  'ecommerceDB';

/**
 * Delivery: a flat fee, waived once the items come to the free-delivery threshold (both in rupees).
 * Used by checkout (order.controller) and GET /order/delivery.
 */
export const DELIVERY_POLICY = Object.freeze({
    deliveryCharge: 10,
    freeDeliveryThreshold: 499
});
