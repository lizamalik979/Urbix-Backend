import mongoose, { isValidObjectId } from 'mongoose'
import { asyncHandler } from '../utils/asyncHandler.js'
import { ApiError } from '../utils/ApiError.js'
import { ApiResponse } from '../utils/ApiResponse.js'
import { Product } from '../models/product.model.js'
import { Order } from '../models/order.model.js'
import { Review } from '../models/review.model.js'
import { User } from '../models/user.model.js'
import { createTtlCache } from '../utils/ttlCache.js'
import {
    REPORT_TIME_ZONE,
    bucketKeys,
    parseMarketingRange,
    resolveMarketingPeriod,
    rollUpSeries,
    round2,
    type DailyRow,
    type MarketingRange
} from '../utils/marketingReport.js'

/**
 * GET /product/:id/marketing?range=7d|30d|90d|12m|all[&refresh=1]
 *
 * The marketing report of one product: KPIs against the previous period, the demand → checkout → paid →
 * delivered funnel, the sales trend, regions, coupons, price points, best days and hours, products bought
 * with it, new vs returning buyers, reviews, its rank in its category and stock cover.
 *
 * Fast by construction: the order figures come from ONE aggregation over the orders that contain the product
 * (items.productId index), run in parallel with the other few queries, and the result is cached for a minute
 * per product and range. `refresh=1` skips the cache.
 */

const TZ = REPORT_TIME_ZONE;
const reportCache = createTtlCache<MarketingReport>({ ttlMs: 60_000, maxEntries: 300 });

// An order counts as sold when it is paid (or was delivered cash on delivery) and not fully refunded
const IS_PAID = {
    $or: [
        { $eq: ['$paymentStatus', 'Paid'] },
        { $and: [{ $eq: ['$fulfillmentStatus', 'Delivered'] }, { $ne: ['$paymentStatus', 'Refunded'] }] }
    ]
};

interface PeriodTotals {
    checkouts: number;
    paidOrders: number;
    unitsSold: number;
    revenue: number;
    abandoned: number;
    awaitingPayment: number;
    cancelledAfterPayment: number;
    refunded: number;
    delivered: number;
    buyers: number;
    couponOrders: number;
    discountGiven: number;
    avgBasketValue: number;
    avgUnitsPerOrder: number;
}

interface NamedFigure {
    name: string;
    revenue: number;
    units: number;
    orders: number;
}

interface ReviewFigures {
    count: number;
    average: number;
    positive: number;
    negative: number;
}

export interface MarketingReport {
    generatedAt: string;
    range: MarketingRange;
    timeZone: string;
    period: { start: string; end: string; previousStart: string | null; bucket: string; days: number };
    product: {
        _id: string;
        name: string;
        image: string | null;
        category: string;
        price: number;
        discount: number;
        effectivePrice: number;
        stock: number;
        bestseller: boolean;
        createdAt: string | null;
    };
    kpis: { current: PeriodTotals; previous: PeriodTotals | null };
    funnel: { wishlisted: number; inCarts: number; cartUnits: number; checkouts: number; paid: number; delivered: number };
    series: { key: string; revenue: number; units: number; orders: number }[];
    geography: { states: NamedFigure[]; cities: NamedFigure[] };
    coupons: { code: string; orders: number; revenue: number; discount: number }[];
    pricePoints: { price: number; units: number; revenue: number; orders: number }[];
    timing: { weekday: { orders: number; units: number }[]; hour: { orders: number; units: number }[] };
    crossSell: { productId: string; name: string; image: string | null; orders: number; units: number }[];
    customers: { buyers: number; newToStore: number; returning: number; buyersAllTime: number; repeatBuyersAllTime: number };
    reviews: { current: ReviewFigures; previous: ReviewFigures | null; allTime: { count: number; average: number } };
    category: {
        name: string;
        rank: number | null;
        sellers: number;
        products: number;
        productRevenue: number;
        categoryRevenue: number;
        share: number;
    };
    inventory: { stock: number; dailyVelocity: number; daysOfCover: number | null };
}

