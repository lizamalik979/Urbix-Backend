import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
    bucketKeys,
    bucketOfDay,
    localDayKey,
    parseMarketingRange,
    resolveMarketingPeriod,
    rollUpSeries,
    utcOffsetMinutes,
    utcOffsetSegments
} from '../src/utils/marketingReport.js';

const TZ = 'Asia/Kolkata';

describe('parseMarketingRange', () => {
    test('known ranges pass, anything else is 30d', () => {
        for (const r of ['7d', '30d', '90d', '12m', 'all']) assert.equal(parseMarketingRange(r), r);
        for (const bad of [undefined, '', '1y', ['7d'], 7]) assert.equal(parseMarketingRange(bad), '30d');
    });
});

describe('resolveMarketingPeriod', () => {
    const now = new Date('2026-12-15T10:00:00Z');

    test('fixed ranges have an equal previous period and a bucket by length', () => {
        const p = resolveMarketingPeriod('30d', now);
        assert.equal(p.days, 30);
        assert.equal(p.bucket, 'day');
        assert.equal(p.start.toISOString(), '2026-11-15T10:00:00.000Z');
        assert.equal(p.previousStart?.toISOString(), '2026-10-16T10:00:00.000Z');
        assert.equal(resolveMarketingPeriod('90d', now).bucket, 'week');
        assert.equal(resolveMarketingPeriod('12m', now).bucket, 'month');
    });

    test('all time starts at the first activity and has no previous period', () => {
        const p = resolveMarketingPeriod('all', now, new Date('2025-01-01T00:00:00Z'));
        assert.equal(p.previousStart, null);
        assert.equal(p.start.toISOString(), '2025-01-01T00:00:00.000Z');
        assert.equal(p.bucket, 'month');
    });

    test('all time without activity falls back to 30 days', () => {
        const p = resolveMarketingPeriod('all', now, null);
        assert.equal(p.days, 30);
        assert.equal(p.bucket, 'day');
    });
});

describe('buckets', () => {
    test('local day uses the store time zone', () => {
        // 20:00 UTC is already the next day in India
        assert.equal(localDayKey(new Date('2026-12-14T20:00:00Z'), TZ), '2026-12-15');
    });

    test('weeks start on Monday, months are YYYY-MM', () => {
        assert.equal(bucketOfDay('2026-12-17', 'week'), '2026-12-14'); // Thursday → Monday
        assert.equal(bucketOfDay('2026-12-14', 'week'), '2026-12-14');
        assert.equal(bucketOfDay('2026-12-13', 'week'), '2026-12-07'); // Sunday → previous Monday
        assert.equal(bucketOfDay('2026-12-13', 'month'), '2026-12');
    });

    test('bucketKeys lists every bucket in order, without gaps or repeats', () => {
        const keys = bucketKeys(new Date('2026-12-08T10:00:00Z'), new Date('2026-12-15T10:00:00Z'), 'day', TZ);
        assert.equal(keys.length, 8);
        assert.equal(keys[0], '2026-12-08');
        assert.equal(keys.at(-1), '2026-12-15');
        const months = bucketKeys(new Date('2025-12-15T10:00:00Z'), new Date('2026-12-15T10:00:00Z'), 'month', TZ);
        assert.equal(months.length, 13);
        assert.equal(new Set(months).size, months.length);
    });

    test('rollUpSeries sums days into buckets and zero-fills', () => {
        const series = rollUpSeries(
            [
                { day: '2026-12-14', revenue: 100.005, units: 1, orders: 1 },
                { day: '2026-12-16', revenue: 50, units: 2, orders: 1 },
                { day: '2026-11-01', revenue: 999, units: 9, orders: 9 } // outside the keys: ignored
            ],
            ['2026-12-07', '2026-12-14'],
            'week'
        );
        assert.deepEqual(series, [
            { key: '2026-12-07', revenue: 0, units: 0, orders: 0 },
            { key: '2026-12-14', revenue: 150.01, units: 3, orders: 2 }
        ]);
    });
});

describe('UTC offsets (local times in SQL without time-zone tables)', () => {
    test('offset of a zone at an instant', () => {
        assert.equal(utcOffsetMinutes(new Date('2026-06-01T12:00:00Z'), 'Asia/Kolkata'), 330);
        assert.equal(utcOffsetMinutes(new Date('2026-01-15T12:00:00Z'), 'Europe/London'), 0);
        assert.equal(utcOffsetMinutes(new Date('2026-07-15T12:00:00Z'), 'Europe/London'), 60);
        assert.equal(utcOffsetMinutes(new Date('2026-07-15T12:00:00Z'), 'America/New_York'), -240);
        assert.equal(utcOffsetMinutes(new Date('2026-07-15T12:00:00Z'), 'Asia/Kathmandu'), 345);
    });

    test('a zone without daylight saving has one segment', () => {
        const segments = utcOffsetSegments(new Date('2025-12-15T00:00:00Z'), new Date('2026-12-15T00:00:00Z'), 'Asia/Kolkata');
        assert.deepEqual(segments, [{ until: null, offsetMinutes: 330 }]);
    });

    test('daylight-saving changes are found to the minute', () => {
        const segments = utcOffsetSegments(new Date('2026-01-01T00:00:00Z'), new Date('2026-12-01T00:00:00Z'), 'Europe/London');
        assert.deepEqual(segments, [
            { until: new Date('2026-03-29T01:00:00Z'), offsetMinutes: 0 },
            { until: new Date('2026-10-25T01:00:00Z'), offsetMinutes: 60 },
            { until: null, offsetMinutes: 0 }
        ]);
    });
});
