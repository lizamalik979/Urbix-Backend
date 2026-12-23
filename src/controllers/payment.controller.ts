import type { Request, Response } from 'express';
import { Payment, PAYMENT_STATUSES, toPublicPayment } from '../models/payment.model.js';
import { Order } from '../models/order.model.js';
import { ApiResponse } from '../utils/ApiResponse.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { checkout } from './order.controller.js';
import { paymentWebhook } from './webhook.controller.js';
import { escapeRegex, getPagination, buildPagination } from '../utils/validate.js';
import mongoose from 'mongoose';

const PROVIDERS: string[] = ['Razorpay', 'Stripe', 'COD'];

interface LedgerStatusRow { _id: string; count: number; totalAmount: number }

/**
 * Payment ledger with filters, pagination (?page=&limit=, max 100) and summary statistics.
 */
const getAllPayments = asyncHandler(async (req: Request, res: Response) => {
    const source: Record<string, unknown> = { ...req.query, ...(req.method === 'POST' ? req.body : {}) };
    const status = typeof source.status === 'string' ? source.status : undefined;
    const provider = typeof source.provider === 'string' ? source.provider : undefined;
    const search = String(source.search || '').trim().slice(0, 100);
    const { page, limit, skip } = getPagination(source, { defaultLimit: 50, maxLimit: 100 });

    const query: Record<string, unknown> = {};
    if (status && status !== 'ALL') {
        if (!(PAYMENT_STATUSES as readonly string[]).includes(status)) throw new ApiError(400, `status must be one of: ${PAYMENT_STATUSES.join(', ')}`);
        query.status = status;
    }
    if (provider && provider !== 'ALL') {
        if (!PROVIDERS.includes(provider)) throw new ApiError(400, `provider must be one of: ${PROVIDERS.join(', ')}`);
        query.paymentProvider = provider;
    }

    if (search) {
        const pattern = escapeRegex(search);
        const or: Record<string, unknown>[] = [
            { razorpayOrderId: { $regex: pattern, $options: 'i' } },
            { razorpayPaymentId: search },
            { 'attempts.razorpayPaymentId': search }
        ];
        if (mongoose.isValidObjectId(search)) {
            or.push({ _id: search }, { orderId: search });
        }
        query.$or = or;
    }

    // Summary covers the same payments as the list, minus the status / search filters
    const statsMatch: Record<string, unknown> = {};
    if (query.paymentProvider) statsMatch.paymentProvider = query.paymentProvider;

    const [total, payments, statsAggregation] = await Promise.all([
        Payment.countDocuments(query),
        Payment.find(query)
            .populate({
                path: 'orderId',
                select: 'razorpayOrderId orderNumber grandTotal fulfillmentStatus paymentStatus items shippingAddress createdAt'
            })
            .populate({ path: 'userId', select: 'name email phone' })
            .sort({ createdAt: -1, _id: -1 })
            .skip(skip)
            .limit(limit),
        Payment.aggregate<LedgerStatusRow>([
            { $match: statsMatch },
            {
                $group: {
                    _id: '$status',
                    count: { $sum: 1 },
                    totalAmount: { $sum: '$amount' }
                }
            }
        ])
    ]);

    const byStatus = (s: string) => statsAggregation.find((row) => row._id === s);
    const stats = {
        totalTransactions: statsAggregation.reduce((n, row) => n + row.count, 0),
        totalSuccessAmount: byStatus('Success')?.totalAmount || 0,
        successCount: byStatus('Success')?.count || 0,
        failedCount: byStatus('Failed')?.count || 0,
        initiatedCount: byStatus('Initiated')?.count || 0
    };

    const pagination = buildPagination(total, page, limit);
    res.status(200).json(
        new ApiResponse(
            200,
            {
                payments,
                stats,
                total,
                page,
                pages: pagination.totalPages
            },
            "Transactions retrieved successfully",
            pagination
        )
    );
});

/**
 * Get single Payment ledger record by ID (owner or admin)
 */
const getPaymentById = asyncHandler(async (req: Request, res: Response) => {
    const { paymentId } = req.params;

    if (!paymentId || !mongoose.isValidObjectId(paymentId)) {
        throw new ApiError(400, "Valid Payment ID is required");
    }

    const payment = await Payment.findById(paymentId)
        .populate({
            path: 'orderId',
            select: 'razorpayOrderId orderNumber grandTotal fulfillmentStatus paymentStatus items shippingAddress createdAt'
        })
        .populate({ path: 'userId', select: 'name email phone' });

    if (!payment) {
        throw new ApiError(404, "Payment record not found");
    }

    const linkedUser = payment.userId as unknown as { _id?: { toString(): string } } | null;
    const isOwner = linkedUser?._id?.toString() === req.user?.id?.toString();
    if (req.user?.role !== 'admin' && !isOwner) {
        throw new ApiError(403, "Access denied: You do not have permission to view this payment");
    }

    // Customers get the public fields only; admins the whole ledger record (gatewayResponse is never sent)
    const body = req.user?.role === 'admin' ? payment : { ...toPublicPayment(payment), orderId: payment.orderId };
    res.status(200).json(new ApiResponse(200, body, "Payment ledger record retrieved successfully"));
});

/**
 * Get all Payment transactions for a specific Order
 */
const getPaymentsByOrderId = asyncHandler(async (req: Request, res: Response) => {
    const { orderId } = req.params;

    if (!orderId || !mongoose.isValidObjectId(orderId)) {
        throw new ApiError(400, "Valid Order ID is required");
    }

    const order = await Order.findById(orderId);
    if (!order) {
        throw new ApiError(404, "Order not found");
    }

    if (req.user?.role !== 'admin' && order.userId.toString() !== req.user?.id?.toString()) {
        throw new ApiError(403, "Access denied: You do not have permission to view payments for this order");
    }

    const payments = await Payment.find({ orderId }).sort({ createdAt: -1, _id: -1 });
    const body = req.user?.role === 'admin' ? payments : payments.map((p) => toPublicPayment(p));
    res.status(200).json(new ApiResponse(200, body, "Order payment transactions retrieved successfully"));
});

export {
    checkout,
    paymentWebhook,
    getAllPayments,
    getPaymentById,
    getPaymentsByOrderId
};
