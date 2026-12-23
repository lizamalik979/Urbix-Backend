import { isValidId } from '../db/ids.js';
import validator from 'validator';
import type { NextFunction, Request, Response } from 'express';
import { ApiError } from './ApiError.js';

/**
 * Small dependency-free request validator.
 *
 * Each field rule is built with the helpers below, e.g.
 *   validateBody({ email: v.email(), password: v.string({ min: 8, max: 128 }) })
 *
 * Rules coerce where it is safe (numbers sent as strings, phone numbers sent as numbers),
 * reject anything else with a 400 that lists every bad field, and replace req.body with the
 * cleaned values merged over the original body (unknown keys are kept so legacy clients keep working).
 */

export type RuleResult = { value?: unknown; error?: undefined } | { value?: undefined; error: string };
/** A field rule: receives the raw value and the field name, returns a cleaned value or an error. */
export type Rule = (val: unknown, field: string) => RuleResult;
export type Schema = Record<string, Rule>;

interface BaseOpts {
    required?: boolean;
    default?: unknown;
}

export interface StringOpts extends BaseOpts {
    min?: number;
    max?: number;
    trim?: boolean;
    pattern?: RegExp;
    patternMessage?: string;
    lowercase?: boolean;
}

export interface NumberOpts extends BaseOpts {
    integer?: boolean;
    min?: number;
    max?: number;
}

export interface ArrayOpts extends BaseOpts {
    min?: number;
    max?: number;
}

export interface ObjectOpts extends BaseOpts {
    keepUnknown?: boolean;
}

const fail = (msg: string): RuleResult => ({ error: msg });
const ok = (value: unknown): RuleResult => ({ value });

const isMissing = (val: unknown): boolean =>
    val === undefined || val === null || (typeof val === 'string' && val.trim() === '');

const withRequired = (rule: Rule, opts: BaseOpts = {}): Rule => (val, field) => {
    if (isMissing(val)) {
        if (opts.required) return fail(`${field} is required`);
        return ok(opts.default !== undefined ? opts.default : undefined);
    }
    return rule(val, field);
};

export const v = {
    /** Strings; numbers and booleans are converted to strings (e.g. phone: 9876543210). */
    string: (opts: StringOpts = {}): Rule => withRequired((val, field) => {
        if (typeof val === 'number' || typeof val === 'boolean') val = String(val);
        if (typeof val !== 'string') return fail(`${field} must be text`);
        const out = opts.trim === false ? val : val.trim();
        const max = opts.max ?? 1000;
        if (opts.min && out.length < opts.min) return fail(`${field} must be at least ${opts.min} characters`);
        if (out.length > max) return fail(`${field} must be at most ${max} characters`);
        if (opts.pattern && !opts.pattern.test(out)) return fail(opts.patternMessage || `${field} has an invalid format`);
        if (opts.lowercase) return ok(out.toLowerCase());
        return ok(out);
    }, opts),

    email: (opts: BaseOpts = {}): Rule => withRequired((val, field) => {
        if (typeof val !== 'string') return fail(`${field} must be an email address`);
        const out = val.trim().toLowerCase();
        if (out.length > 254 || !validator.isEmail(out)) return fail(`${field} must be a valid email address`);
        return ok(out);
    }, opts),

    number: (opts: NumberOpts = {}): Rule => withRequired((val, field) => {
        const num = typeof val === 'number' ? val : (typeof val === 'string' ? Number(val.trim()) : NaN);
        if (!Number.isFinite(num)) return fail(`${field} must be a number`);
        if (opts.integer && !Number.isInteger(num)) return fail(`${field} must be a whole number`);
        if (opts.min !== undefined && num < opts.min) return fail(`${field} must be at least ${opts.min}`);
        if (opts.max !== undefined && num > opts.max) return fail(`${field} must be at most ${opts.max}`);
        return ok(num);
    }, opts),

    boolean: (opts: BaseOpts = {}): Rule => withRequired((val, field) => {
        if (typeof val === 'boolean') return ok(val);
        if (val === 'true' || val === '1' || val === 1) return ok(true);
        if (val === 'false' || val === '0' || val === 0) return ok(false);
        return fail(`${field} must be true or false`);
    }, opts),

    oneOf: (values: readonly unknown[], opts: BaseOpts = {}): Rule => withRequired((val, field) => {
        if (!values.includes(val)) return fail(`${field} must be one of: ${values.join(', ')}`);
        return ok(val);
    }, opts),

    objectId: (opts: BaseOpts = {}): Rule => withRequired((val, field) => {
        // 24 hex characters (MongoDB-style IDs are kept in MySQL); returned lowercase, as stored
        const text = typeof val === 'string' ? val : val && typeof val === 'object' ? String(val) : '';
        if (!isValidId(text)) return fail(`${field} must be a valid ID`);
        return ok(text.toLowerCase());
    }, opts),

    /** Arrays (JSON strings from multipart forms are parsed). */
    array: (itemRule?: Rule | null, opts: ArrayOpts = {}): Rule => withRequired((val, field) => {
        let arr: unknown = val;
        if (typeof arr === 'string') {
            try { arr = JSON.parse(arr); } catch { return fail(`${field} must be a JSON array`); }
        }
        if (!Array.isArray(arr)) return fail(`${field} must be a list`);
        if (opts.min && arr.length < opts.min) return fail(`${field} must have at least ${opts.min} item(s)`);
        if (arr.length > (opts.max ?? 100)) return fail(`${field} can have at most ${opts.max ?? 100} items`);
        if (!itemRule) return ok(arr);
        const out: unknown[] = [];
        for (let i = 0; i < arr.length; i++) {
            const res = itemRule(arr[i], `${field}[${i}]`);
            if (res.error !== undefined) return res;
            out.push(res.value);
        }
        return ok(out);
    }, opts),

    /** Nested objects validated against a sub-schema (JSON strings are parsed). */
    object: (schema?: Schema | null, opts: ObjectOpts = {}): Rule => withRequired((val, field) => {
        let obj: unknown = val;
        if (typeof obj === 'string') {
            try { obj = JSON.parse(obj); } catch { return fail(`${field} must be a JSON object`); }
        }
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return fail(`${field} must be an object`);
        if (!schema) return ok(obj);
        const { errors, value } = runSchema(schema, obj as Record<string, unknown>, `${field}.`);
        if (errors.length) return fail(errors.join('; '));
        return ok(opts.keepUnknown ? { ...(obj as Record<string, unknown>), ...value } : value);
    }, opts),

    /** Escape hatch: any value, optionally checked by a custom function returning an error string or null. */
    any: (check?: ((val: unknown, field: string) => string | null | undefined) | null, opts: BaseOpts = {}): Rule =>
        withRequired((val, field) => {
            const msg = check ? check(val, field) : null;
            return msg ? fail(msg) : ok(val);
        }, opts)
};

