import type { JwtPayload } from 'jsonwebtoken';

export const USER_ROLES = ['user', 'admin'] as const;
export type UserRole = (typeof USER_ROLES)[number];

/** Identity attached to `req.user` by the auth / adminAuth middlewares. */
export interface AuthUser {
    id: string;
    email?: string;
    role: UserRole;
    name?: string;
    tokenVersion?: number;
}

/** Claims carried by the JWTs this API issues. */
export interface AuthTokenPayload extends JwtPayload {
    id: string;
    email?: string;
    role?: UserRole;
    name?: string;
    purpose?: string;
    /** Token version; must match the user's tokenVersion in the database */
    tv?: number;
    isAdmin?: boolean;
}
