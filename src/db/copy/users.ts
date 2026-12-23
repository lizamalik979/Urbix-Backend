/**
 * Copy area "users": users (+ addresses, wishlist, 2FA backup codes, cart lines from cartData), otps, password resets, logged-out tokens.
 * See framework.ts for the rules. Transforms are pure functions exported for tests (test/copyUsers.test.ts, test/db/copyUsers.test.ts).
 *
 *   users                 ← users (scalar fields; email trimmed + lowercased like the model, '' → NULL for email / mobile)
 *   user_addresses        ← users.addresses[]            (each keeps its _id; list index → position)
 *   user_wishlist         ← users.wishlist[]             (inserted in list order, so seq keeps it)
 *   user_backup_codes     ← users.twoFactorBackupCodes[] (each keeps its _id; list index → position)
 *   cart_items            ← users.cartData               ({ productId: { label: quantity } })
 *   otps                  ← otps
 *   password_resets       ← passwordresets (user → userId)
 *   token_blacklist       ← tokenblacklists
 */
import { createHash } from 'node:crypto';
import { sql, type SQL } from 'drizzle-orm';
import type { Check, CopyArea, IssueLog, SourceDb, SourceDocument } from './framework.js';
import { dateOf, fits, idOf, intOf, nullableIntOf, placeOf, requiredIdOf, textOf, timestampsOf, type Place } from './fields.js';
import { idString, idTimestamp, isValidId } from '../ids.js';
import type { Executor } from '../tx.js';
import { USER_ROLES, type UserRole } from '../../types/auth.js';
import { OTP_CHANNELS, OTP_PURPOSES } from '../../domain/otp.js';
import {
    ADDRESS_LABEL_VALUES,
    otps,
    passwordResets,
    tokenBlacklist,
    userAddresses,
    userBackupCodes,
    users,
    userWishlist,
} from '../schema/users.js';
import { cartItems } from '../schema/commerce.js';

export type NewUser = typeof users.$inferInsert;
export type NewUserAddress = typeof userAddresses.$inferInsert;
export type NewUserWishlist = typeof userWishlist.$inferInsert;
export type NewUserBackupCode = typeof userBackupCodes.$inferInsert;
export type NewCartItem = typeof cartItems.$inferInsert;
export type NewOtp = typeof otps.$inferInsert;
export type NewPasswordReset = typeof passwordResets.$inferInsert;
export type NewTokenBlacklist = typeof tokenBlacklist.$inferInsert;

/** Everything one users document becomes. */
export interface UserRows {
    user: NewUser;
    addresses: NewUserAddress[];
    wishlist: NewUserWishlist[];
    backupCodes: NewUserBackupCode[];
    cart: NewCartItem[];
}

/* ------------------------------------------------------------------ helpers */

const isAbsent = (value: unknown): value is undefined | null => value === undefined || value === null;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof Date) &&
    !('_bsontype' in value) &&
    Object.prototype.toString.call(value) === '[object Object]';

const kindOf = (value: unknown): string => {
    if (value === null) return 'null';
    if (Array.isArray(value)) return 'an array';
    if (value instanceof Date) return 'a date';
    if (typeof value === 'object') return (value as { _bsontype?: string })._bsontype ?? 'an object';
    return `a ${typeof value}`;
};

const err = (place: Place, message: string): void => place.issues.add('error', place.table, place.at, message);
const fixed = (place: Place, message: string): void => place.issues.add('fixed', place.table, place.at, message);

/** Fields the model doesn't have would be lost: report them. `__v` is Mongoose bookkeeping. */
const reportUnknownFields = (place: Place, doc: Record<string, unknown>, known: readonly string[], prefix = ''): void => {
    for (const key of Object.keys(doc)) {
        if (key === '__v' || known.includes(key)) continue;
        err(place, `${prefix}${key} is not a field of the model and has no column: it would not be copied`);
    }
};

/** Text for a NOT NULL column whose value the model requires. Numbers are taken as their text. */
const requiredText = (place: Place, field: string, value: unknown, max: number): string => {
    if (isAbsent(value)) {
        err(place, `${field} is missing`);
        return '';
    }
    if (typeof value !== 'string' && typeof value !== 'number') {
        err(place, `${field} is ${kindOf(value)}, not text`);
        return '';
    }
    return fits(place, field, textOf(value), max);
};

