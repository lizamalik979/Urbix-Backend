import {asyncHandler} from '../utils/asyncHandler.js'
import {ApiError} from "../utils/ApiError.js"
import {ApiResponse} from "../utils/ApiResponse.js"
import jwt from 'jsonwebtoken'
import type { AuthTokenPayload, UserRole } from '../types/auth.js'
import crypto from 'crypto'
import { and, asc, count, desc, eq, isNull, lt, or, sql, type SQL } from 'drizzle-orm'
import type { MySqlUpdateSetSource } from 'drizzle-orm/mysql-core'
import { db } from '../db/pool.js'
import { isValidId, newId } from '../db/ids.js'
import { affectedRows, changedRows, withTransaction, type Executor, type Tx } from '../db/tx.js'
import { isDuplicateKey } from '../db/errors.js'
import { users, userBackupCodes, type UserRow } from '../db/schema/users.js'
import { cartItems } from '../db/schema/commerce.js'
import { containsPattern, loadSafeUser, safeUserColumns, safeUserDocuments } from '../repositories/users.js'
import { blacklistToken, extractToken } from '../utils/tokenBlacklist.js'
import {
    createTOTPSecret,
    createTOTPUri,
    createQRCodeDataURL,
    matchTOTPCode,
    generateBackupCodes,
    normalizeBackupCode
} from '../utils/totp.js'
import { encryptSecret, decryptSecret, openSecret, isEncrypted, hashBackupCode, backupCodeMatches, isHashedCode } from '../utils/secretBox.js'
import { invalidateAuthUser } from '../utils/authCache.js'
import { buildPagination, getPagination } from '../utils/validate.js'
import { issueDeviceCookie } from '../utils/deviceCookie.js'
import { issueOtp } from '../services/otp.js'
import { normalizeIndianMobile } from '../utils/mobile.js'
import type { OtpPurpose } from '../domain/otp.js'
import {
    issuePasswordReset, consumePasswordReset, discardPasswordReset, passwordResetUrl, PASSWORD_RESET_TTL_MINUTES
} from '../services/passwordReset.js'
import { sendPasswordResetEmail } from '../utils/mailService.js'
import { generateAdminJwtToken, generateJwtToken, hashPassword, isPasswordCorrect } from '../services/authTokens.js'

/** The whole account row (hashes and secrets included: never send it as is). */
const findUser = async (where: SQL, exec: Executor = db): Promise<UserRow | null> => {
    const [row] = await exec.select().from(users).where(where).limit(1)
    return row ?? null
}

const userExists = async (where: SQL): Promise<boolean> => {
    const [row] = await db.select({ id: users._id }).from(users).where(where).limit(1)
    return Boolean(row)
}

/** Replaces the account's 2FA backup codes (stored as keyed hashes, in list order). */
const replaceBackupCodes = async (tx: Tx, userId: string, plainCodes: string[]): Promise<void> => {
    await tx.delete(userBackupCodes).where(eq(userBackupCodes.userId, userId))
    if (plainCodes.length === 0) return
    await tx.insert(userBackupCodes).values(
        plainCodes.map((c, position) => ({ userId, position, code: hashBackupCode(normalizeBackupCode(c)), used: false }))
    )
}

// The env super-admin's email can't be registered by anyone else
export const getSuperAdminEmail = () => (process.env.ADMIN_EMAIL || "admin@forever.com").trim().toLowerCase()

const issue2FAPendingToken = (user: UserRow, isAdmin: boolean): string => jwt.sign(
    {
        id: user._id,
        email: user.email ?? undefined,
        role: user.role || 'user',
        purpose: '2fa_pending',
        isAdmin
    },
    (isAdmin ? process.env.ADMIN_JWT_SECRET : process.env.JWT_TOKEN_SECRET) as string,
    { expiresIn: '5m' }
)

/**
 * Read the user's TOTP secret. A legacy plaintext secret, or one encrypted with an older key, is
 * re-encrypted with the current key (matched on the old value, so a concurrent change is never overwritten).
 */
