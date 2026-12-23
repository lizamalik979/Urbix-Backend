import type { Request, Response } from 'express';
import { and, eq, lt, or, sql } from 'drizzle-orm';
import { db } from '../db/pool.js';
import { affectedRows } from '../db/tx.js';
import { isDuplicateKey } from '../db/errors.js';
import { webhookEvents, type WebhookEventSummary } from '../db/schema/commerce.js';
import type { WebhookEventStatus } from '../domain/webhooks.js';
import { loadPaymentByRazorpayOrder } from '../repositories/payments.js';
import { ApiError } from '../utils/ApiError.js';
import { ApiResponse } from '../utils/ApiResponse.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { logger } from '../utils/logger.js';
import { applyRazorpayRefund, fetchRazorpayPayment, recordAttempts, settleRazorpayPayment, type RazorpayPaymentEntity } from '../services/razorpay.js';

/**
 * Razorpay webhooks (POST /webhook, /api/v1/order/webhook, /api/v1/payment/webhook).
 *
 * verifyWebhookSignature has already checked the signature on the raw bytes. Every signed event is
 * written to the webhook_events audit log (kept permanently) and applied at most once:
 *
 *   payment.authorized   checked, captured, order marked paid
 *   payment.captured     checked, order marked paid
 *   order.paid           checked, order marked paid
 *   payment.failed       attempt recorded with Razorpay's reason (the customer may still pay on the same order)
 *   refund.processed     the payment is fetched from Razorpay and its refunded total recorded; a full
 *                        refund marks the payment and the order Refunded
 *
 * "Checked" means the payment is for our Razorpay order, in INR, for exactly the amount we asked for;
 * otherwise the event is recorded as rejected and the order is left unpaid.
 *
 * Responses: 200 once the event is recorded (also for ignored, rejected and duplicate events, so the
 * gateway stops retrying), 409 while another delivery of the same event is being applied, 5xx if
 * applying it failed (the gateway retries; the retry takes over the same audit row).
 */

const log = logger.child({ component: 'webhook' });

// A 'processing' claim older than this is treated as abandoned (the server stopped mid-way)
const CLAIM_STALE_MS = 2 * 60 * 1000;

interface HandlerResult {
    status: Extract<WebhookEventStatus, 'processed' | 'ignored' | 'rejected'>;
    outcome: string;
    paymentRecordId?: string | null;
    orderId?: string | null;
}

interface ParsedEvent {
    eventId: string;
    eventType: string;
    summary: WebhookEventSummary;
    handler: (() => Promise<HandlerResult>) | null;
}

type Claim = 'claimed' | 'done' | 'busy';

interface EventKey {
    provider: string;
    eventId: string;
}

const byKey = (key: EventKey) => and(eq(webhookEvents.provider, key.provider), eq(webhookEvents.eventId, key.eventId));

/**
 * Claim an event for processing: a new event is inserted (the unique (provider, event_id) key decides who
 * wins); a failed or abandoned one is taken over (attempts + 1). Anything else was already finished ('done')
 * or is being applied now ('busy').
 */
const claimEvent = async (
    key: EventKey,
    init: { eventType: string; payloadHash: string | null; summary: WebhookEventSummary }
): Promise<Claim> => {
    const now = new Date();
    try {
        await db.insert(webhookEvents).values({ ...key, ...init, status: 'processing', attempts: 1, receivedAt: now, claimedAt: now });
        return 'claimed';
    } catch (err) {
        if (!isDuplicateKey(err, 'uniq_webhook_events_provider_event')) throw err;
    }
    const retaken = await db
        .update(webhookEvents)
        .set({ status: 'processing', claimedAt: now, lastError: null, attempts: sql`${webhookEvents.attempts} + 1` as unknown as number })
        .where(and(
            byKey(key),
            or(
                eq(webhookEvents.status, 'failed'),
                and(eq(webhookEvents.status, 'processing'), lt(webhookEvents.claimedAt, new Date(now.getTime() - CLAIM_STALE_MS)))
            )
        ));
    if (affectedRows(retaken) === 1) return 'claimed';
    const [existing] = await db.select({ status: webhookEvents.status }).from(webhookEvents).where(byKey(key)).limit(1);
    return !existing || existing.status === 'processing' ? 'busy' : 'done';
};

