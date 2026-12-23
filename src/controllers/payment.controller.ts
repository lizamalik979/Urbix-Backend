import type { Request, Response } from 'express';
import { and, count, desc, eq, exists, inArray, or, sql, sum, type SQL } from 'drizzle-orm';
import { db } from '../db/pool.js';
import { asId } from '../db/ids.js';
import { orders, paymentAttempts, payments } from '../db/schema/commerce.js';
import { users } from '../db/schema/users.js';
import { PAYMENT_STATUSES } from '../domain/payments.js';
import { escapeLike, linkedOrderJson, loadOrder, withItems } from '../repositories/orders.js';
import { loadAttempts, paymentColumns, paymentJson, toPublicPayment, type PaymentRecord } from '../repositories/payments.js';
import { ApiResponse } from '../utils/ApiResponse.js';
import { ApiError } from '../utils/ApiError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { checkout } from './order.controller.js';
import { paymentWebhook } from './webhook.controller.js';
import { getPagination, buildPagination } from '../utils/validate.js';

const PROVIDERS: string[] = ['Razorpay', 'Stripe', 'COD'];

/** The user as a payment shows it (populate('userId', 'name email phone')). */
type LinkedUser = { _id: string; name: string; email?: string; phone: string };

/**
 * The payments as admins see them: the whole record with its attempts, the order (selected fields) and the
 * customer (name, email, phone) in place of orderId / userId; null when either no longer exists. Three
 * queries for the whole page.
 */
const populatedPayments = async (records: PaymentRecord[]) => {
    const [attempts, orderRows, userRows] = await Promise.all([
        loadAttempts(db, records.map((p) => p._id)),
        records.length > 0
            ? db.select().from(orders).where(inArray(orders._id, [...new Set(records.map((p) => p.orderId))]))
            : Promise.resolve([]),
        records.length > 0
            ? db
                .select({ _id: users._id, name: users.name, email: users.email, phone: users.phone })
                .from(users)
                .where(inArray(users._id, [...new Set(records.map((p) => p.userId))]))
            : Promise.resolve([]),
    ]);
    const ordersById = new Map((await withItems(db, orderRows)).map((o) => [o._id, linkedOrderJson(o)]));
    const usersById = new Map(userRows.map((u): [string, LinkedUser] => [
        u._id,
        { _id: u._id, name: u.name, ...(u.email !== null && { email: u.email }), phone: u.phone },
    ]));
    return records.map((p) => paymentJson(p, attempts.get(p._id) ?? [], {
        order: ordersById.get(p.orderId) ?? null,
        user: usersById.get(p.userId) ?? null,
    }));
};

/**
 * Payment ledger with filters, pagination (?page=&limit=, max 100) and summary statistics.
 */
