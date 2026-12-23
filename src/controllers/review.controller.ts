import crypto from 'crypto';
import mongoose from 'mongoose';
import { Review } from '../models/review.model.js';
import { Product, type ProductDocument } from '../models/product.model.js';
import { Order } from '../models/order.model.js';
import { User } from '../models/user.model.js';
import { ApiResponse } from '../utils/ApiResponse.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { sendReviewApprovalEmail } from '../utils/mailService.js';
import { escapeHtml } from '../utils/escapeHtml.js';
import { escapeRegex, getPagination, buildPagination } from '../utils/validate.js';

// Email moderation links expire; the database stores only a hash of the token
const REVIEW_LINK_TTL_MS = Math.max(1, Number(process.env.REVIEW_LINK_TTL_DAYS) || 7) * 24 * 60 * 60 * 1000;
const hashToken = (token: string): string => crypto.createHash('sha256').update(String(token)).digest('hex');

// A verified purchase: an order for this product that was paid for or delivered, and not cancelled
const verifiedPurchaseFilter = (userId: string, productId: string) => ({
    userId: userId.toString(),
    'items.productId': new mongoose.Types.ObjectId(productId),
    fulfillmentStatus: { $ne: 'Cancelled' },
    $or: [{ paymentStatus: 'Paid' }, { fulfillmentStatus: 'Delivered' }]
});


/**
 * Add or Update Product Review
 * Access: Authenticated Users (Buyers who purchased the item)
 * Default Status: 'pending' (Awaiting Admin Approval)
 */
export const addReview = asyncHandler(async (req, res) => {
    // Body is validated by the route (productId, rating 1-5, title <= 120, comment 3-2000 chars)
    const { productId, rating, title = '', comment } = req.body;
    const userId = req.user!.id;

    const product = await Product.findById(productId);
    if (!product) {
        throw new ApiError(404, "Product not found");
    }

    const user = await User.findById(userId).select("name email");
    const reviewerName = user?.name || "Customer";

    const hasPurchased = await Order.exists(verifiedPurchaseFilter(userId, productId));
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

    let review = await Review.findOne({ productId, userId });
    if (review) {
        review.rating = rating;
        review.title = title;
        review.comment = comment;
        review.userName = reviewerName;
        review.verifiedPurchase = true;
        review.status = 'pending';
        review.isApproved = false;
        review.rejectionReason = '';
        Object.assign(review, tokenFields);
        await review.save();
    } else {
        review = await Review.create({
            productId,
            userId,
            userName: reviewerName,
            rating,
            title,
            comment,
            verifiedPurchase: true,
            status: 'pending',
            isApproved: false,
            ...tokenFields
        });
    }

    sendReviewApprovalEmail({
        review,
        product,
        approvalToken,
        adminEmail: process.env.ADMIN_EMAIL || 'admin@forever.com'
    }).catch(err => console.error("Error triggering review approval email:", err));

    const safe = review.toObject();
    delete safe.approvalToken;
    delete safe.approvalTokenExpiresAt;
    return res.status(201).json(
        new ApiResponse(201, { review: safe }, "Review submitted successfully! It will be displayed once approved by the store admin.")
    );
});

/**
 * Email moderation links (GET /api/v1/review/mail-action?token=...&action=approve|reject)
 *
 * GET only shows a confirmation page with a button; the change happens on POST. Email security
 * scanners open links automatically, and with a GET that changed data they would approve or
 * reject reviews on their own. Tokens are single-use and expire after REVIEW_LINK_TTL_DAYS (7).
 */
