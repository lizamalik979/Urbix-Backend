import crypto from 'crypto';
import { and, eq, gt } from 'drizzle-orm';
import { db } from '../db/pool.js';
import { affectedRows } from '../db/tx.js';
import { passwordResets } from '../db/schema/users.js';
import { ApiError } from '../utils/ApiError.js';

/**
 * Password reset links sent by email.
 *
 * A link carries a random 256-bit token, lives for PASSWORD_RESET_TTL_MINUTES and works once.
 * Requesting a new link replaces the previous one. The token is long and random, so a plain SHA-256
 * hash is enough to keep a database leak from exposing working links.
 * Request limits live in middlewares/rateLimiter.middleware.ts. Expired rows are ignored here and deleted by
 * services/expiredRows.ts.
 */
export const PASSWORD_RESET_TTL_MINUTES = 30;

const hashToken = (token: string): string => crypto.createHash('sha256').update(token).digest('hex');

const INVALID_LINK = 'This reset link has expired or has already been used. Please request a new one.';

/** Create (or replace) this account's reset token and return it in plain form for the email link. */
export const issuePasswordReset = async (userId: string): Promise<string> => {
    const token = crypto.randomBytes(32).toString('hex');
    const tokenHash = hashToken(token);
    const expiresAt = new Date(Date.now() + PASSWORD_RESET_TTL_MINUTES * 60 * 1000);
    // One row per account (unique user_id): a new link replaces the previous one
    await db
        .insert(passwordResets)
        .values({ userId, tokenHash, expiresAt })
        .onDuplicateKeyUpdate({ set: { tokenHash, expiresAt } });
    return token;
};

/** Remove an account's pending reset link (e.g. when the email couldn't be sent). */
export const discardPasswordReset = async (userId: string): Promise<void> => {
    await db.delete(passwordResets).where(eq(passwordResets.userId, userId));
};

/** Spend a reset token and return the account it belongs to; throws ApiError if it is invalid or expired. */
export const consumePasswordReset = async (token: string): Promise<string> => {
    const tokenHash = hashToken(token);
    const [reset] = await db
        .select({ _id: passwordResets._id, userId: passwordResets.userId })
        .from(passwordResets)
        .where(and(eq(passwordResets.tokenHash, tokenHash), gt(passwordResets.expiresAt, new Date())))
        .limit(1);
    if (!reset) throw new ApiError(400, INVALID_LINK);
    // Only the request that deletes the row may use it, so the same link can't be used twice concurrently
    const spent = await db
        .delete(passwordResets)
        .where(and(eq(passwordResets._id, reset._id), eq(passwordResets.tokenHash, tokenHash)));
    if (affectedRows(spent) !== 1) throw new ApiError(400, INVALID_LINK);
    return reset.userId;
};

/** The storefront page that reads `?token=` and asks for the new password. */
export const passwordResetUrl = (token: string): string => {
    const base = (process.env.FRONTEND_URL || 'http://localhost:5173').trim().replace(/\/+$/, '');
    return `${base}/reset-password?token=${encodeURIComponent(token)}`;
};
