/**
 * Accounts and their lists, sign-in codes, password-reset links, logged-out tokens (was user / otp /
 * passwordReset / tokenBlacklist .model.ts). Owner: users area. The cart is in commerce.ts (cart_items).
 */
import { bigint, boolean, foreignKey, index, int, mysqlTable, uniqueIndex, varchar } from 'drizzle-orm/mysql-core';
import type { OtpChannel, OtpPurpose } from '../../domain/otp.js';
import type { UserRole } from '../../types/auth.js';
import { binaryVarchar, idColumn, timestamp, timestampColumns } from '../columns.js';
import { newId } from '../ids.js';

export const users = mysqlTable(
    'users',
    {
        _id: idColumn('id').primaryKey().$defaultFn(newId),
        name: varchar('name', { length: 100 }).notNull(),
        // NULL when the account has none (mobile-OTP accounts); unique when set. Never ''.
        email: varchar('email', { length: 254 }),
        emailVerified: boolean('email_verified').notNull().default(false),
        // bcrypt hash; NULL for mobile-OTP accounts
        password: binaryVarchar('password', { length: 255 }),
        role: varchar('role', { length: 20 }).$type<UserRole>().notNull().default('user'),
        // Free-text contact number from the profile (not verified, not unique)
        phone: varchar('phone', { length: 20 }).notNull().default(''),
        // Login mobile number in E.164 form, verified by OTP; unique when set
        mobile: varchar('mobile', { length: 16 }),
        pincode: varchar('pincode', { length: 6 }),
        whatsappOptIn: boolean('whatsapp_opt_in').notNull().default(false),
        // Bumped whenever the role or password changes or the account is reclaimed; tokens carry it as `tv`
        tokenVersion: int('token_version').notNull().default(0),
        twoFactorEnabled: boolean('two_factor_enabled').notNull().default(false),
        // Encrypted (utils/secretBox.ts)
        twoFactorSecret: binaryVarchar('two_factor_secret', { length: 512 }).notNull().default(''),
        twoFactorTempSecret: binaryVarchar('two_factor_temp_secret', { length: 512 }).notNull().default(''),
        // Time step of the last authenticator code accepted (replay protection)
        twoFactorLastStep: bigint('two_factor_last_step', { mode: 'number' }),
        ...timestampColumns(),
    },
    (t) => [
        uniqueIndex('uniq_users_email').on(t.email),
        uniqueIndex('uniq_users_mobile').on(t.mobile),
        // The admin user list: newest first, id as the tiebreaker
        index('idx_users_created').on(t.createdAt, t._id),
    ],
);

export const ADDRESS_LABEL_VALUES = ['Home', 'Work', 'Other'] as const;

/** The shopper's address book (addresses[] in the old model, each with its own id), in list order. */
export const userAddresses = mysqlTable(
    'user_addresses',
    {
        _id: idColumn('id').primaryKey().$defaultFn(newId),
        userId: idColumn('user_id').notNull(),
        position: int('position').notNull(),
        label: varchar('label', { length: 10, enum: ADDRESS_LABEL_VALUES }).notNull().default('Home'),
        firstName: varchar('first_name', { length: 60 }).notNull(),
        lastName: varchar('last_name', { length: 60 }).notNull().default(''),
        phone: varchar('phone', { length: 20 }).notNull(),
        street: varchar('street', { length: 200 }).notNull(),
        city: varchar('city', { length: 80 }).notNull(),
        state: varchar('state', { length: 80 }).notNull(),
        zipcode: varchar('zipcode', { length: 12 }).notNull(),
        country: varchar('country', { length: 60 }).notNull().default('India'),
        isDefault: boolean('is_default').notNull().default(false),
        // Older addresses may have no timestamps
        createdAt: timestamp('created_at').$defaultFn(() => new Date()),
        updatedAt: timestamp('updated_at')
            .$defaultFn(() => new Date())
            .$onUpdate(() => new Date()),
    },
    (t) => [
        index('idx_user_addresses_user').on(t.userId, t.position),
        foreignKey({ name: 'fk_user_addresses_user', columns: [t.userId], foreignColumns: [users._id] }).onDelete('cascade'),
    ],
);

