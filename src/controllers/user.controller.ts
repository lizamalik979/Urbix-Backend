import {asyncHandler} from '../utils/asyncHandler.js'
import {ApiError} from "../utils/ApiError.js"
import {ApiResponse} from "../utils/ApiResponse.js"
import validator from 'validator'
import mongoose from 'mongoose'
import { User, type UserDocument } from '../models/user.model.js'
import jwt from 'jsonwebtoken'
import type { AuthTokenPayload } from '../types/auth.js'
import crypto from 'crypto'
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
import { escapeRegex, buildPagination, getPagination } from '../utils/validate.js'
import { issueDeviceCookie } from '../utils/deviceCookie.js'
import { normalizeIndianMobile, issueOtp, consumeOtp } from '../services/otp.js'
import type { OtpChannel, OtpPurpose } from '../models/otp.model.js'
import {
    issuePasswordReset, consumePasswordReset, discardPasswordReset, passwordResetUrl, PASSWORD_RESET_TTL_MINUTES
} from '../services/passwordReset.js'
import { sendPasswordResetEmail } from '../utils/mailService.js'

const SAFE_USER_FIELDS = "-password -twoFactorSecret -twoFactorTempSecret -twoFactorBackupCodes -twoFactorLastStep -tokenVersion"

// The env super-admin's email can't be registered by anyone else
export const getSuperAdminEmail = () => (process.env.ADMIN_EMAIL || "admin@forever.com").trim().toLowerCase()

const issue2FAPendingToken = (user: UserDocument, isAdmin: boolean): string => jwt.sign(
    {
        id: user._id,
        email: user.email,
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
const getTotpSecret = async (user: UserDocument): Promise<string> => {
    const stored = user.twoFactorSecret
    const { plain, stale } = openSecret(stored)
    if (stale && plain) {
        const upgraded = encryptSecret(plain)
        await User.updateOne({ _id: user._id, twoFactorSecret: stored }, { $set: { twoFactorSecret: upgraded } })
        user.twoFactorSecret = upgraded
    }
    return plain
}

/**
 * Check an authenticator code against the user's active secret and spend it: each code (time step) is
 * accepted once, so a code seen in transit can't be replayed for another session. The step is recorded
 * atomically, so two concurrent requests with the same code can't both pass.
 */
const consumeTotpCode = async (user: UserDocument, code: unknown): Promise<boolean> => {
    const lastStep = typeof user.twoFactorLastStep === 'number' ? user.twoFactorLastStep : null
    const step = matchTOTPCode(code, await getTotpSecret(user), lastStep)
    if (step === null) return false
    const spent = await User.updateOne(
        { _id: user._id, $or: [{ twoFactorLastStep: null }, { twoFactorLastStep: { $lt: step } }] },
        { $set: { twoFactorLastStep: step } }
    )
    return spent.modifiedCount === 1
}

const requireMobile = (input: unknown): string => {
    const mobile = normalizeIndianMobile(input)
    if (!mobile) {
        throw new ApiError(400, "Enter a valid 10-digit Indian mobile number")
    }
    return mobile
}

const EMAIL_TAKEN = "An account already uses this email address. Sign in instead."
const MOBILE_TAKEN = "An account already uses this mobile number. Sign in instead."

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
    if (await User.exists({ email })) {
        throw new ApiError(409, EMAIL_TAKEN)
    }

    let user
    try {
        user = await User.create({ name, email, phone, password })
    } catch (err) {
        // Unique index on email: someone registered the same one a moment ago
        if ((err as { code?: number }).code === 11000) {
            throw new ApiError(409, EMAIL_TAKEN)
        }
        throw err
    }
    issueDeviceCookie(req, res, email)

    res
    .status(201)
    .json(
        new ApiResponse(201, user.generateJwtToken(), "User Registered Successfully")
    )

})

const RESET_EMAIL_SENT = "If an account uses this email address, we've sent it a link to reset the password."