/** Text with a model default: absent → fallback. */
const defaultedText = <T extends string | null>(place: Place, field: string, value: unknown, max: number, fallback: T): string | T =>
    isAbsent(value) ? fallback : requiredText(place, field, value, max);

/** A boolean field: absent → fallback; anything other than true / false is reported (never guessed). */
const boolField = (place: Place, field: string, value: unknown, fallback: boolean): boolean => {
    if (isAbsent(value)) return fallback;
    if (typeof value === 'boolean') return value;
    err(place, `${field} is ${kindOf(value)} (${JSON.stringify(String(value))}), not true / false`);
    return fallback;
};

/** A required date (NOT NULL column without a sensible default). */
const requiredDate = (place: Place, field: string, value: unknown): Date => {
    const date = dateOf(place, field, value);
    if (date) return date;
    if (isAbsent(value) || value === '') err(place, `${field} is missing`);
    return new Date(0);
};

/** An array field: absent → []; anything else that isn't an array is reported. */
const arrayField = (place: Place, field: string, value: unknown): unknown[] => {
    if (isAbsent(value)) return [];
    if (Array.isArray(value)) return value;
    err(place, `${field} is ${kindOf(value)}, expected a list`);
    return [];
};

/** An enum value: absent → fallback (null = required), unknown values reported. */
const enumField = <T extends string>(place: Place, field: string, value: unknown, allowed: readonly T[], fallback: T | null): T => {
    if (isAbsent(value)) {
        if (fallback !== null) return fallback;
        err(place, `${field} is missing`);
        return allowed[0];
    }
    if (typeof value === 'string' && (allowed as readonly string[]).includes(value)) return value as T;
    err(place, `${field}: ${JSON.stringify(String(value))} is not one of ${allowed.join(', ')}`);
    return fallback ?? allowed[0];
};

/**
 * How the target columns (utf8mb4_unicode_520_ci) compare text: case, accents and trailing spaces don't count.
 * Two values MongoDB kept apart but MySQL calls equal would break a unique index.
 */
export const collationKey = (value: string): string =>
    value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/ +$/, '');

/** Remembers unique-index keys across documents so a duplicate is reported instead of failing the insert. */
export class UniqueGuard {
    private readonly seen = new Map<string, string>();

    /** True when the key is new; reports the duplicate otherwise. */
    claim(place: Place, index: string, key: string, what: string): boolean {
        const full = `${index}\u0000${key}`;
        const first = this.seen.get(full);
        if (first !== undefined) {
            err(place, `${what} duplicates the one at ${first} (MySQL compares ignoring case and accents): the unique index ${index} would reject it`);
            return false;
        }
        this.seen.set(full, place.at);
        return true;
    }
}

const MAX_INT = 2147483647;

/* ------------------------------------------------------------------ users */

const USER_FIELDS = [
    '_id', 'name', 'email', 'emailVerified', 'password', 'role', 'phone', 'mobile', 'pincode', 'whatsappOptIn', 'cartData',
    'wishlist', 'addresses', 'tokenVersion', 'twoFactorEnabled', 'twoFactorSecret', 'twoFactorTempSecret', 'twoFactorLastStep',
    'twoFactorBackupCodes', 'createdAt', 'updatedAt',
] as const;
const ADDRESS_FIELDS = ['_id', 'label', 'firstName', 'lastName', 'phone', 'street', 'city', 'state', 'zipcode', 'country', 'isDefault', 'createdAt', 'updatedAt'] as const;
const BACKUP_CODE_FIELDS = ['_id', 'code', 'used'] as const;

/** email: the model trims and lowercases it; '' (or blanks) is stored as NULL, as the model asks ("never store ''"). */
const emailOf = (place: Place, value: unknown): string | null => {
    if (isAbsent(value)) return null;
    if (typeof value !== 'string') {
        err(place, `email is ${kindOf(value)}, not text`);
        return null;
    }
    const clean = value.trim().toLowerCase();
    if (clean === '') {
        fixed(place, 'email is empty: stored as NULL (no email)');
        return null;
    }
    if (clean !== value) fixed(place, 'email trimmed and lowercased, as the model does on save');
    return fits(place, 'email', clean, 254);
};