// ---------- Razorpay ----------

interface RazorpayWebhookBody {
    event?: unknown;
    payload?: {
        payment?: { entity?: Partial<RazorpayPaymentEntity> };
        order?: { entity?: { id?: string } };
        refund?: { entity?: { id?: string; payment_id?: string; amount?: number | string; currency?: string; status?: string } };
    };
}

const isPaymentEntity = (e: Partial<RazorpayPaymentEntity> | undefined): e is RazorpayPaymentEntity =>
    Boolean(e && typeof e.id === 'string' && e.id && e.amount !== undefined && typeof e.currency === 'string' && typeof e.status === 'string');

const parseRazorpay = (req: Request, body: RazorpayWebhookBody, payloadHash: string): ParsedEvent => {
    const eventType = typeof body.event === 'string' ? body.event : '';
    // Razorpay sends a unique id per event (the same on every retry); else fall back to the body's hash
    const headerId = req.headers['x-razorpay-event-id'];
    const eventId = (typeof headerId === 'string' && headerId ? headerId : `sha256:${payloadHash}`).slice(0, 128);
    const entity = body.payload?.payment?.entity;
    const razorpayOrderId = entity?.order_id || body.payload?.order?.entity?.id || null;
    const summary: WebhookEventSummary = {
        razorpayOrderId,
        razorpayPaymentId: entity?.id ?? null,
        amountPaise: entity?.amount !== undefined ? Number(entity.amount) : null,
        currency: entity?.currency ?? null,
        gatewayStatus: entity?.status ?? null
    };

    const findRecord = () => razorpayOrderId
        ? loadPaymentByRazorpayOrder(db, razorpayOrderId)
        : Promise.resolve(null);

    if (eventType === 'payment.authorized' || eventType === 'payment.captured' || eventType === 'order.paid') {
        return {
            eventId, eventType, summary,
            handler: async () => {
                if (!isPaymentEntity(entity)) return { status: 'ignored', outcome: 'no_payment_entity' };
                const record = await findRecord();
                if (!record) return { status: 'ignored', outcome: 'no_matching_payment' };
                const ids = { paymentRecordId: record._id, orderId: record.orderId };
                const result = await settleRazorpayPayment(record, { ...entity, order_id: entity.order_id || razorpayOrderId }, { source: 'webhook' });
                switch (result.kind) {
                    case 'succeeded': return { status: 'processed', outcome: result.changed ? 'payment_succeeded' : 'already_settled', ...ids };
                    case 'duplicate_payment': return { status: 'processed', outcome: 'duplicate_payment', ...ids };
                    case 'mismatch': return { status: 'rejected', outcome: result.reason, ...ids };
                    case 'not_captured': return { status: 'ignored', outcome: `not_captured:${result.gatewayStatus}`, ...ids };
                }
            }
        };
    }

    if (eventType === 'payment.failed') {
        return {
            eventId, eventType, summary,
            handler: async () => {
                if (!isPaymentEntity(entity)) return { status: 'ignored', outcome: 'no_payment_entity' };
                const record = await findRecord();
                if (!record) return { status: 'ignored', outcome: 'no_matching_payment' };
                // Kept in the attempt history with Razorpay's error code, description, reason, source and step.
                // The payment's status is unchanged: the customer can still pay on the same Razorpay order.
                await recordAttempts(record._id, [{ ...entity, order_id: entity.order_id || razorpayOrderId }]);
                return { status: 'processed', outcome: 'attempt_failed', paymentRecordId: record._id, orderId: record.orderId };
            }
        };
    }

    if (eventType === 'refund.processed') {
        const refund = body.payload?.refund?.entity;
        const razorpayPaymentId = refund?.payment_id || entity?.id || null;
        return {
            eventId, eventType,
            summary: {
                ...summary,
                razorpayPaymentId,
                amountPaise: refund?.amount !== undefined ? Number(refund.amount) : null,
                currency: refund?.currency ?? null,
                gatewayStatus: refund?.status ?? null
            },
            handler: async () => {
                if (typeof razorpayPaymentId !== 'string' || !razorpayPaymentId) return { status: 'ignored', outcome: 'no_payment_id' };
                // Razorpay's current view of the payment: the refunded total, whatever order events arrive in
                const payment = await fetchRazorpayPayment(razorpayPaymentId);
                const record = payment?.order_id ? await loadPaymentByRazorpayOrder(db, payment.order_id) : null;
                if (!record) return { status: 'ignored', outcome: 'no_matching_payment' };
                const ids = { paymentRecordId: record._id, orderId: record.orderId };
                const result = await applyRazorpayRefund(record, payment);
                switch (result.kind) {
                    case 'refunded': return { status: 'processed', outcome: result.full ? 'refunded_full' : 'refunded_partial', ...ids };
                    case 'extra_payment_refunded': return { status: 'processed', outcome: result.full ? 'extra_payment_refunded' : 'extra_payment_refunded_partial', ...ids };
                    case 'nothing_refunded': return { status: 'ignored', outcome: 'nothing_refunded', ...ids };
                    case 'unknown_payment': return { status: 'ignored', outcome: 'refund_for_unsettled_payment', ...ids };
                    case 'mismatch': return { status: 'rejected', outcome: result.reason, ...ids };
                }
            }
        };
    }

    return { eventId, eventType, summary, handler: null };
};

