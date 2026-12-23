/**
 * Deletes rows past their expiry: sign-in codes, password-reset links, logged-out tokens and rate-limit
 * counters. MongoDB did this with TTL indexes; MySQL has none, so the server runs this every hour. Queries on
 * these tables ignore expired rows anyway, so this only keeps the tables small (and is safe to run on several
 * instances at once).
 */
import { lt } from 'drizzle-orm';
import { db } from '../db/pool.js';
import { affectedRows } from '../db/tx.js';
import { otps, passwordResets, tokenBlacklist } from '../db/schema/users.js';
import { rateLimits } from '../db/schema/infra.js';

export const deleteExpiredRows = async (now = new Date()): Promise<Record<string, number>> => ({
    otps: affectedRows(await db.delete(otps).where(lt(otps.expiresAt, now))),
    password_resets: affectedRows(await db.delete(passwordResets).where(lt(passwordResets.expiresAt, now))),
    token_blacklist: affectedRows(await db.delete(tokenBlacklist).where(lt(tokenBlacklist.expiresAt, now))),
    rate_limits: affectedRows(await db.delete(rateLimits).where(lt(rateLimits.resetTime, now))),
});