/** mobile: the model trims it; '' is stored as NULL so the unique index ignores it. */
const mobileOf = (place: Place, value: unknown): string | null => {
    if (isAbsent(value)) return null;
    if (typeof value !== 'string' && typeof value !== 'number') {
        err(place, `mobile is ${kindOf(value)}, not text`);
        return null;
    }
    const raw = textOf(value);
    const clean = raw.trim();
    if (clean === '') {
        fixed(place, 'mobile is empty: stored as NULL (no login mobile)');
        return null;
    }
    if (clean !== raw) fixed(place, 'mobile trimmed, as the model does on save');
    return fits(place, 'mobile', clean, 16);
};

/** The users row itself (no child rows). */
export const userRow = (doc: SourceDocument, issues: IssueLog, guard?: UniqueGuard): NewUser => {
    const place = placeOf(issues, 'users', doc);
    reportUnknownFields(place, doc, USER_FIELDS);
    const _id = requiredIdOf(place, '_id', doc._id);
    const email = emailOf(place, doc.email);
    const mobile = mobileOf(place, doc.mobile);
    if (guard && email !== null) guard.claim(place, 'uniq_users_email', collationKey(email), 'email');
    if (guard && mobile !== null) guard.claim(place, 'uniq_users_mobile', collationKey(mobile), 'mobile');
    const tokenVersion = intOf(place, 'tokenVersion', doc.tokenVersion, 0);
    if (Math.abs(tokenVersion) > MAX_INT) err(place, `tokenVersion ${tokenVersion} does not fit an INT`);
    return {
        _id,
        name: requiredText(place, 'name', doc.name, 100),
        email,
        emailVerified: boolField(place, 'emailVerified', doc.emailVerified, false),
        password: defaultedText(place, 'password', doc.password, 255, null),
        role: enumField<UserRole>(place, 'role', doc.role, USER_ROLES, 'user'),
        phone: defaultedText(place, 'phone', doc.phone, 20, ''),
        mobile,
        pincode: defaultedText(place, 'pincode', doc.pincode, 6, null),
        whatsappOptIn: boolField(place, 'whatsappOptIn', doc.whatsappOptIn, false),
        tokenVersion,
        twoFactorEnabled: boolField(place, 'twoFactorEnabled', doc.twoFactorEnabled, false),
        twoFactorSecret: defaultedText(place, 'twoFactorSecret', doc.twoFactorSecret, 512, ''),
        twoFactorTempSecret: defaultedText(place, 'twoFactorTempSecret', doc.twoFactorTempSecret, 512, ''),
        twoFactorLastStep: nullableIntOf(place, 'twoFactorLastStep', doc.twoFactorLastStep),
        ...timestampsOf(place, doc),
    };
};

/** addresses[] → user_addresses, in list order; each address keeps its _id. */
export const addressRows = (doc: SourceDocument, userId: string, issues: IssueLog): NewUserAddress[] => {
    const list = arrayField(placeOf(issues, 'user_addresses', doc), 'addresses', doc.addresses);
    return list.flatMap((entry, position): NewUserAddress[] => {
        const place = placeOf(issues, 'user_addresses', doc, `addresses[${position}]`);
        if (!isPlainObject(entry)) {
            err(place, `address is ${kindOf(entry)}, not an address`);
            return [];
        }
        reportUnknownFields(place, entry, ADDRESS_FIELDS);
        return [{
            _id: requiredIdOf(place, '_id', entry._id),
            userId,
            position,
            label: enumField(place, 'label', entry.label, ADDRESS_LABEL_VALUES, 'Home'),
            firstName: requiredText(place, 'firstName', entry.firstName, 60),
            lastName: defaultedText(place, 'lastName', entry.lastName, 60, ''),
            phone: requiredText(place, 'phone', entry.phone, 20),
            street: requiredText(place, 'street', entry.street, 200),
            city: requiredText(place, 'city', entry.city, 80),
            state: requiredText(place, 'state', entry.state, 80),
            zipcode: requiredText(place, 'zipcode', entry.zipcode, 12),
            country: defaultedText(place, 'country', entry.country, 60, 'India'),
            isDefault: boolField(place, 'isDefault', entry.isDefault, false),
            // Older addresses have no timestamps: they stay NULL (the column allows it), not "now"
            createdAt: dateOf(place, 'createdAt', entry.createdAt),
            updatedAt: dateOf(place, 'updatedAt', entry.updatedAt),
        }];
    });
};

