/**
 * Every table, for drizzle-kit and the test harness. Application code imports tables from their area file.
 */
export * from './products.js';
export * from './catalog.js';
export * from './commerce.js';
export * from './users.js';
export * from './infra.js';

import { productsExtraDdl } from './products.js';

/** Statements drizzle-kit can't express (FULLTEXT indexes, ...), applied after the tables. */
export const EXTRA_DDL: string[] = [...productsExtraDdl];

/**
 * Unique key → the field named in the 409 "<Field> already exists" message (MongoDB's E11000 handler took it
 * from keyValue). PRIMARY means a duplicate id.
 */
export const UNIQUE_KEY_FIELDS: Record<string, string> = {
    PRIMARY: '_id',
    uniq_categories_slug: 'slug',
    uniq_reviews_product_user: 'productId',
    uniq_site_content_key: 'key',
    uniq_newsletter_subscribers_email: 'email',
    uniq_cart_items_line: 'cartData',
    uniq_orders_razorpay_order_id: 'razorpayOrderId',
    uniq_orders_idempotency_key: 'idempotencyKey',
    uniq_payments_razorpay_order_id: 'razorpayOrderId',
    uniq_webhook_events_provider_event: 'provider',
    uniq_users_email: 'email',
    uniq_users_mobile: 'mobile',
    uniq_user_wishlist_product: 'wishlist',
    uniq_otps_target_purpose: 'target',
    uniq_password_resets_user: 'user',
    uniq_password_resets_token: 'tokenHash',
    uniq_token_blacklist_hash: 'tokenHash',
    pk_product_search_terms: 'search',
    pk_payment_attempts: 'attempts',
};
