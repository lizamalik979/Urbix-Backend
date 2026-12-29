import crypto from 'crypto';
import { and, count, desc, eq, gt, gte, like, ne, or, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/pool.js';
import { asId, newId } from '../db/ids.js';
import { withTransaction, affectedRows, type Executor, type Tx } from '../db/tx.js';
import { reviews, type ReviewRow } from '../db/schema/catalog.js';
import { products, type ProductImage } from '../db/schema/products.js';
import { orders, orderItems } from '../db/schema/commerce.js';
import { users } from '../db/schema/users.js';
import { ApiResponse } from '../utils/ApiResponse.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { sendReviewApprovalEmail } from '../utils/mailService.js';
import { escapeHtml } from '../utils/escapeHtml.js';
import { getPagination, buildPagination } from '../utils/validate.js';
import { likeContains, selectRows } from '../repositories/catalog.js';
import { clearProductListCache } from '../services/productListCache.js';

// Email moderation links expire; the database stores only a hash of the token
const REVIEW_LINK_TTL_MS = Math.max(1, Number(process.env.REVIEW_LINK_TTL_DAYS) || 7) * 24 * 60 * 60 * 1000;
const hashToken = (token: string): string => crypto.createHash('sha256').update(String(token)).digest('hex');

/** A review row without its moderation token (never selected for clients). */
type SafeReview = Omit<ReviewRow, 'approvalToken' | 'approvalTokenExpiresAt'>;

const safeColumns = {
    _id: reviews._id,
    productId: reviews.productId,
    userId: reviews.userId,
    userName: reviews.userName,
    rating: reviews.rating,
    title: reviews.title,
    comment: reviews.comment,
    verifiedPurchase: reviews.verifiedPurchase,
    status: reviews.status,
    isApproved: reviews.isApproved,
    approvedBy: reviews.approvedBy,
    approvedByEmail: reviews.approvedByEmail,
    approvedAt: reviews.approvedAt,
    rejectionReason: reviews.rejectionReason,
    createdAt: reviews.createdAt,
    updatedAt: reviews.updatedAt
};

/**
 * A review as the API returned it. Unset optional fields (approvedBy, approvedAt) are left out, as MongoDB did;
 * `moderation: false` also leaves out who moderated it (the storefront's list excluded those).
 */
const reviewJson = (r: SafeReview, { moderation = true }: { moderation?: boolean } = {}) => ({
    _id: r._id,
    productId: r.productId,
    userId: r.userId,
    userName: r.userName,
    rating: r.rating,
    title: r.title,
    comment: r.comment,
    verifiedPurchase: r.verifiedPurchase,
    status: r.status,
    isApproved: r.isApproved,
    ...(moderation && r.approvedBy ? { approvedBy: r.approvedBy } : {}),
    ...(moderation ? { approvedByEmail: r.approvedByEmail } : {}),
    ...(r.approvedAt ? { approvedAt: r.approvedAt } : {}),
    rejectionReason: r.rejectionReason,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt
});

// Shown on the store and counted in the rating: approved by status or by the older isApproved flag
const isApprovedReview = (): SQL => or(eq(reviews.status, 'approved'), eq(reviews.isApproved, true))!;

const findSafeReview = async (exec: Executor, where: SQL, forUpdate = false): Promise<SafeReview | undefined> => {
    const query = exec.select(safeColumns).from(reviews).where(where).limit(1);
    const [row] = forUpdate ? await query.for('update') : await query;
    return row;
};

/**
 * Locks the product row. Every transaction that changes a review locks its product first, so rating
 * recalculations for one product run one after the other and none of them misses another's change.
 */
const lockProduct = (tx: Tx, productId: string) =>
    tx.select({ _id: products._id }).from(products).where(eq(products._id, productId)).for('update');

/**
 * The product's rating from its approved reviews (the old Review.calculateProductRating): count, and the
 * average rounded to one decimal (half up, like Math.round). Runs in the transaction that changed the review.
 */
const recalculateProductRating = async (tx: Tx, productId: string): Promise<void> => {
    const approved = sql`r.product_id = ${productId} AND (r.status = 'approved' OR r.is_approved = 1)`;
    await tx
        .update(products)
        .set({
            ratingCount: sql`(SELECT COUNT(*) FROM reviews r WHERE ${approved})`,
            ratingAverage: sql`COALESCE((SELECT FLOOR(AVG(r.rating) * 10 + 0.5) / 10 FROM reviews r WHERE ${approved}), 0)`
        })
        .where(eq(products._id, productId));
    // Product lists cache counts for 60 s (services/productListCache.ts); the old model hooks cleared them on every write
    clearProductListCache();
};

// A verified purchase: an order for this product that was paid for or delivered, and not cancelled
const hasVerifiedPurchase = async (userId: string, productId: string): Promise<boolean> => {
    const [row] = await db
        .select({ one: sql<number>`1` })
        .from(orders)
        .innerJoin(orderItems, eq(orderItems.orderId, orders._id))
        .where(and(
            eq(orders.userId, userId),
            eq(orderItems.productId, productId),
            ne(orders.fulfillmentStatus, 'Cancelled'),
            or(eq(orders.paymentStatus, 'Paid'), eq(orders.fulfillmentStatus, 'Delivered'))
        ))
        .limit(1);
    return !!row;
};


/**
 * Add or Update Product Review
 * Access: Authenticated Users (Buyers who purchased the item)
 * Default Status: 'pending' (Awaiting Admin Approval)
 */
export const addReview = asyncHandler(async (req, res) => {
    // Body is validated by the route (productId, rating 1-5, title <= 120, comment 3-2000 chars)
    const { productId, rating, title = '', comment } = req.body as { productId: string; rating: number; title?: string; comment: string };
    const userId = req.user!.id;

    const [product] = await db
        .select({ _id: products._id, name: products.name, image: products.image, category: products.category })
        .from(products)
        .where(eq(products._id, productId))
        .limit(1);
    if (!product) {
        throw new ApiError(404, "Product not found");
    }

    const [user] = await db.select({ name: users.name }).from(users).where(eq(users._id, userId)).limit(1);
    const reviewerName = user?.name || "Customer";

    const hasPurchased = await hasVerifiedPurchase(userId, productId);
    if (!hasPurchased) {
        throw new ApiError(
            403,
            "Access denied: Only customers who have placed an order for this product can submit a review."
        );
    }

    const approvalToken = crypto.randomBytes(32).toString('hex');
    const tokenFields = {
        approvalToken: hashToken(approvalToken),
        approvalTokenExpiresAt: new Date(Date.now() + REVIEW_LINK_TTL_MS)
    };
    // A new review, or the shopper's existing one for this product sent back to moderation
    const fields = {
        rating,
        title,
        comment,
        userName: reviewerName,
        verifiedPurchase: true,
        status: 'pending' as const,
        isApproved: false,
        rejectionReason: '',
        ...tokenFields
    };

    const review = await withTransaction(async (tx) => {
        await lockProduct(tx, productId);
        await tx
            .insert(reviews)
            .values({ _id: newId(), productId, userId, ...fields })
            .onDuplicateKeyUpdate({ set: fields });
        // An approved review sent back to moderation leaves the rating
        await recalculateProductRating(tx, productId);
        return (await findSafeReview(tx, and(eq(reviews.productId, productId), eq(reviews.userId, userId))!))!;
    });

    sendReviewApprovalEmail({
        review,
        product,
        approvalToken,
        adminEmail: process.env.ADMIN_EMAIL || 'admin@forever.com'
    }).catch(err => console.error("Error triggering review approval email:", err));

    return res.status(201).json(
        new ApiResponse(201, { review: reviewJson(review) }, "Review submitted successfully! It will be displayed once approved by the store admin.")
    );
});

/**
 * Email moderation links (GET /api/v1/review/mail-action?token=...&action=approve|reject)
 *
 * GET only shows a confirmation page with a button; the change happens on POST. Email security
 * scanners open links automatically, and with a GET that changed data they would approve or
 * reject reviews on their own. Tokens are single-use and expire after REVIEW_LINK_TTL_DAYS (7).
 */
const findReviewByToken = async (token: unknown): Promise<{ review: SafeReview; product: { _id: string; name: string } | null } | null> => {
    if (!token || typeof token !== 'string' || token.length > 200) return null;
    const [row] = await db
        .select({ review: safeColumns, productRowId: products._id, productName: products.name })
        .from(reviews)
        .leftJoin(products, eq(products._id, reviews.productId))
        .where(and(eq(reviews.approvalToken, hashToken(token)), gt(reviews.approvalTokenExpiresAt, new Date())))
        .limit(1);
    if (!row) return null;
    return {
        review: row.review,
        product: row.productRowId ? { _id: row.productRowId, name: row.productName ?? '' } : null
    };
};

const linkExpiredPage = () => renderResponseHtml({
    status: 'error',
    title: 'Link Expired or Already Used',
    message: 'This moderation link has expired or the review was already processed. Open the admin panel to moderate reviews.',
    adminUrl: process.env.ADMIN_URL || 'http://localhost:5174'
});

export const mailActionReview = asyncHandler(async (req, res) => {
    const { token, action } = req.query as { token?: string; action?: string };
    res.set('Cache-Control', 'no-store');
    res.set('Referrer-Policy', 'no-referrer');

    if (action !== 'approve' && action !== 'reject') {
        return res.status(400).send(renderResponseHtml({
            status: 'error',
            title: 'Invalid Action',
            message: 'Action must be either "approve" or "reject".'
        }));
    }

    const found = await findReviewByToken(token);
    if (!found) {
        return res.status(404).send(linkExpiredPage());
    }

    return res.status(200).send(renderConfirmHtml({ review: found.review, product: found.product, action, token: String(token) }));
});

export const mailActionReviewConfirm = asyncHandler(async (req, res) => {
    const { token, action } = req.body;
    res.set('Cache-Control', 'no-store');

    if (!['approve', 'reject'].includes(action)) {
        return res.status(400).send(renderResponseHtml({
            status: 'error',
            title: 'Invalid Action',
            message: 'Action must be either "approve" or "reject".'
        }));
    }

    const found = await findReviewByToken(token);
    if (!found) {
        return res.status(404).send(linkExpiredPage());
    }

    // Single use: clear the token in the same update that checks it
    const approve = action === 'approve';
    const updated = await withTransaction(async (tx) => {
        await lockProduct(tx, found.review.productId);
        const result = await tx
            .update(reviews)
            .set({
                status: approve ? 'approved' : 'rejected',
                isApproved: approve,
                approvedAt: new Date(),
                approvedByEmail: approve ? 'Approved via Email' : 'Rejected via Email',
                ...(approve && { rejectionReason: '' }),
                approvalToken: null,
                approvalTokenExpiresAt: null
            })
            .where(and(eq(reviews._id, found.review._id), eq(reviews.approvalToken, hashToken(token))));
        if (affectedRows(result) === 0) return null;
        await recalculateProductRating(tx, found.review.productId);
        return (await findSafeReview(tx, eq(reviews._id, found.review._id)))!;
    });
    if (!updated) {
        return res.status(404).send(linkExpiredPage());
    }

    const product = found.product;
    const productName = product?.name || 'Product';
    return res.status(200).send(renderResponseHtml({
        status: approve ? 'success' : 'rejected',
        title: approve ? 'Review Approved Successfully!' : 'Review Rejected',
        message: approve
            ? `The review by <strong>${escapeHtml(updated.userName)}</strong> for <strong>"${escapeHtml(productName)}"</strong> has been approved and is now live on the store front.`
            : `The review by <strong>${escapeHtml(updated.userName)}</strong> for <strong>"${escapeHtml(productName)}"</strong> has been marked as rejected and will not be displayed on the store.`,
        review: updated,
        product,
        frontendUrl: process.env.FRONTEND_URL || 'http://localhost:5173',
        adminUrl: process.env.ADMIN_URL || 'http://localhost:5174'
    }));
});

/**
 * Get Product Reviews with Aggregated Rating Breakdown
 * Access: Public (Returns ONLY approved reviews)
 */
export const getProductReviews = asyncHandler(async (req, res) => {
    const productId = asId(req.params.productId);

    if (!productId) {
        throw new ApiError(400, "Valid Product ID is required");
    }

    const { page, limit, skip } = getPagination(req.query, { defaultLimit: 10, maxLimit: 50 });
    const approved = and(eq(reviews.productId, productId), isApprovedReview());

    const [rows, grouped] = await Promise.all([
        db.select(safeColumns)
            .from(reviews)
            .where(approved)
            .orderBy(desc(reviews.createdAt), desc(reviews._id))
            .limit(limit)
            .offset(skip),
        // Per star (the rating rounded, half to even like $round): how many, and their sum for the average
        selectRows<{ star: number; n: number; total: number }>(db, sql`
            SELECT ROUND(rating) AS star, COUNT(*) AS n, SUM(rating) AS total
            FROM reviews
            WHERE product_id = ${productId} AND (status = 'approved' OR is_approved = 1)
            GROUP BY star`)
    ]);

    const breakdown: Record<number, number> = { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 };
    let totalReviews = 0;
    let ratingSum = 0;
    for (const row of grouped) {
        const star = Number(row.star);
        const n = Number(row.n);
        if (breakdown[star] !== undefined) breakdown[star] += n;
        totalReviews += n;
        ratingSum += Number(row.total);
    }

    const averageRating = totalReviews > 0 ? Math.round((ratingSum / totalReviews) * 10) / 10 : 0;
    const breakdownPercentages: Record<number, number> = {};
    for (let star = 1; star <= 5; star++) {
        breakdownPercentages[star] = totalReviews > 0 ? Math.round((breakdown[star] / totalReviews) * 100) : 0;
    }

    res.status(200).json(
        new ApiResponse(
            200,
            { reviews: rows.map((r) => reviewJson(r, { moderation: false })), stats: { totalReviews, averageRating, breakdown, breakdownPercentages } },
            "Product reviews fetched successfully",
            buildPagination(totalReviews, page, limit)
        )
    );
});

/** Lowest rating the homepage features. */
const FEATURED_MIN_RATING = 4;

/** "Priya Sharma" → "Priya S.": enough for the homepage without publishing the shopper's full name. */
const shortName = (name: string): string => {
    const parts = name.trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return 'Customer';
    return parts.length === 1 ? parts[0] : `${parts[0]} ${[...parts[parts.length - 1]][0].toUpperCase()}.`;
};

/** The first image's URL. Older products store images as `{ src }` objects instead of plain URLs. */
const firstImageUrl = (images: ProductImage[] | null): string | null => {
    const first = images?.[0];
    const url = typeof first === 'string' ? first : first?.src;
    return typeof url === 'string' && url ? url : null;
};

/**
 * The best approved reviews across all products (4 and 5 stars, highest rated first, then newest) for the homepage,
 * with the overall rating, which counts every approved review, low ones included.
 * Access: Public. Reviews of deleted products are left out of both the list and the stats (a card links to its product).
 */
export const getFeaturedReviews = asyncHandler(async (req, res) => {
    const { limit } = getPagination(req.query, { defaultLimit: 10, maxLimit: 20 });
    const approved = isApprovedReview();

    const [rows, [stats]] = await Promise.all([
        db.select({
            _id: reviews._id,
            userName: reviews.userName,
            rating: reviews.rating,
            title: reviews.title,
            comment: reviews.comment,
            verifiedPurchase: reviews.verifiedPurchase,
            createdAt: reviews.createdAt,
            productId: products._id,
            productName: products.name,
            productImage: products.image
        })
            .from(reviews)
            .innerJoin(products, eq(products._id, reviews.productId))
            .where(and(approved, gte(reviews.rating, FEATURED_MIN_RATING)))
            .orderBy(desc(reviews.rating), desc(reviews.createdAt), desc(reviews._id))
            .limit(limit),
        db.select({
            totalReviews: count(),
            average: sql<number>`COALESCE(AVG(${reviews.rating}), 0)`.mapWith(Number)
        })
            .from(reviews)
            .innerJoin(products, eq(products._id, reviews.productId))
            .where(approved)
    ]);

    res.status(200).json(
        new ApiResponse(200, {
            reviews: rows.map(({ productId, productName, productImage, userName, ...review }) => ({
                ...review,
                userName: shortName(userName),
                product: { _id: productId, name: productName, image: firstImageUrl(productImage) }
            })),
            stats: { totalReviews: stats.totalReviews, averageRating: Math.round(stats.average * 10) / 10 }
        }, "Featured reviews fetched successfully")
    );
});

/**
 * Get Current User's Review & Purchase Eligibility for a Product
 * Access: Authenticated (Returns user's own review even if pending approval)
 */
export const getUserReview = asyncHandler(async (req, res) => {
    const productId = asId(req.params.productId);
    const userId = req.user?.id;

    if (!productId) {
        throw new ApiError(400, "Valid Product ID is required");
    }

    if (!userId) {
        return res.status(200).json(
            new ApiResponse(200, { review: null, canReview: false }, "Not authenticated")
        );
    }

    const [review, hasPurchased] = await Promise.all([
        findSafeReview(db, and(eq(reviews.productId, productId), eq(reviews.userId, userId))!),
        // Check if user has placed an order containing this product
        // A verified purchase is an order that was paid for or delivered (COD), and not cancelled
        hasVerifiedPurchase(userId, productId)
    ]);

    res.status(200).json(
        new ApiResponse(200, {
            review: review ? reviewJson(review) : null,
            canReview: hasPurchased
        }, "User review status fetched successfully")
    );
});

/**
 * Admin: List Reviews for Moderation
 * Access: Admin
 */
export const adminGetReviews = asyncHandler(async (req, res) => {
    const { status = 'all' } = req.query as { status?: string };
    const search = String(req.query.search || '').trim().slice(0, 100);
    const { page, limit, skip } = getPagination(req.query, { defaultLimit: 20, maxLimit: 100 });

    const productId = asId(req.query.productId);
    const scope = productId ? eq(reviews.productId, productId) : undefined;

    const conditions: (SQL | undefined)[] = [scope];
    if (status === 'pending') {
        conditions.push(eq(reviews.status, 'pending'));
    } else if (status === 'approved') {
        conditions.push(isApprovedReview());
    } else if (status === 'rejected') {
        conditions.push(eq(reviews.status, 'rejected'));
    }

    if (search) {
        const pattern = likeContains(search);
        conditions.push(or(like(reviews.userName, pattern), like(reviews.title, pattern), like(reviews.comment, pattern)));
    }
    const filter = and(...conditions);

    const [[counts], [{ total }], rows] = await Promise.all([
        db.select({
            all: count(),
            pending: sql<number>`COALESCE(SUM(${reviews.status} = 'pending'), 0)`.mapWith(Number),
            approved: sql<number>`COALESCE(SUM(${reviews.status} = 'approved' OR ${reviews.isApproved} = 1), 0)`.mapWith(Number),
            rejected: sql<number>`COALESCE(SUM(${reviews.status} = 'rejected'), 0)`.mapWith(Number)
        }).from(reviews).where(scope),
        db.select({ total: count() }).from(reviews).where(filter),
        db.select({
            review: safeColumns,
            productRowId: products._id,
            productName: products.name,
            productImage: products.image,
            productPrice: products.price,
            productCategory: products.category,
            userRowId: users._id,
            userName: users.name,
            userEmail: users.email
        })
            .from(reviews)
            .leftJoin(products, eq(products._id, reviews.productId))
            .leftJoin(users, eq(users._id, reviews.userId))
            .where(filter)
            .orderBy(desc(reviews.createdAt), desc(reviews._id))
            .limit(limit)
            .offset(skip)
    ]);

    // productId and userId were populated (null when the product or account no longer exists)
    const list = rows.map((row) => ({
        ...reviewJson(row.review),
        productId: row.productRowId
            ? { _id: row.productRowId, name: row.productName, image: row.productImage, price: row.productPrice, category: row.productCategory }
            : null,
        userId: row.userRowId
            ? { _id: row.userRowId, name: row.userName, ...(row.userEmail !== null ? { email: row.userEmail } : {}) }
            : null
    }));

    res.status(200).json(
        new ApiResponse(200, {
            reviews: list,
            counts: { all: counts.all, pending: counts.pending, approved: counts.approved, rejected: counts.rejected }
        }, "Reviews fetched successfully for admin moderation", buildPagination(total, page, limit))
    );
});

/**
 * Admin: Update Review Status (Approve / Reject)
 * Access: Admin
 */
export const adminUpdateReviewStatus = asyncHandler(async (req, res) => {
    // reviewId / status / rejectionReason validated by the route
    const { reviewId, status, rejectionReason = '' } = req.body as { reviewId: string; status: ReviewRow['status']; rejectionReason?: string };

    const existing = await findSafeReview(db, eq(reviews._id, reviewId));
    if (!existing) {
        throw new ApiError(404, "Review not found");
    }

    const review = await withTransaction(async (tx) => {
        await lockProduct(tx, existing.productId);
        const current = await findSafeReview(tx, eq(reviews._id, reviewId), true);
        if (!current) {
            throw new ApiError(404, "Review not found");
        }

        await tx
            .update(reviews)
            .set({
                status,
                isApproved: status === 'approved',
                approvedBy: asId(req.user?.id),
                approvedByEmail: req.user?.email || 'Admin',
                approvedAt: new Date(),
                ...(rejectionReason ? { rejectionReason } : status === 'approved' ? { rejectionReason: '' } : {}),
                // Moderated in the panel: the email link must no longer work
                approvalToken: null,
                approvalTokenExpiresAt: null
            })
            .where(eq(reviews._id, reviewId));
        await recalculateProductRating(tx, current.productId);
        return (await findSafeReview(tx, eq(reviews._id, reviewId)))!;
    });

    res.status(200).json(new ApiResponse(200, reviewJson(review), `Review marked as ${status} successfully`));
});

/**
 * Delete Review
 * Access: the review's author or an admin
 */
export const deleteReview = asyncHandler(async (req, res) => {
    const targetId = req.params.id || req.body.id || req.body.reviewId;

    const reviewId = asId(targetId);
    if (!reviewId) {
        throw new ApiError(400, "Valid Review ID is required");
    }

    const existing = await findSafeReview(db, eq(reviews._id, reviewId));
    if (!existing) {
        throw new ApiError(404, "Review not found");
    }

    await withTransaction(async (tx) => {
        await lockProduct(tx, existing.productId);
        const review = await findSafeReview(tx, eq(reviews._id, reviewId), true);
        if (!review) {
            throw new ApiError(404, "Review not found");
        }

        const isAdmin = req.user?.role === 'admin';
        const isAuthor = review.userId === req.user?.id?.toString().toLowerCase();

        if (!isAdmin && !isAuthor) {
            throw new ApiError(403, "Access denied: You are not authorized to delete this review");
        }

        await tx.delete(reviews).where(eq(reviews._id, reviewId));
        await recalculateProductRating(tx, review.productId);
    });

    res.status(200).json(new ApiResponse(200, {}, "Review deleted successfully"));
});


/**
 * Confirmation page for an email moderation link. The button POSTs back; opening the link changes nothing.
 */
interface ConfirmHtmlOptions {
    review: { userName: string; rating: number; title?: string | null; comment: string };
    product?: { name?: string | null } | null;
    action: 'approve' | 'reject';
    token: string;
}

function renderConfirmHtml({ review, product, action, token }: ConfirmHtmlOptions): string {
    const approve = action === 'approve';
    const color = approve ? '#10b981' : '#ef4444';
    const productName = escapeHtml(product?.name || 'Product');
    const rating = Math.max(0, Math.min(5, Math.round(Number(review.rating) || 0)));
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="robots" content="noindex">
  <title>${approve ? 'Approve' : 'Reject'} review - Urbix Store</title>
  <style>
    body { margin: 0; padding: 20px; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #f8fafc; color: #1e293b; min-height: 100vh; display: flex; align-items: center; justify-content: center; }
    .card { max-width: 520px; width: 100%; background: #fff; border-radius: 20px; padding: 36px 28px; border: 1px solid #e2e8f0; text-align: center; }
    h1 { margin: 0 0 12px; font-size: 21px; }
    p { margin: 0 0 18px; font-size: 14px; line-height: 1.6; color: #475569; }
    .box { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 14px; margin-bottom: 24px; text-align: left; font-size: 13px; }
    .box p { margin: 6px 0; color: #334155; }
    button { width: 100%; border: 0; border-radius: 10px; padding: 14px; font-size: 15px; font-weight: 700; color: #fff; background: ${color}; cursor: pointer; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${approve ? 'Approve' : 'Reject'} this review?</h1>
    <p>Review for <strong>"${productName}"</strong></p>
    <div class="box">
      <p><strong>Reviewer:</strong> ${escapeHtml(review.userName)}</p>
      <p><strong>Rating:</strong> ${'★'.repeat(rating)}${'☆'.repeat(5 - rating)} (${rating} / 5)</p>
      ${review.title ? `<p><strong>Title:</strong> "${escapeHtml(review.title)}"</p>` : ''}
      <p><strong>Comment:</strong> ${escapeHtml(review.comment)}</p>
    </div>
    <form method="POST" action="mail-action">
      <input type="hidden" name="token" value="${escapeHtml(token)}">
      <input type="hidden" name="action" value="${approve ? 'approve' : 'reject'}">
      <button type="submit">${approve ? 'Approve review' : 'Reject review'}</button>
    </form>
  </div>
</body>
</html>`;
}

/**
 * Helper to render full-page responsive HTML for Email Action response
 */
interface ResponseHtmlOptions {
    status: 'success' | 'rejected' | 'error';
    title: string;
    message: string;
    review?: { userName: string; rating: number; title?: string | null; comment: string } | null;
    product?: { _id?: unknown } | null;
    frontendUrl?: string;
    adminUrl?: string;
}

function renderResponseHtml({ status, title, message, review, product, frontendUrl = 'http://localhost:5173', adminUrl = 'http://localhost:5174' }: ResponseHtmlOptions): string {
    const isSuccess = status === 'success';
    const isRejected = status === 'rejected';

    const accentColor = isSuccess ? '#10b981' : isRejected ? '#f59e0b' : '#ef4444';
    const iconSvg = isSuccess
        ? `<svg style="width: 48px; height: 48px; color: #10b981;" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 13l4 4L19 7" /></svg>`
        : isRejected
        ? `<svg style="width: 48px; height: 48px; color: #f59e0b;" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" /></svg>`
        : `<svg style="width: 48px; height: 48px; color: #ef4444;" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" /></svg>`;

    return `
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>${title} - Urbix Store</title>
      <style>
        * { box-sizing: border-box; }
        body { margin: 0; padding: 20px; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #f8fafc; color: #1e293b; min-height: 100vh; display: flex; align-items: center; justify-content: center; }
        .card { max-width: 520px; width: 100%; background: #ffffff; border-radius: 20px; padding: 40px 32px; box-shadow: 0 10px 25px -5px rgba(0, 0, 0, 0.05), 0 8px 10px -6px rgba(0, 0, 0, 0.01); border: 1px solid #e2e8f0; text-align: center; }
        .icon-circle { width: 80px; height: 80px; border-radius: 50%; background: ${isSuccess ? '#ecfdf5' : isRejected ? '#fffbeb' : '#fef2f2'}; margin: 0 auto 20px; display: flex; align-items: center; justify-content: center; }
        h1 { margin: 0 0 12px; font-size: 22px; font-weight: 700; color: #0f172a; }
        p { margin: 0 0 24px; font-size: 14px; line-height: 1.6; color: #64748b; }
        .details-box { background: #f8fafc; border-radius: 12px; border: 1px solid #e2e8f0; padding: 16px; margin-bottom: 28px; text-align: left; }
        .details-box p { margin: 6px 0; font-size: 13px; color: #334155; }
        .btn-group { display: flex; flex-direction: column; gap: 10px; }
        .btn { display: block; padding: 12px 20px; border-radius: 10px; font-size: 14px; font-weight: 600; text-decoration: none; transition: opacity 0.2s; }
        .btn-primary { background: #0f172a; color: #ffffff !important; }
        .btn-secondary { background: #f1f5f9; color: #334155 !important; }
        .btn:hover { opacity: 0.9; }
      </style>
    </head>
    <body>
      <div class="card">
        <div class="icon-circle">
          ${iconSvg}
        </div>
        <h1>${title}</h1>
        <p>${message}</p>

        ${review ? `
        <div class="details-box">
          <p><strong>Reviewer:</strong> ${escapeHtml(review.userName)}</p>
          <p><strong>Rating:</strong> ${'★'.repeat(Math.round(review.rating))}${'☆'.repeat(5 - Math.round(review.rating))} (${review.rating} / 5)</p>
          ${review.title ? `<p><strong>Title:</strong> "${escapeHtml(review.title)}"</p>` : ''}
          <p><strong>Comment:</strong> ${escapeHtml(review.comment)}</p>
        </div>
        ` : ''}

        <div class="btn-group">
          ${product ? `<a href="${frontendUrl}/product/${product._id || product}" class="btn btn-primary">View Product in Store</a>` : ''}
          <a href="${adminUrl}/reviews" class="btn btn-secondary">Open Admin Reviews Dashboard</a>
        </div>
      </div>
    </body>
    </html>
    `;
}
