import { v, validateBody, type Rule } from '../utils/validate.js';
import { passwordStrengthError, PASSWORD_MAX_LENGTH } from '../utils/passwordPolicy.js';
import { ORDER_STATUS_VALUES } from '../controllers/order.controller.js';

/**
 * Request body rules per route. Types are coerced where that's safe (e.g. a phone number sent as a
 * number becomes text); anything else wrong returns 400 listing every problem instead of crashing.
 */

// New passwords must be strong (utils/passwordPolicy.ts): sign-up, password reset and admin-created accounts
const password = (required = true): Rule => {
    const text = v.string({ required, max: PASSWORD_MAX_LENGTH, trim: false });
    return (val, field) => {
        const result = text(val, field);
        if (result.error || typeof result.value !== 'string') return result;
        const error = passwordStrengthError(result.value);
        return error ? { error } : result;
    };
};
const optionalPassword = () => v.string({ max: 128, trim: false });
const name = (required = true) => v.string({ required, min: 1, max: 100 });
const phone = () => v.string({ max: 20, pattern: /^[0-9+()\-\s]*$/, patternMessage: 'phone must contain only digits, spaces and + ( ) -' });
const code2fa = (required = false) => v.string({ required, max: 20 });

// ---------- users ----------
// Mobile numbers are normalized and checked in the controller (services/otp.ts)
const mobile = (required = true) => v.string({ required, max: 20, pattern: /^[0-9+()\-\s]+$/, patternMessage: 'mobile must be a phone number' });
const otpCode = () => v.string({ required: true, pattern: /^\d{6}$/, patternMessage: 'code must be the 6-digit number we sent you' });
// How the sign-up code is sent: SMS to `mobile` or an email to `email`. Defaults to 'mobile' for older clients.
const otpChannel = () => v.oneOf(['mobile', 'email'], { default: 'mobile' });

// Sign-up: plain email + password (OTP verification is off for now). `mobile` is an optional contact number.
export const registerBody = validateBody({
    name: name(),
    email: v.email({ required: true }),
    mobile: mobile(false),
    password: password()
});
export const loginBody = validateBody({ email: v.email({ required: true }), password: v.string({ required: true, max: 128, trim: false }) });
// `mobile` is required for channel 'mobile'; `email` for channel 'email' and for purpose 'register'
// (checked in the controller). Email codes are only for sign-up.
export const otpSendBody = validateBody({
    mobile: mobile(false),
    purpose: v.oneOf(['login', 'register'], { required: true }),
    email: v.email(),
    channel: otpChannel()
});
export const otpLoginBody = validateBody({ mobile: mobile(), code: otpCode() });
export const forgotPasswordBody = validateBody({ email: v.email({ required: true }) });
export const resetPasswordBody = validateBody({
    token: v.string({ required: true, pattern: /^[a-f0-9]{64}$/, patternMessage: 'This reset link is invalid. Please request a new one.' }),
    password: password()
});
export const twoFactorLoginBody = validateBody({
    tempToken: v.string({ required: true, max: 2000 }), code: code2fa(true), isBackupCode: v.boolean()
});
export const twoFactorCodeBody = validateBody({ code: code2fa(true) });
export const twoFactorConfirmBody = validateBody({ code: code2fa(), password: optionalPassword() });
export const profileUpdateBody = validateBody({
    name: v.string({ max: 100 }),
    phone: phone(),
    role: v.oneOf(['user', 'admin']),
    userId: v.objectId(),
    id: v.objectId()
});
export const adminCreateUserBody = validateBody({
    name: name(),
    email: v.email({ required: true }),
    password: password(),
    role: v.oneOf(['user', 'admin'], { default: 'user' }),
    phone: phone()
});
export const userIdBody = validateBody({ userId: v.objectId(), id: v.objectId() });

// ---------- account: wishlist and address book ----------
export const wishlistBody = validateBody({ productId: v.objectId({ required: true }) });