const getTotpSecret = async (user: UserRow): Promise<string> => {
    const stored = user.twoFactorSecret
    const { plain, stale } = openSecret(stored)
    if (stale && plain) {
        const upgraded = encryptSecret(plain)
        await db.update(users).set({ twoFactorSecret: upgraded }).where(and(eq(users._id, user._id), eq(users.twoFactorSecret, stored)))
        user.twoFactorSecret = upgraded
    }
    return plain
}

/**
 * Check an authenticator code against the user's active secret and spend it: each code (time step) is
 * accepted once, so a code seen in transit can't be replayed for another session. The step is recorded
 * atomically, so two concurrent requests with the same code can't both pass.
 */
const consumeTotpCode = async (user: UserRow, code: unknown): Promise<boolean> => {
    const lastStep = typeof user.twoFactorLastStep === 'number' ? user.twoFactorLastStep : null
    const step = matchTOTPCode(code, await getTotpSecret(user), lastStep)
    if (step === null) return false
    const spent = await db
        .update(users)
        .set({ twoFactorLastStep: step })
        .where(and(eq(users._id, user._id), or(isNull(users.twoFactorLastStep), lt(users.twoFactorLastStep, step))))
    return changedRows(spent) === 1
}

const requireMobile = (input: unknown): string => {
    const mobile = normalizeIndianMobile(input)
    if (!mobile) {
        throw new ApiError(400, "Enter a valid 10-digit Indian mobile number")
    }
    return mobile
}

const EMAIL_TAKEN = "An account already uses this email address. Sign in instead."

/**
 * POST /register { name, email, password, mobile? }
 * Plain email + password sign-up (OTP verification is switched off for now; see sendOtp below).
 * `mobile` is optional and only kept as the profile's contact number: an unverified number never
 * becomes a login mobile, and the email is left unverified.
 */
const register = asyncHandler(async (req , res) => {
    const { name, email, password } = req.body
    const phone = req.body.mobile ? requireMobile(req.body.mobile) : ''

    if (email === getSuperAdminEmail()) {
        throw new ApiError(409, "This email address can't be used to register")
    }
    if (await userExists(eq(users.email, email))) {
        throw new ApiError(409, EMAIL_TAKEN)
    }

    const user = { _id: newId(), name, email, phone, role: 'user' as const, tokenVersion: 0 }
    try {
        await db.insert(users).values({ ...user, password: await hashPassword(password) })
    } catch (err) {
        // Unique index on email: someone registered the same one a moment ago
        if (isDuplicateKey(err, 'uniq_users_email')) {
            throw new ApiError(409, EMAIL_TAKEN)
        }
        throw err
    }
    issueDeviceCookie(req, res, email)

    res
    .status(201)
    .json(
        new ApiResponse(201, generateJwtToken(user), "User Registered Successfully")
    )

})

const RESET_EMAIL_SENT = "If an account uses this email address, we've sent it a link to reset the password."

/** POST /password/forgot { email } — emails a reset link; same reply whether or not the account exists */
const forgotPassword = asyncHandler(async (req, res) => {
    const { email } = req.body

    const [user] = await db.select({ _id: users._id, name: users.name, email: users.email }).from(users).where(eq(users.email, email)).limit(1)
    if (user?.email) {
        const token = await issuePasswordReset(user._id)
        try {
            await sendPasswordResetEmail({
                to: user.email,
                name: user.name,
                resetUrl: passwordResetUrl(token),
                expiresInMinutes: PASSWORD_RESET_TTL_MINUTES
            })
        } catch (err) {
            // Don't leave a working link behind that nobody received. The reply stays the same as for an
            // unknown address: a different status here would reveal which emails have accounts.
            await discardPasswordReset(user._id)
            console.error('[password-reset] Email send failed:', err instanceof Error ? err.message : err)
        }
    }

    res.status(200).json(new ApiResponse(200, {}, RESET_EMAIL_SENT))
})

/**
 * POST /password/reset { token, password } — sets a new password from an emailed link.
 * Signs the account out everywhere. It doesn't sign the user in: they log in again (and pass 2FA, if on).
 */
