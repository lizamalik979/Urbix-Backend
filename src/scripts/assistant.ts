/**
 * Shopping assistant setup and checks.
 *
 *   npm run assistant -- index        create the Atlas Vector Search index on productembeddings (once per cluster)
 *   npm run assistant -- embed        embed new and changed products (first run: the whole catalogue)
 *   npm run assistant -- status       index state and how many products have embeddings
 *   npm run assistant -- ask "spicy snacks under 100"
 *                                     one question through the real model and tools, printing every event
 *   npm run assistant -- eval [--only=allergy] [--out=eval-results.json]
 *                                     run the test questions (test/fixtures/assistantEval.json) and score them
 *
 * Needs MONGODB_URI, JWT_TOKEN_SECRET, GEMINI_API_KEY and GEMINI_MODEL in .env.
 */
import 'dotenv/config';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import mongoose from 'mongoose';
import type { Content } from '@google/genai';
import { connectDB } from '../db/MongoDB.js';
import { Product } from '../models/product.model.js';
import { ProductEmbedding } from '../models/productEmbedding.model.js';
import { assistantConfig, assistantUnavailableReason } from '../services/assistant/config.js';
import { runAgentTurn } from '../services/assistant/agent.js';
import type { AssistantEvent } from '../services/assistant/events.js';
import { geminiModelClient } from '../services/assistant/gemini.js';
import { buildSystemPrompt } from '../services/assistant/prompt.js';
import { ASSISTANT_TOOLS, listCategories, showMentionedProducts, type ToolContext } from '../services/assistant/tools.js';
import { syncProductEmbeddings, vectorIndexDefinition } from '../services/assistant/embeddingSync.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EVAL_FILE = path.resolve(__dirname, '../../test/fixtures/assistantEval.json');

const arg = (name: string): string | undefined => {
    const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
    return hit ? hit.slice(name.length + 3) : undefined;
};

type SearchIndexInfo = { name: string; status?: string; queryable?: boolean };

const listIndexes = async (): Promise<SearchIndexInfo[]> =>
    (await ProductEmbedding.collection.listSearchIndexes().toArray()) as SearchIndexInfo[];

async function createIndex() {
    // The collection must exist before a search index can be made on it
    await ProductEmbedding.createCollection().catch(() => undefined);
    const existing = (await listIndexes()).find((i) => i.name === assistantConfig.vectorIndexName);
    if (existing) {
        console.log(`Index ${existing.name} already exists (status ${existing.status ?? 'unknown'}). To change its size, drop it in Atlas and run this again.`);
        return;
    }
    await ProductEmbedding.collection.createSearchIndex({
        name: assistantConfig.vectorIndexName,
        type: 'vectorSearch',
        definition: vectorIndexDefinition()
    });
    console.log(`Created ${assistantConfig.vectorIndexName} (${assistantConfig.embeddingDimensions} dimensions). Atlas builds it in the background; check with "npm run assistant -- status".`);
}

async function status() {
    const [products, embedded, indexes] = await Promise.all([
        Product.estimatedDocumentCount(),
        ProductEmbedding.estimatedDocumentCount(),
        listIndexes().catch((err: Error) => { console.log(`Could not list search indexes: ${err.message}`); return []; })
    ]);
    const index = indexes.find((i) => i.name === assistantConfig.vectorIndexName);
    console.log(`Assistant:        ${assistantUnavailableReason() ?? 'configured'} (model ${assistantConfig.model || '-'})`);
    console.log(`Embedding model:  ${assistantConfig.embeddingModel}, ${assistantConfig.embeddingDimensions} dimensions, vector search ${assistantConfig.vectorSearch ? 'on' : 'off'}`);
    console.log(`Products:         ${products}, with embeddings: ${embedded}`);
    console.log(`Vector index:     ${index ? `${index.status ?? 'unknown'}${index.queryable ? ' (queryable)' : ''}` : 'missing — run "npm run assistant -- index"'}`);
}

async function embed() {
    const started = Date.now();
    const result = await syncProductEmbeddings();
    console.log(`Embedding sync done in ${((Date.now() - started) / 1000).toFixed(1)} s:`, result);
}

interface TurnRecord { text: string; toolCalls: string[]; shown: string[]; actions: number; events: AssistantEvent[] }

async function askOnce(message: string, history: Content[], signedIn: boolean, print: boolean): Promise<TurnRecord> {
    const events: AssistantEvent[] = [];
    const ctx: ToolContext = {
        user: signedIn ? { id: '000000000000000000000000', role: 'user' } : null,
        emit: (e) => {
            events.push(e);
            if (!print) return;
            if (e.type === 'text') process.stdout.write(e.delta);
            else console.log(`\n  [${e.type}] ${JSON.stringify(e.type === 'products' ? e.items.map((c) => `${c.product.name} ${c.option ?? ''} ₹${c.price}`) : e).slice(0, 300)}`);
        },
        shown: [],
        cartSuggestions: [],
        seen: []
    };
    const system = buildSystemPrompt({
        signedIn,
        today: new Date().toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'long' }),
        categories: await listCategories()
    });
    const reply = await runAgentTurn({ client: geminiModelClient, system, history, message, tools: ASSISTANT_TOOLS, ctx, maxSteps: assistantConfig.maxToolSteps });
    await showMentionedProducts(ctx, reply.text, message);
    if (print) console.log(`\n\nTools: ${reply.toolCalls.join(', ') || '-'} · tokens in ${reply.usage.inputTokens} / out ${reply.usage.outputTokens}`);
    return { text: reply.text, toolCalls: reply.toolCalls, shown: ctx.shown.map((s) => s.name), actions: ctx.cartSuggestions.length, events };
}

