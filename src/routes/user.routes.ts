import { Router } from 'express'
import {
    login,
    adminLogin,
    register,
    forgotPassword,
    resetPassword,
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
} from '../controllers/user.controller.js'
import {
    getWishlist, getWishlistIds, addToWishlist, removeFromWishlist,
    getAddresses, addAddress, updateAddress, deleteAddress, setDefaultAddress
} from '../controllers/account.controller.js'
import authUser from '../middlewares/auth.js'
import adminAuth from '../middlewares/adminAuth.js'
import { authorizeRoles, checkProfileOwnership, restrictRoles } from '../middlewares/acl.middleware.js'
import {
    loginAccountLimiter, loginIpLimiter, registerLimiter, twoFactorLimiter,
    passwordForgotEmailLimiter, passwordForgotIpLimiter, passwordResetLimiter
} from '../middlewares/rateLimiter.middleware.js'
import {
    registerBody, loginBody, twoFactorLoginBody, twoFactorCodeBody,
    twoFactorConfirmBody, profileUpdateBody, adminCreateUserBody, userIdBody,
    forgotPasswordBody, resetPasswordBody,
    wishlistBody, addressAddBody, addressUpdateBody, addressIdBody
} from '../middlewares/schemas.js'

const router = Router()

// Body is validated first so the per-account login limiter keys on a normalized email
const loginGuard = [loginBody, loginIpLimiter, loginAccountLimiter]

// Standard Auth Routes: plain email + password sign-up and login
router.route('/register').post(registerLimiter, registerBody, register)
router.route('/login').post(loginGuard, login)
router.route('/admin').post(loginGuard, adminLogin)
router.route('/logout').post(logout)

// One-time codes (OTP) are switched off for now. To bring them back, re-add these routes and the
// `code` / `channel` check in register (services/otp.ts, models/otp.model.ts and the limiters are kept):
// router.route('/otp/send').post(otpSendBody, otpSendIpLimiter, otpSendRecipientLimiter, sendOtp)
// router.route('/otp/login').post(otpLoginBody, otpVerifyLimiter, loginWithOtp)

// Forgot password: email a reset link, then set the new password with the link's token
router.route('/password/forgot').post(forgotPasswordBody, passwordForgotIpLimiter, passwordForgotEmailLimiter, forgotPassword)
router.route('/password/reset').post(passwordResetLimiter, resetPasswordBody, resetPassword)

// 2FA Routes
router.route('/2fa/verify-login').post(twoFactorLimiter, twoFactorLoginBody, verify2FALogin)
router.route('/2fa/status').get(authUser, get2FAStatus)
router.route('/2fa/setup').post(authUser, twoFactorLimiter, twoFactorConfirmBody, setup2FA)
router.route('/2fa/verify-setup').post(authUser, twoFactorCodeBody, verifySetup2FA)
router.route('/2fa/disable').post(authUser, twoFactorLimiter, twoFactorConfirmBody, disable2FA)
router.route('/2fa/regenerate-backup-codes').post(authUser, twoFactorLimiter, twoFactorConfirmBody, regenerateBackupCodes)

// Profile: users read/update their own; admins any
router.route('/profile')
    .get(authUser, checkProfileOwnership(), getUserProfile)
    .put(authUser, profileUpdateBody, checkProfileOwnership(), updateUserProfile)
    .post(authUser, profileUpdateBody, checkProfileOwnership(), updateUserProfile)

router.route('/profile/:id')
    .get(authUser, checkProfileOwnership(), getUserProfile)
    .put(authUser, profileUpdateBody, checkProfileOwnership(), updateUserProfile)

router.route('/update-profile').post(authUser, profileUpdateBody, checkProfileOwnership(), updateUserProfile)

// Storefront "My account": the shopper's own wishlist and address book (admins don't shop)
const shopperOnly = [authUser, restrictRoles(['admin'], "Admins do not have a wishlist or address book")]
router.route('/wishlist').get(shopperOnly, getWishlist)
router.route('/wishlist/ids').get(shopperOnly, getWishlistIds)
router.route('/wishlist/add').post(shopperOnly, wishlistBody, addToWishlist)
router.route('/wishlist/remove').post(shopperOnly, wishlistBody, removeFromWishlist)
router.route('/addresses').get(shopperOnly, getAddresses)
router.route('/addresses/add').post(shopperOnly, addressAddBody, addAddress)
router.route('/addresses/update').post(shopperOnly, addressUpdateBody, updateAddress)
router.route('/addresses/delete').post(shopperOnly, addressIdBody, deleteAddress)
router.route('/addresses/default').post(shopperOnly, addressIdBody, setDefaultAddress)

// Admin-only user management
const adminOnly = [adminAuth, authorizeRoles('admin')]
router.route('/all').get(adminOnly, getAllUsers)
router.route('/create').post(adminOnly, adminCreateUserBody, createUser)
router.route('/update-user').post(adminOnly, profileUpdateBody, updateUserProfile)
router.route('/role').post(adminOnly, profileUpdateBody, updateUserProfile)
router.route('/delete').post(adminOnly, userIdBody, deleteUser)
router.route('/:id').delete(adminOnly, deleteUser)

export default router