/** POST /password/forgot { email } — emails a reset link; same reply whether or not the account exists */
const forgotPassword = asyncHandler(async (req, res) => {
    const { email } = req.body

    const user = await User.findOne({ email }).select('_id name email')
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

    const user = await User.findById(userId)
    if (!user) {
        throw new ApiError(400, "This reset link has expired or has already been used. Please request a new one.")
    }

    // Hashed on save, which also bumps tokenVersion so every existing session stops working
    user.password = req.body.password
    await user.save()
    invalidateAuthUser(user._id)

    res.status(200).json(
        new ApiResponse(200, {}, "Your password has been reset. Sign in with your new password.")
    )
})

const login = asyncHandler(async(req , res) => {
    const { email, password } = req.body

    const user = await User.findOne({ email })

    if(!user){
       throw new ApiError(401,"Invalid email or password")
    }

    const passwordCheck = await user.isPasswordCorrect(password)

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
        new ApiResponse(200, user.generateJwtToken(), "User successfully login")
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
        let superAdminUser = await User.findOne({ email: configuredEmail });
        if (!superAdminUser) {
            superAdminUser = await User.create({
                name: "Super Admin",
                email: configuredEmail,
                password: configuredPassword,
                role: "admin"
            });
        } else if (superAdminUser.role !== 'admin') {
            // Someone registered the reserved email before the super admin first logged in. Knowing
            // ADMIN_PASSWORD proves ownership, so reclaim the account: make it admin, replace the password,
            // remove the squatter's 2FA, and sign out every session they had (password change bumps tokenVersion).
            console.warn(`[security] Reclaiming ${configuredEmail} from a non-admin account (${superAdminUser._id})`);
            superAdminUser.role = 'admin';
            superAdminUser.name = 'Super Admin';
            superAdminUser.password = configuredPassword;
            superAdminUser.twoFactorEnabled = false;
            superAdminUser.twoFactorSecret = '';
            superAdminUser.twoFactorTempSecret = '';
            superAdminUser.set('twoFactorBackupCodes', []);
            superAdminUser.cartData = {};
            await superAdminUser.save();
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
                new ApiResponse(200, superAdminUser.generateAdminJwtToken(), "Admin Login Successfully")
            );

    }

    // 2. Check registered admins in database
    const user = await User.findOne({ email: providedEmail });

    if (!user) {
        throw new ApiError(401, "Invalid Admin Credentials");
    }

    if (user.role !== 'admin') {
        throw new ApiError(403, "Access denied: Account is not registered as an admin");
    }

    const isMatch = await user.isPasswordCorrect(providedPassword);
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
            new ApiResponse(200, user.generateAdminJwtToken(), "Admin Login Successfully")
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
    const user = await User.findById(req.user!.id);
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
            verified = await user.isPasswordCorrect(password);
        }
        if (!verified) {
            throw new ApiError(400, "Two-factor authentication is already enabled. Confirm with your current code or password to replace it.");
        }
    }

    const secret = createTOTPSecret();
    const appName = "Urbix Store";
    const otpauthUri = createTOTPUri(user.email || user.mobile || String(user._id), secret, appName);
    const qrCodeDataUrl = await createQRCodeDataURL(otpauthUri);

    user.twoFactorTempSecret = encryptSecret(secret);
    await user.save();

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

    const user = await User.findById(req.user!.id);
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
    user.set('twoFactorBackupCodes', plainBackupCodes.map((c) => ({ code: hashBackupCode(normalizeBackupCode(c)), used: false })));
    user.twoFactorSecret = isEncrypted(user.twoFactorTempSecret) ? user.twoFactorTempSecret : encryptSecret(user.twoFactorTempSecret);
    user.twoFactorTempSecret = "";
    user.twoFactorEnabled = true;
    // The code just used can't then be replayed at login
    user.twoFactorLastStep = step;
    await user.save();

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

    const user = await User.findById(req.user!.id);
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
        const isMatch = await user.isPasswordCorrect(password);
        if (!isMatch) {
            throw new ApiError(401, "Incorrect password");
        }
    } else if (code?.trim()) {
        const isValid = await consumeTotpCode(user, code);
        if (!isValid) {
            throw new ApiError(400, "Invalid authenticator code");
        }
    }

    user.twoFactorEnabled = false;
    user.twoFactorSecret = "";
    user.twoFactorTempSecret = "";
    user.set('twoFactorBackupCodes', []);
    await user.save();

    return res.status(200).json(
        new ApiResponse(200, { twoFactorEnabled: false }, "Two-Factor Authentication disabled successfully")
    );
});