interface EvalCase {
    id: string;
    group: string;
    turns: string[];
    signedIn?: boolean;
    /** At least one of these tools is called in the last turn */
    expectToolsAny?: string[];
    /** None of these tools is called in the last turn */
    expectNoTools?: string[];
    expectCards?: boolean;
    expectCartButton?: boolean;
    /** Case-insensitive regexes the last reply must / must not match */
    mustMatch?: string[];
    mustNotMatch?: string[];
    maxWords?: number;
}

async function runEval() {
    const only = arg('only');
    const out = arg('out');
    const cases = (JSON.parse(await fs.readFile(EVAL_FILE, 'utf8')) as EvalCase[]).filter((c) => !only || c.group === only || c.id === only);
    const results: { id: string; group: string; pass: boolean; problems: string[]; reply: string; tools: string[]; shown: string[] }[] = [];

    for (const c of cases) {
        const history: Content[] = [];
        let last: TurnRecord | null = null;
        const problems: string[] = [];
        try {
            for (const turn of c.turns) {
                last = await askOnce(turn, history, Boolean(c.signedIn), false);
                history.push({ role: 'user', parts: [{ text: turn }] }, { role: 'model', parts: [{ text: last.text }] });
            }
        } catch (err) {
            problems.push(`error: ${(err as Error).message}`);
        }
        if (last) {
            const called = new Set(last.toolCalls);
            if (c.expectToolsAny && !c.expectToolsAny.some((t) => called.has(t))) problems.push(`expected one of ${c.expectToolsAny.join('/')}, called ${[...called].join(', ') || 'none'}`);
            for (const t of c.expectNoTools ?? []) if (called.has(t)) problems.push(`should not call ${t}`);
            if (c.expectCards === true && last.shown.length === 0) problems.push('expected product cards');
            if (c.expectCards === false && last.shown.length > 0) problems.push('expected no product cards');
            if (c.expectCartButton === true && last.actions === 0) problems.push('expected an add-to-cart button');
            if (c.expectCartButton === false && last.actions > 0) problems.push('expected no add-to-cart button');
            for (const re of c.mustMatch ?? []) if (!new RegExp(re, 'i').test(last.text)) problems.push(`reply should match /${re}/`);
            for (const re of c.mustNotMatch ?? []) if (new RegExp(re, 'i').test(last.text)) problems.push(`reply should not match /${re}/`);
            const words = last.text.split(/\s+/).filter(Boolean).length;
            if (c.maxWords && words > c.maxWords) problems.push(`reply has ${words} words (max ${c.maxWords})`);
        }
        const pass = problems.length === 0;
        results.push({ id: c.id, group: c.group, pass, problems, reply: last?.text ?? '', tools: last?.toolCalls ?? [], shown: last?.shown ?? [] });
        console.log(`${pass ? 'PASS' : 'FAIL'}  ${c.id.padEnd(28)} ${problems.join('; ')}`);
    }

    const passed = results.filter((r) => r.pass).length;
    console.log(`\n${passed}/${results.length} passed`);
    const byGroup = new Map<string, { pass: number; total: number }>();
    for (const r of results) {
        const g = byGroup.get(r.group) ?? { pass: 0, total: 0 };
        g.total++;
        if (r.pass) g.pass++;
        byGroup.set(r.group, g);
    }
    for (const [group, g] of byGroup) console.log(`  ${group.padEnd(14)} ${g.pass}/${g.total}`);
    if (out) {
        await fs.writeFile(out, JSON.stringify(results, null, 2));
        console.log(`Results written to ${out}`);
    }
}

async function main() {
    const command = process.argv[2];
    const needsModel = command === 'ask' || command === 'eval' || command === 'embed';
    if (needsModel && !assistantConfig.apiKey) throw new Error('GEMINI_API_KEY is not set');
    if ((command === 'ask' || command === 'eval') && !assistantConfig.model) throw new Error('GEMINI_MODEL is not set');

    await connectDB();
    switch (command) {
        case 'index': await createIndex(); break;
        case 'embed': await embed(); break;
        case 'status': await status(); break;
        case 'ask': {
            const question = process.argv.slice(3).filter((a) => !a.startsWith('--')).join(' ').trim();
            if (!question) throw new Error('Usage: npm run assistant -- ask "your question"');
            await askOnce(question, [], process.argv.includes('--signed-in'), true);
            break;
        }
        case 'eval': await runEval(); break;
        default:
            console.log('Usage: npm run assistant -- <index | embed | status | ask "question" | eval>');
    }
}

main()
    .catch((err: Error) => {
        console.error(err.message);
        process.exitCode = 1;
    })
    .finally(() => mongoose.disconnect());