const resetPassword = asyncHandler(async (req, res) => {
    const userId = await consumePasswordReset(req.body.token)

    // A new password also bumps tokenVersion, so every existing session stops working
    const updated = await db
        .update(users)
        .set({ password: await hashPassword(req.body.password), tokenVersion: sql`${users.tokenVersion} + 1` })
        .where(eq(users._id, userId))
    if (affectedRows(updated) !== 1) {
        throw new ApiError(400, "This reset link has expired or has already been used. Please request a new one.")
    }
    invalidateAuthUser(userId)

    res.status(200).json(
        new ApiResponse(200, {}, "Your password has been reset. Sign in with your new password.")
    )
})

const login = asyncHandler(async(req , res) => {
    const { email, password } = req.body

    const user = await findUser(eq(users.email, email))

    if(!user){
       throw new ApiError(401,"Invalid email or password")
    }

    const passwordCheck = await isPasswordCorrect(password, user.password)

    if(!passwordCheck){
        throw new ApiError(401,"Invalid email or password")
    }

    // This browser proved the password: its failed logins no longer share the bucket attackers can fill
    issueDeviceCookie(req, res, user.email)

    if (user.twoFactorEnabled) {
        return res.status(200).json(
            new ApiResponse(
                200,
                { requires2FA: true, tempToken: issue2FAPendingToken(user, false) },
                "Two-factor authentication code required"
            )
        );
    }

    res.status(200).json(
        new ApiResponse(200, generateJwtToken(user), "User successfully login")
    )
})

// Constant-time string comparison (hash first so differing lengths don't leak via timing)
const safeEqual = (a: unknown, b: unknown): boolean => {
    const hashA = crypto.createHash('sha256').update(String(a)).digest();
    const hashB = crypto.createHash('sha256').update(String(b)).digest();
    return crypto.timingSafeEqual(hashA, hashB);
};

const adminLogin = asyncHandler(async (req, res) => {

    const { email, password } = req.body;

    const configuredEmail = getSuperAdminEmail();
    // No default password: if ADMIN_PASSWORD is unset the env super-admin login is simply disabled
    const configuredPassword = (process.env.ADMIN_PASSWORD || "").trim();

    const providedEmail = email;
    const providedPassword = String(password || "").trim();

    // 1. Check configured env Super Admin
    if (
        configuredPassword &&
        providedEmail === configuredEmail &&
        safeEqual(providedPassword, configuredPassword)
    ) {
        // Locked, so two first logins at once can't both create the account (the loser retries and finds it)
        const { user: superAdminUser, reclaimed } = await withTransaction(async (tx) => {
            const [existing] = await tx.select().from(users).where(eq(users.email, configuredEmail)).for('update');
            if (!existing) {
                const _id = newId();
                await tx.insert(users).values({
                    _id,
                    name: "Super Admin",
                    email: configuredEmail,
                    password: await hashPassword(configuredPassword),
                    role: "admin"
                });
                return { user: (await findUser(eq(users._id, _id), tx))!, reclaimed: false };
            }
            if (existing.role === 'admin') return { user: existing, reclaimed: false };
            // Someone registered the reserved email before the super admin first logged in. Knowing
            // ADMIN_PASSWORD proves ownership, so reclaim the account: make it admin, replace the password,
            // remove the squatter's 2FA and cart, and sign out every session they had (bumped tokenVersion).
            await tx.update(users).set({
                role: 'admin',
                name: 'Super Admin',
                password: await hashPassword(configuredPassword),
                tokenVersion: sql`${users.tokenVersion} + 1`,
                twoFactorEnabled: false,
                twoFactorSecret: '',
                twoFactorTempSecret: ''
            }).where(eq(users._id, existing._id));
            await tx.delete(userBackupCodes).where(eq(userBackupCodes.userId, existing._id));
            await tx.delete(cartItems).where(eq(cartItems.userId, existing._id));
            return { user: (await findUser(eq(users._id, existing._id), tx))!, reclaimed: true };
        });
        if (reclaimed) {
            console.warn(`[security] Reclaimed ${configuredEmail} from a non-admin account (${superAdminUser._id})`);
            invalidateAuthUser(superAdminUser._id);
        }
        issueDeviceCookie(req, res, configuredEmail);

        if (superAdminUser.twoFactorEnabled) {
            return res
                .status(200)
                .json(
                    new ApiResponse(200, { requires2FA: true, tempToken: issue2FAPendingToken(superAdminUser, true) }, "Two-factor authentication code required")
                );
        }

        return res
            .status(200)
            .json(
                new ApiResponse(200, generateAdminJwtToken(superAdminUser), "Admin Login Successfully")
            );

    }

    // 2. Check registered admins in database
    const user = await findUser(eq(users.email, providedEmail));

    if (!user) {
        throw new ApiError(401, "Invalid Admin Credentials");
    }

    if (user.role !== 'admin') {
        throw new ApiError(403, "Access denied: Account is not registered as an admin");
    }

    const isMatch = await isPasswordCorrect(providedPassword, user.password);
    if (!isMatch) {
        throw new ApiError(401, "Invalid Admin Credentials");
    }
    issueDeviceCookie(req, res, user.email);

    if (user.twoFactorEnabled) {
        return res
            .status(200)
            .json(
                new ApiResponse(200, { requires2FA: true, tempToken: issue2FAPendingToken(user, true) }, "Two-factor authentication code required")
            );
    }

    return res
        .status(200)
        .json(
            new ApiResponse(200, generateAdminJwtToken(user), "Admin Login Successfully")
        );

});