/** wishlist[] → user_wishlist, in list order (seq is autoincrement, so insertion order is the order). */
export const wishlistRows = (doc: SourceDocument, userId: string, issues: IssueLog): NewUserWishlist[] => {
    const list = arrayField(placeOf(issues, 'user_wishlist', doc), 'wishlist', doc.wishlist);
    const seen = new Set<string>();
    const rows: NewUserWishlist[] = [];
    list.forEach((entry, i) => {
        const place = placeOf(issues, 'user_wishlist', doc, `wishlist[${i}]`);
        if (isAbsent(entry)) {
            fixed(place, 'empty wishlist entry (no product): left out');
            return;
        }
        const productId = idOf(place, 'product', entry);
        if (productId === null) return;
        if (seen.has(productId)) {
            fixed(place, 'product is already in the wishlist (earlier entry kept): left out');
            return;
        }
        seen.add(productId);
        rows.push({ userId, productId });
    });
    return rows;
};

/** twoFactorBackupCodes[] → user_backup_codes, in list order; each code keeps its _id. */
export const backupCodeRows = (doc: SourceDocument, userId: string, issues: IssueLog): NewUserBackupCode[] => {
    const list = arrayField(placeOf(issues, 'user_backup_codes', doc), 'twoFactorBackupCodes', doc.twoFactorBackupCodes);
    return list.flatMap((entry, position): NewUserBackupCode[] => {
        const place = placeOf(issues, 'user_backup_codes', doc, `twoFactorBackupCodes[${position}]`);
        if (!isPlainObject(entry)) {
            err(place, `backup code is ${kindOf(entry)}, not { code, used }`);
            return [];
        }
        reportUnknownFields(place, entry, BACKUP_CODE_FIELDS);
        return [{
            _id: requiredIdOf(place, '_id', entry._id),
            userId,
            position,
            code: defaultedText(place, 'code', entry.code, 255, null),
            used: boolField(place, 'used', entry.used, false),
        }];
    });
};

/**
 * cartData → cart_items. The shape is { productId: { label: quantity } } (cart.controller.ts writes
 * cartData.<id>.<label> with $inc / $set and $unset's it at quantity <= 0, which can leave an empty { } behind).
 * Product keys that are IDs are lowercased like every other ID; other keys are kept as they are.
 */
