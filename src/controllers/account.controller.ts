import { ApiError } from "../utils/ApiError.js"
import { ApiResponse } from "../utils/ApiResponse.js"
import { asyncHandler } from "../utils/asyncHandler.js"
import { and, asc, count, desc, eq, gt, ne, sql } from "drizzle-orm"
import type { Request } from "express"
import { db } from "../db/pool.js"
import { newId } from "../db/ids.js"
import { affectedRows, withTransaction, type Executor, type Tx } from "../db/tx.js"
import { users, userAddresses, userWishlist, type UserAddressRow } from "../db/schema/users.js"
import { products } from "../db/schema/products.js"
import { MAX_ADDRESSES, MAX_WISHLIST } from "../domain/users.js"
import { productDocumentColumns } from "../repositories/users.js"

/*
 * The signed-in shopper's own wishlist and address book (storefront "My account"). Bodies are checked by
 * middlewares/schemas.ts first. Every route acts on req.user only, so there is no ownership check to make.
 *
 *   GET  /user/wishlist           Product[]  newest saved first (deleted products left out)
 *   GET  /user/wishlist/ids       string[]   product ids, for the hearts on product cards
 *   POST /user/wishlist/add       { productId }  → string[]
 *   POST /user/wishlist/remove    { productId }  → string[]
 *
 *   GET  /user/addresses          SavedAddress[]  default first
 *   POST /user/addresses/add      address fields  → SavedAddress[]
 *   POST /user/addresses/update   { addressId, ...address fields }  → SavedAddress[]
 *   POST /user/addresses/delete   { addressId }  → SavedAddress[]
 *   POST /user/addresses/default  { addressId }  → SavedAddress[]
 *
 * Changes run in a transaction that first locks the account row (and bumps its updatedAt, as the old document
 * update did), so concurrent requests of one shopper apply one after the other and the limits hold.
 */

const ADDRESS_FIELDS = ['label', 'firstName', 'lastName', 'phone', 'street', 'city', 'state', 'zipcode', 'country'] as const

const USER_NOT_FOUND = "User not found"

const currentUserId = (req: Request): string => {
    const id = req.user?.id
    if (!id) throw new ApiError(404, USER_NOT_FOUND)
    return id
}

/** Locks the account row for the rest of the transaction; 404 when the account is gone. */
const lockUser = async (tx: Tx, userId: string): Promise<void> => {
    const touched = await tx.update(users).set({ updatedAt: new Date() }).where(eq(users._id, userId))
    if (affectedRows(touched) !== 1) throw new ApiError(404, USER_NOT_FOUND)
}

const assertUserExists = async (userId: string): Promise<void> => {
    const [row] = await db.select({ id: users._id }).from(users).where(eq(users._id, userId)).limit(1)
    if (!row) throw new ApiError(404, USER_NOT_FOUND)
}

/* ------------------------------------------------------------------ wishlist */

/** Saved product ids, newest saved first. */
const wishlistIds = async (exec: Executor, userId: string): Promise<string[]> => {
    const rows = await exec
        .select({ productId: userWishlist.productId })
        .from(userWishlist)
        .where(eq(userWishlist.userId, userId))
        .orderBy(desc(userWishlist.seq))
    return rows.map((r) => r.productId)
}

const getWishlist = asyncHandler(async (req, res) => {
    const userId = currentUserId(req)
    await assertUserExists(userId)
    // Products deleted since they were saved are left out (the inner join drops them)
    const list = await db
        .select(productDocumentColumns)
        .from(userWishlist)
        .innerJoin(products, eq(products._id, userWishlist.productId))
        .where(eq(userWishlist.userId, userId))
        .orderBy(desc(userWishlist.seq))
    res.status(200).json(new ApiResponse(200, list, "Wishlist fetched"))
})

const getWishlistIds = asyncHandler(async (req, res) => {
    const userId = currentUserId(req)
    await assertUserExists(userId)
    res.status(200).json(new ApiResponse(200, await wishlistIds(db, userId), "Wishlist fetched"))
})

const addToWishlist = asyncHandler(async (req, res) => {
    const { productId } = req.body as { productId: string }
    const userId = currentUserId(req)
    const [product] = await db.select({ id: products._id }).from(products).where(eq(products._id, productId)).limit(1)
    if (!product) throw new ApiError(404, "Product not found")

    const ids = await withTransaction(async (tx) => {
        await lockUser(tx, userId)
        const [saved] = await tx
            .select({ seq: userWishlist.seq })
            .from(userWishlist)
            .where(and(eq(userWishlist.userId, userId), eq(userWishlist.productId, productId)))
        if (!saved) {
            const [{ n }] = await tx.select({ n: count() }).from(userWishlist).where(eq(userWishlist.userId, userId))
            if (Number(n) >= MAX_WISHLIST) {
                throw new ApiError(400, `Your wishlist can hold up to ${MAX_WISHLIST} products. Remove some to save more.`)
            }
            // Saving a product twice keeps it where it was ($addToSet)
            await tx.insert(userWishlist).values({ userId, productId })
        }
        return wishlistIds(tx, userId)
    })
    res.status(200).json(new ApiResponse(200, ids, "Saved to your wishlist"))
})

const removeFromWishlist = asyncHandler(async (req, res) => {
    const { productId } = req.body as { productId: string }
    const userId = currentUserId(req)
    const ids = await withTransaction(async (tx) => {
        await lockUser(tx, userId)
        await tx.delete(userWishlist).where(and(eq(userWishlist.userId, userId), eq(userWishlist.productId, productId)))
        return wishlistIds(tx, userId)
    })
    res.status(200).json(new ApiResponse(200, ids, "Removed from your wishlist"))
})

