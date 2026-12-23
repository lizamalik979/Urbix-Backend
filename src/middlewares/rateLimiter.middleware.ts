import { rateLimit, ipKeyGenerator } from 'express-rate-limit';
import jwt from 'jsonwebtoken';
import type { NextFunction, Request, Response } from 'express';
import type { RateLimitRequestHandler } from 'express-rate-limit';
import { MongoRateLimitStore } from '../utils/mongoRateLimitStore.js';
import { readDeviceId } from '../utils/deviceCookie.js';

/**
 * Rate limits.
 *
 * RATE_LIMIT_STORE=mongo (default in production) keeps counters in MongoDB so the limits hold across
 * every instance (Render scaling, Vercel functions). RATE_LIMIT_STORE=memory counts per process; fine for
 * local development and single-instance hosting. Each limited request costs one small DB write with the
 * mongo store.
 *
 * Login is limited per account *and* per IP: many shoppers share one IP on mobile networks, so a tight
 * per-IP login limit would lock out innocent people; a tight per-account limit stops password guessing.
 * Browsers that have logged in to the account before (device cookie, utils/deviceCookie.ts) get their
 * own per-device bucket, so an attacker failing on purpose can't lock the owner out.
 */
const useMongo = (process.env.RATE_LIMIT_STORE || (process.env.NODE_ENV === 'production' ? 'mongo' : 'memory')) === 'mongo';

const tooMany = (message: string) => ({ statusCode: 429, success: false, message, data: {} });

interface LimiterConfig {
    name: string;
    windowMs: number;
    limit: number;
    message: string;
    keyGenerator?: (req: Request) => string;
    /** Don't count requests that succeed (e.g. correct logins) */
    skipSuccessfulRequests?: boolean;
}

const makeLimiter = ({ name, windowMs, limit, message, keyGenerator, skipSuccessfulRequests = false }: LimiterConfig): RateLimitRequestHandler => rateLimit({
    windowMs,
    limit,
    skipSuccessfulRequests,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: tooMany(message),
    // If the store is unreachable, let the request through rather than taking the API down
    passOnStoreError: true,
    ...(keyGenerator && { keyGenerator }),
    ...(useMongo && { store: new MongoRateLimitStore({ prefix: `${name}:` }) })
});

const ipKey = (req: Request): string => ipKeyGenerator(req.ip || '');
const emailFromBody = (req: Request): string => String(req.body?.email || '').trim().toLowerCase().slice(0, 254);

// General limit for every API route
export const apiLimiter = makeLimiter({
    name: 'api',
    windowMs: 15 * 60 * 1000,
    limit: Number(process.env.API_RATE_LIMIT || 600),
    message: "Too many requests from this IP. Please slow down."
});

// Password guessing on one account from devices that have never logged in to it (any IP).
// Only failed attempts count, so a user who logs in normally is never locked out by their own logins.
const unknownDeviceLimiter = makeLimiter({
    name: 'login-acct',
    windowMs: 15 * 60 * 1000,
    limit: 10,
    message: "Too many login attempts for this account. Please try again in 15 minutes.",
    keyGenerator: (req: Request) => `${emailFromBody(req) || 'none'}`,
    skipSuccessfulRequests: true
});

// The same limit for a browser that has logged in to this account before (valid device cookie),
// counted per device so that failures from attackers can't lock the owner out
const knownDeviceLimiter = makeLimiter({
    name: 'login-device',
    windowMs: 15 * 60 * 1000,
    limit: 10,
    message: "Too many login attempts from this device. Please try again in 15 minutes.",
    keyGenerator: (req: Request) => `${emailFromBody(req) || 'none'}|${readDeviceId(req, emailFromBody(req)) || 'none'}`,
    skipSuccessfulRequests: true
});

/** Per-account login limit that keeps known devices out of the bucket attackers can fill. */
export const loginAccountLimiter = (req: Request, res: Response, next: NextFunction) => {
    const limiter = readDeviceId(req, emailFromBody(req)) ? knownDeviceLimiter : unknownDeviceLimiter;
    return limiter(req, res, next);
};

// Credential stuffing from one IP across many accounts; generous because IPs are shared
export const loginIpLimiter = makeLimiter({
    name: 'login-ip',
    windowMs: 15 * 60 * 1000,
    limit: 200,
    message: "Too many login attempts from this network. Please try again in 15 minutes.",
    keyGenerator: ipKey
});

export const registerLimiter = makeLimiter({
    name: 'register',
    windowMs: 60 * 60 * 1000,
    limit: 20,
    message: "Too many accounts created from this network. Please try again later.",
    keyGenerator: ipKey
});

export const newsletterLimiter = makeLimiter({
    name: 'newsletter',
    windowMs: 60 * 60 * 1000,
    limit: 30,
    message: "Too many subscription requests. Please try again later.",
    keyGenerator: ipKey
});

// Codes cost money (SMS) and can be used to spam someone's phone or inbox: limit sends per recipient and per IP
const mobileFromBody = (req: Request): string => String(req.body?.mobile || '').replace(/\D/g, '').slice(-10);

/**
 * Who receives the code: the email address for channel 'email', else the mobile number. Only for routes whose
 * body validator sets `channel` and whose controller sends or checks the code over that same channel.
 */
const otpRecipientFromBody = (req: Request): string => {
    if (req.body?.channel === 'email') {
        const email = emailFromBody(req);
        return email ? `email:${email}` : '';
    }
    return mobileFromBody(req);
};

export const otpSendRecipientLimiter = makeLimiter({
    name: 'otp-send-to',
    windowMs: 60 * 60 * 1000,
    limit: 5,
    message: "Too many codes requested for this number or email address. Please try again in an hour.",
    keyGenerator: (req: Request) => otpRecipientFromBody(req) || `ip:${ipKey(req)}`
});