const findReviewByToken = async (token: unknown) => {
    if (!token || typeof token !== 'string' || token.length > 200) return null;
    return Review.findOne({
        approvalToken: hashToken(token),
        approvalTokenExpiresAt: { $gt: new Date() }
    }).populate<{ productId: ProductDocument | null }>('productId');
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

    const review = await findReviewByToken(token);
    if (!review) {
        return res.status(404).send(linkExpiredPage());
    }

    return res.status(200).send(renderConfirmHtml({ review, product: review.productId, action, token: String(token) }));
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

    const review = await findReviewByToken(token);
    if (!review) {
        return res.status(404).send(linkExpiredPage());
    }

    // Single use: clear the token in the same update that checks it
    const approve = action === 'approve';
    const updated = await Review.findOneAndUpdate(
        { _id: review._id, approvalToken: hashToken(token) },
        {
            $set: {
                status: approve ? 'approved' : 'rejected',
                isApproved: approve,
                approvedAt: new Date(),
                approvedByEmail: approve ? 'Approved via Email' : 'Rejected via Email',
                ...(approve && { rejectionReason: '' })
            },
            $unset: { approvalToken: '', approvalTokenExpiresAt: '' }
        },
        { returnDocument: 'after' }
    );
    if (!updated) {
        return res.status(404).send(linkExpiredPage());
    }
    await Review.calculateProductRating(review.productId?._id ?? updated.productId);

    const product = review.productId;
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
    const { productId } = req.params;

    if (!productId || !mongoose.isValidObjectId(productId)) {
        throw new ApiError(400, "Valid Product ID is required");
    }

    const { page, limit, skip } = getPagination(req.query, { defaultLimit: 10, maxLimit: 50 });
    const approved = {
        productId: new mongoose.Types.ObjectId(String(productId)),
        $or: [{ status: 'approved' }, { isApproved: true }]
    };

    const [reviews, grouped] = await Promise.all([
        Review.find(approved)
            .select('-approvedByEmail -approvedBy')
            .sort({ createdAt: -1, _id: -1 })
            .skip(skip)
            .limit(limit),
        Review.aggregate([
            { $match: approved },
            { $group: { _id: { $round: ['$rating', 0] }, count: { $sum: 1 }, sum: { $sum: '$rating' } } }
        ])
    ]);

    const breakdown: Record<number, number> = { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 };
    let totalReviews = 0;
    let ratingSum = 0;
    for (const row of grouped as { _id: number; count: number; sum: number }[]) {
        if (breakdown[row._id] !== undefined) breakdown[row._id] += row.count;
        totalReviews += row.count;
        ratingSum += row.sum;
    }

    const averageRating = totalReviews > 0 ? Math.round((ratingSum / totalReviews) * 10) / 10 : 0;
    const breakdownPercentages: Record<number, number> = {};
    for (let star = 1; star <= 5; star++) {
        breakdownPercentages[star] = totalReviews > 0 ? Math.round((breakdown[star] / totalReviews) * 100) : 0;
    }

    res.status(200).json(
        new ApiResponse(
            200,
            { reviews, stats: { totalReviews, averageRating, breakdown, breakdownPercentages } },
            "Product reviews fetched successfully",
            buildPagination(totalReviews, page, limit)
        )
    );
});

/**
 * Get Current User's Review & Purchase Eligibility for a Product
 * Access: Authenticated (Returns user's own review even if pending approval)
 */
export const getUserReview = asyncHandler(async (req, res) => {
    const { productId } = req.params;
    const userId = req.user?.id;

    if (!productId || !mongoose.isValidObjectId(productId)) {
        throw new ApiError(400, "Valid Product ID is required");
    }

    if (!userId) {
        return res.status(200).json(
            new ApiResponse(200, { review: null, canReview: false }, "Not authenticated")
        );
    }

    const review = await Review.findOne({ productId, userId });

    // Check if user has placed an order containing this product
    // A verified purchase is an order that was paid for or delivered (COD), and not cancelled
    const hasPurchased = await Order.exists(verifiedPurchaseFilter(userId, String(productId)));

    res.status(200).json(
        new ApiResponse(200, {
            review: review || null,
            canReview: !!hasPurchased
        }, "User review status fetched successfully")
    );
});

/**
 * Admin: List Reviews for Moderation
 * Access: Admin
 */