export const cartRows = (doc: SourceDocument, userId: string, issues: IssueLog): NewCartItem[] => {
    const place = placeOf(issues, 'cart_items', doc);
    const cart = doc.cartData;
    if (isAbsent(cart)) return [];
    if (!isPlainObject(cart)) {
        err(place, `cartData is ${kindOf(cart)}, expected { productId: { label: quantity } }`);
        return [];
    }
    const rows: NewCartItem[] = [];
    const lines = new Set<string>();
    for (const [key, sizes] of Object.entries(cart)) {
        const productPlace = placeOf(issues, 'cart_items', doc, `cartData.${key}`);
        let productId = key;
        if (isValidId(key) && key !== key.toLowerCase()) {
            productId = key.toLowerCase();
            fixed(productPlace, 'product id lowercased, like every other id');
        }
        fits(productPlace, 'product id', productId, 64);
        if (isAbsent(sizes)) {
            fixed(productPlace, 'cart entry has no sizes (null): nothing to copy');
            continue;
        }
        if (typeof sizes === 'number' || typeof sizes === 'string') {
            err(productPlace, `cart entry is a bare quantity (${JSON.stringify(String(sizes))}) without a size label: there is no label to store it under`);
            continue;
        }
        if (!isPlainObject(sizes)) {
            err(productPlace, `cart entry is ${kindOf(sizes)}, expected { label: quantity }`);
            continue;
        }
        const entries = Object.entries(sizes);
        if (entries.length === 0) {
            fixed(productPlace, 'cart entry has no sizes left (its last size was removed): nothing to copy');
            continue;
        }
        for (const [label, raw] of entries) {
            const linePlace = placeOf(issues, 'cart_items', doc, `cartData.${key}.${label}`);
            fits(linePlace, 'label', label, 255);
            let value: unknown = raw;
            if (isPlainObject(raw)) {
                err(linePlace, 'quantity is an object (a size label with a "." in it was stored as a nested path?)');
                continue;
            }
            if (typeof raw === 'string' && raw.trim() !== '' && Number.isFinite(Number(raw))) {
                value = Number(raw);
                fixed(linePlace, 'quantity stored as text: taken as the number');
            } else if (typeof raw !== 'number') {
                err(linePlace, `quantity is ${kindOf(raw)} (${JSON.stringify(String(raw))}), not a number`);
                continue;
            }
            const quantity = intOf(linePlace, 'quantity', value, Number.NaN);
            if (Number.isNaN(quantity)) continue;
            if (quantity === 0) {
                fixed(linePlace, 'quantity is 0 (the cart treats that as removed): left out');
                continue;
            }
            if (quantity < 0 || quantity > MAX_INT) {
                err(linePlace, `quantity ${quantity} is not a valid cart quantity`);
                continue;
            }
            const lineKey = `${productId}\u0000${label}`;
            if (lines.has(lineKey)) {
                err(linePlace, 'the same product and label appear twice (product ids differing only in case)');
                continue;
            }
            lines.add(lineKey);
            rows.push({ userId, productId, label, quantity });
        }
    }
    return rows;
};

/** One users document → its row and its child rows. */
export const userDocumentRows = (doc: SourceDocument, issues: IssueLog, guard?: UniqueGuard): UserRows => {
    const user = userRow(doc, issues, guard);
    const userId = user._id as string;
    return {
        user,
        addresses: addressRows(doc, userId, issues),
        wishlist: wishlistRows(doc, userId, issues),
        backupCodes: backupCodeRows(doc, userId, issues),
        cart: cartRows(doc, userId, issues),
    };
};

/* ------------------------------------------------------------------ otps, password resets, tokens */

const OTP_FIELDS = ['_id', 'target', 'channel', 'purpose', 'codeHash', 'attempts', 'sentAt', 'expiresAt'] as const;
// Mobile (SMS) codes were removed: a leftover one is reported as an error (codes expire within minutes, so run again)
const OTP_CHANNEL_VALUES = OTP_CHANNELS;
const OTP_PURPOSE_VALUES = OTP_PURPOSES;

export const otpRow = (doc: SourceDocument, issues: IssueLog, guard?: UniqueGuard): NewOtp => {
    const place = placeOf(issues, 'otps', doc);
    reportUnknownFields(place, doc, OTP_FIELDS);
    const target = requiredText(place, 'target', doc.target, 254);
    const purpose = enumField(place, 'purpose', doc.purpose, OTP_PURPOSE_VALUES, null);
    if (guard && target) guard.claim(place, 'uniq_otps_target_purpose', `${collationKey(target)}\u0000${purpose}`, 'target + purpose');
    return {
        _id: requiredIdOf(place, '_id', doc._id),
        target,
        channel: enumField(place, 'channel', doc.channel, OTP_CHANNEL_VALUES, null),
        purpose,
        codeHash: requiredText(place, 'codeHash', doc.codeHash, 128),
        attempts: intOf(place, 'attempts', doc.attempts, 0),
        sentAt: requiredDate(place, 'sentAt', doc.sentAt),
        expiresAt: requiredDate(place, 'expiresAt', doc.expiresAt),
    };
};

const PASSWORD_RESET_FIELDS = ['_id', 'user', 'tokenHash', 'expiresAt'] as const;

