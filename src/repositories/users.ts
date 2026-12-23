/**
 * Users area: how accounts, their address books, wishlists and carts are read back in the JSON shape the
 * Mongoose User documents had (storefront and admin panel depend on it).
 */
import { asc, eq, inArray } from 'drizzle-orm';
import type { Executor } from '../db/tx.js';
import { users, userAddresses, userWishlist, type UserAddressRow, type UserRow } from '../db/schema/users.js';
import { cartItems } from '../db/schema/commerce.js';
import { products } from '../db/schema/products.js';

/** `LIKE '%text%'` for a case-insensitive column, with the wildcards % and _ (and the escape \) escaped. */
export const containsPattern = (text: string): string => `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/**
 * The account fields that may be shown (the old SAFE_USER_FIELDS: no password, 2FA secrets, backup codes,
 * last 2FA step or token version), in the old document's field order.
 */
export const safeUserColumns = {
    _id: users._id,
    name: users.name,
    email: users.email,
    emailVerified: users.emailVerified,
    role: users.role,
    phone: users.phone,
    mobile: users.mobile,
    pincode: users.pincode,
    whatsappOptIn: users.whatsappOptIn,
    twoFactorEnabled: users.twoFactorEnabled,
    createdAt: users.createdAt,
    updatedAt: users.updatedAt,
};

export type SafeUserRow = Pick<
    UserRow,
    '_id' | 'name' | 'email' | 'emailVerified' | 'role' | 'phone' | 'mobile' | 'pincode' | 'whatsappOptIn' | 'twoFactorEnabled' | 'createdAt' | 'updatedAt'
>;

/** { [productId]: { [label]: quantity } }, products and labels in the order they were first added. */
export type CartData = Record<string, Record<string, number>>;

/** A saved address as it was embedded in the user document (with its own _id). */
export const addressDocument = (a: UserAddressRow) => {
    const out: Record<string, unknown> = {
        _id: a._id,
        label: a.label,
        firstName: a.firstName,
        lastName: a.lastName,
        phone: a.phone,
        street: a.street,
        city: a.city,
        state: a.state,
        zipcode: a.zipcode,
        country: a.country,
        isDefault: a.isDefault,
    };
    // Older addresses have no timestamps (they had none in MongoDB either)
    if (a.createdAt) out.createdAt = a.createdAt;
    if (a.updatedAt) out.updatedAt = a.updatedAt;
    return out;
};

/** Builds cartData from cart lines given in `seq` order. */
export const cartDataOf = (lines: Array<{ productId: string; label: string; quantity: number }>): CartData => {
    const cart: CartData = {};
    for (const line of lines) {
        (cart[line.productId] ??= {})[line.label] = line.quantity;
    }
    return cart;
};

/** The cart of one account. */
export const loadCart = async (exec: Executor, userId: string): Promise<CartData> => {
    const lines = await exec
        .select({ productId: cartItems.productId, label: cartItems.label, quantity: cartItems.quantity })
        .from(cartItems)
        .where(eq(cartItems.userId, userId))
        .orderBy(asc(cartItems.seq));
    return cartDataOf(lines);
};

/** The user document's JSON without the hidden fields. Absent email / mobile / pincode are left out, as before. */
const userDocument = (
    row: SafeUserRow,
    lists: { cartData?: CartData; wishlist: string[]; addresses: Array<Record<string, unknown>> },
): Record<string, unknown> => {
    const out: Record<string, unknown> = { _id: row._id, name: row.name };
    if (row.email !== null) out.email = row.email;
    out.emailVerified = row.emailVerified;
    out.role = row.role;
    out.phone = row.phone;
    if (row.mobile !== null) out.mobile = row.mobile;
    if (row.pincode !== null) out.pincode = row.pincode;
    out.whatsappOptIn = row.whatsappOptIn;
    if (lists.cartData) out.cartData = lists.cartData;
    out.wishlist = lists.wishlist;
    out.addresses = lists.addresses;
    out.twoFactorEnabled = row.twoFactorEnabled;
    out.createdAt = row.createdAt;
    out.updatedAt = row.updatedAt;
    return out;
};

/**
 * Accounts as the API returned them (select('-password -twoFactor… -tokenVersion')), with their wishlist ids
 * and address book, and their cart unless `withCart` is false (the admin list left cartData out). Child rows for
 * all the accounts are loaded with one query per table. Keeps the order of `rows`.
 */
export const safeUserDocuments = async (
    exec: Executor,
    rows: SafeUserRow[],
    { withCart = true }: { withCart?: boolean } = {},
): Promise<Array<Record<string, unknown>>> => {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r._id);
    const [addressRows, wishlistRows, cartRows] = await Promise.all([
        exec.select().from(userAddresses).where(inArray(userAddresses.userId, ids)).orderBy(asc(userAddresses.userId), asc(userAddresses.position)),
        exec
            .select({ userId: userWishlist.userId, productId: userWishlist.productId })
            .from(userWishlist)
            .where(inArray(userWishlist.userId, ids))
            .orderBy(asc(userWishlist.seq)),
        withCart
            ? exec
                .select({ userId: cartItems.userId, productId: cartItems.productId, label: cartItems.label, quantity: cartItems.quantity })
                .from(cartItems)
                .where(inArray(cartItems.userId, ids))
                .orderBy(asc(cartItems.seq))
            : Promise.resolve([]),
    ]);

    const group = <T extends { userId: string }>(list: T[]) => {
        const map = new Map<string, T[]>();
        for (const item of list) {
            const bucket = map.get(item.userId);
            if (bucket) bucket.push(item);
            else map.set(item.userId, [item]);
        }
        return map;
    };
    const addresses = group(addressRows);
    const wishlists = group(wishlistRows);
    const carts = group(cartRows);

    return rows.map((row) =>
        userDocument(row, {
            cartData: withCart ? cartDataOf(carts.get(row._id) ?? []) : undefined,
            wishlist: (wishlists.get(row._id) ?? []).map((w) => w.productId),
            addresses: (addresses.get(row._id) ?? []).map(addressDocument),
        }),
    );
};

/** One account without the hidden fields (cart included), or null. */
export const loadSafeUser = async (exec: Executor, userId: string): Promise<Record<string, unknown> | null> => {
    const [row] = await exec.select(safeUserColumns).from(users).where(eq(users._id, userId)).limit(1);
    if (!row) return null;
    const [doc] = await safeUserDocuments(exec, [row]);
    return doc;
};

/**
 * Product fields as the Product document returned them (the derived search columns are never sent), in the old
 * document's field order. JSON columns already hold the API shape.
 */
export const productDocumentColumns = {
    _id: products._id,
    name: products.name,
    description: products.description,
    price: products.price,
    image: products.image,
    category: products.category,
    subCategory: products.subCategory,
    attributes: products.attributes,
    variantImages: products.variantImages,
    variantPrices: products.variantPrices,
    variants: products.variants,
    specifications: products.specifications,
    sizes: products.sizes,
    stock: products.stock,
    sizeStock: products.sizeStock,
    bestseller: products.bestseller,
    date: products.date,
    discount: products.discount,
    ratingAverage: products.ratingAverage,
    ratingCount: products.ratingCount,
    createdAt: products.createdAt,
    updatedAt: products.updatedAt,
};