// ---------- Controller ----------

export const paymentWebhook = asyncHandler(async (req: Request, res: Response) => {
    const hook = req.webhookData;
    if (!hook) throw new ApiError(400, 'Webhook was not verified');

    const parsed = parseRazorpay(req, hook.razorpayBody as RazorpayWebhookBody, hook.payloadHash);

    const key = { provider: hook.provider, eventId: parsed.eventId };
    const ctx = { provider: hook.provider, eventId: parsed.eventId, eventType: parsed.eventType, ...parsed.summary };

    const claim = await claimEvent(key, { eventType: parsed.eventType.slice(0, 100), payloadHash: hook.payloadHash, summary: parsed.summary });
    if (claim === 'done') {
        log.info('webhook.duplicate', ctx);
        return res.status(200).json(new ApiResponse(200, { received: true, duplicate: true }, 'Webhook event already processed'));
    }
    if (claim === 'busy') {
        // Another delivery of this event is being applied right now; a non-2xx makes the gateway retry later
        throw new ApiError(409, 'This webhook event is already being processed');
    }

    let result: HandlerResult;
    try {
        result = parsed.handler ? await parsed.handler() : { status: 'ignored', outcome: 'unhandled_event_type' };
    } catch (err) {
        await db
            .update(webhookEvents)
            .set({ status: 'failed', lastError: err instanceof Error ? err.message.slice(0, 500) : String(err).slice(0, 500) })
            .where(byKey(key))
            .catch((updateErr: unknown) => log.error('webhook.audit_update_failed', { ...ctx, err: updateErr }));
        log.error('webhook.failed', { ...ctx, err });
        throw err;
    }

    await db
        .update(webhookEvents)
        .set({
            status: result.status,
            outcome: result.outcome.slice(0, 100),
            paymentRecordId: result.paymentRecordId ?? null,
            orderId: result.orderId ?? null,
            processedAt: new Date()
        })
        .where(byKey(key));
    const level = result.status === 'rejected' ? 'error' : result.status === 'ignored' ? 'debug' : 'info';
    log[level]('webhook.handled', { ...ctx, status: result.status, outcome: result.outcome, paymentRecordId: result.paymentRecordId, orderId: result.orderId });

    return res.status(200).json(new ApiResponse(200, { received: true, outcome: result.outcome }, 'Webhook received'));
});
