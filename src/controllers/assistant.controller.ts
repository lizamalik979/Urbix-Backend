import type { Request } from 'express';
import { ChatSession, type ChatSessionDocument } from '../models/chatSession.model.js';
import { ApiError } from '../utils/ApiError.js';
import { ApiResponse } from '../utils/ApiResponse.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { logger } from '../utils/logger.js';
import { assistantConfig, assistantUnavailableReason } from '../services/assistant/config.js';
import { runAgentTurn, type AgentTurnResult } from '../services/assistant/agent.js';
import { sseFrame, type AssistantEvent, type ProductCard } from '../services/assistant/events.js';
import { geminiModelClient, ModelBusyError } from '../services/assistant/gemini.js';
import { stripAppNotes } from '../services/assistant/appNotes.js';
import { buildSystemPrompt } from '../services/assistant/prompt.js';
import { historyForModel, readSessionToken, sessionAccess, SESSION_HEADER, signSessionToken, type StoredMessage } from '../services/assistant/session.js';
import { ASSISTANT_TOOLS, buildProductCards, listCategories, showMentionedProducts, type SeenProduct, type ToolContext } from '../services/assistant/tools.js';

/**
 * Shopping assistant API (routes/assistant.routes.ts). Contract for the storefront: docs/AI_ASSISTANT.md.
 *
 *   GET  /assistant/status          is the assistant on? (the widget hides itself when not)
 *   POST /assistant/session         start a chat → { sessionId, token }
 *   GET  /assistant/session         the chat so far, with live product cards
 *   POST /assistant/session/claim   after login: make the guest chat this shopper's
 *   POST /assistant/chat            { message } → Server-Sent Events (services/assistant/events.ts)
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const expiresAt = () => new Date(Date.now() + assistantConfig.sessionTtlDays * DAY_MS);
// A reply that takes longer than this is assumed dead, and the session usable again
const BUSY_MS = 2 * 60 * 1000;
// Cards from this many recent replies can be shown again when a follow-up names them ("is the second one spicy?")
const RECENT_CARD_REPLIES = 3;

/** Products whose cards were shown in the last few replies, newest first. */
const recentCards = (messages: StoredMessage[]): SeenProduct[] =>
    messages.filter((m) => m.role === 'assistant' && m.products?.length).slice(-RECENT_CARD_REPLIES).reverse()
        .flatMap((m) => (m.products ?? []).map((p) => ({ productId: String(p.productId), name: p.name || '', option: p.option || undefined })))
        .filter((p) => p.name);

const assertAvailable = () => {
    // The reason (missing env var) is logged once at startup (server.ts), not per request
    if (assistantUnavailableReason()) {
        throw new ApiError(503, 'The shopping assistant is not available right now.', [{ code: 'assistant_unavailable' }]);
    }
};

const messageLimit = (session: { userId?: unknown }) =>
    session.userId ? assistantConfig.userMessageLimit : assistantConfig.guestMessageLimit;

/**
 * The session named by the X-Chat-Session header, if this requester may use it. A guest session used by a
 * signed-in shopper becomes theirs (that is how a chat carries on after login).
 */
async function openSession(req: Request): Promise<ChatSessionDocument> {
    const sessionId = readSessionToken(req.get(SESSION_HEADER));
    if (!sessionId) {
        throw new ApiError(400, 'Start a chat first (POST /assistant/session) and send its token in the X-Chat-Session header.', [{ code: 'session_missing' }]);
    }
    const session = await ChatSession.findById(sessionId);
    if (!session) throw new ApiError(404, 'This chat has expired. Please start a new one.', [{ code: 'session_expired' }]);

    const requesterId = req.user?.id ?? null;
    switch (sessionAccess(session.userId ? String(session.userId) : null, requesterId)) {
        case 'ok':
            return session;
        case 'claim': {
            const claimed = await ChatSession.findOneAndUpdate(
                { _id: session._id, userId: null },
                { $set: { userId: requesterId, claimedAt: new Date() } },
                { returnDocument: 'after' }
            );
            if (claimed) return claimed;
            // Claimed by someone else between the two reads
            const now = await ChatSession.findById(session._id);
            if (now && String(now.userId) === requesterId) return now;
            throw new ApiError(403, 'This chat belongs to another account. Please start a new one.', [{ code: 'session_forbidden' }]);
        }
        case 'login_required':
            throw new ApiError(401, 'Please sign in again to continue this chat, or start a new one.', [{ code: 'session_login_required' }]);
        default:
            throw new ApiError(403, 'This chat belongs to another account. Please start a new one.', [{ code: 'session_forbidden' }]);
    }
}

