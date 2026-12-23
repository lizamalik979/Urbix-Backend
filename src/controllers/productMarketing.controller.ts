import { eq, sql, type SQL } from 'drizzle-orm'
import { asyncHandler } from '../utils/asyncHandler.js'
import { ApiError } from '../utils/ApiError.js'
import { ApiResponse } from '../utils/ApiResponse.js'
import { db } from '../db/pool.js'
import { asId } from '../db/ids.js'
import { products } from '../db/schema/products.js'
import { createTtlCache } from '../utils/ttlCache.js'
import { jsonValue, selectRows } from '../repositories/catalog.js'
import {
    REPORT_TIME_ZONE,
    bucketKeys,
    parseMarketingRange,
    resolveMarketingPeriod,
    rollUpSeries,
    round2,
    utcOffsetSegments,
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
 * Fast by construction: every figure is one SQL aggregation over the orders that contain the product (found
 * through the order_items product index), the queries run in parallel, and the result is cached for a minute
 * per product and range. `refresh=1` skips the cache.
 */

const TZ = REPORT_TIME_ZONE;
const reportCache = createTtlCache<MarketingReport>({ ttlMs: 60_000, maxEntries: 300 });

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


// ---- SQL building blocks (raw SQL: the figures are aggregations over derived tables) ----

// An order counts as sold when it is paid (or was delivered cash on delivery) and not fully refunded
const isPaid = (o: string): SQL =>
    sql.raw(`(${o}.payment_status = 'Paid' OR (${o}.fulfillment_status = 'Delivered' AND ${o}.payment_status <> 'Refunded'))`)

/** `column` (a UTC DATETIME) as local time in the report's zone, for the offsets in force over the period. */
const localTime = (column: string, start: Date, end: Date): SQL => {
    const segments = utcOffsetSegments(start, end, TZ)
    const shift = (minutes: number) => sql.raw(`DATE_ADD(${column}, INTERVAL ${Math.trunc(minutes)} MINUTE)`)
    if (segments.length === 1) return shift(segments[0].offsetMinutes)
    const cases = segments.map((s) =>
        s.until ? sql`WHEN ${sql.raw(column)} < ${s.until} THEN ${shift(s.offsetMinutes)}` : sql`ELSE ${shift(s.offsetMinutes)}`)
    return sql`(CASE ${sql.join(cases, sql` `)} END)`
}

/**
 * The orders of the window (previous period + current) that contain the product, one row each, with the
 * product's units and value in them and the flags the figures use. Its discount is shared out over its lines
 * by value. Used as `WITH po AS (…)`.
 */
const productOrders = (productId: string, start: Date, windowStart: Date, now: Date): SQL => sql`
    SELECT o.id, o.user_id, o.created_at, o.coupon, o.grand_total, o.fulfillment_status, o.payment_status,
           o.cancelled_by, o.ship_state AS state, o.ship_city AS city,
           m.units, m.value,
           (o.created_at >= ${start}) AS in_current,
           ${isPaid('o')} AS is_paid,
           (CHAR_LENGTH(TRIM(o.coupon)) > 0) AS has_coupon,
           CASE WHEN o.sub_total > 0 THEN o.discount_amount * (m.value / o.sub_total) ELSE 0 END AS discount_share
    FROM orders o
    JOIN (
        SELECT order_id, SUM(quantity) AS units, SUM(price_at_time_of_purchase * quantity) AS value
        FROM order_items
        WHERE product_id = ${productId}
        GROUP BY order_id
    ) m ON m.order_id = o.id
    WHERE o.created_at >= ${windowStart} AND o.created_at <= ${now}`

// The figures by region, coupon, day, ... cover the current period's paid orders
const CURRENT_PAID = sql.raw('po.in_current = 1 AND po.is_paid = 1')

const num = (value: unknown): number => Number(value) || 0

interface TotalsRow {
    in_current: number
    checkouts: number
    paid_orders: number
    units_sold: number
    revenue: number
    abandoned: number
    awaiting_payment: number
    cancelled_after_payment: number
    refunded: number
    delivered: number
    buyers: number
    coupon_orders: number
    discount_given: number
    basket_sum: number
}

export async function buildReport(productId: string, range: MarketingRange): Promise<MarketingReport> {
    const [product] = await db
        .select({
            name: products.name,
            image: products.image,
            category: products.category,
            price: products.price,
            discount: products.discount,
            stock: products.stock,
            bestseller: products.bestseller,
            createdAt: products.createdAt,
            date: products.date
        })
        .from(products)
        .where(eq(products._id, productId))
        .limit(1)
    if (!product) throw new ApiError(404, 'Product not found')

    const now = new Date()

    // "All time" starts at the product's first order (or its creation date)
    let firstActivity: Date | null = null
    if (range === 'all') {
        // As epoch milliseconds: raw DATETIME values come back as text without a zone (the session runs in UTC)
        const [first] = await selectRows<{ first_ms: number | string | null }>(db, sql`
            SELECT ROUND(UNIX_TIMESTAMP(MIN(o.created_at)) * 1000) AS first_ms
            FROM orders o
            WHERE EXISTS (SELECT 1 FROM order_items oi WHERE oi.order_id = o.id AND oi.product_id = ${productId})`)
        const created = product.createdAt ? new Date(product.createdAt) : product.date ? new Date(product.date) : null
        firstActivity = [first?.first_ms !== null && first?.first_ms !== undefined ? new Date(Number(first.first_ms)) : null, created]
            .filter((d): d is Date => d instanceof Date && !Number.isNaN(d.getTime()))
            .sort((a, b) => a.getTime() - b.getTime())[0] ?? null
    }
    const period = resolveMarketingPeriod(range, now, firstActivity)
    const windowStart = period.previousStart ?? period.start

    const withPo = sql`WITH po AS (${productOrders(productId, period.start, windowStart, now)})`
    const local = localTime('po.created_at', windowStart, now)
    // Exact text match on category, as MongoDB compared it (columns are case-insensitive)
    const sameCategory = (column: string) => sql`${sql.raw(column)} = ${product.category} AND ${sql.raw(column)} COLLATE utf8mb4_bin = ${product.category}`

    const [
        totalsRows, dailyRows, stateRows, cityRows, couponRows, priceRows, weekdayRows, hourRows, crossSellRows,
        buyerRows, reviewRows, categoryRows, repeatRows, wishlistRows, cartRows, categoryProductRows
    ] = await Promise.all([
        selectRows<TotalsRow>(db, sql`${withPo}
            SELECT po.in_current,
                   COUNT(*) AS checkouts,
                   SUM(po.is_paid) AS paid_orders,
                   SUM(CASE WHEN po.is_paid = 1 THEN po.units ELSE 0 END) AS units_sold,
                   SUM(CASE WHEN po.is_paid = 1 THEN po.value ELSE 0 END) AS revenue,
                   SUM(po.fulfillment_status = 'Cancelled' AND po.payment_status <> 'Paid' AND po.payment_status <> 'Refunded'
                       AND NOT (po.cancelled_by <=> 'admin')) AS abandoned,
                   SUM(po.fulfillment_status = 'Pending' AND po.is_paid = 0) AS awaiting_payment,
                   SUM(po.fulfillment_status = 'Cancelled' AND po.cancelled_by <=> 'admin') AS cancelled_after_payment,
                   SUM(po.payment_status = 'Refunded') AS refunded,
                   SUM(po.fulfillment_status = 'Delivered') AS delivered,
                   COUNT(DISTINCT CASE WHEN po.is_paid = 1 THEN po.user_id END) AS buyers,
                   SUM(po.is_paid = 1 AND po.has_coupon = 1) AS coupon_orders,
                   SUM(CASE WHEN po.is_paid = 1 THEN po.discount_share ELSE 0 END) AS discount_given,
                   SUM(CASE WHEN po.is_paid = 1 THEN po.grand_total ELSE 0 END) AS basket_sum
            FROM po
            GROUP BY po.in_current`),
        selectRows<{ day: string; revenue: number; units: number; orders: number }>(db, sql`${withPo}
            SELECT DATE_FORMAT(${local}, '%Y-%m-%d') AS day, SUM(po.value) AS revenue, SUM(po.units) AS units, COUNT(*) AS orders
            FROM po WHERE ${CURRENT_PAID}
            GROUP BY day`),
        // Regions compared exactly, as MongoDB grouped them
        selectRows<{ name: string; revenue: number; units: number; orders: number }>(db, sql`${withPo}
            SELECT po.state COLLATE utf8mb4_bin AS name, SUM(po.value) AS revenue, SUM(po.units) AS units, COUNT(*) AS orders
            FROM po WHERE ${CURRENT_PAID}
            GROUP BY name ORDER BY revenue DESC, units DESC, name LIMIT 8`),
        selectRows<{ name: string; revenue: number; units: number; orders: number }>(db, sql`${withPo}
            SELECT po.city COLLATE utf8mb4_bin AS name, SUM(po.value) AS revenue, SUM(po.units) AS units, COUNT(*) AS orders
            FROM po WHERE ${CURRENT_PAID}
            GROUP BY name ORDER BY revenue DESC, units DESC, name LIMIT 8`),
        selectRows<{ code: string; orders: number; revenue: number; discount: number }>(db, sql`${withPo}
            SELECT UPPER(TRIM(po.coupon)) COLLATE utf8mb4_bin AS code, COUNT(*) AS orders, SUM(po.value) AS revenue, SUM(po.discount_share) AS discount
            FROM po WHERE ${CURRENT_PAID} AND po.has_coupon = 1
            GROUP BY code ORDER BY orders DESC, revenue DESC, code LIMIT 6`),
        selectRows<{ price: number; units: number; revenue: number; orders: number }>(db, sql`${withPo}
            SELECT oi.price_at_time_of_purchase AS price, SUM(oi.quantity) AS units,
                   SUM(oi.price_at_time_of_purchase * oi.quantity) AS revenue, COUNT(DISTINCT oi.order_id) AS orders
            FROM po JOIN order_items oi ON oi.order_id = po.id AND oi.product_id = ${productId}
            WHERE ${CURRENT_PAID}
            GROUP BY price ORDER BY units DESC, price LIMIT 8`),
        // DAYOFWEEK: 1 = Sunday … 7 = Saturday, as $dayOfWeek
        selectRows<{ d: number; orders: number; units: number }>(db, sql`${withPo}
            SELECT DAYOFWEEK(${local}) AS d, COUNT(*) AS orders, SUM(po.units) AS units
            FROM po WHERE ${CURRENT_PAID}
            GROUP BY d`),
        selectRows<{ h: number; orders: number; units: number }>(db, sql`${withPo}
            SELECT HOUR(${local}) AS h, COUNT(*) AS orders, SUM(po.units) AS units
            FROM po WHERE ${CURRENT_PAID}
            GROUP BY h`),
        // Other products in the same orders; name and image from the most recent order line
        selectRows<{ product_id: string; orders: number; units: number; name: string | null; image: unknown }>(db, sql`${withPo}
            SELECT x.product_id, COUNT(DISTINCT x.order_id) AS orders, SUM(x.quantity) AS units,
                   MAX(CASE WHEN x.rn = 1 THEN x.name END) AS name,
                   MAX(CASE WHEN x.rn = 1 THEN x.first_image END) AS image
            FROM (
                SELECT oi.product_id, oi.order_id, oi.quantity, oi.name,
                       CAST(JSON_EXTRACT(oi.image, '$[0]') AS CHAR) AS first_image,
                       ROW_NUMBER() OVER (PARTITION BY oi.product_id ORDER BY po.created_at DESC, po.id DESC, oi.position DESC) AS rn
                FROM po JOIN order_items oi ON oi.order_id = po.id AND oi.product_id <> ${productId}
                WHERE ${CURRENT_PAID}
            ) x
            GROUP BY x.product_id ORDER BY orders DESC, units DESC, x.product_id LIMIT 5`),
        // New to the store vs returning: did the buyer have a paid order before their first purchase of this one?
        selectRows<{ buyers: number; returning_buyers: number }>(db, sql`${withPo}
            SELECT COUNT(*) AS buyers,
                   COALESCE(SUM(EXISTS (
                       SELECT 1 FROM orders o2
                       WHERE o2.user_id = b.user_id AND ${isPaid('o2')} AND o2.created_at < b.first_purchase
                   )), 0) AS returning_buyers
            FROM (SELECT po.user_id, MIN(po.created_at) AS first_purchase FROM po WHERE ${CURRENT_PAID} GROUP BY po.user_id) b`),
        // Every review of the product (any status), by period
        selectRows<{ bucket: string; n: number; total: number; positive: number; negative: number }>(db, sql`
            SELECT CASE WHEN created_at >= ${period.start} THEN 'current'
                        WHEN created_at >= ${windowStart} THEN 'previous'
                        ELSE 'older' END AS bucket,
                   COUNT(*) AS n, SUM(rating) AS total, SUM(rating >= 4) AS positive, SUM(rating <= 2) AS negative
            FROM reviews WHERE product_id = ${productId}
            GROUP BY bucket`),
        // Category ranking: paid revenue of every product sold in the category in the current period
        selectRows<{ product_id: string; revenue: number }>(db, sql`
            SELECT oi.product_id, SUM(oi.price_at_time_of_purchase * oi.quantity) AS revenue
            FROM orders o JOIN order_items oi ON oi.order_id = o.id
            WHERE o.created_at >= ${period.start} AND o.created_at <= ${now} AND ${isPaid('o')} AND ${sameCategory('oi.category')}
            GROUP BY oi.product_id ORDER BY revenue DESC, oi.product_id`),
        // Repeat buyers over the product's whole life (a period is often too short to see repeats)
        selectRows<{ buyers: number; repeat_buyers: number }>(db, sql`
            SELECT COUNT(*) AS buyers, COALESCE(SUM(t.n >= 2), 0) AS repeat_buyers
            FROM (
                SELECT o.user_id, COUNT(*) AS n
                FROM orders o
                WHERE EXISTS (SELECT 1 FROM order_items oi WHERE oi.order_id = o.id AND oi.product_id = ${productId}) AND ${isPaid('o')}
                GROUP BY o.user_id
            ) t`),
        selectRows<{ n: number }>(db, sql`SELECT COUNT(*) AS n FROM user_wishlist WHERE product_id = ${productId}`),
        // Shoppers with the product in their cart right now, and how many units
        selectRows<{ shoppers: number; units: number }>(db, sql`
            SELECT COUNT(*) AS shoppers, COALESCE(SUM(t.units), 0) AS units
            FROM (SELECT user_id, SUM(quantity) AS units FROM cart_items WHERE product_id = ${productId} GROUP BY user_id HAVING SUM(quantity) > 0) t`),
        selectRows<{ n: number }>(db, sql`SELECT COUNT(*) AS n FROM products WHERE ${sameCategory('category')}`)
    ])

    const toTotals = (row: TotalsRow | undefined): PeriodTotals => {
        if (!row) return emptyTotals()
        const paidOrders = num(row.paid_orders)
        const unitsSold = num(row.units_sold)
        return {
            checkouts: num(row.checkouts),
            paidOrders,
            unitsSold,
            revenue: round2(num(row.revenue)),
            abandoned: num(row.abandoned),
            awaitingPayment: num(row.awaiting_payment),
            cancelledAfterPayment: num(row.cancelled_after_payment),
            refunded: num(row.refunded),
            delivered: num(row.delivered),
            buyers: num(row.buyers),
            couponOrders: num(row.coupon_orders),
            discountGiven: round2(num(row.discount_given)),
            avgBasketValue: paidOrders ? round2(num(row.basket_sum) / paidOrders) : 0,
            avgUnitsPerOrder: paidOrders ? round2(unitsSold / paidOrders) : 0
        }
    }
    const currentTotals = toTotals(totalsRows.find((r) => num(r.in_current) === 1))
    const previousTotals = period.previousStart ? toTotals(totalsRows.find((r) => num(r.in_current) === 0)) : null

    const periodBuyers = num(buyerRows[0]?.buyers)
    const returning = num(buyerRows[0]?.returning_buyers)

    const reviewFigures = (key: string): ReviewFigures => {
        const r = reviewRows.find((row) => row.bucket === key)
        return r
            ? { count: num(r.n), average: Math.round((num(r.total) / num(r.n)) * 10) / 10, positive: num(r.positive), negative: num(r.negative) }
            : { count: 0, average: 0, positive: 0, negative: 0 }
    }
    const allReviewCount = reviewRows.reduce((s, r) => s + num(r.n), 0)
    const allReviewSum = reviewRows.reduce((s, r) => s + num(r.total), 0)

    const rankIndex = categoryRows.findIndex((r) => r.product_id === productId)
    const categoryRevenue = round2(categoryRows.reduce((s, r) => s + num(r.revenue), 0))
    const productRevenue = rankIndex >= 0 ? round2(num(categoryRows[rankIndex].revenue)) : 0

    const stock = Number(product.stock) || 0
    const dailyVelocity = Math.round((currentTotals.unitsSold / period.days) * 100) / 100

    const named = (rows: { name: string; revenue: number; units: number; orders: number }[]): NamedFigure[] =>
        rows.map((r) => ({ name: r.name || 'Unknown', revenue: round2(num(r.revenue)), units: num(r.units), orders: num(r.orders) }))

    const price = Number(product.price) || 0
    const discount = Number(product.discount) || 0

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
            wishlisted: num(wishlistRows[0]?.n),
            inCarts: num(cartRows[0]?.shoppers),
            cartUnits: num(cartRows[0]?.units),
            checkouts: currentTotals.checkouts,
            paid: currentTotals.paidOrders,
            delivered: currentTotals.delivered
        },
        series: rollUpSeries(
            dailyRows.map((r): DailyRow => ({ day: String(r.day), revenue: num(r.revenue), units: num(r.units), orders: num(r.orders) })),
            bucketKeys(period.start, period.end, period.bucket),
            period.bucket
        ),
        geography: { states: named(stateRows), cities: named(cityRows) },
        coupons: couponRows.map((c) => ({ code: c.code, orders: num(c.orders), revenue: round2(num(c.revenue)), discount: round2(num(c.discount)) })),
        pricePoints: priceRows
            .map((p) => ({ price: round2(num(p.price)), units: num(p.units), revenue: round2(num(p.revenue)), orders: num(p.orders) }))
            .sort((a, b) => a.price - b.price),
        timing: {
            // Monday first (DAYOFWEEK: 1 = Sunday … 7 = Saturday)
            weekday: [2, 3, 4, 5, 6, 7, 1].map((d) => {
                const r = weekdayRows.find((w) => num(w.d) === d)
                return { orders: num(r?.orders), units: num(r?.units) }
            }),
            hour: Array.from({ length: 24 }, (_, h) => {
                const r = hourRows.find((w) => num(w.h) === h)
                return { orders: num(r?.orders), units: num(r?.units) }
            })
        },
        crossSell: crossSellRows.map((c) => ({
            productId: c.product_id,
            name: c.name || 'Product',
            image: firstImage(jsonValue(c.image)),
            orders: num(c.orders),
            units: num(c.units)
        })),
        customers: {
            buyers: currentTotals.buyers,
            newToStore: Math.max(0, periodBuyers - returning),
            returning,
            buyersAllTime: num(repeatRows[0]?.buyers),
            repeatBuyersAllTime: num(repeatRows[0]?.repeat_buyers)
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
            products: num(categoryProductRows[0]?.n),
            productRevenue,
            categoryRevenue,
            share: categoryRevenue > 0 ? Math.round((productRevenue / categoryRevenue) * 1000) / 10 : 0
        },
        inventory: {
            stock,
            dailyVelocity,
            daysOfCover: dailyVelocity > 0 ? Math.floor(stock / dailyVelocity) : null
        }
    }
}

export const getProductMarketingReport = asyncHandler(async (req, res) => {
    const productId = asId(req.params.id)
    if (!productId) {
        throw new ApiError(400, 'Invalid Product ID')
    }
    const range = parseMarketingRange(req.query.range)
    const key = `${productId}:${range}`

    if (req.query.refresh === '1') reportCache.clear()
    const report = await reportCache.get(key, () => buildReport(productId, range))

    res.set('Cache-Control', 'private, max-age=60')
    res.status(200).json(new ApiResponse(200, report, 'Product marketing report'))
})