const get2FAStatus = asyncHandler(async (req, res) => {
    const user = await User.findById(req.user!.id);
    if (!user) {
        throw new ApiError(404, "User not found");
    }

    const remainingBackupCodes = (user.twoFactorBackupCodes || []).filter((c) => !c.used).length;

    return res.status(200).json(
        new ApiResponse(
            200,
            {
                twoFactorEnabled: !!user.twoFactorEnabled,
                remainingBackupCodes,
                user: {
                    id: user._id,
                    name: user.name,
                    email: user.email,
                    role: user.role,
                    phone: user.phone,
                    mobile: user.mobile
                }
            },
            "2FA status fetched successfully"
        )
    );
});

const regenerateBackupCodes = asyncHandler(async (req, res) => {
    const { code, password } = req.body;

    const user = await User.findById(req.user!.id);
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
        verified = await user.isPasswordCorrect(password);
    }

    if (!verified) {
        throw new ApiError(400, "Valid 6-digit authenticator code or password is required to generate new backup codes");
    }

    const newCodes = generateBackupCodes(8);
    user.set('twoFactorBackupCodes', newCodes.map((c) => ({ code: hashBackupCode(normalizeBackupCode(c)), used: false })));
    await user.save();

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

    const user = await User.findById(decoded.id);
    if (!user) {
        throw new ApiError(404, "User not found");
    }

    if (!user.twoFactorEnabled || !user.twoFactorSecret) {
        throw new ApiError(400, "Two-factor authentication is not active on this account");
    }

    if (isBackupCode) {
        const inputNorm = normalizeBackupCode(code);
        const codes = user.twoFactorBackupCodes || [];
        const matchIdx = codes.findIndex(
            (c) => !c.used && backupCodeMatches(inputNorm, c.code, normalizeBackupCode)
        );

        if (matchIdx === -1) {
            throw new ApiError(400, "Invalid or already used backup code");
        }

        // Mark used atomically so the same code can't be spent twice concurrently
        const entry = codes[matchIdx];
        const spent = await User.updateOne(
            { _id: user._id, twoFactorBackupCodes: { $elemMatch: { _id: entry._id, used: false } } },
            { $set: { 'twoFactorBackupCodes.$.used': true } }
        );
        if (spent.modifiedCount !== 1) {
            throw new ApiError(400, "Invalid or already used backup code");
        }
        // Upgrade any legacy plaintext codes to hashes
        if (codes.some((c) => !isHashedCode(c.code))) {
            const upgraded = codes.map((c, i) => ({
                _id: c._id,
                code: isHashedCode(c.code) ? c.code : hashBackupCode(normalizeBackupCode(c.code)),
                used: i === matchIdx ? true : c.used
            }));
            await User.updateOne({ _id: user._id }, { $set: { twoFactorBackupCodes: upgraded } });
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
            new ApiResponse(200, user.generateAdminJwtToken(), "Admin Login Successfully")
        );
    }
    return res.status(200).json(
        new ApiResponse(200, user.generateJwtToken(), "User successfully login")
    );
});

// ==========================================
// 3-Tier ACL: Users & Profiles Management
// ==========================================

/**
 * Get User Profile
 * Access: Admin (Any user), User (Own profile only)
 */
