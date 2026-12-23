import { ApiResponse } from "../utils/ApiResponse.js"
import { ApiError } from "../utils/ApiError.js"
import { asyncHandler } from "../utils/asyncHandler.js"
import { getAvailableStock, getVariantLabelError, type StockProduct } from "../utils/variantPricing.js"
import { and, eq, sql } from "drizzle-orm"
import { db } from "../db/pool.js"
import { isValidId } from "../db/ids.js"
import { affectedRows, withTransaction } from "../db/tx.js"
import { users } from "../db/schema/users.js"
import { cartItems } from "../db/schema/commerce.js"
import { products } from "../db/schema/products.js"
import { loadCart } from "../repositories/users.js"

/*
 * The shopper's cart: one cart_items row per product and option label. Responses keep the old cartData shape,
 * { [productId]: { [label]: quantity } }, in the order lines were first added.
 */

// What the stock and option checks read (JSON columns hold the old document shapes)
const cartProductColumns = {
    _id: products._id,
    name: products.name,
    price: products.price,
    discount: products.discount,
    image: products.image,
    attributes: products.attributes,
    sizes: products.sizes,
    variantPrices: products.variantPrices,
    variantImages: products.variantImages,
    variants: products.variants,
    stock: products.stock,
    sizeStock: products.sizeStock,
}

// `sizes` is untyped in the schema (legacy apparel sizes: strings)
const findProduct = async (productId: string): Promise<StockProduct | null> => {
    const [product] = await db.select(cartProductColumns).from(products).where(eq(products._id, productId)).limit(1)
    return (product ?? null) as StockProduct | null
}

// Labels must be a real option of the product (and, as before, never contain '.' or start with '$')
const assertValidVariant = (product: StockProduct, label: unknown) => {
    const error = getVariantLabelError(product, label);
    if (error) throw new ApiError(400, error);
};

const USER_NOT_FOUND = "User not found";

// Add one unit to the cart. The shopper's row is locked while the quantity is checked and written, so concurrent
// clicks can't add more than the stock allows.
const addToCart = asyncHandler(async (req, res) => {
    // Enforce role: Only buyers (customers) can have a shopping cart
    if (req.user?.role !== 'user') {
        throw new ApiError(403, "Admins do not participate in consumer shopping carts");
    }

    // Enforce ownership: Cart belongs strictly to the authenticated buyer
    const userId = req.user.id;
    const { itemId, size } = req.body;

    if (!itemId || !size) {
        throw new ApiError(400, "Missing required cart parameters (itemId, size)");
    }

    if (!isValidId(itemId)) {
        throw new ApiError(400, "Invalid product");
    }
    const productId = itemId.toLowerCase();

    // Verify product exists, the option is real, and live inventory covers one more unit
    const product = await findProduct(productId);
    if (!product) {
        throw new ApiError(404, "Product not found");
    }
    assertValidVariant(product, size);

    const availableStock = getAvailableStock(product, size);
    if (availableStock <= 0) {
        throw new ApiError(400, "This piece is currently out of stock");
    }

    // Touching the shopper's row locks it until commit (and bumps updatedAt, as the old update did)
    const cartData = await withTransaction(async (tx) => {
        const touched = await tx.update(users).set({ updatedAt: new Date() }).where(eq(users._id, userId));
        if (affectedRows(touched) !== 1) {
            throw new ApiError(404, USER_NOT_FOUND);
        }
        const [line] = await tx
            .select({ quantity: cartItems.quantity })
            .from(cartItems)
            .where(and(eq(cartItems.userId, userId), eq(cartItems.productId, productId), eq(cartItems.label, size)));
        const inCart = line?.quantity ?? 0;
        if (inCart + 1 > availableStock) {
            throw new ApiError(400, `Only ${availableStock} available — you already have ${inCart} in your bag`);
        }
        await tx
            .insert(cartItems)
            .values({ userId, productId, label: size, quantity: 1 })
            .onDuplicateKeyUpdate({ set: { quantity: sql`${cartItems.quantity} + 1` } });
        return loadCart(tx, userId);
    });

    res.status(200).json(
        new ApiResponse(200, cartData, "Added To Cart")
    );
});

// Set a line's quantity (0 or less removes it)
const updateCart = asyncHandler(async (req, res) => {
    // Enforce role: Only buyers (customers) can have a shopping cart
    if (req.user?.role !== 'user') {
        throw new ApiError(403, "Admins do not participate in consumer shopping carts");
    }

    // Enforce ownership: Cart belongs strictly to the authenticated buyer
    const userId = req.user.id;
    const { itemId, size } = req.body;

    if (!itemId || !size || req.body.quantity === undefined || !Number.isFinite(Number(req.body.quantity))) {
        throw new ApiError(400, "Missing required cart parameters (itemId, size, quantity)");
    }
    if (!isValidId(itemId) || typeof size !== 'string' || size.includes('.') || size.startsWith('$')) {
        throw new ApiError(400, "Invalid cart item");
    }
    const productId = itemId.toLowerCase();
    const quantity = Math.floor(Number(req.body.quantity));

    if (quantity > 0) {
        const product = await findProduct(productId);
        if (!product) {
            throw new ApiError(404, "Product not found");
        }
        assertValidVariant(product, size);
        const availableStock = getAvailableStock(product, size);
        if (quantity > availableStock) {
            throw new ApiError(400, `Cannot request ${quantity} units. Only ${availableStock} available in stock.`);
        }
    }

    // Touching the shopper's row locks it until commit (and bumps updatedAt, as the old update did)
    const cartData = await withTransaction(async (tx) => {
        const touched = await tx.update(users).set({ updatedAt: new Date() }).where(eq(users._id, userId));
        if (affectedRows(touched) !== 1) {
            throw new ApiError(404, USER_NOT_FOUND);
        }
        const line = and(eq(cartItems.userId, userId), eq(cartItems.productId, productId), eq(cartItems.label, size));
        if (quantity <= 0) {
            // If quantity is 0 or less, remove the line
            await tx.delete(cartItems).where(line);
        } else {
            // A line already in the cart keeps its place
            await tx
                .insert(cartItems)
                .values({ userId, productId, label: size, quantity })
                .onDuplicateKeyUpdate({ set: { quantity } });
        }
        return loadCart(tx, userId);
    });

    res.status(200).json(
        new ApiResponse(200, cartData, "Cart Updated")
    );
});

const getUserCart = asyncHandler(async (req, res) => {
    // Enforce role: Only buyers (customers) can have a shopping cart
    if (req.user?.role !== 'user') {
        throw new ApiError(403, "Admins do not participate in consumer shopping carts");
    }

    // Enforce ownership: Cart belongs strictly to the authenticated buyer
    const userId = req.user.id;

    const cartData = await loadCart(db, userId);

    res.status(200).json(
        new ApiResponse(200, cartData, "Cart Data Fetched Successfully")
    );
});

export {
    addToCart,
    updateCart,
    getUserCart
}
