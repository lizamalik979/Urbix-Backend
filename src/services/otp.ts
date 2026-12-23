import crypto from 'crypto';
import { and, eq, gt, lt, lte } from 'drizzle-orm';
import { db } from '../db/pool.js';
import { affectedRows, withTransaction } from '../db/tx.js';
import { isDuplicateKey } from '../db/errors.js';
import { otps } from '../db/schema/users.js';
import type { OtpPurpose } from '../domain/otp.js';
import { ApiError } from '../utils/ApiError.js';
import { isMailConfigured, sendVerificationCodeEmail } from '../utils/mailService.js';

/**
 * One-time codes (6 digits) emailed to an address, to verify it at sign-up.
 *
 * A code lives for TTL_MINUTES, can be checked at most MAX_ATTEMPTS times and is spent on first use.
 * A new code can only be requested after RESEND_COOLDOWN_MS; requesting one replaces the old code.
 * Per-recipient and per-IP request limits live in middlewares/rateLimiter.middleware.ts.
 * Expired rows are ignored here and deleted by services/expiredRows.ts.
 */
// Email can take a while to arrive (and to find in a spam folder)
const TTL_MINUTES = 10;
const RESEND_COOLDOWN_MS = 30 * 1000;
const MAX_ATTEMPTS = 5;

const hashKey = (): string => `otp:${process.env.JWT_TOKEN_SECRET || ''}`;
const hashCode = (target: string, purpose: OtpPurpose, code: string): string =>
    crypto.createHmac('sha256', hashKey()).update(`${target}|${purpose}|${code}`).digest('hex');

/** Email the code; throws ApiError (after the caller removes the unsent code) when it can't be sent. */
const emailCode = async (to: string, code: string): Promise<void> => {
    // Without a real mail account, production would "send" to a throwaway test inbox nobody reads
    if (process.env.NODE_ENV === 'production' && !isMailConfigured()) {
        throw new ApiError(503, "We can't send email codes right now. Please try again later.");
    }
    try {
        await sendVerificationCodeEmail({ to, code, expiresInMinutes: TTL_MINUTES });
    } catch (err) {
        console.error('[otp] Email send failed:', err instanceof Error ? err.message : err);
        throw new ApiError(502, "We couldn't send the email. Please try again in a moment.");
    }
};

/** How codes are delivered. Tests replace `send` to read the code instead of emailing it. */
export const otpDelivery = { send: emailCode };

/**
 * Create a code for this email address and purpose and email it.
 * `target` must already be normalized (lowercase). Returns seconds until a resend is allowed.
 */
export const issueOtp = async (target: string, purpose: OtpPurpose): Promise<number> => {
    const now = Date.now();
    const code = crypto.randomInt(0, 1_000_000).toString().padStart(6, '0');
    const fields = {
        channel: 'email' as const,
        codeHash: hashCode(target, purpose, code),
        attempts: 0,
        sentAt: new Date(now),
        expiresAt: new Date(now + TTL_MINUTES * 60 * 1000)
    };
    // One row per (target, purpose). A new code replaces the old one only once its cooldown has passed: the
    // replacing UPDATE is conditional on sentAt, and the unique key refuses a second row, so two simultaneous
    // requests can never both send a code.
    const sameRecipient = and(eq(otps.target, target), eq(otps.purpose, purpose));
    for (let attempt = 1; ; attempt++) {
        try {
            await db.insert(otps).values({ target, purpose, ...fields });
            break;
        } catch (err) {
            if (!isDuplicateKey(err, 'uniq_otps_target_purpose')) throw err;
        }
        const replaced = await db
            .update(otps)
            .set(fields)
            .where(and(sameRecipient, lte(otps.sentAt, new Date(now - RESEND_COOLDOWN_MS))));
        if (affectedRows(replaced) === 1) break;
        const [existing] = await db.select({ sentAt: otps.sentAt }).from(otps).where(sameRecipient).limit(1);
        // Deleted in the meantime (the code was spent, or its delivery failed): insert once more
        if (!existing && attempt === 1) continue;
        const elapsed = existing ? now - existing.sentAt.getTime() : 0;
        const wait = Math.max(1, Math.ceil((RESEND_COOLDOWN_MS - elapsed) / 1000));
        throw new ApiError(429, `Please wait ${wait} second${wait === 1 ? "" : "s"} before requesting a new code.`);
    }

    try {
        await otpDelivery.send(target, code);
    } catch (err) {
        // Don't leave a code behind that nobody received; let the user retry straight away
        await db.delete(otps).where(and(sameRecipient, eq(otps.codeHash, fields.codeHash)));
        throw err;
    }
    return Math.ceil(RESEND_COOLDOWN_MS / 1000);
};

/**
 * Check a code emailed to `target`. On success it is deleted so it can't be used again; throws ApiError otherwise.
 */
export const consumeOtp = async (target: string, purpose: OtpPurpose, code: string): Promise<void> => {
    // Count the attempt before comparing, under a row lock, so parallel guesses can't exceed the limit
    const otp = await withTransaction(async (tx) => {
        const [row] = await tx
            .select({ _id: otps._id, codeHash: otps.codeHash, attempts: otps.attempts })
            .from(otps)
            .where(and(
                eq(otps.target, target),
                eq(otps.channel, 'email'),
                eq(otps.purpose, purpose),
                gt(otps.expiresAt, new Date()),
                lt(otps.attempts, MAX_ATTEMPTS)
            ))
            .for('update');
        if (!row) return null;
        await tx.update(otps).set({ attempts: row.attempts + 1 }).where(eq(otps._id, row._id));
        return { ...row, attempts: row.attempts + 1 };
    });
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
    const spent = await db.delete(otps).where(and(eq(otps._id, otp._id), eq(otps.codeHash, otp.codeHash)));
    if (affectedRows(spent) !== 1) {
        throw new ApiError(400, 'This code has already been used. Please request a new code.');
    }
};
