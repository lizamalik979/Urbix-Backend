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
