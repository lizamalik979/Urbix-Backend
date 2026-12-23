import type { Content, Part } from '@google/genai';
import { logger } from '../../utils/logger.js';
import { AppNoteFilter } from './appNotes.js';
import type { ModelClient } from './gemini.js';
import { ToolArgumentError, type Tool, type ToolContext } from './tools.js';

/**
 * One assistant reply: stream the model's answer, run the tools it asks for, feed the results back, and repeat
 * until it answers in text. Tool calls are capped (maxSteps); when the cap is reached the model is asked once
 * more with tools switched off, so every message ends with an answer.
 */

export interface AgentTurnInput {
    client: ModelClient;
    system: string;
    history: Content[];
    message: string;
    tools: readonly Tool[];
    ctx: ToolContext;
    maxSteps: number;
}

export interface AgentTurnResult {
    text: string;
    toolCalls: string[];
    usage: { inputTokens: number; outputTokens: number };
}

export const FALLBACK_REPLY = "Sorry, I couldn't put an answer together just now. Could you try asking in a different way?";

const errorResponse = (err: unknown): Record<string, unknown> => {
    if (err instanceof ToolArgumentError) return { error: err.message };
    return { error: 'This tool failed. Try again once, or answer without it and tell the shopper you could not check.' };
};

export async function runAgentTurn({ client, system, history, message, tools, ctx, maxSteps }: AgentTurnInput): Promise<AgentTurnResult> {
    const byName = new Map(tools.map((t) => [t.declaration.name as string, t]));
    const declarations = tools.map((t) => t.declaration);
    // History may end with app notes on the shopper's side: the message joins that turn, so turns alternate
    const last = history.at(-1);
    const contents: Content[] = last?.role === 'user'
        ? [...history.slice(0, -1), { role: 'user', parts: [...(last.parts ?? []), { text: message }] }]
        : [...history, { role: 'user', parts: [{ text: message }] }];
    const result: AgentTurnResult = { text: '', toolCalls: [], usage: { inputTokens: 0, outputTokens: 0 } };
    // The model that answered the first call answers the rest of the reply (thought signatures are per model)
    let model: string | undefined;
    // Copied app notes ("[App note: …]") never reach the shopper
    const notes = new AppNoteFilter();
    const send = (text: string) => {
        if (!text) return;
        result.text += text;
        ctx.emit({ type: 'text', delta: text });
    };

    for (let step = 0; step <= maxSteps; step++) {
        const allowTools = step < maxSteps;
        const modelParts: Part[] = [];
        // Chunks report this call's running totals; the last one counts
        let callUsage = { inputTokens: 0, outputTokens: 0 };
        let stepHasText = false;

        for await (const chunk of client.stream({ system, contents, tools: declarations, allowTools, model, signal: ctx.signal })) {
            model ??= chunk.model;
            if (chunk.usage) callUsage = chunk.usage;
            for (const part of chunk.parts) {
                modelParts.push(part);
                if (part.text && !part.thought) {
                    // Text after a tool call starts a new paragraph after text written before it
                    const delta = !stepHasText && result.text.trim() ? `\n\n${part.text}` : part.text;
                    stepHasText = true;
                    send(notes.push(delta));
                }
            }
        }

        result.usage.inputTokens += callUsage.inputTokens;
        result.usage.outputTokens += callUsage.outputTokens;

        const calls = modelParts.filter((p) => p.functionCall);
        if (calls.length === 0 || !allowTools) break;

        contents.push({ role: 'model', parts: modelParts });
        const responses: Part[] = [];
        for (const part of calls) {
            const call = part.functionCall!;
            const name = call.name ?? '';
            const tool = byName.get(name);
            result.toolCalls.push(name);
            let response: Record<string, unknown>;
            if (!tool) {
                response = { error: `Unknown tool ${name}` };
            } else {
                ctx.emit({ type: 'status', label: tool.status });
                try {
                    const output = await tool.run(call.args ?? {}, ctx);
                    response = { result: output };
                } catch (err) {
                    if (ctx.signal?.aborted) throw err;
                    if (!(err instanceof ToolArgumentError)) logger.error('assistant.tool_failed', { tool: name, err });
                    response = errorResponse(err);
                }
            }
            responses.push({ functionResponse: { name, response, ...(call.id && { id: call.id }) } });
        }
        contents.push({ role: 'user', parts: responses });
    }

    send(notes.flush());
    if (!result.text.trim()) {
        result.text = FALLBACK_REPLY;
        ctx.emit({ type: 'text', delta: FALLBACK_REPLY });
    }
    return result;
}
