import { FunctionCallingConfigMode, GoogleGenAI, type Content, type FunctionDeclaration, type GenerateContentResponse, type Part } from '@google/genai';
import { logger } from '../../utils/logger.js';
import { assistantConfig } from './config.js';

/**
 * The only module that talks to Gemini. Everything else uses the ModelClient interface, so the tool loop can be
 * tested with a scripted fake (test/assistantAgent.test.ts).
 *
 * Function calling is manual: we run every tool ourselves (services/assistant/agent.ts). The SDK's automatic
 * function calling is switched off, and is being removed from generateContent in its next major version anyway.
 */

export interface ModelRequest {
    system: string;
    contents: Content[];
    tools: FunctionDeclaration[];
    /** false: the model must answer in text (used once the tool-call budget is spent) */
    allowTools: boolean;
    /**
     * Use only this model. Set after the first call of a reply: function-call parts carry thought signatures,
     * which must go back to the model that made them, so a reply doesn't switch models halfway.
     */
    model?: string;
    signal?: AbortSignal;
}

export interface ModelChunk {
    parts: Part[];
    usage?: { inputTokens: number; outputTokens: number };
    /** The model that is answering */
    model?: string;
}

export interface ModelClient {
    stream(request: ModelRequest): AsyncIterable<ModelChunk>;
}

/** Every chat model was overloaded, out of quota or too slow: the shopper should try again shortly. */
export class ModelBusyError extends Error {
    constructor(readonly attempts: { model: string; reason: string }[]) {
        super(`No chat model answered: ${attempts.map((a) => `${a.model} (${a.reason})`).join(', ')}`);
        this.name = 'ModelBusyError';
    }
}

// 429 quota, 503 overloaded and the like: another model (separate quota and capacity) may still answer
const TRY_NEXT_MODEL = new Set([408, 429, 500, 502, 503, 504, 529]);

let embedClient: GoogleGenAI | null = null;
const genai = (): GoogleGenAI => {
    if (!embedClient) {
        embedClient = new GoogleGenAI({
            apiKey: assistantConfig.apiKey,
            // Embedding calls run in the background or before the first token, so short retries are fine here.
            // 4 attempts, 1s/2s/4s backoff with jitter.
            httpOptions: { retryOptions: { attempts: 4, initialDelay: 1, maxDelay: 8 } }
        });
    }
    return embedClient;
};

// Chat calls are not retried by the SDK: an overloaded model takes ~30s to answer 503, so 4 attempts kept a
// shopper waiting 2+ minutes. Instead each model gets firstChunkTimeoutMs, then the next model is tried.
let chatClient: GoogleGenAI | null = null;
const chatGenai = (): GoogleGenAI => {
    if (!chatClient) chatClient = new GoogleGenAI({ apiKey: assistantConfig.apiKey, httpOptions: { retryOptions: { attempts: 1 } } });
    return chatClient;
};

const errorStatus = (err: unknown): number | undefined => {
    const status = (err as { status?: unknown })?.status;
    return typeof status === 'number' ? status : undefined;
};

const toChunk = (chunk: GenerateContentResponse, model: string): ModelChunk => {
    const usage = chunk.usageMetadata;
    return {
        // Kept exactly as received: function-call parts carry thought signatures the model needs back
        parts: chunk.candidates?.[0]?.content?.parts ?? [],
        model,
        ...(usage && {
            usage: { inputTokens: usage.promptTokenCount ?? 0, outputTokens: (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0) }
        })
    };
};

export const geminiModelClient: ModelClient = {
    async *stream({ system, contents, tools, allowTools, model, signal }) {
        const models = model ? [model] : assistantConfig.chatModels;
        const attempts: { model: string; reason: string }[] = [];

        for (const candidate of models) {
            // Aborts this attempt if the first chunk is slow; cleared once it arrives
            const slow = new AbortController();
            const timer = setTimeout(() => slow.abort(), assistantConfig.firstChunkTimeoutMs);
            const abortSignal = signal ? AbortSignal.any([signal, slow.signal]) : slow.signal;
            let iterator: AsyncIterator<GenerateContentResponse>;
            let first: IteratorResult<GenerateContentResponse>;
            const hasParts = (r: IteratorResult<GenerateContentResponse>) =>
                !r.done && (r.value.candidates?.[0]?.content?.parts?.length ?? 0) > 0;
            try {
                const stream = await chatGenai().models.generateContentStream({
                    model: candidate,
                    contents,
                    config: {
                        systemInstruction: system,
                        tools: [{ functionDeclarations: tools }],
                        toolConfig: { functionCallingConfig: { mode: allowTools ? FunctionCallingConfigMode.AUTO : FunctionCallingConfigMode.NONE } },
                        automaticFunctionCalling: { disable: true },
                        // Temperature is left at the model default: Google advises against lowering it on Gemini 3 models
                        maxOutputTokens: 2048,
                        abortSignal
                    }
                });
                iterator = stream[Symbol.asyncIterator]();
                // Gemini can open the stream (HTTP 200), send empty chunks, then an in-stream 503 error chunk.
                // Until a chunk carries content nothing has reached the shopper, so that still counts as busy.
                do first = await iterator.next(); while (!first.done && !hasParts(first));
            } catch (err) {
                clearTimeout(timer);
                if (signal?.aborted) throw err;
                const status = errorStatus(err);
                if (!slow.signal.aborted && !(status && TRY_NEXT_MODEL.has(status))) throw err;
                const reason = slow.signal.aborted ? `no reply in ${assistantConfig.firstChunkTimeoutMs / 1000}s` : `HTTP ${status}`;
                attempts.push({ model: candidate, reason });
                logger.warn('assistant.model_unavailable', { model: candidate, reason });
                continue;
            }
            clearTimeout(timer);

            // From the first chunk on, the answer is streaming: errors now end the reply rather than switch models
            // (the shopper has seen part of it). An overload partway through is still "busy", not a failure.
            try {
                for (let next = first; !next.done; next = await iterator.next()) yield toChunk(next.value, candidate);
            } catch (err) {
                const status = errorStatus(err);
                if (signal?.aborted || !(status && TRY_NEXT_MODEL.has(status))) throw err;
                throw new ModelBusyError([...attempts, { model: candidate, reason: `HTTP ${status} mid-stream` }]);
            }
            return;
        }
        throw new ModelBusyError(attempts);
    }
};

export type EmbeddingTask = 'RETRIEVAL_DOCUMENT' | 'RETRIEVAL_QUERY';

/**
 * Embeddings for `texts`, in order, normalised to unit length (Google recommends normalising vectors cut below
 * the model's full size). Products are embedded as RETRIEVAL_DOCUMENT, shopper questions as RETRIEVAL_QUERY.
 */
export async function embedTexts(texts: string[], task: EmbeddingTask, signal?: AbortSignal): Promise<number[][]> {
    if (texts.length === 0) return [];
    const response = await genai().models.embedContent({
        model: assistantConfig.embeddingModel,
        contents: texts,
        config: {
            taskType: task,
            outputDimensionality: assistantConfig.embeddingDimensions,
            ...(signal && { abortSignal: signal })
        }
    });
    const vectors = (response.embeddings ?? []).map((e) => normalise(e.values ?? []));
    if (vectors.length !== texts.length || vectors.some((v) => v.length !== assistantConfig.embeddingDimensions)) {
        throw new Error(`Embedding response had ${vectors.length} vectors for ${texts.length} texts, or the wrong size`);
    }
    return vectors;
}

export function normalise(vector: number[]): number[] {
    const length = Math.hypot(...vector);
    return length > 0 ? vector.map((x) => x / length) : vector;
}
