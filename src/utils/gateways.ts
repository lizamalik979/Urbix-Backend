import razorpay from 'razorpay';
import { ApiError } from './ApiError.js';

// Razorpay is the only payment gateway
let razorpayClient: razorpay | null = null;

/** Razorpay is usable only with both API keys; there are no placeholder credentials. */
export const isRazorpayConfigured = (): boolean =>
    Boolean(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET);

export const getRazorpay = (): razorpay => {
    if (!isRazorpayConfigured()) {
        throw new ApiError(503, 'Razorpay is not configured (RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET missing)');
    }
    if (!razorpayClient) {
        razorpayClient = new razorpay({
            key_id: process.env.RAZORPAY_KEY_ID as string,
            key_secret: process.env.RAZORPAY_KEY_SECRET as string
        });
    }
    return razorpayClient;
};
