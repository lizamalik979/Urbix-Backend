import { Router } from 'express';
import {
    checkout,
    placeOrderRazorpay,
    allOrders,
    userOrders,
    updateStatus,
    verifyRazorpay,
    getDashboardStats,
    deleteOrder,
    deliveryPolicy,
    releaseExpiredOrders
} from '../controllers/order.controller.js';
import adminAuth from '../middlewares/adminAuth.js';
import authUser from '../middlewares/auth.js';
import { authorizeRoles, restrictRoles } from '../middlewares/acl.middleware.js';
import { verifyRazorpayPayment } from '../middlewares/paymentVerification.middleware.js';
import { checkoutLimiter, paymentVerifyLimiter } from '../middlewares/rateLimiter.middleware.js';
import { checkoutBody, orderStatusBody, orderIdBody, razorpayVerifyBody } from '../middlewares/schemas.js';

const router = Router();

// Consumer checkout & order placement (Admins blocked)
const buyerOnlyGuard = [authUser, restrictRoles(['admin'], "Admins do not place consumer orders")];

router.route('/checkout').post(buyerOnlyGuard, checkoutLimiter, checkoutBody, checkout);
// POST /webhook is registered in app.ts: it needs the raw body, before the JSON parser runs

// Backward-compatible alias (Razorpay is the only payment method; the old COD route /place is gone)
router.route('/razorpay').post(buyerOnlyGuard, checkoutLimiter, checkoutBody, placeOrderRazorpay);
router.route('/verifyRazorpay').post(authUser, paymentVerifyLimiter, razorpayVerifyBody, verifyRazorpayPayment, verifyRazorpay);

// Delivery fee and free-delivery threshold (public, for cart pages)
router.route('/delivery').get(deliveryPolicy);

// Order history
router.route('/userorders').get(authUser, userOrders).post(authUser, userOrders);

// Admin management
router.route('/list').get(adminAuth, allOrders).post(adminAuth, allOrders);
router.route('/status').post(adminAuth, orderStatusBody, updateStatus);
router.route('/delete').post(adminAuth, authorizeRoles('admin'), orderIdBody, deleteOrder);
router.route('/dashboard').get(adminAuth, getDashboardStats).post(adminAuth, getDashboardStats);

// Cron: reconcile open payments, then release stock held by unpaid online orders (Authorization: Bearer CRON_SECRET)
router.route('/maintenance/release-expired').get(releaseExpiredOrders).post(releaseExpiredOrders);

export default router;