export const passwordResetRow = (doc: SourceDocument, issues: IssueLog): NewPasswordReset => {
    const place = placeOf(issues, 'password_resets', doc);
    reportUnknownFields(place, doc, PASSWORD_RESET_FIELDS);
    return {
        _id: requiredIdOf(place, '_id', doc._id),
        userId: requiredIdOf(place, 'user', doc.user),
        tokenHash: requiredText(place, 'tokenHash', doc.tokenHash, 128),
        expiresAt: requiredDate(place, 'expiresAt', doc.expiresAt),
    };
};

const TOKEN_FIELDS = ['_id', 'tokenHash', 'expiresAt', 'createdAt', 'updatedAt'] as const;

export const tokenBlacklistRow = (doc: SourceDocument, issues: IssueLog): NewTokenBlacklist => {
    const place = placeOf(issues, 'token_blacklist', doc);
    reportUnknownFields(place, doc, TOKEN_FIELDS);
    return {
        _id: requiredIdOf(place, '_id', doc._id),
        tokenHash: requiredText(place, 'tokenHash', doc.tokenHash, 128),
        expiresAt: requiredDate(place, 'expiresAt', doc.expiresAt),
        ...timestampsOf(place, doc),
    };
};

/* ------------------------------------------------------------------ verify */

/** A short, order-sensitive digest of a list of strings. */
export const fingerprint = (parts: readonly string[]): string => createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 16);

const hex = (value: unknown): string => (idString(value) ?? '').toLowerCase();

/** What MongoDB says the users area must look like in MySQL (computed straight from the documents). */
export interface UsersExpectation {
    users: number;
    withEmail: number;
    withMobile: number;
    withPassword: number;
    admins: number;
    twoFactorEnabled: number;
    emailVerified: number;
    tokenVersionSum: number;
    userCreated: string;
    addresses: number;
    defaultAddresses: number;
    addressOrder: string;
    wishlist: number;
    wishlistOrder: string;
    backupCodes: number;
    usedBackupCodes: number;
    cartLines: number;
    cartUnits: number;
    cartShoppers: number;
    otps: number;
    passwordResets: number;
    passwordResetUsers: string;
    tokens: number;
}

const groupLines = (pairs: Array<[string, string]>): string[] => {
    const byUser = new Map<string, string[]>();
    for (const [user, item] of pairs) byUser.set(user, [...(byUser.get(user) ?? []), item]);
    return [...byUser.keys()].sort().map((u) => `${u}:${byUser.get(u)!.join(',')}`);
};