const status = asyncHandler(async (_req, res) => {
    res.status(200).json(new ApiResponse(200, { available: assistantUnavailableReason() === null }, 'Assistant status'));
});

const createSession = asyncHandler(async (req, res) => {
    assertAvailable();
    const userId = req.user?.id ?? null;
    const session = await ChatSession.create({ userId, claimedAt: userId ? new Date() : null, expiresAt: expiresAt() });
    res.status(201).json(new ApiResponse(201, {
        sessionId: String(session._id),
        token: signSessionToken(String(session._id)),
        messagesLeft: messageLimit(session)
    }, 'Chat started'));
});

const cardKey = (productId: string, option: string | null | undefined) => `${productId}|${option || ''}`;

const getSession = asyncHandler(async (req, res) => {
    const session = await openSession(req);
    const refs = session.messages.flatMap((m) => (m.products ?? []).map((p) => ({ productId: String(p.productId), option: p.option || undefined })));
    const cards = await buildProductCards(refs);
    // buildProductCards skips deleted products, so match by key rather than position
    const byKey = new Map<string, ProductCard>();
    for (const card of cards) byKey.set(cardKey(String(card.product._id), card.option), card);

    res.setHeader('Cache-Control', 'private, no-store');
    res.status(200).json(new ApiResponse(200, {
        sessionId: String(session._id),
        signedIn: Boolean(session.userId),
        messagesLeft: Math.max(0, messageLimit(session) - session.userMessageCount),
        messages: session.messages.map((m) => ({
            id: String(m._id),
            role: m.role,
            // Older replies can contain copied app notes
            text: m.role === 'assistant' ? stripAppNotes(m.text) : m.text,
            createdAt: m.createdAt,
            ...(m.incomplete && { incomplete: true }),
            ...(m.products?.length && {
                products: m.products.map((p) => byKey.get(cardKey(String(p.productId), p.option || null))).filter(Boolean)
            }),
            ...(m.cartSuggestions?.length && {
                actions: m.cartSuggestions.map((c) => ({ action: 'add_to_cart', productId: String(c.productId), option: c.option, quantity: c.quantity, name: c.name }))
            })
        }))
    }, 'Chat fetched'));
});

const claimSession = asyncHandler(async (req, res) => {
    const session = await openSession(req);
    res.status(200).json(new ApiResponse(200, {
        sessionId: String(session._id),
        messagesLeft: Math.max(0, messageLimit(session) - session.userMessageCount)
    }, 'Chat linked to your account'));
});

