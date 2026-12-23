/**
 * Shopping assistant settings, all from the environment (read on use, so tests and scripts can set them).
 *
 *   GEMINI_API_KEY                 required; without it the assistant answers 503
 *   GEMINI_MODEL                   required; a pinned chat model code from Google's model list. Deliberately no
 *                                  default: model codes are retired every few months, and a silent default
 *                                  would break (or change behaviour) without anyone choosing it.
 *   GEMINI_FALLBACK_MODELS         optional, comma-separated: chat models tried in order when GEMINI_MODEL is
 *                                  overloaded (503), out of quota (429) or too slow to start answering
 *   GEMINI_EMBEDDING_MODEL         default gemini-embedding-001
 *   ASSISTANT_EMBEDDING_DIMENSIONS default 768; must equal numDimensions of the Atlas vector index
 *   ASSISTANT_VECTOR_SEARCH        'on' (default when an embedding model is set) or 'off': text search only
 *   ASSISTANT_GUEST_MESSAGE_LIMIT  messages a guest can send in one session (default 30), then login is asked for
 *   ASSISTANT_USER_MESSAGE_LIMIT   messages a signed-in shopper can send in one session (default 200)
 *   ASSISTANT_RATE_LIMIT           messages per 10 minutes per shopper or IP (default 40)
 */
const intEnv = (key: string, fallback: number, min = 1): number => {
    const n = Math.floor(Number(process.env[key]));
    return Number.isFinite(n) && n >= min ? n : fallback;
};

export const assistantConfig = {
    get apiKey(): string { return (process.env.GEMINI_API_KEY || '').trim(); },
    get model(): string { return (process.env.GEMINI_MODEL || '').trim(); },
    /** GEMINI_MODEL, then GEMINI_FALLBACK_MODELS, without repeats */
    get chatModels(): string[] {
        const fallbacks = (process.env.GEMINI_FALLBACK_MODELS || '').split(',').map((m) => m.trim()).filter(Boolean);
        return [...new Set([this.model, ...fallbacks].filter(Boolean))];
    },
    get embeddingModel(): string { return (process.env.GEMINI_EMBEDDING_MODEL || 'gemini-embedding-001').trim(); },
    get embeddingDimensions(): number { return intEnv('ASSISTANT_EMBEDDING_DIMENSIONS', 768, 64); },
    get vectorSearch(): boolean { return (process.env.ASSISTANT_VECTOR_SEARCH || 'on').trim().toLowerCase() !== 'off'; },
    get guestMessageLimit(): number { return intEnv('ASSISTANT_GUEST_MESSAGE_LIMIT', 30); },
    get userMessageLimit(): number { return intEnv('ASSISTANT_USER_MESSAGE_LIMIT', 200); },
    get rateLimit(): number { return intEnv('ASSISTANT_RATE_LIMIT', 40); },

    /**
     * How long a chat model may take to send its first chunk before the next model is tried. An overloaded model
     * can take 30s just to answer 503, so waiting it out (and retrying) left shoppers with minutes of silence.
     */
    firstChunkTimeoutMs: 20_000,
    /** Tool calls the model may make while answering one message */
    maxToolSteps: 6,
    /** Earlier messages sent to the model with each new one */
    historyMessages: 20,
    /** Messages kept on a session (older ones are dropped) */
    storedMessages: 100,
    /** Longest shopper message, in characters */
    maxMessageLength: 1000,
    /** Sessions are deleted this long after their last message */
    sessionTtlDays: 30,
    /** Name of the Atlas Vector Search index on the productembeddings collection */
    vectorIndexName: 'assistant_product_vectors'
};

/** Why the assistant can't run, or null when it can. */
export const assistantUnavailableReason = (): string | null => {
    if (!assistantConfig.apiKey) return 'GEMINI_API_KEY is not set';
    if (!assistantConfig.model) return 'GEMINI_MODEL is not set';
    return null;
};
