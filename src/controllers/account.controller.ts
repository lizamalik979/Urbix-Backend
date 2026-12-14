import { ApiError } from "../utils/ApiError.js"
import { ApiResponse } from "../utils/ApiResponse.js"
import { asyncHandler } from "../utils/asyncHandler.js"
import { Product } from "../models/product.model.js"
import { User, MAX_ADDRESSES, MAX_WISHLIST, type UserDocument } from "../models/user.model.js"
import type { Request } from "express"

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
 */

const ADDRESS_FIELDS = ['label', 'firstName', 'lastName', 'phone', 'street', 'city', 'state', 'zipcode', 'country'] as const

const currentUser = async (req: Request, fields: string): Promise<UserDocument> => {
    const user = await User.findById(req.user?.id).select(fields)
    if (!user) throw new ApiError(404, "User not found")
    return user
}

/* ------------------------------------------------------------------ wishlist */

const wishlistIds = (user: UserDocument): string[] => user.wishlist.map((id) => String(id)).reverse()

const getWishlist = asyncHandler(async (req, res) => {
    const user = await currentUser(req, "wishlist")
    await user.populate("wishlist")
    // Products deleted since they were saved come back as null
    const products = (user.wishlist as unknown[]).filter((p) => p !== null).reverse()
    res.status(200).json(new ApiResponse(200, products, "Wishlist fetched"))
})

const getWishlistIds = asyncHandler(async (req, res) => {
    const user = await currentUser(req, "wishlist")
    res.status(200).json(new ApiResponse(200, wishlistIds(user), "Wishlist fetched"))
})

const addToWishlist = asyncHandler(async (req, res) => {
    const { productId } = req.body as { productId: string }
    if (!(await Product.exists({ _id: productId }))) throw new ApiError(404, "Product not found")

    const user = await currentUser(req, "wishlist")
    const saved = user.wishlist.some((id) => String(id) === productId)
    if (!saved && user.wishlist.length >= MAX_WISHLIST) {
        throw new ApiError(400, `Your wishlist can hold up to ${MAX_WISHLIST} products. Remove some to save more.`)
    }

    const updated = await User.findByIdAndUpdate(
        user._id,
        { $addToSet: { wishlist: productId } },
        { returnDocument: 'after', projection: { wishlist: 1 } }
    )
    res.status(200).json(new ApiResponse(200, wishlistIds(updated ?? user), "Saved to your wishlist"))
})

const removeFromWishlist = asyncHandler(async (req, res) => {
    const { productId } = req.body as { productId: string }
    const updated = await User.findByIdAndUpdate(
        req.user?.id,
        { $pull: { wishlist: productId } },
        { returnDocument: 'after', projection: { wishlist: 1 } }
    )
    if (!updated) throw new ApiError(404, "User not found")
    res.status(200).json(new ApiResponse(200, wishlistIds(updated), "Removed from your wishlist"))
})

/* ------------------------------------------------------------- address book */

type AddressDoc = UserDocument['addresses'][number]

const serializeAddresses = (user: UserDocument) =>
    [...user.addresses]
        .sort((a, b) => Number(b.isDefault) - Number(a.isDefault))
        .map((a: AddressDoc) => ({
            id: String(a._id),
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

const findAddress = (user: UserDocument, addressId: string): AddressDoc => {
    const address = user.addresses.id(addressId)
    if (!address) throw new ApiError(404, "That address isn't in your address book any more")
    return address
}

const makeDefault = (user: UserDocument, address: AddressDoc) => {
    for (const a of user.addresses) a.isDefault = a === address
}

// Only the address book changes here: don't re-validate unrelated (possibly legacy) fields of the user
const saveAddresses = (user: UserDocument) => user.save({ validateModifiedOnly: true })

const getAddresses = asyncHandler(async (req, res) => {
    const user = await currentUser(req, "addresses")
    res.status(200).json(new ApiResponse(200, serializeAddresses(user), "Addresses fetched"))
})

const addAddress = asyncHandler(async (req, res) => {
    const user = await currentUser(req, "addresses")
    if (user.addresses.length >= MAX_ADDRESSES) {
        throw new ApiError(400, `You can save up to ${MAX_ADDRESSES} addresses. Delete one to add another.`)
    }
    const fields = Object.fromEntries(ADDRESS_FIELDS.map((f) => [f, req.body[f]]))
    user.addresses.push({ ...fields, isDefault: false })
    const added = user.addresses[user.addresses.length - 1]
    // The first address is always the default
    if (req.body.isDefault === true || user.addresses.length === 1) makeDefault(user, added)
    await saveAddresses(user)
    res.status(201).json(new ApiResponse(201, serializeAddresses(user), "Address saved"))
})

const updateAddress = asyncHandler(async (req, res) => {
    const user = await currentUser(req, "addresses")
    const address = findAddress(user, req.body.addressId)
    for (const f of ADDRESS_FIELDS) address.set(f, req.body[f])
    // Unticking "default" doesn't leave the book without one: choose another address as default instead
    if (req.body.isDefault === true) makeDefault(user, address)
    await saveAddresses(user)
    res.status(200).json(new ApiResponse(200, serializeAddresses(user), "Address updated"))
})

const deleteAddress = asyncHandler(async (req, res) => {
    const user = await currentUser(req, "addresses")
    const address = findAddress(user, req.body.addressId)
    const wasDefault = address.isDefault
    address.deleteOne()
    if (wasDefault && user.addresses.length > 0) makeDefault(user, user.addresses[0])
    await saveAddresses(user)
    res.status(200).json(new ApiResponse(200, serializeAddresses(user), "Address deleted"))
})

const setDefaultAddress = asyncHandler(async (req, res) => {
    const user = await currentUser(req, "addresses")
    makeDefault(user, findAddress(user, req.body.addressId))
    await saveAddresses(user)
    res.status(200).json(new ApiResponse(200, serializeAddresses(user), "Default address updated"))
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