// Same limits as an order's shipping address (models/order.model.ts); add and update send the whole address
const savedAddressFields = {
    label: v.oneOf(['Home', 'Work', 'Other'], { default: 'Home' }),
    firstName: v.string({ required: true, max: 60 }),
    lastName: v.string({ max: 60, default: '' }),
    phone: v.string({ required: true, max: 20, pattern: /^[0-9+()\-\s]{6,20}$/, patternMessage: 'phone must be a valid phone number' }),
    street: v.string({ required: true, max: 200 }),
    city: v.string({ required: true, max: 80 }),
    state: v.string({ required: true, max: 80 }),
    zipcode: v.string({ required: true, pattern: /^\d{6}$/, patternMessage: 'zipcode must be a 6-digit PIN code' }),
    country: v.string({ max: 60, default: 'India' }),
    isDefault: v.boolean({ default: false })
};
export const addressAddBody = validateBody(savedAddressFields);
export const addressUpdateBody = validateBody({ addressId: v.objectId({ required: true }), ...savedAddressFields });
export const addressIdBody = validateBody({ addressId: v.objectId({ required: true }) });

// ---------- cart ----------
const variantLabel = (required = true) => v.string({ required, max: 200 });
export const cartAddBody = validateBody({ itemId: v.objectId({ required: true }), size: variantLabel() });
export const cartUpdateBody = validateBody({
    itemId: v.objectId({ required: true }), size: variantLabel(), quantity: v.number({ required: true, integer: true, min: 0, max: 99 })
});

// ---------- orders ----------
const orderItem = v.object({
    productId: v.objectId(),
    _id: v.objectId(),
    quantity: v.number({ integer: true, min: 1, max: 99, default: 1 }),
    size: variantLabel(),
    name: v.string({ max: 200 }),
    variantId: v.string({ max: 200 })
}, { required: true });

const addressRule = v.object(null);

export const checkoutBody = validateBody({
    items: v.array(orderItem, { required: true, min: 1, max: 50 }),
    address: addressRule,
    shippingAddress: addressRule,
    paymentProvider: v.string({ max: 30 }),
    paymentMethod: v.string({ max: 30 }),
    idempotencyKey: v.string({ max: 100 }),
    notes: v.string({ max: 500 })
});
export const orderStatusBody = validateBody({
    orderId: v.objectId({ required: true }),
    status: v.oneOf(ORDER_STATUS_VALUES, { required: true }),
    reason: v.string({ max: 200 })
});
export const orderIdBody = validateBody({ orderId: v.objectId({ required: true }) });
export const razorpayVerifyBody = validateBody({
    razorpay_order_id: v.string({ required: true, max: 100 }),
    razorpay_payment_id: v.string({ required: true, max: 100 }),
    razorpay_signature: v.string({ required: true, max: 200 }),
    orderId: v.objectId()
});

// ---------- reviews ----------
export const reviewAddBody = validateBody({
    productId: v.objectId({ required: true }),
    rating: v.number({ required: true, integer: true, min: 1, max: 5 }),
    title: v.string({ max: 120, default: '' }),
    comment: v.string({ required: true, min: 3, max: 2000 })
});
export const reviewStatusBody = validateBody({
    reviewId: v.objectId({ required: true }),
    status: v.oneOf(['pending', 'approved', 'rejected'], { required: true }),
    rejectionReason: v.string({ max: 500 })
});
export const reviewDeleteBody = validateBody({ id: v.objectId(), reviewId: v.objectId() });
export const mailActionBody = validateBody({
    token: v.string({ required: true, max: 200 }),
    action: v.oneOf(['approve', 'reject'], { required: true })
});

// ---------- categories ----------
const categoryFields = {
    slug: v.string({ max: 120 }),
    description: v.string({ max: 500 }),
    image: v.string({ max: 1000 }),
    emoji: v.string({ max: 16 })
};
export const categoryCreateBody = validateBody({ name: v.string({ required: true, max: 100 }), ...categoryFields });
export const categoryUpdateBody = validateBody({ id: v.objectId(), name: v.string({ max: 100 }), ...categoryFields });
export const categoryDeleteBody = validateBody({ id: v.objectId() });
export const subCategoryCreateBody = validateBody({ name: v.string({ required: true, max: 100 }), ...categoryFields });
export const subCategoryUpdateBody = validateBody({ name: v.string({ max: 100 }), ...categoryFields });

// ---------- products (add/update bodies are validated in the controller) ----------
export const productIdBody = validateBody({ id: v.objectId(), productId: v.objectId() });
export const discountBody = validateBody({
    id: v.objectId(), productId: v.objectId(), discount: v.number({ required: true, min: 0, max: 100 })
});

// ---------- newsletter ----------
export const newsletterBody = validateBody({ email: v.email({ required: true }) });