const logout = asyncHandler(async (req, res) => {
    const token = extractToken(req);
    if (!token) {
        throw new ApiError(400, "Token is required for logout");
    }
    await blacklistToken(token);
    return res
        .status(200)
        .json(
            new ApiResponse(200, {}, "User logged out successfully")
        );
});

// ==========================================
// 2FA / TOTP CONTROLLER ACTIONS
// ==========================================

const setup2FA = asyncHandler(async (req, res) => {
    const user = await findUser(eq(users._id, req.user!.id));
    if (!user) {
        throw new ApiError(404, "User not found");
    }

    // Replacing an active authenticator needs proof beyond the session (a stolen token alone isn't enough)
    if (user.twoFactorEnabled) {
        const { code, password } = req.body;
        let verified = false;
        if (code?.trim()) {
            verified = await consumeTotpCode(user, code);
        } else if (password?.trim()) {
            verified = await isPasswordCorrect(password, user.password);
        }
        if (!verified) {
            throw new ApiError(400, "Two-factor authentication is already enabled. Confirm with your current code or password to replace it.");
        }
    }

    const secret = createTOTPSecret();
    const appName = "Urbix Store";
    const otpauthUri = createTOTPUri(user.email || user.mobile || String(user._id), secret, appName);
    const qrCodeDataUrl = await createQRCodeDataURL(otpauthUri);

    await db.update(users).set({ twoFactorTempSecret: encryptSecret(secret) }).where(eq(users._id, user._id));

    return res.status(200).json(
        new ApiResponse(
            200,
            {
                qrCode: qrCodeDataUrl,
                secret,
                manualEntryKey: secret,
                otpauthUri
            },
            "Scan the QR code with your authenticator app (Google Authenticator, Authy, etc.)"
        )
    );
});