const chat = asyncHandler(async (req, res) => {
    assertAvailable();
    const message = String(req.body.message);
    const session = await openSession(req);

    if (session.userMessageCount >= messageLimit(session)) {
        throw session.userId
            ? new ApiError(429, 'This chat is full. Please start a new chat.', [{ code: 'session_full' }])
            : new ApiError(403, 'Please sign in to keep chatting.', [{ code: 'login_required' }]);
    }

    // One reply at a time per chat (two tabs, double submits)
    const startedAt = new Date();
    const locked = await ChatSession.findOneAndUpdate(
        { _id: session._id, $or: [{ busyUntil: null }, { busyUntil: { $lte: startedAt } }] },
        { $set: { busyUntil: new Date(startedAt.getTime() + BUSY_MS) } },
        { returnDocument: 'after', projection: { messages: { $slice: -assistantConfig.historyMessages } } }
    );
    if (!locked) throw new ApiError(409, "I'm still answering your last message.", [{ code: 'busy' }]);

    // From here on the response is an event stream: errors become `error` events, not JSON
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    const abort = new AbortController();
    let finished = false;
    res.on('close', () => { if (!finished) abort.abort(); });

    let streamedText = '';
    const emit = (event: AssistantEvent) => {
        if (event.type === 'text') streamedText += event.delta;
        if (!res.writableEnded && !res.destroyed) res.write(sseFrame(event));
    };
    const ctx: ToolContext = {
        user: req.user ? { id: req.user.id, role: req.user.role } : null,
        signal: abort.signal,
        emit,
        shown: [],
        cartSuggestions: [],
        seen: recentCards(locked.messages as unknown as StoredMessage[])
    };

    // Something to show while the model thinks (the first text can take several seconds)
    emit({ type: 'status', label: 'Thinking' });

    let reply: AgentTurnResult | null = null;
    try {
        const categories = await listCategories().catch(() => []);
        const system = buildSystemPrompt({
            signedIn: Boolean(req.user),
            today: startedAt.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'long' }),
            categories
        });
        reply = await runAgentTurn({
            client: geminiModelClient,
            system,
            history: historyForModel(locked.messages as unknown as StoredMessage[], assistantConfig.historyMessages),
            message,
            tools: ASSISTANT_TOOLS,
            ctx,
            maxSteps: assistantConfig.maxToolSteps
        });
        // Every product the reply names gets its card; a failure here only costs the extra cards
        await showMentionedProducts(ctx, reply.text, message)
            .catch((err) => { if (!abort.signal.aborted) logger.error('assistant.mentioned_cards_failed', { err, sessionId: String(session._id) }); });
    } catch (err) {
        if (abort.signal.aborted) {
            // The shopper left; nothing to tell them
        } else if (err instanceof ModelBusyError) {
            logger.warn('assistant.models_busy', { attempts: err.attempts, sessionId: String(session._id) });
            emit({ type: 'error', message: "I'm getting a lot of questions right now. Please try again in a minute.", code: 'model_busy' });
        } else {
            logger.error('assistant.chat_failed', { err, sessionId: String(session._id) });
            emit({ type: 'error', message: 'Sorry, something went wrong. Please try again.', code: 'reply_failed' });
        }
    }

    let messageId: string | null = null;
    try {
        const assistantMessage = {
            role: 'assistant' as const,
            text: (reply?.text ?? streamedText).slice(0, 8000),
            ...(ctx.shown.length && { products: ctx.shown }),
            ...(ctx.cartSuggestions.length && { cartSuggestions: ctx.cartSuggestions }),
            ...(!reply && { incomplete: true })
        };
        const saved = await ChatSession.findOneAndUpdate(
            { _id: session._id },
            {
                $push: { messages: { $each: [{ role: 'user', text: message }, assistantMessage], $slice: -assistantConfig.storedMessages } },
                $inc: {
                    userMessageCount: 1,
                    'usage.inputTokens': reply?.usage.inputTokens ?? 0,
                    'usage.outputTokens': reply?.usage.outputTokens ?? 0,
                    'usage.toolCalls': reply?.toolCalls.length ?? 0
                },
                $set: { busyUntil: null, lastActiveAt: new Date(), expiresAt: expiresAt() }
            },
            { returnDocument: 'after', projection: { messages: { $slice: -1 } } }
        );
        messageId = saved?.messages[0]?._id ? String(saved.messages[0]._id) : null;
    } catch (err) {
        logger.error('assistant.save_failed', { err, sessionId: String(session._id) });
        await ChatSession.updateOne({ _id: session._id }, { $set: { busyUntil: null } }).catch(() => undefined);
    }

    logger.info('assistant.turn', {
        sessionId: String(session._id),
        signedIn: Boolean(req.user),
        ok: Boolean(reply),
        aborted: abort.signal.aborted,
        toolCalls: reply?.toolCalls ?? [],
        inputTokens: reply?.usage.inputTokens ?? 0,
        outputTokens: reply?.usage.outputTokens ?? 0,
        ms: Date.now() - startedAt.getTime()
    });

    finished = true;
    if (reply) emit({ type: 'done', messageId });
    res.end();
});

export { status, createSession, getSession, claimSession, chat };