const getAllPayments = asyncHandler(async (req: Request, res: Response) => {
    const source: Record<string, unknown> = { ...req.query, ...(req.method === 'POST' ? req.body : {}) };
    const status = typeof source.status === 'string' ? source.status : undefined;
    const provider = typeof source.provider === 'string' ? source.provider : undefined;
    const search = String(source.search || '').trim().slice(0, 100);
    const { page, limit, skip } = getPagination(source, { defaultLimit: 50, maxLimit: 100 });

    const conditions: SQL[] = [];
    if (status && status !== 'ALL') {
        if (!(PAYMENT_STATUSES as readonly string[]).includes(status)) throw new ApiError(400, `status must be one of: ${PAYMENT_STATUSES.join(', ')}`);
        conditions.push(eq(payments.status, status as (typeof PAYMENT_STATUSES)[number]));
    }
    let providerFilter: SQL | undefined;
    if (provider && provider !== 'ALL') {
        if (!PROVIDERS.includes(provider)) throw new ApiError(400, `provider must be one of: ${PROVIDERS.join(', ')}`);
        providerFilter = eq(payments.paymentProvider, provider as 'Razorpay' | 'Stripe' | 'COD');
        conditions.push(providerFilter);
    }

    if (search) {
        const or_: SQL[] = [
            // Case-insensitive substring of the Razorpay order id ($regex /i before); the column itself is case-sensitive
            sql`${payments.razorpayOrderId} COLLATE utf8mb4_unicode_520_ci LIKE ${`%${escapeLike(search)}%`}`,
            eq(payments.razorpayPaymentId, search),
            exists(
                db.select({ one: sql`1` })
                    .from(paymentAttempts)
                    .where(and(eq(paymentAttempts.paymentId, payments._id), eq(paymentAttempts.razorpayPaymentId, search)))
            ),
        ];
        const id = asId(search);
        if (id) or_.push(eq(payments._id, id), eq(payments.orderId, id));
        conditions.push(or(...or_) as SQL);
    }
    const where = conditions.length > 0 ? and(...conditions) : undefined;

    // Summary covers the same payments as the list, minus the status / search filters
    const [[{ total }], records, statsRows] = await Promise.all([
        db.select({ total: count() }).from(payments).where(where),
        db.select(paymentColumns)
            .from(payments)
            .where(where)
            .orderBy(desc(payments.createdAt), desc(payments._id))
            .limit(limit)
            .offset(skip),
        db.select({ status: payments.status, count: count(), totalAmount: sum(payments.amount).mapWith(Number) })
            .from(payments)
            .where(providerFilter)
            .groupBy(payments.status),
    ]);

    const byStatus = (s: string) => statsRows.find((row) => row.status === s);
    const stats = {
        totalTransactions: statsRows.reduce((n, row) => n + row.count, 0),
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
                payments: await populatedPayments(records),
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
    const paymentId = asId(req.params.paymentId);
    if (!paymentId) {
        throw new ApiError(400, "Valid Payment ID is required");
    }

    const [record] = await db.select(paymentColumns).from(payments).where(eq(payments._id, paymentId)).limit(1);
    if (!record) {
        throw new ApiError(404, "Payment record not found");
    }
    const [payment] = await populatedPayments([record]);

    const linkedUser = payment.userId as LinkedUser | null;
    const isOwner = Boolean(linkedUser) && linkedUser?._id === req.user?.id?.toString();
    if (req.user?.role !== 'admin' && !isOwner) {
        throw new ApiError(403, "Access denied: You do not have permission to view this payment");
    }

    // Customers get the public fields only; admins the whole ledger record (gatewayResponse is never sent)
    const body = req.user?.role === 'admin' ? payment : { ...toPublicPayment(record), orderId: payment.orderId };
    res.status(200).json(new ApiResponse(200, body, "Payment ledger record retrieved successfully"));
});

/**
 * Get all Payment transactions for a specific Order
 */
const getPaymentsByOrderId = asyncHandler(async (req: Request, res: Response) => {
    const orderId = asId(req.params.orderId);
    if (!orderId) {
        throw new ApiError(400, "Valid Order ID is required");
    }

    const order = await loadOrder(db, orderId);
    if (!order) {
        throw new ApiError(404, "Order not found");
    }

    if (req.user?.role !== 'admin' && order.userId !== req.user?.id?.toString()) {
        throw new ApiError(403, "Access denied: You do not have permission to view payments for this order");
    }

    const records = await db
        .select(paymentColumns)
        .from(payments)
        .where(eq(payments.orderId, orderId))
        .orderBy(desc(payments.createdAt), desc(payments._id));
    let body: unknown;
    if (req.user?.role === 'admin') {
        const attempts = await loadAttempts(db, records.map((p) => p._id));
        body = records.map((p) => paymentJson(p, attempts.get(p._id) ?? []));
    } else {
        body = records.map((p) => toPublicPayment(p));
    }
    res.status(200).json(new ApiResponse(200, body, "Order payment transactions retrieved successfully"));
});

export {
    checkout,
    paymentWebhook,
    getAllPayments,
    getPaymentById,
    getPaymentsByOrderId
};
