import crypto from 'crypto';
import { Otp, type OtpChannel, type OtpPurpose } from '../models/otp.model.js';
import { ApiError } from '../utils/ApiError.js';
import { sendSms, SmsNotConfiguredError } from '../utils/smsService.js';
import { isMailConfigured, sendVerificationCodeEmail } from '../utils/mailService.js';

/**
 * One-time codes (6 digits) sent by SMS to a mobile number or by email to an address.
 *
 * A code lives for the channel's TTL, can be checked at most MAX_ATTEMPTS times and is spent on first use.
 * A new code can only be requested after RESEND_COOLDOWN_MS; requesting one replaces the old code.
 * Per-recipient and per-IP request limits live in middlewares/rateLimiter.middleware.ts.
 */
const TTL_MINUTES: Record<OtpChannel, number> = {
    mobile: 5,
    // Email can take a little longer to arrive (and to find in a spam folder)
    email: 10
};
const RESEND_COOLDOWN_MS = 30 * 1000;
const MAX_ATTEMPTS = 5;

const hashKey = (): string => `otp:${process.env.JWT_TOKEN_SECRET || ''}`;
const hashCode = (target: string, purpose: OtpPurpose, code: string): string =>
    crypto.createHmac('sha256', hashKey()).update(`${target}|${purpose}|${code}`).digest('hex');

/**
 * Normalize an Indian mobile number to E.164 (+91XXXXXXXXXX), or return null if it isn't one.
 * Accepts "9876543210", "098765 43210", "+91 98765-43210", "919876543210".
 */
export const normalizeIndianMobile = (input: unknown): string | null => {
    let digits = String(input ?? '').replace(/[\s()\-]/g, '');
    if (digits.startsWith('+')) digits = digits.slice(1);
    if (!/^\d+$/.test(digits)) return null;
    if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
    else if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
    return /^[6-9]\d{9}$/.test(digits) ? `+91${digits}` : null;
};

/** Deliver the code; throws ApiError (after the caller removes the unsent code) when it can't be sent. */
const deliver = async (channel: OtpChannel, target: string, code: string): Promise<void> => {
    const minutes = TTL_MINUTES[channel];
    if (channel === 'mobile') {
        try {
            await sendSms(target, `${code} is your URBIX verification code. It expires in ${minutes} minutes. Do not share it with anyone.`);
        } catch (err) {
            if (err instanceof SmsNotConfiguredError) {
                throw new ApiError(503, "We can't send SMS codes right now. Please use your email address instead.");
            }
            console.error('[otp] SMS send failed:', err instanceof Error ? err.message : err);
            throw new ApiError(502, "We couldn't send the code. Please try again in a moment.");
        }
        return;
    }

    // Without a real mail account, production would "send" to a throwaway test inbox nobody reads
    if (process.env.NODE_ENV === 'production' && !isMailConfigured()) {
        throw new ApiError(503, "We can't send email codes right now. Please verify with your mobile number instead.");
    }
    try {
        await sendVerificationCodeEmail({ to: target, code, expiresInMinutes: minutes });
    } catch (err) {
        console.error('[otp] Email send failed:', err instanceof Error ? err.message : err);
        throw new ApiError(502, "We couldn't send the email. Please try again in a moment.");
    }
};

/**
 * Create a code for this recipient and purpose and send it.
 * `target` must already be normalized: E.164 for 'mobile', lowercase for 'email'.
 * Returns seconds until a resend is allowed.
 */
export const issueOtp = async (channel: OtpChannel, target: string, purpose: OtpPurpose): Promise<number> => {
    const now = Date.now();
    const code = crypto.randomInt(0, 1_000_000).toString().padStart(6, '0');
    try {
        // Replaces a code only once its cooldown has passed. While it hasn't, the filter misses, the
        // upsert tries to insert a second (target, purpose) document and the unique index refuses it,
        // so two simultaneous requests can never both send a code.
        await Otp.findOneAndUpdate(
            { target, purpose, sentAt: { $lte: new Date(now - RESEND_COOLDOWN_MS) } },
            {
                channel,
                codeHash: hashCode(target, purpose, code),
                attempts: 0,
                sentAt: new Date(now),
                expiresAt: new Date(now + TTL_MINUTES[channel] * 60 * 1000)
            },
            { upsert: true }
        );
    } catch (err) {
        if ((err as { code?: number }).code !== 11000) throw err;
        const existing = await Otp.findOne({ target, purpose }).select('sentAt').lean();
        const elapsed = existing ? now - existing.sentAt.getTime() : 0;
        const wait = Math.max(1, Math.ceil((RESEND_COOLDOWN_MS - elapsed) / 1000));
        throw new ApiError(429, `Please wait ${wait} second${wait === 1 ? "" : "s"} before requesting a new code.`);
    }

    try {
        await deliver(channel, target, code);
    } catch (err) {
        // Don't leave a code behind that nobody received; let the user retry straight away
        await Otp.deleteOne({ target, purpose });
        throw err;
    }
    return Math.ceil(RESEND_COOLDOWN_MS / 1000);
};

/**
 * Check a code sent to `target` over `channel`. On success it is deleted so it can't be used again;
 * throws ApiError otherwise. A code sent over one channel never verifies the other.
 */
export const consumeOtp = async (channel: OtpChannel, target: string, purpose: OtpPurpose, code: string): Promise<void> => {
    // Count the attempt before comparing, atomically, so parallel guesses can't exceed the limit
    const otp = await Otp.findOneAndUpdate(
        { target, channel, purpose, expiresAt: { $gt: new Date() }, attempts: { $lt: MAX_ATTEMPTS } },
        { $inc: { attempts: 1 } },
        { returnDocument: 'after' }
    ).lean();
    if (!otp) {
        throw new ApiError(400, 'This code has expired or too many attempts were made. Please request a new code.');
    }

    const expected = Buffer.from(otp.codeHash, 'hex');
    const actual = Buffer.from(hashCode(target, purpose, String(code).trim()), 'hex');
    if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
        const left = MAX_ATTEMPTS - otp.attempts;
        throw new ApiError(400, left > 0
            ? `Incorrect code. ${left} attempt${left === 1 ? '' : 's'} left.`
            : 'Incorrect code. Please request a new code.');
    }

    // Spend it; if a concurrent request already did, this one loses
    const spent = await Otp.deleteOne({ _id: otp._id, codeHash: otp.codeHash });
    if (spent.deletedCount !== 1) {
        throw new ApiError(400, 'This code has already been used. Please request a new code.');
    }
};
