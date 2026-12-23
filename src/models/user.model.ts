import mongoose, { type HydratedDocumentFromSchema } from 'mongoose'
import bcrypt from 'bcrypt'
import jwt, { type SignOptions } from 'jsonwebtoken'
import { USER_ROLES } from '../types/auth.js'

export const ADDRESS_LABELS = ['Home', 'Work', 'Other'] as const
/** Most saved addresses / wishlist products one account can keep. */
export const MAX_ADDRESSES = 10
export const MAX_WISHLIST = 200

/** A delivery address in the shopper's address book (same fields as an order's shipping address, minus email). */
const savedAddressSchema = new mongoose.Schema({
    label: { type: String, enum: ADDRESS_LABELS, default: 'Home' },
    firstName: { type: String, required: true, trim: true, maxlength: 60 },
    lastName: { type: String, default: '', trim: true, maxlength: 60 },
    phone: { type: String, required: true, trim: true, maxlength: 20 },
    street: { type: String, required: true, trim: true, maxlength: 200 },
    city: { type: String, required: true, trim: true, maxlength: 80 },
    state: { type: String, required: true, trim: true, maxlength: 80 },
    zipcode: { type: String, required: true, trim: true, maxlength: 12 },
    country: { type: String, default: 'India', trim: true, maxlength: 60 },
    // Exactly one address is the default while the book isn't empty (kept so by the account controller)
    isDefault: { type: Boolean, default: false }
}, { _id: true, timestamps: true })

const userSchema = new mongoose.Schema({
    name: { type: String, required: true, trim: true, maxlength: 100 },
    // Optional for accounts created with a mobile OTP. Never store '' (leave it unset): uniqueness only
    // applies to string values (see the partial index below).
    email: { type: String, lowercase: true, trim: true, maxlength: 254 },
    // True once the owner proved the address with an emailed code (sign-up with channel 'email')
    emailVerified: { type: Boolean, default: false },
    // Absent for accounts created with a mobile OTP; they can't use the email + password login
    password: { type: String },
    role: { type: String, enum: USER_ROLES, default: 'user' },
    // Free-text contact number from the profile (not verified, not unique)
    phone: { type: String, default: '', trim: true, maxlength: 20 },
    // Login mobile number in E.164 form (+919876543210), verified by OTP; unique when set
    mobile: { type: String, trim: true, maxlength: 16 },
    pincode: { type: String, trim: true, maxlength: 6 },
    whatsappOptIn: { type: Boolean, default: false },
    cartData: { type: Object, default: {} },
    // Saved products, most recently added last
    wishlist: { type: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Product' }], default: [] },
    addresses: { type: [savedAddressSchema], default: [] },
    // Bumped whenever the role changes, the account is reclaimed, or the password changes.
    // Tokens carry the version they were issued with (`tv`) and are rejected once it no longer matches.
    tokenVersion: { type: Number, default: 0 },
    twoFactorEnabled: { type: Boolean, default: false },
    // Stored encrypted (see utils/secretBox.ts); legacy rows may still be plaintext
    twoFactorSecret: { type: String, default: '' },
    twoFactorTempSecret: { type: String, default: '' },
    // Time step of the last authenticator code accepted, so a code can't be used twice (replay)
    twoFactorLastStep: { type: Number, default: null },
    // `code` holds a keyed hash of the backup code; legacy rows may still be plaintext
    twoFactorBackupCodes: [
        {
            code: { type: String },
            used: { type: Boolean, default: false }
        }
    ]
}, {
    timestamps: true,
    minimize: false, //using this minimize properties we can also save empty object in database
    methods: {
        async isPasswordCorrect(password: string): Promise<boolean> {
            if (!this.password) return false
            return await bcrypt.compare(password, this.password)
        },
        // Storefront (buyer) token
        generateJwtToken(): string {
            return jwt.sign({
                id: this._id,
                email: this.email,
                role: this.role || 'user',
                tv: this.tokenVersion || 0
            },
            process.env.JWT_TOKEN_SECRET as string,
            {
                expiresIn: (process.env.JWT_TOKEN_EXPIRE || '7d') as SignOptions['expiresIn']
            })
        },
        // Admin panel token
        generateAdminJwtToken(): string {
            return jwt.sign({
                id: this._id,
                email: this.email,
                name: this.name,
                role: this.role,
                tv: this.tokenVersion || 0
            },
            process.env.ADMIN_JWT_SECRET as string,
            {
                expiresIn: (process.env.ADMIN_JWT_EXPIRE || '24h') as SignOptions['expiresIn']
            })
        }
    }
})

// Unique only among documents that have the field, so any number of accounts can leave it out.
// (Older databases have a plain unique email_1 index; services/backfills.ts replaces it.)
userSchema.index({ email: 1 }, { unique: true, partialFilterExpression: { email: { $type: 'string' } } })
userSchema.index({ mobile: 1 }, { unique: true, partialFilterExpression: { mobile: { $type: 'string' } } })
// The admin user list: newest first, _id as the tiebreaker
userSchema.index({ createdAt: -1, _id: -1 })

userSchema.pre("save", async function(){
    // Errors must propagate: swallowing them would save the plaintext password
    if (!this.isModified("password") || !this.password) return;
    this.password = await bcrypt.hash(this.password, 10);
    if (!this.isNew) {
        // A password change signs out every existing session
        this.tokenVersion = (this.tokenVersion || 0) + 1;
    }
})

export const User = mongoose.model('User',userSchema)
export type UserDocument = HydratedDocumentFromSchema<typeof userSchema>
