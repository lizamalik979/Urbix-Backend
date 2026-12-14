import type { NextFunction, Request, Response } from 'express';

/**
 * NoSQL-injection guard for request input.
 *
 * Any object key that starts with "$" (MongoDB operators such as $gt, $$gt, $where) or contains "."
 * (dotted paths) is dropped entirely, at every depth, so attacker-supplied objects can never turn into
 * query operators. Keys that could pollute prototypes are dropped too. String values are trimmed but
 * otherwise left alone (they can't become operators on their own).
 *
 * Express 5 parses query strings with the "simple" parser, so req.query values are strings or arrays of
 * strings; only req.body can carry nested objects.
 */
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export const isUnsafeKey = (key: string): boolean => key.startsWith('$') || key.includes('.') || FORBIDDEN_KEYS.has(key);

export const sanitizeObject = (obj: unknown, depth = 0): unknown => {
    if (obj === null || typeof obj !== 'object') {
        return typeof obj === 'string' ? obj.trim() : obj;
    }
    // Deeply nested payloads are never legitimate here and are a cheap DoS vector
    if (depth > 10) return undefined;

    if (Array.isArray(obj)) {
        return obj.map((item: unknown) => sanitizeObject(item, depth + 1));
    }

    const sanitized: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj)) {
        if (isUnsafeKey(key)) continue;
        sanitized[key] = sanitizeObject(value, depth + 1);
    }
    return sanitized;
};

export const sanitizeInputs = (req: Request, res: Response, next: NextFunction): void => {
    if (req.body && typeof req.body === 'object') {
        req.body = sanitizeObject(req.body);
    }
    // Express 5: req.query is a getter, so mutate in place
    const query = req.query as Record<string, unknown> | undefined;
    if (query && typeof query === 'object') {
        for (const key of Object.keys(query)) {
            if (isUnsafeKey(key)) {
                delete query[key];
                continue;
            }
            const value = query[key];
            if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
                delete query[key];
            } else if (Array.isArray(value)) {
                query[key] = value.filter((x): x is string => typeof x === 'string').map((x) => x.trim());
            } else if (typeof value === 'string') {
                query[key] = value.trim();
            }
        }
    }
    next();
};