export const adminGetReviews = asyncHandler(async (req, res) => {
    const { status = 'all', productId } = req.query as { status?: string; productId?: string };
    const search = String(req.query.search || '').trim().slice(0, 100);
    const { page, limit, skip } = getPagination(req.query, { defaultLimit: 20, maxLimit: 100 });

    const scope: Record<string, unknown> = {};
    if (productId && mongoose.isValidObjectId(productId)) {
        scope.productId = new mongoose.Types.ObjectId(productId);
    }

    const filter: Record<string, unknown> = { ...scope };
    if (status === 'pending') {
        filter.status = 'pending';
    } else if (status === 'approved') {
        filter.$or = [{ status: 'approved' }, { isApproved: true }];
    } else if (status === 'rejected') {
        filter.status = 'rejected';
    }

    if (search) {
        const pattern = new RegExp(escapeRegex(search), 'i');
        filter.$and = [{ $or: [{ userName: pattern }, { title: pattern }, { comment: pattern }] }];
    }

    const [totalCount, pendingCount, approvedCount, rejectedCount, total, reviews] = await Promise.all([
        Review.countDocuments(scope),
        Review.countDocuments({ ...scope, status: 'pending' }),
        Review.countDocuments({ ...scope, $or: [{ status: 'approved' }, { isApproved: true }] }),
        Review.countDocuments({ ...scope, status: 'rejected' }),
        Review.countDocuments(filter),
        Review.find(filter)
            .populate('productId', 'name image price category')
            .populate('userId', 'name email')
            .sort({ createdAt: -1, _id: -1 })
            .skip(skip)
            .limit(limit)
    ]);

    res.status(200).json(
        new ApiResponse(200, {
            reviews,
            counts: { all: totalCount, pending: pendingCount, approved: approvedCount, rejected: rejectedCount }
        }, "Reviews fetched successfully for admin moderation", buildPagination(total, page, limit))
    );
});

/**
 * Admin: Update Review Status (Approve / Reject)
 * Access: Admin
 */
export const adminUpdateReviewStatus = asyncHandler(async (req, res) => {
    // reviewId / status / rejectionReason validated by the route
    const { reviewId, status, rejectionReason = '' } = req.body;

    const review = await Review.findById(reviewId);
    if (!review) {
        throw new ApiError(404, "Review not found");
    }

    review.status = status;
    review.isApproved = status === 'approved';
    review.set('approvedBy', req.user?.id);
    review.approvedByEmail = req.user?.email || 'Admin';
    review.approvedAt = new Date();
    if (rejectionReason) {
        review.rejectionReason = rejectionReason;
    } else if (status === 'approved') {
        review.rejectionReason = '';
    }
    // Moderated in the panel: the email link must no longer work
    review.approvalToken = undefined;
    review.approvalTokenExpiresAt = undefined;

    await review.save();
    await Review.calculateProductRating(review.productId);

    const safe = review.toObject();
    delete safe.approvalToken;
    delete safe.approvalTokenExpiresAt;
    res.status(200).json(new ApiResponse(200, safe, `Review marked as ${status} successfully`));
});

/**
 * Delete Review
 * Access: the review's author or an admin
 */
export const deleteReview = asyncHandler(async (req, res) => {
    const targetId = req.params.id || req.body.id || req.body.reviewId;

    if (!targetId || !mongoose.isValidObjectId(targetId)) {
        throw new ApiError(400, "Valid Review ID is required");
    }

    const review = await Review.findById(targetId);
    if (!review) {
        throw new ApiError(404, "Review not found");
    }

    const isAdmin = req.user?.role === 'admin';
    const isAuthor = review.userId.toString() === req.user?.id?.toString();

    if (!isAdmin && !isAuthor) {
        throw new ApiError(403, "Access denied: You are not authorized to delete this review");
    }

    const productId = review.productId;
    await Review.findByIdAndDelete(targetId);
    await Review.calculateProductRating(productId);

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
