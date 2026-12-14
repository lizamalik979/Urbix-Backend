import type { AuthUser, UserRole } from './auth.js';
import type { OrderDocument } from '../models/order.model.js';
import type { PaymentDocument } from '../models/payment.model.js';

/** Set by verifyRazorpayPayment once the checkout signature and ownership have been checked. */
export interface PaymentVerificationData {
    order: OrderDocument;
    payment: PaymentDocument;
    razorpayOrderId: string;
    razorpayPaymentId: string;
}

/** Set by verifyWebhookSignature once Razorpay's signature over the raw body has been checked. */
export interface WebhookVerificationData {
    provider: 'Razorpay';
    receivedAt: Date;
    payloadHash: string;
    razorpayBody: Record<string, unknown>;
}

declare global {
    namespace Express {
        interface Request {
            user?: AuthUser;
            role?: UserRole;
            paymentData?: PaymentVerificationData;
            webhookData?: WebhookVerificationData;
            targetUserId?: string;
            targetResource?: unknown;
        }
    }
}
