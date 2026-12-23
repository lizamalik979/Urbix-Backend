/**
 * A small in-process cache with a time-to-live, for values that are expensive to compute and fine to be a
 * little stale (list counts). Concurrent misses for the same key share one load. Each server process has its
 * own copy, so after a write another process can serve the old value until it expires.
 */
export interface TtlCache<T> {
    /** The cached value for `key`, or the result of `load()` (cached when it resolves). */
    get(key: string, load: () => Promise<T>): Promise<T>;
    /** Forget every entry, e.g. after a write that changes the values. */
    clear(): void;
    readonly size: number;
}

export function createTtlCache<T>({ ttlMs, maxEntries = 500, now = Date.now }: {
    ttlMs: number;
    maxEntries?: number;
    now?: () => number;
}): TtlCache<T> {
    const entries = new Map<string, { value: T; expires: number }>();
    const pending = new Map<string, Promise<T>>();
    // Bumped by clear(), so a load that started before it doesn't store a value from before the write
    let generation = 0;

    return {
        async get(key, load) {
            const hit = entries.get(key);
            if (hit && hit.expires > now()) return hit.value;
            if (hit) entries.delete(key);

            const inFlight = pending.get(key);
            if (inFlight) return inFlight;

            const startedIn = generation;
            const promise = load()
                .then((value) => {
                    if (startedIn === generation) {
                        // Maps keep insertion order: past the cap, drop the oldest entry
                        if (entries.size >= maxEntries) entries.delete(entries.keys().next().value as string);
                        entries.set(key, { value, expires: now() + ttlMs });
                    }
                    return value;
                })
                .finally(() => {
                    if (pending.get(key) === promise) pending.delete(key);
                });
            pending.set(key, promise);
            return promise;
        },
        clear() {
            generation++;
            entries.clear();
            pending.clear();
        },
        get size() {
            return entries.size;
        }
    };
}
