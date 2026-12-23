/**
 * Date handling for the product marketing report (GET /product/:id/marketing): the report ranges, the
 * period they cover (plus the equal period before it, for comparisons) and the chart buckets.
 *
 * Orders are grouped by calendar day in the store's time zone inside MongoDB; the days are rolled up here
 * into weeks or months, so the aggregation needs nothing newer than $dateToString.
 */

export const MARKETING_RANGES = ['7d', '30d', '90d', '12m', 'all'] as const;
export type MarketingRange = (typeof MARKETING_RANGES)[number];
export type MarketingBucket = 'day' | 'week' | 'month';

/** The store's time zone: days, weekdays and hours in the report are local to it. */
export const REPORT_TIME_ZONE = process.env.REPORT_TIME_ZONE || 'Asia/Kolkata';

const DAY_MS = 24 * 60 * 60 * 1000;
const RANGE_DAYS: Record<Exclude<MarketingRange, 'all'>, number> = { '7d': 7, '30d': 30, '90d': 90, '12m': 365 };

export function parseMarketingRange(value: unknown): MarketingRange {
    return typeof value === 'string' && (MARKETING_RANGES as readonly string[]).includes(value)
        ? (value as MarketingRange)
        : '30d';
}

export interface MarketingPeriod {
    start: Date;
    end: Date;
    /** Start of the equal-length period just before `start`; null for "all time". */
    previousStart: Date | null;
    bucket: MarketingBucket;
    /** Length of the period in days (at least 1). */
    days: number;
}

/**
 * The period a range covers, ending now. "all" starts at `firstActivity` (the product's first order or its
 * creation), and has no previous period.
 */
export function resolveMarketingPeriod(range: MarketingRange, now: Date, firstActivity?: Date | null): MarketingPeriod {
    if (range === 'all') {
        const start = firstActivity && firstActivity < now ? firstActivity : new Date(now.getTime() - 30 * DAY_MS);
        const days = Math.max(1, Math.ceil((now.getTime() - start.getTime()) / DAY_MS));
        return { start, end: now, previousStart: null, bucket: days <= 45 ? 'day' : days <= 180 ? 'week' : 'month', days };
    }
    const days = RANGE_DAYS[range];
    const start = new Date(now.getTime() - days * DAY_MS);
    const previousStart = new Date(start.getTime() - days * DAY_MS);
    const bucket: MarketingBucket = days <= 31 ? 'day' : days <= 120 ? 'week' : 'month';
    return { start, end: now, previousStart, bucket, days };
}

const dayFormatters = new Map<string, Intl.DateTimeFormat>();

/** The calendar day of `date` in `timeZone`, as YYYY-MM-DD (the same string $dateToString '%Y-%m-%d' gives). */
export function localDayKey(date: Date, timeZone = REPORT_TIME_ZONE): string {
    let fmt = dayFormatters.get(timeZone);
    if (!fmt) {
        fmt = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
        dayFormatters.set(timeZone, fmt);
    }
    return fmt.format(date);
}

/** The bucket a YYYY-MM-DD day falls in: the day itself, the Monday starting its week, or YYYY-MM. */
export function bucketOfDay(dayKey: string, bucket: MarketingBucket): string {
    if (bucket === 'day') return dayKey;
    if (bucket === 'month') return dayKey.slice(0, 7);
    const [y, m, d] = dayKey.split('-').map(Number);
    const utc = new Date(Date.UTC(y, m - 1, d));
    const sinceMonday = (utc.getUTCDay() + 6) % 7;
    return new Date(utc.getTime() - sinceMonday * DAY_MS).toISOString().slice(0, 10);
}

/** Every bucket from `start` to `end` in order, so the chart shows empty days, weeks or months as zero. */
export function bucketKeys(start: Date, end: Date, bucket: MarketingBucket, timeZone = REPORT_TIME_ZONE): string[] {
    const keys: string[] = [];
    const seen = new Set<string>();
    const add = (date: Date) => {
        const key = bucketOfDay(localDayKey(date, timeZone), bucket);
        if (!seen.has(key)) {
            seen.add(key);
            keys.push(key);
        }
    };
    for (let t = start.getTime(); t < end.getTime(); t += DAY_MS) add(new Date(t));
    add(end);
    return keys;
}

export interface DailyRow {
    day: string;
    revenue: number;
    units: number;
    orders: number;
}

export interface SeriesPoint {
    key: string;
    revenue: number;
    units: number;
    orders: number;
}

/** Rolls per-day rows up into the period's buckets; buckets with no sales are zero. */
export function rollUpSeries(rows: DailyRow[], keys: string[], bucket: MarketingBucket): SeriesPoint[] {
    const byKey = new Map<string, SeriesPoint>(keys.map((key) => [key, { key, revenue: 0, units: 0, orders: 0 }]));
    for (const row of rows) {
        const point = byKey.get(bucketOfDay(row.day, bucket));
        if (!point) continue;
        point.revenue += row.revenue;
        point.units += row.units;
        point.orders += row.orders;
    }
    return keys.map((key) => {
        const p = byKey.get(key)!;
        return { ...p, revenue: round2(p.revenue) };
    });
}

export const round2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