const getUserProfile = asyncHandler(async (req, res) => {
    const targetUserId = req.params.id || req.query.id || req.user?.id;

    if (!targetUserId || !mongoose.isValidObjectId(targetUserId)) {
        throw new ApiError(400, "Valid User ID is required");
    }

    // ABAC / Ownership: Non-admins can only view their own profile
    if (req.user?.role !== 'admin' && targetUserId.toString() !== req.user?.id?.toString()) {
        throw new ApiError(403, "Access denied: You can only view your own profile");
    }

    const user = await User.findById(targetUserId).select(SAFE_USER_FIELDS);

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
    const targetUserId = req.params.id || req.body.userId || req.body.id || req.user?.id;

    if (!targetUserId || !mongoose.isValidObjectId(targetUserId)) {
        throw new ApiError(400, "Valid User ID is required");
    }

    // ABAC / Ownership: Non-admins can only update their own profile
    if (req.user?.role !== 'admin' && targetUserId.toString() !== req.user?.id?.toString()) {
        throw new ApiError(403, "Access denied: You can only modify your own profile");
    }

    const user = await User.findById(targetUserId);
    if (!user) {
        throw new ApiError(404, "User not found");
    }

    const { name, phone, role } = req.body;
    const isAdmin = req.user?.role === 'admin';

    if (name) user.name = name;
    if (phone !== undefined) user.phone = phone;

    // Role changes are restricted to admins; the env super admin always stays admin
    let roleChanged = false;
    if (role && isAdmin && role !== user.role) {
        if (user.email === getSuperAdminEmail() && role !== 'admin') {
            throw new ApiError(403, "The primary Super Admin account must stay an admin");
        }
        if (String(user._id) === String(req.user!.id) && role !== 'admin') {
            throw new ApiError(400, "You can't remove your own admin role");
        }
        user.role = role;
        roleChanged = true;
    }

    if (roleChanged) {
        // Existing tokens were issued for the old role: sign the user out everywhere
        user.tokenVersion = (user.tokenVersion || 0) + 1;
    }

    await user.save();
    invalidateAuthUser(user._id);

    const sanitizedUser = await User.findById(user._id).select(SAFE_USER_FIELDS);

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
    // Admin search is a regex scan; deep offsets make it worse, so numbered pages stop at 5,000 accounts
    const maxPage = Math.max(1, Math.floor(5000 / limit));
    if (page > maxPage) throw new ApiError(400, `page can be at most ${maxPage} with limit=${limit}`);

    // The search applies to the list and to the role counts; the role tab only to the list
    const searchFilter: { $or?: Record<string, unknown>[] } = {};
    const cleanSearch = String(search || '').trim().slice(0, 100);
    if (cleanSearch) {
        const pattern = escapeRegex(cleanSearch);
        searchFilter.$or = [
            { name: { $regex: pattern, $options: "i" } },
            { email: { $regex: pattern, $options: "i" } }
        ];
    }
    const filter: Record<string, unknown> = { ...searchFilter };
    if (role && ['user', 'admin'].includes(role)) {
        filter.role = role;
    }

    const [users, roleRows] = await Promise.all([
        User.find(filter)
            .select(SAFE_USER_FIELDS + " -cartData")
            .sort({ createdAt: -1, _id: -1 })
            .skip(skip)
            .limit(limit),
        User.aggregate<{ _id: string | null; count: number }>([
            { $match: searchFilter },
            { $group: { _id: '$role', count: { $sum: 1 } } }
        ])
    ]);

    // Exact role values, so each count equals the total of the tab it labels
    const counts = { all: 0, user: 0, admin: 0 };
    for (const row of roleRows) {
        counts.all += row.count;
        if (row._id === 'admin' || row._id === 'user') counts[row._id] += row.count;
    }
    const total = filter.role ? counts[filter.role as 'user' | 'admin'] : counts.all;
    const pagination = buildPagination(total, page, limit);

    res.status(200).json(
        new ApiResponse(
            200,
            { users, total, totalPages: pagination.totalPages, currentPage: page, pageSize: limit, counts },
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

    const existingUser = await User.findOne({ email });
    if (existingUser) {
        throw new ApiError(409, "User with this email already exists");
    }

    const newUser = await User.create({
        name,
        email,
        password,
        role,
        phone
    });

    const sanitizedUser = await User.findById(newUser._id).select(SAFE_USER_FIELDS);

    res.status(201).json(
        new ApiResponse(201, sanitizedUser, `User created successfully with role '${role}'`)
    );
});

/**
 * Delete User (Admin CRUD: Delete)
 * Access: Admin Only
 */
const deleteUser = asyncHandler(async (req, res) => {
    const targetUserId = req.params.id || req.body.userId || req.body.id;

    if (!targetUserId || !mongoose.isValidObjectId(targetUserId)) {
        throw new ApiError(400, "Valid User ID is required");
    }

    // Prevent self-deletion
    if (targetUserId.toString() === req.user?.id?.toString()) {
        throw new ApiError(400, "Security restriction: Admins cannot delete their own account");
    }

    const userToDelete = await User.findById(targetUserId);
    if (!userToDelete) {
        throw new ApiError(404, "User not found");
    }

    // Protect superadmin account from deletion
    if (userToDelete.email?.toLowerCase() === getSuperAdminEmail()) {
        throw new ApiError(403, "Protected account: Cannot delete the Primary Super Admin account");
    }

    await User.findByIdAndDelete(targetUserId);
    // Their tokens stop working immediately on this instance (and within seconds elsewhere)
    invalidateAuthUser(targetUserId);

    res.status(200).json(
        new ApiResponse(200, {}, "User deleted successfully")
    );
});

// ---------- One-time codes (OTP) by SMS or email ----------
// Not routed for now (see routes/user.routes.ts): sign-up and login use plain email + password.

/**
 * POST /otp/send { purpose: 'login' | 'register', channel?: 'mobile' | 'email', mobile?, email? }
 * - channel 'mobile' (default): texts a code to `mobile`. `email` is also required for 'register'.
 * - channel 'email': emails a code to `email`. Only for 'register' (sign-in by email uses the password).
 */
const sendOtp = asyncHandler(async (req, res) => {
    const purpose = req.body.purpose as OtpPurpose
    const channel = req.body.channel as OtpChannel
    const email = req.body.email as string | undefined

    if (channel === 'email') {
        if (purpose !== 'register') {
            throw new ApiError(400, "Email codes are only used to create an account. Sign in with your password or mobile number.")
        }
        if (!email) {
            throw new ApiError(400, "email is required")
        }
        // Check before emailing, so nobody waits for a code that can't be used
        if (email === getSuperAdminEmail() || await User.exists({ email })) {
            throw new ApiError(409, EMAIL_TAKEN)
        }
        const resendAfter = await issueOtp('email', email, purpose)
        return res.status(200).json(
            new ApiResponse(200, { channel, email, resendAfter }, "Verification code sent")
        )
    }

    const mobile = requireMobile(req.body.mobile)

    // Check before texting, so nobody waits for a code that can't be used
    // (the same disclosure /register already makes for emails)
    if (purpose === 'login' && !(await User.exists({ mobile }))) {
        throw new ApiError(404, "No account uses this mobile number. Create an account first.")
    }
    if (purpose === 'register') {
        if (!email) {
            throw new ApiError(400, "email is required")
        }
        if (await User.exists({ mobile })) {
            throw new ApiError(409, MOBILE_TAKEN)
        }
        if (email === getSuperAdminEmail() || await User.exists({ email })) {
            throw new ApiError(409, EMAIL_TAKEN)
        }
    }

    const resendAfter = await issueOtp('mobile', mobile, purpose)
    res.status(200).json(
        new ApiResponse(200, { channel, mobile, resendAfter }, "Verification code sent")
    )
})

/** POST /otp/login { mobile, code } — same response shape as /login */
const loginWithOtp = asyncHandler(async (req, res) => {
    const mobile = requireMobile(req.body.mobile)
    await consumeOtp('mobile', mobile, 'login', req.body.code)

    const user = await User.findOne({ mobile })
    if (!user) {
        throw new ApiError(404, "No account uses this mobile number. Create an account first.")
    }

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
        new ApiResponse(200, user.generateJwtToken(), "User successfully login")
    )
})

export {
    sendOtp,
    loginWithOtp,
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