/* ------------------------------------------------------------- address book */

const loadAddresses = (exec: Executor, userId: string): Promise<UserAddressRow[]> =>
    exec.select().from(userAddresses).where(eq(userAddresses.userId, userId)).orderBy(asc(userAddresses.position))

/** Default first, then in book order. */
const serializeAddresses = (addresses: UserAddressRow[]) =>
    [...addresses]
        .sort((a, b) => Number(b.isDefault) - Number(a.isDefault))
        .map((a) => ({
            id: a._id,
            label: a.label,
            firstName: a.firstName,
            lastName: a.lastName ?? '',
            phone: a.phone,
            street: a.street,
            city: a.city,
            state: a.state,
            zipcode: a.zipcode,
            country: a.country || 'India',
            isDefault: a.isDefault === true
        }))

const findAddress = async (tx: Tx, userId: string, addressId: string): Promise<UserAddressRow> => {
    const [address] = await tx
        .select()
        .from(userAddresses)
        .where(and(eq(userAddresses._id, addressId), eq(userAddresses.userId, userId)))
    if (!address) throw new ApiError(404, "That address isn't in your address book any more")
    return address
}

/** Makes `addressId` the only default address (only rows whose flag changes are written). */
const makeDefault = async (tx: Tx, userId: string, addressId: string): Promise<void> => {
    const isTarget = sql`(${userAddresses._id} = ${addressId})`
    await tx
        .update(userAddresses)
        .set({ isDefault: sql`${isTarget}` })
        .where(and(eq(userAddresses.userId, userId), ne(userAddresses.isDefault, isTarget)))
}

const addressFields = (body: Record<string, unknown>) =>
    Object.fromEntries(ADDRESS_FIELDS.map((f) => [f, body[f]])) as Pick<UserAddressRow, (typeof ADDRESS_FIELDS)[number]>

/** Runs `change` with the account locked and answers with the address book afterwards. */
const changeAddresses = (userId: string, change: (tx: Tx) => Promise<void>) =>
    withTransaction(async (tx) => {
        await lockUser(tx, userId)
        await change(tx)
        return serializeAddresses(await loadAddresses(tx, userId))
    })

const getAddresses = asyncHandler(async (req, res) => {
    const userId = currentUserId(req)
    await assertUserExists(userId)
    res.status(200).json(new ApiResponse(200, serializeAddresses(await loadAddresses(db, userId)), "Addresses fetched"))
})

const addAddress = asyncHandler(async (req, res) => {
    const userId = currentUserId(req)
    const list = await changeAddresses(userId, async (tx) => {
        const [{ n, last }] = await tx
            .select({ n: count(), last: sql<number | null>`MAX(${userAddresses.position})` })
            .from(userAddresses)
            .where(eq(userAddresses.userId, userId))
        const existing = Number(n)
        if (existing >= MAX_ADDRESSES) {
            throw new ApiError(400, `You can save up to ${MAX_ADDRESSES} addresses. Delete one to add another.`)
        }
        const id = newId()
        await tx
            .insert(userAddresses)
            .values({ _id: id, userId, position: last === null ? 0 : Number(last) + 1, ...addressFields(req.body), isDefault: false })
        // The first address is always the default
        if (req.body.isDefault === true || existing === 0) await makeDefault(tx, userId, id)
    })
    res.status(201).json(new ApiResponse(201, list, "Address saved"))
})

const updateAddress = asyncHandler(async (req, res) => {
    const userId = currentUserId(req)
    const list = await changeAddresses(userId, async (tx) => {
        const address = await findAddress(tx, userId, req.body.addressId)
        await tx.update(userAddresses).set(addressFields(req.body)).where(eq(userAddresses._id, address._id))
        // Unticking "default" doesn't leave the book without one: choose another address as default instead
        if (req.body.isDefault === true) await makeDefault(tx, userId, address._id)
    })
    res.status(200).json(new ApiResponse(200, list, "Address updated"))
})

const deleteAddress = asyncHandler(async (req, res) => {
    const userId = currentUserId(req)
    const list = await changeAddresses(userId, async (tx) => {
        const address = await findAddress(tx, userId, req.body.addressId)
        await tx.delete(userAddresses).where(eq(userAddresses._id, address._id))
        // Keep positions 0..n-1 in book order
        await tx
            .update(userAddresses)
            .set({ position: sql`${userAddresses.position} - 1` })
            .where(and(eq(userAddresses.userId, userId), gt(userAddresses.position, address.position)))
        if (address.isDefault) {
            // The first address left becomes the default
            const [first] = await tx
                .select({ id: userAddresses._id })
                .from(userAddresses)
                .where(eq(userAddresses.userId, userId))
                .orderBy(asc(userAddresses.position))
                .limit(1)
            if (first) await makeDefault(tx, userId, first.id)
        }
    })
    res.status(200).json(new ApiResponse(200, list, "Address deleted"))
})

const setDefaultAddress = asyncHandler(async (req, res) => {
    const userId = currentUserId(req)
    const list = await changeAddresses(userId, async (tx) => {
        const address = await findAddress(tx, userId, req.body.addressId)
        await makeDefault(tx, userId, address._id)
    })
    res.status(200).json(new ApiResponse(200, list, "Default address updated"))
})

export {
    getWishlist,
    getWishlistIds,
    addToWishlist,
    removeFromWishlist,
    getAddresses,
    addAddress,
    updateAddress,
    deleteAddress,
    setDefaultAddress
}
