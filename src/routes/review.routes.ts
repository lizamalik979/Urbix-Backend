import { Router } from 'express';
import {
    addReview,
    getProductReviews,
    getFeaturedReviews,
    getUserReview,
    deleteReview,
    mailActionReview,
    mailActionReviewConfirm,
    adminGetReviews,
    adminUpdateReviewStatus
} from '../controllers/review.controller.js';
import authUser from '../middlewares/auth.js';
import adminAuth from '../middlewares/adminAuth.js';
import { reviewAddBody, reviewStatusBody, reviewDeleteBody, mailActionBody } from '../middlewares/schemas.js';

const router = Router();

// Email moderation links: GET shows a confirmation page, POST applies the action
router.route('/mail-action').get(mailActionReview).post(mailActionBody, mailActionReviewConfirm);

// Public: approved reviews + rating breakdown (paginated)
router.route('/product/:productId').get(getProductReviews);

// Public: top approved 4-5 star reviews across all products + overall rating (homepage)
router.route('/featured').get(getFeaturedReviews);

// Buyer: own review & eligibility
router.route('/my-review/:productId').get(authUser, getUserReview);
router.route('/add').post(authUser, reviewAddBody, addReview);

// Delete: author or admin
router.route('/delete').post(authUser, reviewDeleteBody, deleteReview);
router.route('/:id').delete(authUser, deleteReview);

// Admin moderation
router.route('/admin/list').get(adminAuth, adminGetReviews);
router.route('/admin/update-status').post(adminAuth, reviewStatusBody, adminUpdateReviewStatus);

export default router;
