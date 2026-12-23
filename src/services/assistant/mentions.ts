/**
 * Which products a reply talks about. Every store product the assistant names should come with its card (photo,
 * live price, Add button). The prompt asks the model to call show_products for them; this is the safety net for
 * when it forgets: products it looked at in this reply (or showed earlier in the chat) whose names appear in the
 * reply text get their cards added after it.
 *
 * Models paraphrase names ("kettle-cooked peri peri chips" for "Kettle Cooked Potato Chips"), so a name matches
 * when most of its words appear in the reply, not only as an exact phrase.
 */

export interface MentionCandidate { productId: string; name: string; option?: string }

// Words that say nothing about which product it is
const FILLER = new Set(['and', 'with', 'the', 'of', 'for', 'in', 'a', 'an', 'pack', 'packs', 'standard', 'g', 'gm', 'gms', 'gram', 'grams', 'kg', 'ml', 'l', 'ltr', 'litre', 'pcs', 'pc']);

const stem = (word: string) => (word.length > 3 && word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word);

/** Lower-case words without punctuation, units, numbers or plural "s". */
export const nameWords = (text: string): string[] =>
    text.toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').split(' ')
        .filter((w) => w && !FILLER.has(w) && !/\d/.test(w))
        .map(stem);

/** Share of a name's words that must appear in the reply */
const MIN_COVERAGE = 0.6;

/**
 * The candidates the reply names, in the order the reply first names them, without repeats. A one-word name
 * must appear as that word; longer names need at least two of their words and MIN_COVERAGE of them. When one
 * candidate's matched words are a subset of a better-matching candidate's ("Spicy Masala" inside "Spicy Masala
 * Chips"), only the better one counts.
 */
export function productsMentioned<T extends MentionCandidate>(text: string, candidates: T[]): T[] {
    const replyWords = nameWords(text);
    const position = new Map<string, number>();
    replyWords.forEach((w, i) => { if (!position.has(w)) position.set(w, i); });

    const unique = [...new Map(candidates.map((c) => [c.productId, c])).values()];
    const scored = unique.flatMap((candidate) => {
        const words = [...new Set(nameWords(candidate.name))];
        if (words.length === 0) return [];
        const matched = words.filter((w) => position.has(w));
        const coverage = matched.length / words.length;
        const ok = words.length === 1 ? matched.length === 1 : matched.length >= 2 && coverage >= MIN_COVERAGE;
        if (!ok) return [];
        return [{ candidate, matched: new Set(matched), coverage, first: Math.min(...matched.map((w) => position.get(w)!)) }];
    });

    return scored
        .filter((a) => !scored.some((b) => b !== a && b.coverage > a.coverage && [...a.matched].every((w) => b.matched.has(w))))
        .sort((a, b) => a.first - b.first)
        .map((s) => s.candidate);
}