/** Saved products (wishlist[] in the old model), most recently added last (`seq`). */
export const userWishlist = mysqlTable(
    'user_wishlist',
    {
        seq: bigint('seq', { mode: 'number', unsigned: true }).autoincrement().primaryKey(),
        userId: idColumn('user_id').notNull(),
        // No foreign key: a deleted product stays listed until the shopper removes it, as before
        productId: idColumn('product_id').notNull(),
    },
    (t) => [
        uniqueIndex('uniq_user_wishlist_product').on(t.userId, t.productId),
        index('idx_user_wishlist_product').on(t.productId),
        foreignKey({ name: 'fk_user_wishlist_user', columns: [t.userId], foreignColumns: [users._id] }).onDelete('cascade'),
    ],
);

/** 2FA backup codes (twoFactorBackupCodes[] in the old model, each with its own id), in list order. */
export const userBackupCodes = mysqlTable(
    'user_backup_codes',
    {
        _id: idColumn('id').primaryKey().$defaultFn(newId),
        userId: idColumn('user_id').notNull(),
        position: int('position').notNull(),
        // Keyed hash of the code (utils/secretBox.ts); legacy rows may still be plaintext
        code: binaryVarchar('code', { length: 255 }),
        used: boolean('used').notNull().default(false),
    },
    (t) => [
        index('idx_user_backup_codes_user').on(t.userId, t.position),
        foreignKey({ name: 'fk_user_backup_codes_user', columns: [t.userId], foreignColumns: [users._id] }).onDelete('cascade'),
    ],
);

/** One pending sign-up code per email address and purpose. Expired rows are ignored and cleaned up. */
export const otps = mysqlTable(
    'otps',
    {
        _id: idColumn('id').primaryKey().$defaultFn(newId),
        // Lowercase email address
        target: varchar('target', { length: 254 }).notNull(),
        channel: varchar('channel', { length: 10 }).$type<OtpChannel>().notNull(),
        purpose: varchar('purpose', { length: 10 }).$type<OtpPurpose>().notNull(),
        codeHash: binaryVarchar('code_hash', { length: 128 }).notNull(),
        attempts: int('attempts').notNull().default(0),
        sentAt: timestamp('sent_at').notNull(),
        expiresAt: timestamp('expires_at').notNull(),
    },
    (t) => [uniqueIndex('uniq_otps_target_purpose').on(t.target, t.purpose), index('idx_otps_expires').on(t.expiresAt)],
);

/** One pending password-reset link per account (SHA-256 of its token). Expired rows are ignored and cleaned up. */
export const passwordResets = mysqlTable(
    'password_resets',
    {
        _id: idColumn('id').primaryKey().$defaultFn(newId),
        userId: idColumn('user_id').notNull(),
        tokenHash: binaryVarchar('token_hash', { length: 128 }).notNull(),
        expiresAt: timestamp('expires_at').notNull(),
    },
    (t) => [
        uniqueIndex('uniq_password_resets_user').on(t.userId),
        uniqueIndex('uniq_password_resets_token').on(t.tokenHash),
        index('idx_password_resets_expires').on(t.expiresAt),
    ],
);

/** Logged-out JWTs (SHA-256), kept until they would have expired anyway. */
export const tokenBlacklist = mysqlTable(
    'token_blacklist',
    {
        _id: idColumn('id').primaryKey().$defaultFn(newId),
        tokenHash: binaryVarchar('token_hash', { length: 128 }).notNull(),
        expiresAt: timestamp('expires_at').notNull(),
        ...timestampColumns(),
    },
    (t) => [uniqueIndex('uniq_token_blacklist_hash').on(t.tokenHash), index('idx_token_blacklist_expires').on(t.expiresAt)],
);

export type UserRow = typeof users.$inferSelect;
export type NewUserRow = typeof users.$inferInsert;
export type UserAddressRow = typeof userAddresses.$inferSelect;
export type UserWishlistRow = typeof userWishlist.$inferSelect;
export type UserBackupCodeRow = typeof userBackupCodes.$inferSelect;
export type OtpRow = typeof otps.$inferSelect;
export type PasswordResetRow = typeof passwordResets.$inferSelect;
export type TokenBlacklistRow = typeof tokenBlacklist.$inferSelect;
