import crypto from 'crypto';
import type { Types } from 'mongoose';
import { PasswordReset } from '../models/passwordReset.model.js';
import { ApiError } from '../utils/ApiError.js';

/**
 * Password reset links sent by email.
 *
 * A link carries a random 256-bit token, lives for PASSWORD_RESET_TTL_MINUTES and works once.
 * Requesting a new link replaces the previous one. The token is long and random, so a plain SHA-256
 * hash is enough to keep a database leak from exposing working links.
 * Request limits live in middlewares/rateLimiter.middleware.ts.
 */
export const PASSWORD_RESET_TTL_MINUTES = 30;

const hashToken = (token: string): string => crypto.createHash('sha256').update(token).digest('hex');

/** Create (or replace) this account's reset token and return it in plain form for the email link. */
export const issuePasswordReset = async (userId: Types.ObjectId): Promise<string> => {
    const token = crypto.randomBytes(32).toString('hex');
    await PasswordReset.findOneAndUpdate(
        { user: userId },
        { tokenHash: hashToken(token), expiresAt: new Date(Date.now() + PASSWORD_RESET_TTL_MINUTES * 60 * 1000) },
        { upsert: true }
    );
    return token;
};

/** Remove an account's pending reset link (e.g. when the email couldn't be sent). */
export const discardPasswordReset = async (userId: Types.ObjectId): Promise<void> => {
    await PasswordReset.deleteOne({ user: userId });
};

/** Spend a reset token and return the account it belongs to; throws ApiError if it is invalid or expired. */
export const consumePasswordReset = async (token: string): Promise<Types.ObjectId> => {
    // Find and delete in one step, so the same link can't be used twice concurrently
    const reset = await PasswordReset.findOneAndDelete({
        tokenHash: hashToken(token),
        expiresAt: { $gt: new Date() }
    }).lean();
    if (!reset) {
        throw new ApiError(400, 'This reset link has expired or has already been used. Please request a new one.');
    }
    return reset.user;
};

/** The storefront page that reads `?token=` and asks for the new password. */
export const passwordResetUrl = (token: string): string => {
    const base = (process.env.FRONTEND_URL || 'http://localhost:5173').trim().replace(/\/+$/, '');
    return `${base}/reset-password?token=${encodeURIComponent(token)}`;
};