export const otpSendIpLimiter = makeLimiter({
    name: 'otp-send-ip',
    windowMs: 60 * 60 * 1000,
    limit: 30,
    message: "Too many codes requested from this network. Please try again later.",
    keyGenerator: ipKey
});

// Each code allows 5 tries (services/otp.ts); this also caps guesses across repeated resends.
// Both limiters share one counter per mobile number.
const otpVerifyConfig = {
    name: 'otp-verify',
    windowMs: 15 * 60 * 1000,
    limit: 15,
    message: "Too many verification attempts. Please try again in 15 minutes.",
    skipSuccessfulRequests: true
};

/** Mobile login (/otp/login): always keyed on the mobile number, whatever else the body says. */
export const otpVerifyLimiter = makeLimiter({
    ...otpVerifyConfig,
    keyGenerator: (req: Request) => mobileFromBody(req) || `ip:${ipKey(req)}`
});

/** Sign-up (/register): keyed on the number or email address the code was sent to. */
export const registerVerifyLimiter = makeLimiter({
    ...otpVerifyConfig,
    keyGenerator: (req: Request) => otpRecipientFromBody(req) || `ip:${ipKey(req)}`
});

// Reset emails: stop one inbox being flooded, and one network from mailing many inboxes
export const passwordForgotEmailLimiter = makeLimiter({
    name: 'pw-forgot-email',
    windowMs: 60 * 60 * 1000,
    limit: 5,
    message: "Too many reset emails requested for this address. Please try again in an hour.",
    keyGenerator: (req: Request) => emailFromBody(req) || `ip:${ipKey(req)}`
});

export const passwordForgotIpLimiter = makeLimiter({
    name: 'pw-forgot-ip',
    windowMs: 60 * 60 * 1000,
    limit: 20,
    message: "Too many reset emails requested from this network. Please try again later.",
    keyGenerator: ipKey
});

// Reset tokens are 256-bit random values, so this only curbs abuse rather than guessing
export const passwordResetLimiter = makeLimiter({
    name: 'pw-reset',
    windowMs: 15 * 60 * 1000,
    limit: 20,
    message: "Too many password reset attempts. Please try again in 15 minutes.",
    keyGenerator: ipKey
});

/**
 * The account id in a pending-2FA token, only if the token is genuine (signed by us, unexpired, and
 * issued for 2FA). An unverified token must never pick the bucket: anyone could forge one carrying
 * someone else's id and use up that person's attempts.
 */
const verifiedTwoFactorAccount = (tempToken: unknown): string | null => {
    if (typeof tempToken !== 'string' || !tempToken) return null;
    for (const secret of [process.env.JWT_TOKEN_SECRET, process.env.ADMIN_JWT_SECRET]) {
        if (!secret) continue;
        try {
            const payload = jwt.verify(tempToken, secret);
            if (payload && typeof payload === 'object' && payload.purpose === '2fa_pending' && payload.id) {
                return String(payload.id);
            }
        } catch {
            // wrong secret, expired or forged: try the next secret
        }
    }
    return null;
};

// 2FA codes are only 6 digits, so attempts are limited per account: the signed-in user on the 2FA
// settings routes (they run after authUser), or the account in a verified pending-2FA token at login.
// Anything else (no token, or a token that doesn't verify) is limited per IP.
export const twoFactorLimiter = makeLimiter({
    name: '2fa',
    windowMs: 15 * 60 * 1000,
    limit: 10,
    message: "Too many verification attempts. Please log in again in 15 minutes.",
    keyGenerator: (req: Request) => {
        const accountId = req.user?.id || verifiedTwoFactorAccount(req.body?.tempToken);
        return accountId ? `acct:${String(accountId)}` : `ip:${ipKey(req)}`;
    }
});

// Payments: limited per account (these routes run after authUser), falling back to the IP. Each checkout
// reserves stock and creates a gateway order, so a tight limit stops one account from holding the
// catalogue hostage or flooding the gateway; the verify limit leaves room for a few honest retries.
const accountKey = (req: Request): string => (req.user?.id ? `user:${req.user.id}` : `ip:${ipKey(req)}`);

export const checkoutLimiter = makeLimiter({
    name: 'checkout',
    windowMs: 15 * 60 * 1000,
    limit: Number(process.env.CHECKOUT_RATE_LIMIT || 20),
    message: "Too many checkout attempts. Please wait a few minutes and try again.",
    keyGenerator: accountKey
});

export const paymentVerifyLimiter = makeLimiter({
    name: 'payment-verify',
    windowMs: 15 * 60 * 1000,
    limit: Number(process.env.PAYMENT_VERIFY_RATE_LIMIT || 30),
    message: "Too many payment verification attempts. Please wait a few minutes and try again.",
    keyGenerator: accountKey
});

// ---------- shopping assistant ----------
// Every message costs a model call: limit per signed-in shopper, else per IP. Run after optionalUser.
export const assistantChatLimiter = makeLimiter({
    name: 'assistant-chat',
    windowMs: 10 * 60 * 1000,
    limit: Math.max(1, Number(process.env.ASSISTANT_RATE_LIMIT) || 40),
    message: "You're sending messages very quickly. Please wait a few minutes and try again.",
    keyGenerator: (req: Request) => (req.user?.id ? `u:${req.user.id}` : `ip:${ipKey(req)}`)
});

// New chats per IP (each guest chat has its own message allowance)
export const assistantSessionLimiter = makeLimiter({
    name: 'assistant-session',
    windowMs: 60 * 60 * 1000,
    limit: 30,
    message: "Too many new chats from this network. Please try again later.",
    keyGenerator: ipKey
});
