import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { assistantConfig } from '../src/services/assistant/config.js';
import { geminiModelClient, ModelBusyError, type ModelChunk } from '../src/services/assistant/gemini.js';

/**
 * The chat client's model fallback, against a stubbed fetch: an overloaded or slow model must not hold up a
 * reply, and the next model in GEMINI_MODEL, GEMINI_FALLBACK_MODELS should answer instead.
 */

type Behaviour = 'ok' | 503 | 429 | 400 | 'hang' | 'stream503' | 'late503';
const realFetch = globalThis.fetch;
const realTimeout = assistantConfig.firstChunkTimeoutMs;
let calls: string[] = [];

const sse = (text: string) => new Response(
    `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text }] } }] })}\r\n\r\n`,
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
);

const stubModels = (behaviours: Record<string, Behaviour>) => {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const model = /models\/([^:]+):/.exec(String(input))?.[1] ?? '?';
        calls.push(model);
        const behaviour = behaviours[model] ?? 'ok';
        if (behaviour === 'ok') return sse(`hi from ${model}`);
        if (behaviour === 'stream503') {
            // HTTP 200, an empty chunk, then the 503 as an error chunk inside the stream
            const empty = JSON.stringify({ candidates: [{ content: { role: 'model', parts: [] } }] });
            const error = JSON.stringify({ error: { code: 503, message: 'high demand', status: 'UNAVAILABLE' } });
            return new Response(`data: ${empty}\r\n\r\ndata: ${error}\r\n\r\n`, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
        }
        if (behaviour === 'late503') {
            // Some text streams, then the 503 arrives as an error chunk
            const text = JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'partial' }] } }] });
            const error = JSON.stringify({ error: { code: 503, message: 'high demand', status: 'UNAVAILABLE' } });
            return new Response(`data: ${text}\r\n\r\ndata: ${error}\r\n\r\n`, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
        }
        if (behaviour === 'hang') {
            return new Promise<Response>((_resolve, reject) => {
                init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
            });
        }
        return new Response(JSON.stringify({ error: { code: behaviour, message: 'nope', status: 'X' } }), { status: behaviour });
    }) as typeof fetch;
};

const collect = async (model?: string) => {
    const chunks: ModelChunk[] = [];
    for await (const chunk of geminiModelClient.stream({ system: 's', contents: [{ role: 'user', parts: [{ text: 'hi' }] }], tools: [], allowTools: true, model })) {
        chunks.push(chunk);
    }
    return chunks;
};

describe('gemini chat client fallback', () => {
    beforeEach(() => {
        calls = [];
        process.env.GEMINI_API_KEY = 'test-key';
        process.env.GEMINI_MODEL = 'main';
        process.env.GEMINI_FALLBACK_MODELS = 'backup, main ,spare';
        (assistantConfig as { firstChunkTimeoutMs: number }).firstChunkTimeoutMs = 200;
    });
    afterEach(() => {
        globalThis.fetch = realFetch;
        (assistantConfig as { firstChunkTimeoutMs: number }).firstChunkTimeoutMs = realTimeout;
    });

    test('model list is GEMINI_MODEL then the fallbacks, without repeats', () => {
        assert.deepEqual(assistantConfig.chatModels, ['main', 'backup', 'spare']);
    });

    test('the main model answers when it can, once', async () => {
        stubModels({});
        const chunks = await collect();
        assert.deepEqual(calls, ['main']);
        assert.equal(chunks[0].parts[0].text, 'hi from main');
        assert.equal(chunks[0].model, 'main');
    });

    test('an overloaded (503) or out-of-quota (429) model is skipped without retries', async () => {
        stubModels({ main: 503, backup: 429 });
        const chunks = await collect();
        assert.deepEqual(calls, ['main', 'backup', 'spare']);
        assert.equal(chunks[0].model, 'spare');
    });

    test('a 503 sent inside the stream, before any content, still moves on to the next model', async () => {
        stubModels({ main: 'stream503' });
        const chunks = await collect();
        assert.deepEqual(calls, ['main', 'backup']);
        assert.equal(chunks.length, 1);
        assert.equal(chunks[0].model, 'backup');
    });

    test('a 503 after content has streamed ends the reply as busy, without switching models', async () => {
        stubModels({ main: 'late503' });
        const chunks: ModelChunk[] = [];
        await assert.rejects(async () => {
            for await (const chunk of geminiModelClient.stream({ system: 's', contents: [{ role: 'user', parts: [{ text: 'hi' }] }], tools: [], allowTools: true })) {
                chunks.push(chunk);
            }
        }, (err: unknown) => err instanceof ModelBusyError && err.attempts[0].reason === 'HTTP 503 mid-stream');
        assert.deepEqual(calls, ['main']);
        assert.equal(chunks[0].parts[0].text, 'partial');
    });

    test('a model that sends nothing in time is skipped', async () => {
        stubModels({ main: 'hang' });
        const chunks = await collect();
        assert.deepEqual(calls, ['main', 'backup']);
        assert.equal(chunks[0].model, 'backup');
    });

    test('when every model is busy the error says so', async () => {
        stubModels({ main: 503, backup: 503, spare: 'hang' });
        await assert.rejects(collect(), (err: unknown) => err instanceof ModelBusyError && err.attempts.length === 3);
    });

    test('a request error (400) is not hidden by trying other models', async () => {
        stubModels({ main: 400 });
        await assert.rejects(collect(), (err: unknown) => !(err instanceof ModelBusyError));
        assert.deepEqual(calls, ['main']);
    });

    test('a pinned model is the only one tried', async () => {
        stubModels({ backup: 503 });
        await assert.rejects(collect('backup'), ModelBusyError);
        assert.deepEqual(calls, ['backup']);
    });
});
