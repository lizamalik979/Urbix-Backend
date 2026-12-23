/** Payment and payment-attempt statuses (shared by MongoDB and MySQL code). */

/**
 * Status of the payment record:
 *   Initiated  waiting for payment (failed attempts don't change this; the customer can retry)
 *   Success    paid (captured on Razorpay)
 *   Failed     the order was cancelled or its payment window expired unpaid
 *   Refunded   the whole amount was refunded (refund.processed webhook). A partial refund leaves the
 *              record Success with `refundedPaise` set.
 */
export const PAYMENT_STATUSES = ['Initiated', 'Success', 'Failed', 'Refunded'] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export const ATTEMPT_STATUSES = ['created', 'authorized', 'captured', 'failed', 'refunded'] as const;
