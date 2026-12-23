import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { Part } from '@google/genai';
import { FALLBACK_REPLY, runAgentTurn } from '../src/services/assistant/agent.js';
import type { ModelChunk, ModelClient, ModelRequest } from '../src/services/assistant/gemini.js';
import { ToolArgumentError, type Tool, type ToolContext } from '../src/services/assistant/tools.js';
import type { AssistantEvent } from '../src/services/assistant/events.js';

/** A model that plays back one scripted reply (a list of chunks) per call, and records every request. */
const scripted = (replies: Part[][][]) => {
    const requests: ModelRequest[] = [];
    const client: ModelClient = {
        async *stream(request) {
            requests.push(structuredClone({ ...request, signal: undefined }));
            const reply = replies[requests.length - 1] ?? [[{ text: '' }]];
            for (const parts of reply) yield { parts, usage: { inputTokens: 10, outputTokens: 5 } } satisfies ModelChunk;
        }
    };
    return { client, requests };
};

const tool = (name: string, run: Tool['run']): Tool => ({
    status: `Running ${name}`,
    declaration: { name, description: name, parametersJsonSchema: { type: 'object', properties: {} } },
    run
});

const context = () => {
    const events: AssistantEvent[] = [];
    const ctx: ToolContext = { user: null, emit: (e) => events.push(e), shown: [], cartSuggestions: [], seen: [] };
    return { ctx, events };
};

const run = (client: ModelClient, tools: Tool[], ctx: ToolContext, maxSteps = 6) =>
    runAgentTurn({ client, system: 'sys', history: [], message: 'hello', tools, ctx, maxSteps });