const verifySetup2FA = asyncHandler(async (req, res) => {
    const { code } = req.body;
    if (!code?.trim()) {
        throw new ApiError(400, "Verification code is required");
    }

    const user = await findUser(eq(users._id, req.user!.id));
    if (!user) {
        throw new ApiError(404, "User not found");
    }

    if (!user.twoFactorTempSecret) {
        throw new ApiError(400, "2FA setup has not been initiated. Please start setup first.");
    }

    const step = matchTOTPCode(code, decryptSecret(user.twoFactorTempSecret));
    if (step === null) {
        throw new ApiError(400, "Invalid 6-digit code. Please verify the code in your authenticator app.");
    }

    // Backup codes are shown once and stored only as keyed hashes
    const plainBackupCodes = generateBackupCodes(8);
    const tempSecret = user.twoFactorTempSecret;
    await withTransaction(async (tx) => {
        // Only the setup this code was checked against (a restarted setup has a new secret)
        const enabled = await tx.update(users).set({
            twoFactorSecret: isEncrypted(tempSecret) ? tempSecret : encryptSecret(tempSecret),
            twoFactorTempSecret: "",
            twoFactorEnabled: true,
            // The code just used can't then be replayed at login
            twoFactorLastStep: step
        }).where(and(eq(users._id, user._id), eq(users.twoFactorTempSecret, tempSecret)));
        if (affectedRows(enabled) !== 1) {
            throw new ApiError(400, "2FA setup has not been initiated. Please start setup first.");
        }
        await replaceBackupCodes(tx, user._id, plainBackupCodes);
    });

    return res.status(200).json(
        new ApiResponse(
            200,
            {
                twoFactorEnabled: true,
                backupCodes: plainBackupCodes
            },
            "Two-Factor Authentication successfully enabled! Save your backup codes in a safe place."
        )
    );
});

const disable2FA = asyncHandler(async (req, res) => {
    const { password, code } = req.body;

    const user = await findUser(eq(users._id, req.user!.id));
    if (!user) {
        throw new ApiError(404, "User not found");
    }

    if (!user.twoFactorEnabled) {
        throw new ApiError(400, "Two-factor authentication is not currently enabled");
    }

    // Require password or TOTP code verification to disable
    if (!password?.trim() && !code?.trim()) {
        throw new ApiError(400, "Please provide your current password or 6-digit authenticator code");
    }

    if (password?.trim()) {
        const isMatch = await isPasswordCorrect(password, user.password);
        if (!isMatch) {
            throw new ApiError(401, "Incorrect password");
        }
    } else if (code?.trim()) {
        const isValid = await consumeTotpCode(user, code);
        if (!isValid) {
            throw new ApiError(400, "Invalid authenticator code");
        }
    }

    await withTransaction(async (tx) => {
        await tx.update(users).set({ twoFactorEnabled: false, twoFactorSecret: "", twoFactorTempSecret: "" }).where(eq(users._id, user._id));
        await replaceBackupCodes(tx, user._id, []);
    });

    return res.status(200).json(
        new ApiResponse(200, { twoFactorEnabled: false }, "Two-Factor Authentication disabled successfully")
    );
});

const get2FAStatus = asyncHandler(async (req, res) => {
    const user = await findUser(eq(users._id, req.user!.id));
    if (!user) {
        throw new ApiError(404, "User not found");
    }

    const [{ remaining }] = await db
        .select({ remaining: count() })
        .from(userBackupCodes)
        .where(and(eq(userBackupCodes.userId, user._id), eq(userBackupCodes.used, false)));
    const remainingBackupCodes = Number(remaining);

    return res.status(200).json(
        new ApiResponse(
            200,
            {
                twoFactorEnabled: !!user.twoFactorEnabled,
                remainingBackupCodes,
                user: {
                    id: user._id,
                    name: user.name,
                    email: user.email ?? undefined,
                    role: user.role,
                    phone: user.phone,
                    mobile: user.mobile ?? undefined
                }
            },
            "2FA status fetched successfully"
        )
    );
});

const regenerateBackupCodes = asyncHandler(async (req, res) => {
    const { code, password } = req.body;

    const user = await findUser(eq(users._id, req.user!.id));
    if (!user) {
        throw new ApiError(404, "User not found");
    }

    if (!user.twoFactorEnabled) {
        throw new ApiError(400, "Two-factor authentication is not enabled");
    }

    let verified = false;
    if (code?.trim()) {
        verified = await consumeTotpCode(user, code);
    } else if (password?.trim()) {
        verified = await isPasswordCorrect(password, user.password);
    }

    if (!verified) {
        throw new ApiError(400, "Valid 6-digit authenticator code or password is required to generate new backup codes");
    }

    const newCodes = generateBackupCodes(8);
    await withTransaction((tx) => replaceBackupCodes(tx, user._id, newCodes));

    return res.status(200).json(
        new ApiResponse(
            200,
            { backupCodes: newCodes },
            "New backup codes generated. Previous backup codes are now invalid."
        )
    );
});

