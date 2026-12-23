/**
 * What POST /assistant/chat streams to the storefront, one Server-Sent Event each (event name = `type`).
 * The widget in urbix-frontend renders these; see docs/AI_ASSISTANT.md for the contract.
 */

/** A product card: the same fields as GET /product/list cards, plus the option the assistant picked. */
export interface ProductCard {
    product: Record<string, unknown>;
    option: string | null;
    price: number;
    mrp: number | null;
    image: string | null;
    inStock: boolean;
}

export type AssistantEvent =
    /** A piece of the reply text; append in order */
    | { type: 'text'; delta: string }
    /** What the assistant is doing, e.g. "Searching products", for a short status line */
    | { type: 'status'; label: string }
    /** Product cards to show under the reply */
    | { type: 'products'; items: ProductCard[] }
    /** A suggested cart line: show a button; only add when the shopper taps it */
    | { type: 'action'; action: 'add_to_cart'; productId: string; option: string; quantity: number; name: string; price: number }
    /** The reply is finished and saved */
    | { type: 'done'; messageId: string | null }
    | { type: 'error'; message: string; code?: string };

/** One SSE frame. Data is JSON on a single line, so it can't break the framing. */
export const sseFrame = (event: AssistantEvent): string => {
    const { type, ...data } = event;
    return `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
};
