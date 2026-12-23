import type { Request } from 'express';
import { ApiError } from "../utils/ApiError.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import jwt from 'jsonwebtoken';
import type { AuthTokenPayload, AuthUser } from '../types/auth.js';
import { isTokenBlacklisted, extractToken } from "../utils/tokenBlacklist.js";
import { loadAuthUser } from "../utils/authCache.js";

/**
 * Verify a token signed with either secret and return its claims.
 * Storefront tokens use JWT_TOKEN_SECRET, admin-panel tokens use ADMIN_JWT_SECRET.
 */
export const verifyAnyToken = (token: string, preferAdmin = false): AuthTokenPayload => {
    const secrets = preferAdmin
        ? [process.env.ADMIN_JWT_SECRET, process.env.JWT_TOKEN_SECRET]
        : [process.env.JWT_TOKEN_SECRET, process.env.ADMIN_JWT_SECRET];
    let lastError: unknown;
    for (const secret of secrets) {
        if (!secret) continue;
        try {
            return jwt.verify(token, secret) as AuthTokenPayload;
        } catch (err) {
            lastError = err;
        }
    }
    throw lastError || new Error('No JWT secret configured');
};

type ResolveResult = { user: AuthUser; error?: undefined } | { user?: undefined; error: ApiError };

/**
 * Resolve the request's user from the token, then from the database.
 * The role always comes from the database, so demotions and deletions take effect right away.
 */
export const resolveRequestUser = async (req: Request, { preferAdmin = false } = {}): Promise<ResolveResult> => {
    const token = extractToken(req);
    if (!token) return { error: new ApiError(401, "First You Have To Login") };

    if (await isTokenBlacklisted(token)) {
        return { error: new ApiError(401, "Session expired or logged out. Please login again.") };
    }

    let claims: AuthTokenPayload;
    try {
        claims = verifyAnyToken(token, preferAdmin);
    } catch {
        return { error: new ApiError(401, "Invalid or Expired Token Please login again") };
    }

    if (claims.purpose === '2fa_pending') {
        return { error: new ApiError(401, "Two-factor authentication pending. Please verify your 2FA code.") };
    }
    if (!claims.id) {
        return { error: new ApiError(401, "Invalid or Expired Token Please login again") };
    }

    const user = await loadAuthUser(claims.id);
    if (!user) {
        return { error: new ApiError(401, "This account no longer exists. Please login again.") };
    }
    if ((claims.tv || 0) !== (user.tokenVersion || 0)) {
        return { error: new ApiError(401, "Your session is no longer valid. Please login again.") };
    }

    return { user };
};

const authUser = asyncHandler(async (req, res, next) => {
    const { user, error } = await resolveRequestUser(req);
    if (error) throw error;

    req.user = user;
    req.role = user.role;
    if (!req.body) req.body = {};
    next();
});

/**
 * Sets req.user when the request carries a valid login, and lets it through as a guest otherwise (including an
 * expired or invalid token). For routes that work for both, like the shopping assistant.
 */
export const optionalUser = asyncHandler(async (req, res, next) => {
    if (extractToken(req)) {
        const { user } = await resolveRequestUser(req);
        if (user) {
            req.user = user;
            req.role = user.role;
        }
    }
    if (!req.body) req.body = {};
    next();
});

export default authUser;
