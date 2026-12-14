import mongoose, { type Types } from 'mongoose';
import { User } from '../models/user.model.js';
import type { AuthUser, UserRole } from '../types/auth.js';

/**
 * Loads the account behind a token so that role and token version always come from the
 * database rather than from claims frozen into the JWT. A demoted or deleted user loses access within
 * AUTH_CACHE_TTL_MS (default 15 s) on every instance, and immediately on the instance that made the change.
 */
const TTL_MS = Number(process.env.AUTH_CACHE_TTL_MS ?? 15000);
const MAX_ENTRIES = 5000;
const cache = new Map<string, { user: AuthUser | null; expires: number }>();

export const loadAuthUser = async (userId: string | Types.ObjectId): Promise<AuthUser | null> => {
    const key = String(userId);
    if (!mongoose.isValidObjectId(key)) return null;
    const hit = cache.get(key);
    if (hit && hit.expires > Date.now()) return hit.user;

    const doc = await User.findById(key).select('name email role tokenVersion').lean();
    const user: AuthUser | null = doc
        ? {
            id: doc._id.toString(),
            name: doc.name,
            email: doc.email ?? undefined,
            role: (doc.role || 'user') as UserRole,
            tokenVersion: doc.tokenVersion || 0
        }
        : null;

    if (TTL_MS > 0) {
        if (cache.size >= MAX_ENTRIES) {
            const oldest = cache.keys().next().value;
            if (oldest !== undefined) cache.delete(oldest);
        }
        cache.set(key, { user, expires: Date.now() + TTL_MS });
    }
    return user;
};

export const invalidateAuthUser = (userId: string | Types.ObjectId | null | undefined): void => {
    if (userId) cache.delete(String(userId));
};