const verify2FALogin = asyncHandler(async (req, res) => {
    const { tempToken, code, isBackupCode } = req.body;

    if (!tempToken?.trim()) {
        throw new ApiError(400, "Temporary session token is required");
    }

    if (!code?.trim()) {
        throw new ApiError(400, "Verification code or backup code is required");
    }

    let decoded: AuthTokenPayload;
    try {
        decoded = jwt.verify(tempToken, process.env.JWT_TOKEN_SECRET as string) as AuthTokenPayload;
    } catch (err) {
        try {
            decoded = jwt.verify(tempToken, process.env.ADMIN_JWT_SECRET as string) as AuthTokenPayload;
        } catch (adminErr) {
            throw new ApiError(401, "2FA verification session has expired. Please log in again.");
        }
    }

    if (decoded.purpose !== '2fa_pending') {
        throw new ApiError(400, "Invalid token purpose for 2FA verification");
    }

    const user = isValidId(decoded.id) ? await findUser(eq(users._id, decoded.id.toLowerCase())) : null;
    if (!user) {
        throw new ApiError(404, "User not found");
    }

    if (!user.twoFactorEnabled || !user.twoFactorSecret) {
        throw new ApiError(400, "Two-factor authentication is not active on this account");
    }

    if (isBackupCode) {
        const inputNorm = normalizeBackupCode(code);
        const codes = await db
            .select()
            .from(userBackupCodes)
            .where(eq(userBackupCodes.userId, user._id))
            .orderBy(asc(userBackupCodes.position));
        const entry = codes.find(
            (c) => !c.used && backupCodeMatches(inputNorm, c.code ?? undefined, normalizeBackupCode)
        );

        if (!entry) {
            throw new ApiError(400, "Invalid or already used backup code");
        }

        // Mark used atomically so the same code can't be spent twice concurrently
        const spent = await db
            .update(userBackupCodes)
            .set({ used: true })
            .where(and(eq(userBackupCodes._id, entry._id), eq(userBackupCodes.userId, user._id), eq(userBackupCodes.used, false)));
        if (changedRows(spent) !== 1) {
            throw new ApiError(400, "Invalid or already used backup code");
        }
        // Upgrade any legacy plaintext codes to hashes (each only if it is still the value read)
        for (const c of codes) {
            if (c.code && !isHashedCode(c.code)) {
                await db
                    .update(userBackupCodes)
                    .set({ code: hashBackupCode(normalizeBackupCode(c.code)) })
                    .where(and(eq(userBackupCodes._id, c._id), eq(userBackupCodes.code, c.code)));
            }
        }
    } else {
        const isValid = await consumeTotpCode(user, code);
        if (!isValid) {
            throw new ApiError(400, "Invalid or already used 6-digit authenticator code. Please wait for the next code in your authenticator app.");
        }
    }

    // Issue the real session token (admin-panel tokens only for admin accounts)
    if (decoded.isAdmin && user.role === 'admin') {
        return res.status(200).json(
            new ApiResponse(200, generateAdminJwtToken(user), "Admin Login Successfully")
        );
    }
    return res.status(200).json(
        new ApiResponse(200, generateJwtToken(user), "User successfully login")
    );
});

// ==========================================
// 3-Tier ACL: Users & Profiles Management
// ==========================================

/** The id the route acts on, as stored (lowercase), or a 400. */
const requireUserId = (value: unknown): string => {
    if (!isValidId(value)) {
        throw new ApiError(400, "Valid User ID is required");
    }
    return value.toLowerCase();
};

/**
 * Get User Profile
 * Access: Admin (Any user), User (Own profile only)
 */
