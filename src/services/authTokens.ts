/**
 * Passwords and sign-in tokens (the methods and save hook of the old Mongoose User model).
 *
 * Storefront tokens are signed with JWT_TOKEN_SECRET, admin-panel tokens with ADMIN_JWT_SECRET. Both carry
 * the account's tokenVersion as `tv`: bumping it (password or role change, account reclaimed) signs out every
 * session, because auth middleware compares it with the database on every request.
 */
import bcrypt from 'bcrypt';
import jwt, { type SignOptions } from 'jsonwebtoken';
import type { UserRole } from '../types/auth.js';

const BCRYPT_ROUNDS = 10;

/** What a token is made from: a users row (or the old document), id as text. */
export interface TokenSubject {
    _id: string | { toString(): string };
    email?: string | null;
    name?: string | null;
    role?: UserRole | string | null;
    tokenVersion?: number | null;
}

/** bcrypt hash of a new password (never store the plain text). */
export const hashPassword = (password: string): Promise<string> => bcrypt.hash(password, BCRYPT_ROUNDS);

/** True when `password` matches the stored hash; false when the account has no password (mobile-OTP accounts). */
export const isPasswordCorrect = async (password: string, hash: string | null | undefined): Promise<boolean> => {
    if (!hash) return false;
    return bcrypt.compare(password, hash);
};

/** Storefront (buyer) token. */
export const generateJwtToken = (user: TokenSubject): string =>
    jwt.sign(
        { id: String(user._id), email: user.email ?? undefined, role: user.role || 'user', tv: user.tokenVersion || 0 },
        process.env.JWT_TOKEN_SECRET as string,
        { expiresIn: (process.env.JWT_TOKEN_EXPIRE || '7d') as SignOptions['expiresIn'] },
    );

/** Admin panel token. */
export const generateAdminJwtToken = (user: TokenSubject): string =>
    jwt.sign(
        { id: String(user._id), email: user.email ?? undefined, name: user.name ?? undefined, role: user.role, tv: user.tokenVersion || 0 },
        process.env.ADMIN_JWT_SECRET as string,
        { expiresIn: (process.env.ADMIN_JWT_EXPIRE || '24h') as SignOptions['expiresIn'] },
    );
