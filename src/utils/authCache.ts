import { eq } from 'drizzle-orm';
import { db } from '../db/pool.js';
import { asId } from '../db/ids.js';
import { users } from '../db/schema/users.js';
import type { AuthUser, UserRole } from '../types/auth.js';

/**
 * Loads the account behind a token so that role and token version always come from the
 * database rather than from claims frozen into the JWT. A demoted or deleted user loses access within
 * AUTH_CACHE_TTL_MS (default 15 s) on every instance, and immediately on the instance that made the change.
 */
const TTL_MS = Number(process.env.AUTH_CACHE_TTL_MS ?? 15000);
const MAX_ENTRIES = 5000;
const cache = new Map<string, { user: AuthUser | null; expires: number }>();

export const loadAuthUser = async (userId: unknown): Promise<AuthUser | null> => {
    const key = asId(typeof userId === 'string' ? userId : String(userId ?? ''));
    if (!key) return null;
    const hit = cache.get(key);
    if (hit && hit.expires > Date.now()) return hit.user;

    const [row] = await db
        .select({ id: users._id, name: users.name, email: users.email, role: users.role, tokenVersion: users.tokenVersion })
        .from(users)
        .where(eq(users._id, key))
        .limit(1);
    const user: AuthUser | null = row
        ? {
            id: row.id,
            name: row.name,
            email: row.email ?? undefined,
            role: (row.role || 'user') as UserRole,
            tokenVersion: row.tokenVersion || 0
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

export const invalidateAuthUser = (userId: unknown): void => {
    if (userId) cache.delete(String(userId).toLowerCase());
};
