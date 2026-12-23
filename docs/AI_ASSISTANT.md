# Shopping assistant

A chat assistant on the storefront that helps shoppers find, compare and choose products, explains how to use them, and answers delivery questions. It runs on Gemini with tool calling: the model never sees the catalogue directly, it asks this API for live products, prices and stock through a fixed set of read-only tools.

- Code: `src/services/assistant/`, `src/controllers/assistant.controller.ts`, `src/utils/assistantCatalog.ts`
- Routes: `/api/v1/assistant` (see the README route table)
- Guests and signed-in shoppers; a guest chat carries on after login

## Setup

1. **Environment** (see `.env.example`):
   - `GEMINI_API_KEY`: use a paid-tier key for production, so customer chats aren't used for training.
   - `GEMINI_MODEL`: a pinned chat model code from [Google's model list](https://ai.google.dev/gemini-api/docs/models), for example the current stable Flash model. There is no default on purpose: Google retires model codes every few months, so choose one and watch its deprecation date.
   - Optional: `GEMINI_FALLBACK_MODELS`, a comma-separated list of chat models tried in order when `GEMINI_MODEL` is overloaded (503), out of quota (429) or sends nothing for 20 seconds. A reply that has started stays on the model that started it.
   - Optional: `GEMINI_EMBEDDING_MODEL` (default `gemini-embedding-001`), `ASSISTANT_EMBEDDING_DIMENSIONS` (768) and the limits.
2. **Vector index** (once per Atlas cluster): run `npm run assistant -- index`. This creates the Atlas Vector Search index `assistant_product_vectors` on the `productembeddings` collection. Atlas builds it in the background; `npm run assistant -- status` shows when it is ready.
3. **Embeddings**: run `npm run assistant -- embed` once to embed the whole catalogue. After that, long-lived servers re-embed changed products every `ASSISTANT_EMBED_SYNC_MINUTES` (default 30). Only products whose name, description, ingredients and similar fields changed are sent to Gemini; price and stock changes are not.
4. **Check it**:
   - `npm run assistant -- ask "spicy snacks under 100"` sends one question through the real model and tools, and prints every event.
   - `npm run assistant -- eval` runs the 50 test questions and prints a score per group.

Without step 2 or 3 the assistant still works. It falls back to keyword search (the existing `$text` index) and logs `assistant.vector_search_failed`. Set `ASSISTANT_VECTOR_SEARCH=off` to use keyword search on purpose.

On **Vercel** the embedding timer doesn't run, so run `npm run assistant -- embed` after catalogue imports. Streaming responses also need a host that doesn't buffer them. Render (a long-lived server) is fine.

## How a message is answered

```
POST /assistant/chat { message }
  → load the chat (X-Chat-Session), claim it if a signed-in shopper uses a guest chat
  → lock the chat (one reply at a time)
  → Gemini with the system prompt, the last 20 messages and 7 tools
        search_products      keyword ($text) + meaning (Atlas vector) search, fused; live price/stock filters;
                             allergen and diet constraints from listed ingredients
        get_product_details  options with live price, price per 100 g, stock; ingredients, nutrition, shelf life
        compare_products     2–4 products side by side
        get_review_summary   star breakdown + recent approved reviews
        get_store_info       delivery charge, free-delivery threshold, payment, categories
        show_products        product cards under the reply (built from live data)
        suggest_add_to_cart  an "Add to cart" button; nothing is added until the shopper taps it
     up to 6 tool rounds, then the model must answer in text
  → stream the reply as Server-Sent Events, save it, unlock
```

How it talks (set in `services/assistant/prompt.ts`, "Selling like a helpful shopkeeper"): it reacts to the shopper's situation, recommends a favourite with a concrete reason, shows a mix of kinds (for "movie night": chips, a dip or popcorn, a drink), suggests what goes with it, mentions the free-delivery threshold when a basket is close, and ends with a specific question rather than "let me know". Every store product a reply names comes with its card: the prompt asks for show_products, and as a safety net `showMentionedProducts` (tools.ts, matching in `mentions.ts`) adds cards after the reply for products the model looked at, or showed in the last 3 replies, whose names appear in the text. It skips allergy, medical and order-problem messages, and products that already got a cart button; at most 6 cards per reply. It only uses facts from tools (real discounts, ratings, bestseller, low stock), backs off when the shopper says no, and never upsells in allergy, medical, order or complaint replies.

Rules enforced in code, not just in the prompt:
- **Prices and stock come from the database.** Card prices are computed on the server with the same pricing as checkout (`utils/variantPricing.ts`), so the model can't invent a price on a card.
- **Internal fields never reach the model.** Cost price, SKU, barcode, HSN and warehouse are left out of every product read.
- **The assistant can't change anything.** Every tool is read-only. Cart changes go through the normal cart API after the shopper taps the button.
- **Avoiding an allergen is strict.** A product is only returned when its ingredient list is filled in and doesn't mention the allergen. Detection over-matches on purpose, so "Fruit & Nut" flags the whole product.
- **Claimed chats are private.** Only their owner, signed in, can open them.

## Storefront contract (urbix-frontend)

All responses except `/chat` use the usual `{ statusCode, success, message, data }` envelope. Error responses carry a machine-readable `errors[0].code` where the widget should react.

### 1. Show or hide the widget

`GET /api/v1/assistant/status` → `data.available`. If it is false, don't show the chat button.

### 2. Start or resume a chat

Keep the chat token in `localStorage` (for example under `urbix_chat`). Send it on every assistant call as the header `X-Chat-Session: <token>`. Send the login token as usual when the shopper is signed in.

| Situation | Call |
| --- | --- |
| No stored token | `POST /assistant/session` → `data.token`, `data.sessionId`, `data.messagesLeft`; store the token |
| Stored token, widget opens | `GET /assistant/session` → `data.messages` (each with `role`, `text`, optional `products` (cards) and `actions`) |
| Shopper just logged in | `POST /assistant/session/claim` with both tokens: the guest chat becomes theirs (`/chat` also does this on its own) |
| Shopper logs out | Delete the stored chat token; the next chat starts fresh |

Errors that mean "start a new chat" (drop the token, call `POST /session`): `session_missing` (400), `session_expired` (404), `session_forbidden` (403). `session_login_required` (401) means the chat belongs to an account that is signed out: offer to sign in, or start a new chat.

### 3. Send a message

`POST /api/v1/assistant/chat` with `{ "message": "…" }` (1–1000 characters). Use `fetch` and read `response.body` as a stream. `EventSource` can't send a POST body or headers.

Errors that come back before streaming starts are ordinary JSON:

| Status | Code | Show |
| --- | --- | --- |
| 403 | `login_required` | A guest has used all their messages in this chat: "Sign in to keep chatting" |
| 429 | `session_full` | Start a new chat |
| 429 | (rate limit) | "You're sending messages very quickly" |
| 409 | `busy` | Wait for the current reply |
| 503 | `assistant_unavailable` | Hide the widget |

On success the response is `text/event-stream`. Each frame is `event: <type>` plus one `data:` line of JSON:

| Event | Data | Widget |
| --- | --- | --- |
| `status` | `{ label }` such as "Thinking" (always sent first) or "Searching products" | A short status line; clear it on the next `text` |
| `text` | `{ delta }` | Append to the reply (plain text; lines starting with `- ` are bullets) |
| `products` | `{ items: [{ product, option, price, mrp, image, inStock }] }` | Product cards, each with its own Add button. Can come more than once per reply, before or after the text: append each batch. `product` has the same fields as `GET /product/list` cards, so the existing card component and `normalizeProduct` can render it. Show `price` and `option` (the pack or flavour the assistant picked; null means the default). |
| `action` | `{ action: "add_to_cart", productId, option, quantity, name, price }` | An "Add to cart" button. On tap, signed in: `POST /cart/add` with `{ itemId: productId, size: option }` once per unit; guest: add to the local cart. |
| `error` | `{ message, code }` | Show the message; the reply ended early. `model_busy`: every chat model was overloaded or out of quota, so suggest trying again in a minute; `reply_failed`: anything else |
| `done` | `{ messageId }` | The reply is complete and saved |

Example:

```
event: status
data: {"label":"Searching products"}

event: products
data: {"items":[{"product":{"_id":"…","name":"Rolled Oats",…},"option":"1 kg","price":185,"mrp":198,"image":"https://…","inStock":true}]}

event: text
data: {"delta":"Rolled oats are a great high-fibre start to the day"}

event: done
data: {"messageId":"…"}
```

## Costs and limits

- Each shopper message makes 1 to 7 model calls (one per tool round) and, with vector search on, one embedding call per search. The `assistant.turn` log line records tool calls, token counts and duration per message. Message text is never logged.
- Guests get 30 messages per chat, signed-in shoppers 200. Each shopper or IP gets 40 messages per 10 minutes, and each IP can start 30 chats per hour. All of these are set in `.env`.
- Chats are deleted 30 days after their last message (TTL index on `chatsessions.expiresAt`).

## Not built yet (next phases)

- Order status inside the chat (signed-in), and handoff to support
- Thumbs up/down feedback endpoint (the message schema already has a `feedback` field) and an admin view of failed searches
- Recipe-to-cart, and suggestions based on past orders