export const runSchema = (
    schema: Schema,
    input: Record<string, unknown> | null | undefined = {},
    prefix = ''
): { errors: string[]; value: Record<string, unknown> } => {
    const errors: string[] = [];
    const value: Record<string, unknown> = {};
    for (const [key, rule] of Object.entries(schema)) {
        const res = rule(input?.[key], `${prefix}${key}`);
        if (res.error !== undefined) errors.push(res.error);
        else if (res.value !== undefined) value[key] = res.value;
    }
    return { errors, value };
};

/** Express middleware: validate req.body against a schema. */
export const validateBody = (schema: Schema) => (req: Request, res: Response, next: NextFunction): void => {
    const { errors, value } = runSchema(schema, req.body || {});
    if (errors.length) {
        throw new ApiError(400, errors.join('; '), errors);
    }
    req.body = { ...(req.body || {}), ...value };
    next();
};

/** Express middleware: validate req.query (values are copied onto req.validatedQuery; Express 5 req.query is read-only). */
export const validateQuery = (schema: Schema) => (req: Request, res: Response, next: NextFunction): void => {
    const { errors, value } = runSchema(schema, (req.query || {}) as Record<string, unknown>);
    if (errors.length) {
        throw new ApiError(400, errors.join('; '), errors);
    }
    (req as Request & { validatedQuery?: Record<string, unknown> }).validatedQuery = { ...(req.query || {}), ...value };
    next();
};

/** Escape user text before using it inside a RegExp / $regex. */
export const escapeRegex = (text: unknown = ''): string => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export interface PageParams {
    page: number;
    limit: number;
    skip: number;
}

/** Parse page/limit query params into safe numbers. */
export const getPagination = (
    query: Record<string, unknown> = {},
    { defaultLimit = 20, maxLimit = 100 }: { defaultLimit?: number; maxLimit?: number } = {}
): PageParams => {
    const page = Math.max(1, Math.floor(Number(query.page)) || 1);
    const limit = Math.min(maxLimit, Math.max(1, Math.floor(Number(query.limit)) || defaultLimit));
    return { page, limit, skip: (page - 1) * limit };
};

export interface Pagination {
    total: number;
    page: number;
    limit: number;
    totalPages: number;
    hasNextPage: boolean;
}

export const buildPagination = (total: number, page: number, limit: number): Pagination => {
    const totalPages = Math.max(1, Math.ceil(total / limit));
    return { total, page, limit, totalPages, hasNextPage: page < totalPages };
};