const emptyTotals = (): PeriodTotals => ({
    checkouts: 0, paidOrders: 0, unitsSold: 0, revenue: 0, abandoned: 0, awaitingPayment: 0,
    cancelledAfterPayment: 0, refunded: 0, delivered: 0, buyers: 0, couponOrders: 0, discountGiven: 0,
    avgBasketValue: 0, avgUnitsPerOrder: 0
});

const firstImage = (image: unknown): string | null => {
    const img = Array.isArray(image) ? image[0] : image;
    if (typeof img === 'string') return img || null;
    if (img && typeof img === 'object' && typeof (img as { src?: unknown }).src === 'string') return (img as { src: string }).src;
    return null;
};

export async function buildReport(productId: string, range: MarketingRange): Promise<MarketingReport> {
    const product = await Product.findById(productId)
        .select('name image category price discount stock bestseller createdAt date')
        .lean();
    if (!product) throw new ApiError(404, 'Product not found');

    const pid = new mongoose.Types.ObjectId(productId);
    const now = new Date();

    // "All time" starts at the product's first order (or its creation date)
    let firstActivity: Date | null = null;
    if (range === 'all') {
        const first = await Order.findOne({ 'items.productId': pid }).sort({ createdAt: 1 }).select('createdAt').lean();
        const created = product.createdAt ? new Date(product.createdAt) : product.date ? new Date(product.date) : null;
        firstActivity = [first?.createdAt ? new Date(first.createdAt) : null, created]
            .filter((d): d is Date => d instanceof Date && !Number.isNaN(d.getTime()))
            .sort((a, b) => a.getTime() - b.getTime())[0] ?? null;
    }
    const period = resolveMarketingPeriod(range, now, firstActivity);
    const windowStart = period.previousStart ?? period.start;

    const lineValue = { $multiply: ['$$this.priceAtTimeOfPurchase', '$$this.quantity'] };
    const current = { inCurrent: true, isPaid: true };

    const orderPipeline: mongoose.PipelineStage[] = [
        { $match: { 'items.productId': pid, createdAt: { $gte: windowStart, $lte: now } } },
        {
            $project: {
                userId: 1, createdAt: 1, coupon: 1, discountAmount: 1, subTotal: 1, grandTotal: 1,
                fulfillmentStatus: 1, paymentStatus: 1, cancelledBy: 1,
                state: '$shippingAddress.state', city: '$shippingAddress.city',
                mine: { $filter: { input: '$items', cond: { $eq: ['$$this.productId', pid] } } },
                others: { $filter: { input: '$items', cond: { $ne: ['$$this.productId', pid] } } }
            }
        },
        {
            $addFields: {
                inCurrent: { $gte: ['$createdAt', period.start] },
                isPaid: IS_PAID,
                units: { $sum: '$mine.quantity' },
                value: { $sum: { $map: { input: '$mine', in: lineValue } } },
                hasCoupon: { $gt: [{ $strLenCP: { $trim: { input: { $ifNull: ['$coupon', ''] } } } }, 0] }
            }
        },
        {
            $addFields: {
                // The order's discount, shared out over its lines by value
                discountShare: {
                    $cond: [
                        { $gt: ['$subTotal', 0] },
                        { $multiply: [{ $ifNull: ['$discountAmount', 0] }, { $divide: ['$value', '$subTotal'] }] },
                        0
                    ]
                },
                isAbandoned: {
                    $and: [
                        { $eq: ['$fulfillmentStatus', 'Cancelled'] },
                        { $ne: ['$paymentStatus', 'Paid'] },
                        { $ne: ['$paymentStatus', 'Refunded'] },
                        { $ne: ['$cancelledBy', 'admin'] }
                    ]
                }
            }
        },
        {
            $facet: {
                totals: [
                    {
                        $group: {
                            _id: '$inCurrent',
                            checkouts: { $sum: 1 },
                            paidOrders: { $sum: { $cond: ['$isPaid', 1, 0] } },
                            unitsSold: { $sum: { $cond: ['$isPaid', '$units', 0] } },
                            revenue: { $sum: { $cond: ['$isPaid', '$value', 0] } },
                            abandoned: { $sum: { $cond: ['$isAbandoned', 1, 0] } },
                            awaitingPayment: {
                                $sum: { $cond: [{ $and: [{ $eq: ['$fulfillmentStatus', 'Pending'] }, { $not: ['$isPaid'] }] }, 1, 0] }
                            },
                            cancelledAfterPayment: {
                                $sum: { $cond: [{ $and: [{ $eq: ['$fulfillmentStatus', 'Cancelled'] }, { $eq: ['$cancelledBy', 'admin'] }] }, 1, 0] }
                            },
                            refunded: { $sum: { $cond: [{ $eq: ['$paymentStatus', 'Refunded'] }, 1, 0] } },
                            delivered: { $sum: { $cond: [{ $eq: ['$fulfillmentStatus', 'Delivered'] }, 1, 0] } },
                            buyers: { $addToSet: { $cond: ['$isPaid', '$userId', '$$REMOVE'] } },
                            couponOrders: { $sum: { $cond: [{ $and: ['$isPaid', '$hasCoupon'] }, 1, 0] } },
                            discountGiven: { $sum: { $cond: ['$isPaid', '$discountShare', 0] } },
                            basketSum: { $sum: { $cond: ['$isPaid', '$grandTotal', 0] } }
                        }
                    }
                ],
                daily: [
                    { $match: current },
                    {
                        $group: {
                            _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: TZ } },
                            revenue: { $sum: '$value' },
                            units: { $sum: '$units' },
                            orders: { $sum: 1 }
                        }
                    }
                ],
                states: [
                    { $match: current },
                    { $group: { _id: { $ifNull: ['$state', 'Unknown'] }, revenue: { $sum: '$value' }, units: { $sum: '$units' }, orders: { $sum: 1 } } },
                    { $sort: { revenue: -1, units: -1 } },
                    { $limit: 8 }
                ],
                cities: [
                    { $match: current },
                    { $group: { _id: { $ifNull: ['$city', 'Unknown'] }, revenue: { $sum: '$value' }, units: { $sum: '$units' }, orders: { $sum: 1 } } },
                    { $sort: { revenue: -1, units: -1 } },
                    { $limit: 8 }
                ],
                coupons: [
                    { $match: { ...current, hasCoupon: true } },
                    {
                        $group: {
                            _id: { $toUpper: { $trim: { input: '$coupon' } } },
                            orders: { $sum: 1 },
                            revenue: { $sum: '$value' },
                            discount: { $sum: '$discountShare' }
                        }
                    },
                    { $sort: { orders: -1, revenue: -1 } },
                    { $limit: 6 }
                ],
                prices: [
                    { $match: current },
                    { $unwind: '$mine' },
                    {
                        $group: {
                            _id: '$mine.priceAtTimeOfPurchase',
                            units: { $sum: '$mine.quantity' },
                            revenue: { $sum: { $multiply: ['$mine.priceAtTimeOfPurchase', '$mine.quantity'] } },
                            orders: { $addToSet: '$_id' }
                        }
                    },
                    { $project: { units: 1, revenue: 1, orders: { $size: '$orders' } } },
                    { $sort: { units: -1 } },
                    { $limit: 8 }
                ],
                weekday: [
                    { $match: current },
                    { $group: { _id: { $dayOfWeek: { date: '$createdAt', timezone: TZ } }, orders: { $sum: 1 }, units: { $sum: '$units' } } }
                ],
                hour: [
                    { $match: current },
                    { $group: { _id: { $hour: { date: '$createdAt', timezone: TZ } }, orders: { $sum: 1 }, units: { $sum: '$units' } } }
                ],
                crossSell: [
                    { $match: current },
                    { $unwind: '$others' },
                    {
                        $group: {
                            _id: '$others.productId',
                            name: { $last: '$others.name' },
                            image: { $last: { $arrayElemAt: ['$others.image', 0] } },
                            orders: { $addToSet: '$_id' },
                            units: { $sum: '$others.quantity' }
                        }
                    },
                    { $project: { name: 1, image: 1, units: 1, orders: { $size: '$orders' } } },
                    { $sort: { orders: -1, units: -1 } },
                    { $limit: 5 }
                ],
                buyers: [
                    { $match: current },
                    { $group: { _id: '$userId', firstPurchase: { $min: '$createdAt' } } }
                ]
            }
        }
    ];

    interface Facets {
        totals: (Omit<PeriodTotals, 'buyers' | 'avgBasketValue' | 'avgUnitsPerOrder'> & { _id: boolean; buyers: unknown[]; basketSum: number })[];
        daily: { _id: string; revenue: number; units: number; orders: number }[];
        states: { _id: string; revenue: number; units: number; orders: number }[];
        cities: { _id: string; revenue: number; units: number; orders: number }[];
        coupons: { _id: string; orders: number; revenue: number; discount: number }[];
        prices: { _id: number; units: number; revenue: number; orders: number }[];
        weekday: { _id: number; orders: number; units: number }[];
        hour: { _id: number; orders: number; units: number }[];
        crossSell: { _id: mongoose.Types.ObjectId; name?: string; image?: unknown; orders: number; units: number }[];
        buyers: { _id: mongoose.Types.ObjectId; firstPurchase: Date }[];
    }

    const reviewPipeline: mongoose.PipelineStage[] = [
        { $match: { productId: pid } },
        {
            $group: {
                _id: {
                    $cond: [
                        { $gte: ['$createdAt', period.start] }, 'current',
                        { $cond: [{ $gte: ['$createdAt', windowStart] }, 'previous', 'older'] }
                    ]
                },
                count: { $sum: 1 },
                sum: { $sum: '$rating' },
                positive: { $sum: { $cond: [{ $gte: ['$rating', 4] }, 1, 0] } },
                negative: { $sum: { $cond: [{ $lte: ['$rating', 2] }, 1, 0] } }
            }
        }
    ];

    // Category ranking: paid revenue of every product sold in the category in the current period
    const categoryPipeline: mongoose.PipelineStage[] = [
        { $match: { createdAt: { $gte: period.start, $lte: now }, 'items.category': product.category } },
        { $match: { $expr: IS_PAID } },
        { $unwind: '$items' },
        { $match: { 'items.category': product.category } },
        { $group: { _id: '$items.productId', revenue: { $sum: { $multiply: ['$items.priceAtTimeOfPurchase', '$items.quantity'] } } } },
        { $sort: { revenue: -1 } }
    ];

    // Repeat buyers over the product's whole life (a period is often too short to see repeats)
    const repeatPipeline: mongoose.PipelineStage[] = [
        { $match: { 'items.productId': pid } },
        { $match: { $expr: IS_PAID } },
        { $group: { _id: '$userId', orders: { $sum: 1 } } },
        { $group: { _id: null, buyers: { $sum: 1 }, repeat: { $sum: { $cond: [{ $gte: ['$orders', 2] }, 1, 0] } } } }
    ];

    const cartPath = `cartData.${productId}`;
    const [facetRows, reviewRows, categoryRows, repeatRows, wishlisted, cartRows, categoryProducts] = await Promise.all([
        Order.aggregate<Facets>(orderPipeline),
        Review.aggregate<{ _id: string; count: number; sum: number; positive: number; negative: number }>(reviewPipeline),
        Order.aggregate<{ _id: mongoose.Types.ObjectId; revenue: number }>(categoryPipeline),
        Order.aggregate<{ buyers: number; repeat: number }>(repeatPipeline),
        User.countDocuments({ wishlist: pid }),
        // Shoppers with the product in their cart right now, and how many units (cartData.<id>.<size> = qty)
        User.aggregate<{ shoppers: number; units: number }>([
            { $match: { [cartPath]: { $exists: true } } },
            { $project: { units: { $sum: { $map: { input: { $objectToArray: `$${cartPath}` }, in: { $toDouble: '$$this.v' } } } } } },
            { $match: { units: { $gt: 0 } } },
            { $group: { _id: null, shoppers: { $sum: 1 }, units: { $sum: '$units' } } }
        ]),
        Product.countDocuments({ category: product.category })
    ]);

    const facets: Facets = facetRows[0] ?? {
        totals: [], daily: [], states: [], cities: [], coupons: [], prices: [], weekday: [], hour: [], crossSell: [], buyers: []
    };

    const toTotals = (row: Facets['totals'][number] | undefined): PeriodTotals => {
        if (!row) return emptyTotals();
        return {
            checkouts: row.checkouts,
            paidOrders: row.paidOrders,
            unitsSold: row.unitsSold,
            revenue: round2(row.revenue),
            abandoned: row.abandoned,
            awaitingPayment: row.awaitingPayment,
            cancelledAfterPayment: row.cancelledAfterPayment,
            refunded: row.refunded,
            delivered: row.delivered,
            buyers: row.buyers.length,
            couponOrders: row.couponOrders,
            discountGiven: round2(row.discountGiven),
            avgBasketValue: row.paidOrders ? round2(row.basketSum / row.paidOrders) : 0,
            avgUnitsPerOrder: row.paidOrders ? round2(row.unitsSold / row.paidOrders) : 0
        };
    };
    const currentTotals = toTotals(facets.totals.find((r) => r._id === true));
    const previousTotals = period.previousStart ? toTotals(facets.totals.find((r) => r._id === false)) : null;

    // New to the store vs returning: did the buyer have a paid order before their first purchase of this one?
    const buyerIds = facets.buyers.map((b) => b._id);
    let returning = 0;
    if (buyerIds.length > 0) {
        const earliest = await Order.aggregate<{ _id: mongoose.Types.ObjectId; first: Date }>([
            { $match: { userId: { $in: buyerIds } } },
            { $match: { $expr: IS_PAID } },
            { $group: { _id: '$userId', first: { $min: '$createdAt' } } }
        ]);
        const firstByUser = new Map(earliest.map((r) => [String(r._id), new Date(r.first).getTime()]));
        for (const b of facets.buyers) {
            const first = firstByUser.get(String(b._id));
            if (first !== undefined && first < new Date(b.firstPurchase).getTime()) returning++;
        }
    }

    const reviewFigures = (key: string): ReviewFigures => {
        const r = reviewRows.find((row) => row._id === key);
        return r
            ? { count: r.count, average: Math.round((r.sum / r.count) * 10) / 10, positive: r.positive, negative: r.negative }
            : { count: 0, average: 0, positive: 0, negative: 0 };
    };
    const allReviewCount = reviewRows.reduce((s, r) => s + r.count, 0);
    const allReviewSum = reviewRows.reduce((s, r) => s + r.sum, 0);

    const rankIndex = categoryRows.findIndex((r) => String(r._id) === productId);
    const categoryRevenue = round2(categoryRows.reduce((s, r) => s + r.revenue, 0));
    const productRevenue = rankIndex >= 0 ? round2(categoryRows[rankIndex].revenue) : 0;

    const stock = Number(product.stock) || 0;
    const dailyVelocity = Math.round((currentTotals.unitsSold / period.days) * 100) / 100;

    const named = (rows: Facets['states']): NamedFigure[] =>
        rows.map((r) => ({ name: r._id || 'Unknown', revenue: round2(r.revenue), units: r.units, orders: r.orders }));

    const price = Number(product.price) || 0;
    const discount = Number(product.discount) || 0;

    return {
        generatedAt: now.toISOString(),
        range,
        timeZone: TZ,
        period: {
            start: period.start.toISOString(),
            end: period.end.toISOString(),
            previousStart: period.previousStart?.toISOString() ?? null,
            bucket: period.bucket,
            days: period.days
        },
        product: {
            _id: productId,
            name: product.name,
            image: firstImage(product.image),
            category: product.category,
            price,
            discount,
            effectivePrice: discount > 0 ? round2(price * (1 - discount / 100)) : price,
            stock,
            bestseller: Boolean(product.bestseller),
            createdAt: product.createdAt ? new Date(product.createdAt).toISOString() : null
        },
        kpis: { current: currentTotals, previous: previousTotals },
        funnel: {
            wishlisted,
            inCarts: cartRows[0]?.shoppers ?? 0,
            cartUnits: cartRows[0]?.units ?? 0,
            checkouts: currentTotals.checkouts,
            paid: currentTotals.paidOrders,
            delivered: currentTotals.delivered
        },
        series: rollUpSeries(
            facets.daily.map((r): DailyRow => ({ day: r._id, revenue: r.revenue, units: r.units, orders: r.orders })),
            bucketKeys(period.start, period.end, period.bucket),
            period.bucket
        ),
        geography: { states: named(facets.states), cities: named(facets.cities) },
        coupons: facets.coupons.map((c) => ({ code: c._id, orders: c.orders, revenue: round2(c.revenue), discount: round2(c.discount) })),
        pricePoints: facets.prices
            .map((p) => ({ price: round2(p._id), units: p.units, revenue: round2(p.revenue), orders: p.orders }))
            .sort((a, b) => a.price - b.price),
        timing: {
            // Monday first ($dayOfWeek: 1 = Sunday … 7 = Saturday)
            weekday: [2, 3, 4, 5, 6, 7, 1].map((d) => {
                const r = facets.weekday.find((w) => w._id === d);
                return { orders: r?.orders ?? 0, units: r?.units ?? 0 };
            }),
            hour: Array.from({ length: 24 }, (_, h) => {
                const r = facets.hour.find((w) => w._id === h);
                return { orders: r?.orders ?? 0, units: r?.units ?? 0 };
            })
        },
        crossSell: facets.crossSell.map((c) => ({
            productId: String(c._id),
            name: c.name || 'Product',
            image: firstImage(c.image),
            orders: c.orders,
            units: c.units
        })),
        customers: {
            buyers: currentTotals.buyers,
            newToStore: Math.max(0, facets.buyers.length - returning),
            returning,
            buyersAllTime: repeatRows[0]?.buyers ?? 0,
            repeatBuyersAllTime: repeatRows[0]?.repeat ?? 0
        },
        reviews: {
            current: reviewFigures('current'),
            previous: period.previousStart ? reviewFigures('previous') : null,
            allTime: { count: allReviewCount, average: allReviewCount ? Math.round((allReviewSum / allReviewCount) * 10) / 10 : 0 }
        },
        category: {
            name: product.category,
            rank: rankIndex >= 0 ? rankIndex + 1 : null,
            sellers: categoryRows.length,
            products: categoryProducts,
            productRevenue,
            categoryRevenue,
            share: categoryRevenue > 0 ? Math.round((productRevenue / categoryRevenue) * 1000) / 10 : 0
        },
        inventory: {
            stock,
            dailyVelocity,
            daysOfCover: dailyVelocity > 0 ? Math.floor(stock / dailyVelocity) : null
        }
    };
}

export const getProductMarketingReport = asyncHandler(async (req, res) => {
    const productId = req.params.id;
    if (typeof productId !== 'string' || !isValidObjectId(productId)) {
        throw new ApiError(400, 'Invalid Product ID');
    }
    const range = parseMarketingRange(req.query.range);
    const key = `${productId}:${range}`;

    if (req.query.refresh === '1') reportCache.clear();
    const report = await reportCache.get(key, () => buildReport(productId, range));

    res.set('Cache-Control', 'private, max-age=60');
    res.status(200).json(new ApiResponse(200, report, 'Product marketing report'));
});