const getUserProfile = asyncHandler(async (req, res) => {
    const targetUserId = requireUserId(req.params.id || req.query.id || req.user?.id);

    // ABAC / Ownership: Non-admins can only view their own profile
    if (req.user?.role !== 'admin' && targetUserId !== req.user?.id?.toString()) {
        throw new ApiError(403, "Access denied: You can only view your own profile");
    }

    const user = await loadSafeUser(db, targetUserId);

    if (!user) {
        throw new ApiError(404, "User not found");
    }

    res.status(200).json(
        new ApiResponse(200, user, "User profile fetched successfully")
    );
});

/**
 * Update User Profile
 * Access: Admin (Any user), User (Own profile only)
 */
const updateUserProfile = asyncHandler(async (req, res) => {
    const targetUserId = requireUserId(req.params.id || req.body.userId || req.body.id || req.user?.id);

    // ABAC / Ownership: Non-admins can only update their own profile
    if (req.user?.role !== 'admin' && targetUserId !== req.user?.id?.toString()) {
        throw new ApiError(403, "Access denied: You can only modify your own profile");
    }

    const { name, phone, role } = req.body as { name?: string; phone?: string; role?: UserRole };
    const isAdmin = req.user?.role === 'admin';

    // The role checks read the current row, so it is locked until the change is written
    await withTransaction(async (tx) => {
        const [user] = await tx
            .select({ _id: users._id, email: users.email, role: users.role })
            .from(users)
            .where(eq(users._id, targetUserId))
            .for('update');
        if (!user) {
            throw new ApiError(404, "User not found");
        }

        const changes: MySqlUpdateSetSource<typeof users> = { updatedAt: new Date() };
        if (name) changes.name = name;
        if (phone !== undefined) changes.phone = phone;

        // Role changes are restricted to admins; the env super admin always stays admin
        if (role && isAdmin && role !== user.role) {
            if (user.email === getSuperAdminEmail() && role !== 'admin') {
                throw new ApiError(403, "The primary Super Admin account must stay an admin");
            }
            if (user._id === req.user!.id && role !== 'admin') {
                throw new ApiError(400, "You can't remove your own admin role");
            }
            changes.role = role;
            // Existing tokens were issued for the old role: sign the user out everywhere
            changes.tokenVersion = sql`${users.tokenVersion} + 1`;
        }

        await tx.update(users).set(changes).where(eq(users._id, user._id));
    });
    invalidateAuthUser(targetUserId);

    const sanitizedUser = await loadSafeUser(db, targetUserId);

    res.status(200).json(
        new ApiResponse(200, sanitizedUser, "User profile updated successfully")
    );
});

/**
 * Get All Users (Admin CRUD: Read All)
 * Access: Admin Only
 */
const getAllUsers = asyncHandler(async (req, res) => {
    const { role, search } = req.query as { role?: string; search?: string };
    const { page, limit, skip } = getPagination(req.query, { defaultLimit: 20, maxLimit: 100 });
    // Admin search is a LIKE scan; deep offsets make it worse, so numbered pages stop at 5,000 accounts
    const maxPage = Math.max(1, Math.floor(5000 / limit));
    if (page > maxPage) throw new ApiError(400, `page can be at most ${maxPage} with limit=${limit}`);

    // The search applies to the list and to the role counts; the role tab only to the list
    // (name and email compare case-insensitively, like the old /i regex)
    const cleanSearch = String(search || '').trim().slice(0, 100);
    const searchFilter = cleanSearch
        ? or(sql`${users.name} LIKE ${containsPattern(cleanSearch)}`, sql`${users.email} LIKE ${containsPattern(cleanSearch)}`)
        : undefined;
    const roleFilter = typeof role === 'string' && ['user', 'admin'].includes(role) ? (role as 'user' | 'admin') : undefined;
    const filter = and(searchFilter, roleFilter ? eq(users.role, roleFilter) : undefined);

    const [rows, roleRows] = await Promise.all([
        db
            .select(safeUserColumns)
            .from(users)
            .where(filter)
            .orderBy(desc(users.createdAt), desc(users._id))
            .limit(limit)
            .offset(skip),
        db
            .select({ role: users.role, count: count() })
            .from(users)
            .where(searchFilter)
            .groupBy(users.role)
    ]);
    const list = await safeUserDocuments(db, rows, { withCart: false });

    // Exact role values, so each count equals the total of the tab it labels
    const counts = { all: 0, user: 0, admin: 0 };
    for (const row of roleRows) {
        const n = Number(row.count);
        counts.all += n;
        if (row.role === 'admin' || row.role === 'user') counts[row.role] += n;
    }
    const total = roleFilter ? counts[roleFilter] : counts.all;
    const pagination = buildPagination(total, page, limit);

    res.status(200).json(
        new ApiResponse(
            200,
            { users: list, total, totalPages: pagination.totalPages, currentPage: page, pageSize: limit, counts },
            "Users fetched successfully",
            { ...pagination, maxPage }
        )
    );
});

