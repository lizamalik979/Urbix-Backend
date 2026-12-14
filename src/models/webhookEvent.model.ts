import mongoose, { type HydratedDocumentFromSchema } from 'mongoose';

/**
 * Webhook audit log and de-duplication record: one document per gateway event, kept permanently.
 *
 * Gateways retry deliveries, so (provider, eventId) is unique and a repeat of a finished event is
 * acknowledged without being applied again. Rows are never deleted: a failed attempt is marked
 * `failed` and the gateway's next retry claims the same row again (attempts is incremented).
 *
 * Status:
 *   processing  being applied right now (a claim older than 2 minutes counts as abandoned)
 *   processed   applied, or already reflected in the payment (idempotent no-op)
 *   ignored     an event type we don't act on, or no matching payment record
 *   rejected    signed, but its amount / currency / order didn't match our record; not applied
 *   failed      applying it threw; awaiting the gateway's retry
 *   done        written by older versions; same as processed
 *
 * Only identifiers and amounts are stored, not the full payload (which carries customer contact details).
 */
export const WEBHOOK_EVENT_STATUSES = ['processing', 'processed', 'ignored', 'rejected', 'failed', 'done'] as const;
export type WebhookEventStatus = (typeof WEBHOOK_EVENT_STATUSES)[number];

const webhookEventSchema = new mongoose.Schema(
    {
        provider: { type: String, required: true },
        eventId: { type: String, required: true },
        eventType: { type: String, default: '' },
        status: { type: String, enum: WEBHOOK_EVENT_STATUSES, default: 'processing' },
        // Short machine-readable result, e.g. payment_succeeded, amount_mismatch, no_matching_payment
        outcome: { type: String, default: null },
        attempts: { type: Number, default: 1 },
        lastError: { type: String, default: null },
        // SHA-256 of the exact request body, to tell a re-delivery from a different payload
        payloadHash: { type: String, default: null },
        summary: {
            _id: false,
            razorpayOrderId: { type: String, default: null },
            razorpayPaymentId: { type: String, default: null },
            amountPaise: { type: Number, default: null },
            currency: { type: String, default: null },
            gatewayStatus: { type: String, default: null }
        },
        paymentRecordId: { type: mongoose.Schema.Types.ObjectId, ref: 'Payment', default: null },
        orderId: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', default: null },
        receivedAt: { type: Date, default: Date.now },
        claimedAt: { type: Date, default: Date.now },
        processedAt: { type: Date, default: null }
    },
    { versionKey: false }
);

webhookEventSchema.index({ provider: 1, eventId: 1 }, { unique: true });
webhookEventSchema.index({ receivedAt: -1 });
webhookEventSchema.index({ paymentRecordId: 1, receivedAt: -1 });
webhookEventSchema.index({ status: 1, receivedAt: -1 });

export const WebhookEvent = mongoose.model('WebhookEvent', webhookEventSchema);
export type WebhookEventDocument = HydratedDocumentFromSchema<typeof webhookEventSchema>;