describe('assistant tool loop', () => {
    test('a plain answer streams its text', async () => {
        const { client, requests } = scripted([[[{ text: 'Hi ' }], [{ text: 'there' }]]]);
        const { ctx, events } = context();
        const result = await run(client, [], ctx);
        assert.equal(result.text, 'Hi there');
        assert.deepEqual(events, [{ type: 'text', delta: 'Hi ' }, { type: 'text', delta: 'there' }]);
        assert.equal(requests.length, 1);
        assert.equal(requests[0].contents.at(-1)?.parts?.[0]?.text, 'hello');
        assert.deepEqual(result.usage, { inputTokens: 10, outputTokens: 5 });
    });

    test('runs a requested tool and sends its result back with the call id and signature intact', async () => {
        const call: Part = { functionCall: { id: 'c1', name: 'search_products', args: { query: 'oats' } }, thoughtSignature: 'sig' };
        const { client, requests } = scripted([[[call]], [[{ text: 'Found oats.' }]]]);
        const { ctx, events } = context();
        let received: unknown;
        const result = await run(client, [tool('search_products', async (args) => { received = args; return { products: [] }; })], ctx);

        assert.deepEqual(received, { query: 'oats' });
        assert.equal(result.text, 'Found oats.');
        assert.deepEqual(result.toolCalls, ['search_products']);
        assert.ok(events.some((e) => e.type === 'status' && e.label === 'Running search_products'));
        const second = requests[1].contents;
        assert.deepEqual(second.at(-2), { role: 'model', parts: [call] });
        assert.deepEqual(second.at(-1), { role: 'user', parts: [{ functionResponse: { name: 'search_products', response: { result: { products: [] } }, id: 'c1' } }] });
        assert.deepEqual(result.usage, { inputTokens: 20, outputTokens: 10 });
    });

    test('unknown tools and bad arguments go back to the model as errors', async () => {
        const { client, requests } = scripted([
            [[{ functionCall: { name: 'delete_everything', args: {} } }, { functionCall: { name: 'get_product_details', args: {} } }]],
            [[{ text: 'Sorry.' }]]
        ]);
        const { ctx } = context();
        await run(client, [tool('get_product_details', async () => { throw new ToolArgumentError('product_id must be a product id'); })], ctx);
        const responses = requests[1].contents.at(-1)?.parts?.map((p) => p.functionResponse?.response);
        assert.deepEqual(responses, [{ error: 'Unknown tool delete_everything' }, { error: 'product_id must be a product id' }]);
    });

    test('an unexpected tool failure gives the model a generic error, not the internals', async () => {
        const { client, requests } = scripted([[[{ functionCall: { name: 't', args: {} } }]], [[{ text: 'ok' }]]]);
        const { ctx } = context();
        await run(client, [tool('t', async () => { throw new Error('connection string mongodb://secret'); })], ctx);
        const response = JSON.stringify(requests[1].contents.at(-1));
        assert.doesNotMatch(response, /secret/);
        assert.match(response, /This tool failed/);
    });

    test('after maxSteps tool rounds the model must answer without tools', async () => {
        const callAgain: Part[][] = [[{ functionCall: { name: 't', args: {} } }]];
        const { client, requests } = scripted([callAgain, callAgain, [[{ text: 'Done.' }]]]);
        const { ctx } = context();
        const result = await run(client, [tool('t', async () => ({}))], ctx, 2);
        assert.deepEqual(requests.map((r) => r.allowTools), [true, true, false]);
        assert.equal(result.text, 'Done.');
        assert.equal(result.toolCalls.length, 2);
    });

    test('thoughts are not shown; an empty answer gets the fallback reply', async () => {
        const { client } = scripted([[[{ text: 'thinking about it', thought: true }]]]);
        const { ctx, events } = context();
        const result = await run(client, [], ctx);
        assert.equal(result.text, FALLBACK_REPLY);
        assert.deepEqual(events, [{ type: 'text', delta: FALLBACK_REPLY }]);
    });

    test('text after a tool call starts a new paragraph', async () => {
        const { client } = scripted([[[{ text: 'Let me check.' }, { functionCall: { name: 't', args: {} } }]], [[{ text: 'Here it is.' }]]]);
        const { ctx } = context();
        const result = await run(client, [tool('t', async () => ({}))], ctx);
        assert.equal(result.text, 'Let me check.\n\nHere it is.');
    });

    test('the rest of a reply goes to the model that answered first', async () => {
        const requests: ModelRequest[] = [];
        const client: ModelClient = {
            async *stream(request) {
                requests.push(request);
                yield requests.length === 1
                    ? { parts: [{ functionCall: { name: 't', args: {} }, thoughtSignature: 'sig' }], model: 'fallback-model' }
                    : { parts: [{ text: 'Done.' }], model: 'fallback-model' };
            }
        };
        const { ctx } = context();
        await run(client, [tool('t', async () => ({}))], ctx);
        assert.deepEqual(requests.map((r) => r.model), [undefined, 'fallback-model']);
    });
});

describe('assistant replies and app notes', () => {
    test('notes the model copies never reach the shopper or the saved reply', async () => {
        const { client } = scripted([[[{ text: 'Mustard oil it is.\n[Product cards ' }], [{ text: 'shown: Mustard Oil (id 1, option "1 ltr")]\nTap Add.' }]]]);
        const { ctx, events } = context();
        const result = await run(client, [], ctx);
        const streamed = events.flatMap((e) => (e.type === 'text' ? [e.delta] : [])).join('');
        assert.equal(streamed, 'Mustard oil it is.\n\nTap Add.');
        assert.equal(result.text, streamed);
    });

    test('the message joins a history that ends with an app note', async () => {
        const { client, requests } = scripted([[[{ text: 'ok' }]]]);
        const { ctx } = context();
        await runAgentTurn({
            client, system: 's', tools: [], ctx, maxSteps: 1, message: 'second one?',
            history: [{ role: 'user', parts: [{ text: 'oil' }] }, { role: 'model', parts: [{ text: 'here' }] }, { role: 'user', parts: [{ text: '[App note: …]' }] }]
        });
        assert.deepEqual(requests[0].contents.map((c) => c.role), ['user', 'model', 'user']);
        assert.deepEqual(requests[0].contents[2].parts?.map((p) => p.text), ['[App note: …]', 'second one?']);
    });
});
