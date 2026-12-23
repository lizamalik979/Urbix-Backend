import { and, eq, gt } from 'drizzle-orm';
import { db } from '../db/pool.js';
import { tokenBlacklist } from '../db/schema/users.js';
import jwt, { type JwtPayload } from 'jsonwebtoken';
import type { Request } from 'express';
import crypto from 'crypto';

/**
 * Standardize and extract token from request headers or cookies.
 * Supports req.headers.token, req.headers.authorization, Bearer prefixes, and cookies.
 */
export const extractToken = (req: Request | null | undefined): string | null => {
    if (!req) return null;
    let token: unknown = req.headers?.token || req.headers?.authorization;
    if (!token && req.cookies) {
        token = req.cookies.token;
    }
    if (typeof token === 'string') {
        let value = token.trim();
        if (value.startsWith('Bearer ') || value.startsWith('bearer ')) {
            value = value.slice(7).trim();
        }
        token = value;
    }
    return typeof token === 'string' && token ? token : null;
};

/**
 * Compute SHA-256 hash of a token
 */
export const hashToken = (token: string | null | undefined): string => {
    if (!token) return '';
    const cleanToken = (token.startsWith('Bearer ') || token.startsWith('bearer '))
        ? token.slice(7).trim()
        : token.trim();
    return crypto.createHash('sha256').update(cleanToken).digest('hex');
};

/**
 * Check if a token has been blacklisted / revoked
 */
export const isTokenBlacklisted = async (token: string | null | undefined): Promise<boolean> => {
    if (!token) return false;
    try {
        const tokenHash = hashToken(token);
        // Rows past expiresAt are ignored (MySQL has no TTL index; services/expiredRows.ts deletes them)
        const [found] = await db
            .select({ id: tokenBlacklist._id })
            .from(tokenBlacklist)
            .where(and(eq(tokenBlacklist.tokenHash, tokenHash), gt(tokenBlacklist.expiresAt, new Date())))
            .limit(1);
        return Boolean(found);
    } catch (error) {
        console.error("Error checking token blacklist:", (error as Error).message);
        return false;
    }
};

/**
 * Add a token to the blacklist (SHA-256 hash), kept until the token would have expired anyway
 */
export const blacklistToken = async (token: string | null | undefined) => {
    if (!token) return null;
    try {
        const cleanToken = (token.startsWith('Bearer ') || token.startsWith('bearer '))
            ? token.slice(7).trim()
            : token.trim();
        const decoded = jwt.decode(cleanToken) as JwtPayload | null;
        // Default expiry to 7 days from now if not present in token
        const expiresAt = decoded?.exp 
            ? new Date(decoded.exp * 1000) 
            : new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
        
        const tokenHash = hashToken(cleanToken);

        await db
            .insert(tokenBlacklist)
            .values({ tokenHash, expiresAt })
            .onDuplicateKeyUpdate({ set: { expiresAt, updatedAt: new Date() } });
        return { tokenHash, expiresAt };
    } catch (error) {
        console.error("Error blacklisting token:", (error as Error).message);
        throw error;
    }
};