/**
 * Create User by Admin (Admin CRUD: Create)
 * Access: Admin Only
 */
const createUser = asyncHandler(async (req, res) => {
    const { name, email, password, role = 'user', phone = '' } = req.body;

    if (email === getSuperAdminEmail()) {
        throw new ApiError(409, "This email is reserved for the Super Admin login");
    }

    if (await userExists(eq(users.email, email))) {
        throw new ApiError(409, "User with this email already exists");
    }

    const _id = newId();
    try {
        await db.insert(users).values({ _id, name, email, password: await hashPassword(password), role, phone });
    } catch (err) {
        if (isDuplicateKey(err, 'uniq_users_email')) {
            throw new ApiError(409, "User with this email already exists");
        }
        throw err;
    }

    const sanitizedUser = await loadSafeUser(db, _id);

    res.status(201).json(
        new ApiResponse(201, sanitizedUser, `User created successfully with role '${role}'`)
    );
});

/**
 * Delete User (Admin CRUD: Delete)
 * Access: Admin Only
 *
 * The address book, wishlist, backup codes and cart go with the account (foreign keys); orders, reviews and
 * any pending reset link stay, as they did with MongoDB.
 */
const deleteUser = asyncHandler(async (req, res) => {
    const targetUserId = requireUserId(req.params.id || req.body.userId || req.body.id);

    // Prevent self-deletion
    if (targetUserId === req.user?.id?.toString()) {
        throw new ApiError(400, "Security restriction: Admins cannot delete their own account");
    }

    const [userToDelete] = await db.select({ _id: users._id, email: users.email }).from(users).where(eq(users._id, targetUserId)).limit(1);
    if (!userToDelete) {
        throw new ApiError(404, "User not found");
    }

    // Protect superadmin account from deletion
    if (userToDelete.email?.toLowerCase() === getSuperAdminEmail()) {
        throw new ApiError(403, "Protected account: Cannot delete the Primary Super Admin account");
    }

    await db.delete(users).where(eq(users._id, targetUserId));
    // Their tokens stop working immediately on this instance (and within seconds elsewhere)
    invalidateAuthUser(targetUserId);

    res.status(200).json(
        new ApiResponse(200, {}, "User deleted successfully")
    );
});

// ---------- Sign-up codes (OTP) by email ----------
// Not routed for now (see routes/user.routes.ts): sign-up uses plain email + password.

/**
 * POST /otp/send { email, purpose?: 'register' }
 * Emails a 6-digit code to `email` to verify it before the account is created.
 */
const sendOtp = asyncHandler(async (req, res) => {
    const purpose = req.body.purpose as OtpPurpose
    const email = req.body.email as string

    // Check before emailing, so nobody waits for a code that can't be used
    if (email === getSuperAdminEmail() || await userExists(eq(users.email, email))) {
        throw new ApiError(409, EMAIL_TAKEN)
    }
    const resendAfter = await issueOtp(email, purpose)
    res.status(200).json(
        new ApiResponse(200, { email, resendAfter }, "Verification code sent")
    )
})

export {
    sendOtp,
    register,
    forgotPassword,
    resetPassword,
    login,
    adminLogin,
    logout,
    setup2FA,
    verifySetup2FA,
    disable2FA,
    get2FAStatus,
    regenerateBackupCodes,
    verify2FALogin,
    getUserProfile,
    updateUserProfile,
    getAllUsers,
    createUser,
    deleteUser
}