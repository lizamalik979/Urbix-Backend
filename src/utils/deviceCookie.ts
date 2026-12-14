import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import type { Request, Response } from 'express';

/**
 * Login device cookies (OWASP "device cookies" pattern).
 *
 * After someone logs in with the right password, their browser gets a signed, httpOnly cookie that
 * names the account and a random device id. Failed logins from a browser holding a valid cookie for
 * that account are counted per device, separately from failures from unknown devices. So an attacker
 * who spams wrong passwords for someone's email only locks out unknown devices; the owner can still
 * log in from a browser they have used before.
 *
 * The cookie can't be forged (signed) and can only be obtained by knowing the password.
 * Browsers only send it when the frontend calls the API with credentials (axios `withCredentials: true`);
 * without that, logins simply use the shared per-account limit.
 */
export const DEVICE_COOKIE = 'login_device';
const MAX_AGE_DAYS = 180;

const secret = (): string => `login-device:${process.env.JWT_TOKEN_SECRET || ''}`;
const accountTag = (email: string): string => crypto.createHash('sha256').update(email.trim().toLowerCase()).digest('hex').slice(0, 32);

interface DeviceClaims {
    a: string;  // hashed account email
    d: string;  // device id
}

/** Device id from a valid cookie issued for this email, or null. */
export const readDeviceId = (req: Request, email: string): string | null => {
    const raw = req.cookies?.[DEVICE_COOKIE];
    if (typeof raw !== 'string' || !raw || !email) return null;
    try {
        const claims = jwt.verify(raw, secret()) as DeviceClaims;
        return claims.a === accountTag(email) && typeof claims.d === 'string' ? claims.d : null;
    } catch {
        return null;
    }
};

/** Mark this browser as a known device for the account (call after the password was verified). */
export const issueDeviceCookie = (req: Request, res: Response, email: string | null | undefined): void => {
    // Device cookies belong to the email + password login; accounts without an email have none
    if (!email) return;
    const deviceId = readDeviceId(req, email) || crypto.randomUUID();
    const token = jwt.sign({ a: accountTag(email), d: deviceId } satisfies DeviceClaims, secret(), { expiresIn: `${MAX_AGE_DAYS}d` });
    const production = process.env.NODE_ENV === 'production';
    res.cookie(DEVICE_COOKIE, token, {
        httpOnly: true,
        // The storefront and admin panel are on other sites, so the cookie must be cross-site in production
        secure: production,
        sameSite: production ? 'none' : 'lax',
        path: '/api/v1/user',
        maxAge: MAX_AGE_DAYS * 24 * 60 * 60 * 1000
    });
};
