/**
 * Structured logging: one JSON object per line, so the hosting platform's log search can filter on
 * fields (event, orderId, paymentId, ...) instead of parsing free text.
 *
 *   logger.info('payment.verified', { orderId, paymentId });
 *   const log = logger.child({ job: 'reconcile' }); log.warn('job.skipped', { reason });
 *
 * LOG_LEVEL = debug | info (default) | warn | error | silent
 */

type Level = 'debug' | 'info' | 'warn' | 'error';
type Fields = Record<string, unknown>;

const RANK: Record<Level | 'silent', number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

const minRank = (): number => {
    const configured = String(process.env.LOG_LEVEL || '').toLowerCase() as Level | 'silent';
    return RANK[configured] ?? RANK.info;
};

/** Errors (including the plain objects the Razorpay SDK throws) as loggable fields. */
export const serializeError = (err: unknown): Fields => {
    if (err instanceof Error) {
        const e = err as Error & { code?: unknown; statusCode?: unknown };
        return {
            name: e.name,
            message: e.message,
            ...(e.code !== undefined && { code: e.code }),
            ...(e.statusCode !== undefined && { statusCode: e.statusCode }),
            ...(e.stack && { stack: e.stack.split('\n').slice(0, 6).join('\n') })
        };
    }
    if (err && typeof err === 'object') {
        const e = err as { statusCode?: unknown; error?: { code?: unknown; description?: unknown } };
        return { statusCode: e.statusCode, code: e.error?.code, message: e.error?.description ?? 'Unknown error' };
    }
    return { message: String(err) };
};

const normalize = (fields: Fields): Fields => {
    const out: Fields = {};
    for (const [key, value] of Object.entries(fields)) {
        if (value === undefined) continue;
        out[key] = key === 'err' || key === 'error' ? serializeError(value)
            // ObjectIds and Dates become strings rather than {} / nested objects
            : value && typeof value === 'object' && 'toHexString' in value ? String(value)
            : value;
    }
    return out;
};

export interface Logger {
    debug(event: string, fields?: Fields): void;
    info(event: string, fields?: Fields): void;
    warn(event: string, fields?: Fields): void;
    error(event: string, fields?: Fields): void;
    child(bindings: Fields): Logger;
}

const make = (bindings: Fields): Logger => {
    const write = (level: Level, event: string, fields: Fields = {}) => {
        if (RANK[level] < minRank()) return;
        let line: string;
        try {
            line = JSON.stringify({ ts: new Date().toISOString(), level, event, ...bindings, ...normalize(fields) });
        } catch {
            line = JSON.stringify({ ts: new Date().toISOString(), level, event, ...bindings, note: 'fields not serializable' });
        }
        (level === 'warn' || level === 'error' ? process.stderr : process.stdout).write(`${line}\n`);
    };
    return {
        debug: (e, f) => write('debug', e, f),
        info: (e, f) => write('info', e, f),
        warn: (e, f) => write('warn', e, f),
        error: (e, f) => write('error', e, f),
        child: (more) => make({ ...bindings, ...normalize(more) })
    };
};

export const logger: Logger = make({ service: 'urbix-backend' });