export const expectationFromMongo = async (source: SourceDb): Promise<UsersExpectation> => {
    const e: UsersExpectation = {
        users: 0, withEmail: 0, withMobile: 0, withPassword: 0, admins: 0, twoFactorEnabled: 0, emailVerified: 0, tokenVersionSum: 0,
        userCreated: '', addresses: 0, defaultAddresses: 0, addressOrder: '', wishlist: 0, wishlistOrder: '', backupCodes: 0,
        usedBackupCodes: 0, cartLines: 0, cartUnits: 0, cartShoppers: 0, otps: 0, passwordResets: 0, passwordResetUsers: '', tokens: 0,
    };
    const created: string[] = [];
    const addressPairs: Array<[string, string]> = [];
    const wishlistPairs: Array<[string, string]> = [];
    for await (const doc of source.documents('users')) {
        const id = hex(doc._id);
        e.users++;
        if (typeof doc.email === 'string' && doc.email.trim() !== '') e.withEmail++;
        if ((typeof doc.mobile === 'string' || typeof doc.mobile === 'number') && String(doc.mobile).trim() !== '') e.withMobile++;
        if (typeof doc.password === 'string') e.withPassword++;
        if (doc.role === 'admin') e.admins++;
        if (doc.twoFactorEnabled === true) e.twoFactorEnabled++;
        if (doc.emailVerified === true) e.emailVerified++;
        e.tokenVersionSum += Number(doc.tokenVersion ?? 0);
        const createdAt = doc.createdAt instanceof Date ? doc.createdAt : isValidId(id) ? idTimestamp(id) : new Date(0);
        created.push(`${id}@${createdAt.getTime()}`);
        for (const a of Array.isArray(doc.addresses) ? doc.addresses : []) {
            e.addresses++;
            if ((a as { isDefault?: unknown })?.isDefault === true) e.defaultAddresses++;
            addressPairs.push([id, hex((a as { _id?: unknown })?._id)]);
        }
        const saved = new Set<string>();
        for (const w of Array.isArray(doc.wishlist) ? doc.wishlist : []) {
            if (w === null || w === undefined) continue;
            const pid = hex(w);
            if (saved.has(pid)) continue;
            saved.add(pid);
            wishlistPairs.push([id, pid]);
        }
        e.wishlist += saved.size;
        for (const c of Array.isArray(doc.twoFactorBackupCodes) ? doc.twoFactorBackupCodes : []) {
            e.backupCodes++;
            if ((c as { used?: unknown })?.used === true) e.usedBackupCodes++;
        }
        let shopper = false;
        if (doc.cartData && typeof doc.cartData === 'object') {
            for (const sizes of Object.values(doc.cartData as Record<string, unknown>)) {
                if (!sizes || typeof sizes !== 'object') continue;
                for (const q of Object.values(sizes as Record<string, unknown>)) {
                    const n = Number(q);
                    if (n > 0) {
                        e.cartLines++;
                        e.cartUnits += n;
                        shopper = true;
                    }
                }
            }
        }
        if (shopper) e.cartShoppers++;
    }
    e.userCreated = fingerprint(created.sort());
    e.addressOrder = fingerprint(groupLines(addressPairs));
    e.wishlistOrder = fingerprint(groupLines(wishlistPairs));
    e.otps = await source.count('otps');
    const resetUsers: string[] = [];
    for await (const doc of source.documents('passwordresets')) {
        e.passwordResets++;
        resetUsers.push(`${hex(doc._id)}>${hex(doc.user)}`);
    }
    e.passwordResetUsers = fingerprint(resetUsers.sort());
    e.tokens = await source.count('tokenblacklists');
    return e;
};

const rowsOf = async <T>(exec: Executor, query: SQL): Promise<T[]> => {
    const result = (await exec.execute(query)) as unknown as [T[]];
    return result[0];
};

const numberOfQuery = async (exec: Executor, query: SQL): Promise<number> => {
    const [row] = await rowsOf<{ n: unknown }>(exec, query);
    return Number(row?.n ?? 0);
};

const pairsOf = async (exec: Executor, query: SQL): Promise<Array<[string, string]>> =>
    (await rowsOf<{ a: string; b: string }>(exec, query)).map((r) => [String(r.a), String(r.b)]);

const toMs = (value: unknown): number => (value instanceof Date ? value.getTime() : new Date(`${String(value).replace(' ', 'T')}Z`).getTime());

/* ------------------------------------------------------------------ the area */

