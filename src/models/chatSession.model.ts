import mongoose, { type HydratedDocumentFromSchema } from 'mongoose';

/**
 * A shopping-assistant conversation. Guests start one with no user; when they log in it is claimed
 * (userId set) and carries on. Deleted automatically 30 days (assistantConfig.sessionTtlDays) after the last message.
 *
 * Only the visible conversation is stored: shopper messages, assistant replies and the product cards / cart
 * suggestions shown with them. Tool calls and their raw results are not kept.
 */
const productRefSchema = new mongoose.Schema({
    productId: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true },
    // The cart option label the card was shown with ('' = the product's default)
    option: { type: String, default: '' },
    // Name when shown, so the model can refer back to it without loading the product
    name: { type: String, default: '' }
}, { _id: false });

const cartSuggestionSchema = new mongoose.Schema({
    productId: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true },
    option: { type: String, required: true },
    quantity: { type: Number, min: 1, max: 20, default: 1 },
    name: { type: String, default: '' }
}, { _id: false });

const messageSchema = new mongoose.Schema({
    role: { type: String, enum: ['user', 'assistant'], required: true },
    text: { type: String, default: '', maxlength: 8000 },
    products: { type: [productRefSchema], default: undefined },
    cartSuggestions: { type: [cartSuggestionSchema], default: undefined },
    // The reply stopped early (the shopper closed the chat, or an error)
    incomplete: { type: Boolean, default: undefined },
    feedback: { type: String, enum: ['up', 'down'], default: undefined },
    createdAt: { type: Date, default: () => new Date() }
});

const chatSessionSchema = new mongoose.Schema(
    {
        userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null, index: true },
        claimedAt: { type: Date, default: null },
        messages: { type: [messageSchema], default: [] },
        // Shopper messages ever sent in this session (the per-session limit counts these)
        userMessageCount: { type: Number, default: 0 },
        // Set while a reply is being written, so two tabs can't answer at once
        busyUntil: { type: Date, default: null },
        usage: {
            inputTokens: { type: Number, default: 0 },
            outputTokens: { type: Number, default: 0 },
            toolCalls: { type: Number, default: 0 }
        },
        lastActiveAt: { type: Date, default: () => new Date() },
        expiresAt: { type: Date, required: true }
    },
    { timestamps: true }
);

chatSessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const ChatSession = mongoose.model('ChatSession', chatSessionSchema);
export type ChatSessionDocument = HydratedDocumentFromSchema<typeof chatSessionSchema>;
