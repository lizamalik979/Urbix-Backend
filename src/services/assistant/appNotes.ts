/**
 * App notes: bracketed context the server adds to the chat history for the model, such as which product cards
 * and cart buttons a reply showed ("[App note: …]"). Shoppers must never see them, but models copy patterns
 * from the conversation, so:
 *   - notes go on the shopper's side of the history, never inside the model's own earlier replies (session.ts)
 *   - AppNoteFilter strips any the model writes anyway, while the reply streams
 *   - stripAppNotes cleans saved replies (earlier versions put notes where the model copied them)
 */

// "App note" is the current form; the other two are what notes used to look like, and what older replies copied
const NOTE_LABELS = '(?:App note|Product cards shown|Add-to-cart buttons offered)';
const WHOLE_NOTE = new RegExp(`^\\[${NOTE_LABELS}\\b[^\\]\\n]*\\]$`, 'i');
const ANY_NOTE = new RegExp(`[ \\t]*\\[${NOTE_LABELS}\\b[^\\]\\n]*\\]`, 'gi');

/** Text without app notes, and without the blank lines they leave behind. */
export const stripAppNotes = (text: string): string =>
    text.replace(ANY_NOTE, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();

/** Longest bracketed text held back while deciding whether it is a note */
const MAX_HELD = 1000;

/**
 * Removes app notes from streamed text. Text from a "[" is held back until its "]" (dropped if it is a note,
 * sent otherwise), a line break, or MAX_HELD characters; everything else passes straight through.
 */
export class AppNoteFilter {
    private held = '';

    push(delta: string): string {
        let out = '';
        for (const ch of delta) {
            if (this.held) {
                this.held += ch;
                if (ch === ']') {
                    if (!WHOLE_NOTE.test(this.held)) out += this.held;
                    this.held = '';
                } else if (ch === '\n' || this.held.length > MAX_HELD) {
                    out += this.held;
                    this.held = '';
                }
            } else if (ch === '[') {
                this.held = ch;
            } else {
                out += ch;
            }
        }
        return out;
    }

    /** What is still held back when the reply ends (an unclosed bracket is ordinary text). */
    flush(): string {
        const rest = this.held;
        this.held = '';
        return rest;
    }
}