export const usersArea: CopyArea = {
    name: 'users',
    tables: [users, userAddresses, userWishlist, userBackupCodes, cartItems, otps, passwordResets, tokenBlacklist],
    collections: ['users', 'otps', 'passwordresets', 'tokenblacklists'],

    async copy({ source, writer, issues }) {
        const guard = new UniqueGuard();
        for await (const doc of source.documents('users')) {
            const rows = userDocumentRows(doc, issues, guard);
            // Parent first: the writer flushes tables in the order they were first used
            await writer.add(users, rows.user);
            await writer.addAll(userAddresses, rows.addresses);
            await writer.addAll(userWishlist, rows.wishlist);
            await writer.addAll(userBackupCodes, rows.backupCodes);
            await writer.addAll(cartItems, rows.cart);
        }
        for await (const doc of source.documents('otps')) await writer.add(otps, otpRow(doc, issues, guard));
        for await (const doc of source.documents('passwordresets')) await writer.add(passwordResets, passwordResetRow(doc, issues));
        for await (const doc of source.documents('tokenblacklists')) await writer.add(tokenBlacklist, tokenBlacklistRow(doc, issues));
    },

    async verify({ source, exec }) {
        const e = await expectationFromMongo(source);
        const n = (query: SQL) => numberOfQuery(exec, query);

        const created = (await rowsOf<{ id: string; created_at: unknown }>(exec, sql`SELECT id, created_at FROM users`))
            .map((r) => `${r.id}@${toMs(r.created_at)}`)
            .sort();
        const addressOrder = groupLines(await pairsOf(exec, sql`SELECT user_id AS a, id AS b FROM user_addresses ORDER BY user_id, position`));
        const wishlistOrder = groupLines(await pairsOf(exec, sql`SELECT user_id AS a, product_id AS b FROM user_wishlist ORDER BY user_id, seq`));
        const resetUsers = (await pairsOf(exec, sql`SELECT id AS a, user_id AS b FROM password_resets`)).map(([a, b]) => `${a}>${b}`).sort();

        const checks: Check[] = [
            { name: 'users: accounts', expected: e.users, actual: await n(sql`SELECT COUNT(*) AS n FROM users`) },
            { name: 'users: with an email', expected: e.withEmail, actual: await n(sql`SELECT COUNT(email) AS n FROM users`) },
            { name: 'users: with a login mobile', expected: e.withMobile, actual: await n(sql`SELECT COUNT(mobile) AS n FROM users`) },
            { name: 'users: with a password', expected: e.withPassword, actual: await n(sql`SELECT COUNT(password) AS n FROM users`) },
            { name: 'users: admins', expected: e.admins, actual: await n(sql`SELECT COUNT(*) AS n FROM users WHERE role = 'admin'`) },
            { name: 'users: 2FA enabled', expected: e.twoFactorEnabled, actual: await n(sql`SELECT COUNT(*) AS n FROM users WHERE two_factor_enabled`) },
            { name: 'users: email verified', expected: e.emailVerified, actual: await n(sql`SELECT COUNT(*) AS n FROM users WHERE email_verified`) },
            { name: 'users: sum of token versions', expected: e.tokenVersionSum, actual: await n(sql`SELECT COALESCE(SUM(token_version), 0) AS n FROM users`) },
            { name: 'users: ids and created times', expected: e.userCreated, actual: fingerprint(created) },
            { name: 'user_addresses: addresses', expected: e.addresses, actual: await n(sql`SELECT COUNT(*) AS n FROM user_addresses`) },
            { name: 'user_addresses: defaults', expected: e.defaultAddresses, actual: await n(sql`SELECT COUNT(*) AS n FROM user_addresses WHERE is_default`) },
            { name: 'user_addresses: ids in list order', expected: e.addressOrder, actual: fingerprint(addressOrder) },
            { name: 'user_wishlist: saved products', expected: e.wishlist, actual: await n(sql`SELECT COUNT(*) AS n FROM user_wishlist`) },
            { name: 'user_wishlist: list order', expected: e.wishlistOrder, actual: fingerprint(wishlistOrder) },
            { name: 'user_backup_codes: codes', expected: e.backupCodes, actual: await n(sql`SELECT COUNT(*) AS n FROM user_backup_codes`) },
            { name: 'user_backup_codes: used', expected: e.usedBackupCodes, actual: await n(sql`SELECT COUNT(*) AS n FROM user_backup_codes WHERE used`) },
            { name: 'cart_items: lines', expected: e.cartLines, actual: await n(sql`SELECT COUNT(*) AS n FROM cart_items`) },
            { name: 'cart_items: units', expected: e.cartUnits, actual: await n(sql`SELECT COALESCE(SUM(quantity), 0) AS n FROM cart_items`) },
            { name: 'cart_items: shoppers', expected: e.cartShoppers, actual: await n(sql`SELECT COUNT(DISTINCT user_id) AS n FROM cart_items`) },
            { name: 'otps: codes', expected: e.otps, actual: await n(sql`SELECT COUNT(*) AS n FROM otps`) },
            { name: 'password_resets: links', expected: e.passwordResets, actual: await n(sql`SELECT COUNT(*) AS n FROM password_resets`) },
            { name: 'password_resets: owners', expected: e.passwordResetUsers, actual: fingerprint(resetUsers) },
            { name: 'token_blacklist: tokens', expected: e.tokens, actual: await n(sql`SELECT COUNT(*) AS n FROM token_blacklist`) },
        ];
        return checks;
    },
};
