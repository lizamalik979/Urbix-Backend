import { logger } from './logger.js';

/**
 * Retry with exponential backoff and jitter, for calls to payment gateways.
 *
 * Only temporary failures are retried (network errors, timeouts, HTTP 429 and 5xx). A 4xx such as
 * "bad request" or "already captured" is returned to the caller at once, because repeating it can't help.
 */

export class TimeoutError extends Error {
    override name = 'TimeoutError';
    constructor(label: string, ms: number) {
        super(`${label} timed out after ${ms} ms`);
    }
}

const NETWORK_CODES = new Set([
    'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH',
    'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET', 'ERR_NETWORK'
]);

/** Whether a gateway call that failed with `err` is worth trying again. */
export const isTransientError = (err: unknown): boolean => {
    if (err instanceof TimeoutError) return true;
    if (!err || typeof err !== 'object') return false;
    const e = err as { statusCode?: unknown; status?: unknown; code?: unknown };
    const status = Number(e.statusCode ?? e.status);
    if (Number.isFinite(status) && status > 0) return status === 429 || status >= 500;
    if (typeof e.code === 'string' && NETWORK_CODES.has(e.code)) return true;
    // The Razorpay SDK turns a request that got no response into a TypeError (it reads
    // err.response.status on an undefined response), so a TypeError without a status is a network failure
    return err instanceof TypeError;
};

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Reject with TimeoutError if `promise` hasn't settled within `ms` (the SDKs set no timeout of their own). */
export const withTimeout = <T>(promise: Promise<T>, ms: number, label: string): Promise<T> => {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new TimeoutError(label, ms)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

export interface RetryOptions {
    /** Name of the operation, for logs and timeout errors */
    label: string;
    /** Retries after the first attempt (default 3, so at most 4 calls) */
    retries?: number;
    baseDelayMs?: number;
    maxDelayMs?: number;
    /** Per-attempt timeout (default 15 s) */
    timeoutMs?: number;
    isRetryable?: (err: unknown) => boolean;
    /** Injectable for tests */
    wait?: (ms: number) => Promise<void>;
}

/** Delay before retry number `attempt` (0-based): exponential, capped, with "equal jitter". */
export const backoffDelay = (attempt: number, baseDelayMs: number, maxDelayMs: number, random = Math.random): number => {
    const ceiling = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
    return Math.round(ceiling / 2 + random() * (ceiling / 2));
};

export const withRetry = async <T>(fn: (attempt: number) => Promise<T>, options: RetryOptions): Promise<T> => {
    const {
        label,
        retries = 3,
        baseDelayMs = 300,
        maxDelayMs = 5000,
        timeoutMs = 15000,
        isRetryable = isTransientError,
        wait = sleep
    } = options;

    for (let attempt = 0; ; attempt += 1) {
        try {
            return await withTimeout(fn(attempt), timeoutMs, label);
        } catch (err) {
            if (attempt >= retries || !isRetryable(err)) throw err;
            const delayMs = backoffDelay(attempt, baseDelayMs, maxDelayMs);
            logger.warn('gateway.retry', { op: label, attempt: attempt + 1, of: retries + 1, delayMs, err });
            await wait(delayMs);
        }
    }
};
