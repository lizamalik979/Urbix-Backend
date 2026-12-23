import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import type { Content } from '@google/genai';
import { stripAppNotes } from './appNotes.js';
import { assistantConfig } from './config.js';

/**
 * Chat sessions for guests and signed-in shoppers.
 *
 * The storefront and the API are on different sites, and Safari blocks cross-site cookies, so the session is
 * named by a signed token the storefront keeps in localStorage and sends as the X-Chat-Session header.
 * The token only names a session; it is not a login.
 *
 *   guest session (no user)       anyone holding the token can use it; the first signed-in shopper to use it
 *                                 claims it, and the chat carries on as theirs
 *   claimed session (user set)    only that shopper, signed in; the token alone is not enough
 */
export const SESSION_HEADER = 'x-chat-session';

const secret = (): string => `assistant-session:${process.env.JWT_TOKEN_SECRET || ''}`;

export const signSessionToken = (sessionId: string): string =>
    jwt.sign({ sid: sessionId }, secret(), { expiresIn: `${assistantConfig.sessionTtlDays}d` });

/** The session id in a valid token, else null. */
export const readSessionToken = (token: unknown): string | null => {
    if (typeof token !== 'string' || !token || token.length > 1000) return null;
    try {
        const claims = jwt.verify(token, secret()) as { sid?: unknown };
        return typeof claims.sid === 'string' && mongoose.isValidObjectId(claims.sid) ? claims.sid : null;
    } catch {
        return null;
    }
};

export type SessionAccess = 'ok' | 'claim' | 'login_required' | 'forbidden';

/**
 * May this requester use this session?
 *   'claim'           guest session and a signed-in requester: use it and make it theirs
 *   'login_required'  someone's session, requester not signed in (e.g. after logging out)
 *   'forbidden'       someone else's session
 */
export function sessionAccess(ownerId: string | null, requesterId: string | null): SessionAccess {
    if (!ownerId) return requesterId ? 'claim' : 'ok';
    if (!requesterId) return 'login_required';
    return ownerId === requesterId ? 'ok' : 'forbidden';
}

export interface StoredMessage {
    role: 'user' | 'assistant';
    text: string;
    products?: { productId: unknown; option?: string | null; name?: string | null }[] | null;
    cartSuggestions?: { productId: unknown; option: string; quantity?: number | null; name?: string | null }[] | null;
}

/** What a reply showed besides its text, as an app note for the model; null when it showed nothing. */
function shownNote(m: StoredMessage): string | null {
    const parts: string[] = [];
    if (m.products?.length) {
        parts.push(`product cards shown: ${m.products.map((p) => `${p.name || 'product'} (id ${String(p.productId)}${p.option ? `, option "${p.option}"` : ''})`).join('; ')}`);
    }
    if (m.cartSuggestions?.length) {
        parts.push(`add-to-cart buttons offered: ${m.cartSuggestions.map((c) => `${c.name || 'product'} "${c.option}" x${c.quantity ?? 1}`).join('; ')}`);
    }
    return parts.length ? `[App note, not written by the shopper and never to be repeated in replies. With your previous reply the app showed ${parts.join('; and ')}]` : null;
}

/**
 * The model's view of earlier messages: the last `limit` messages as plain text. What a reply showed (product
 * cards, cart buttons) goes in an app note at the start of the shopper's next turn, so "the second one" or "add
 * that" still resolves. The note is never put inside the model's own reply: it copied notes from there into
 * what it wrote. A note on the last reply ends the history as a shopper turn (the agent adds the new message
 * to it). Starts with a shopper message and alternates between the two sides, as Gemini expects.
 */
export function historyForModel(messages: StoredMessage[], limit: number): Content[] {
    const recent = messages.slice(-limit);
    const firstUser = recent.findIndex((m) => m.role === 'user');
    if (firstUser < 0) return [];
    const turns: Content[] = [];
    let note: string | null = null;
    for (const m of recent.slice(firstUser)) {
        if (m.role === 'user') {
            turns.push({ role: 'user', parts: [...(note ? [{ text: note }] : []), { text: m.text }] });
            note = null;
            continue;
        }
        const text = stripAppNotes(m.text);
        const shown = shownNote(m);
        if (!text && !shown) continue;
        // A reply that was only cards still needs some text on the model's side
        turns.push({ role: 'model', parts: [{ text: text || 'Here are some products for you.' }] });
        note = shown;
    }
    if (note) turns.push({ role: 'user', parts: [{ text: note }] });
    // Two messages in a row from one side (a reply that failed) become one turn, so turns alternate
    const merged: Content[] = [];
    for (const turn of turns) {
        const previous = merged.at(-1);
        if (previous && previous.role === turn.role) previous.parts = [...(previous.parts ?? []), ...(turn.parts ?? [])];
        else merged.push(turn);
    }
    return merged;
}
