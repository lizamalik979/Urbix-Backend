import { Router } from 'express';
import {
    checkout,
    getAllPayments,
    getPaymentById,
    getPaymentsByOrderId
} from '../controllers/payment.controller.js';
import authUser from '../middlewares/auth.js';
import adminAuth from '../middlewares/adminAuth.js';
import { restrictRoles } from '../middlewares/acl.middleware.js';
import { verifyRazorpay } from '../controllers/order.controller.js';
import { verifyRazorpayPayment } from '../middlewares/paymentVerification.middleware.js';
import { checkoutLimiter, paymentVerifyLimiter } from '../middlewares/rateLimiter.middleware.js';
import { checkoutBody, razorpayVerifyBody } from '../middlewares/schemas.js';

const router = Router();

const buyerOnlyGuard = [authUser, restrictRoles(['admin'], "Admins do not place consumer orders")];

router.route('/checkout').post(buyerOnlyGuard, checkoutLimiter, checkoutBody, checkout);
router.route('/verify').post(authUser, paymentVerifyLimiter, razorpayVerifyBody, verifyRazorpayPayment, verifyRazorpay);
// POST /webhook is registered in app.ts: it needs the raw body, before the JSON parser runs

// Admin transaction ledger
router.route('/list').get(adminAuth, getAllPayments).post(adminAuth, getAllPayments);
router.route('/admin/all').get(adminAuth, getAllPayments);

// Ledger lookups
router.route('/order/:orderId').get(authUser, getPaymentsByOrderId);
router.route('/:paymentId').get(authUser, getPaymentById);

export default router;
