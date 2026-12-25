// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
/**
 * Ranking for the Help window's search box.
 *
 * An exact phrase still wins. Otherwise each word is matched on its own, in any
 * order, so a plain question finds a page that never uses that exact wording.
 */

const STOP_WORDS = new Set([
    'a', 'an', 'and', 'are', 'at', 'can', 'do', 'does', 'for', 'get', 'how', 'i', 'in', 'into', 'is', 'it',
    'make', 'me', 'my', 'of', 'on', 'or', 'our', 'put', 'someone', 'something', 'that', 'the', 'their', 'this',
    'to', 'up', 'we', 'what', 'when', 'where', 'why', 'with', 'you', 'your'
]);

// Everyday words → the words the manual uses. Checked after the word itself.
const SYNONYMS = {
    __proto__: null, // Any word can be typed, including "constructor".
    change: ['edit', 'properties', 'customize'],
    collide: ['collider'],
    colour: ['color'],
    drop: ['gravity', 'drag'],
    fall: ['gravity', 'rigid body'],
    floor: ['ground', 'grid'],
    hide: ['visibility', 'hidden'],
    import: ['add', 'upload', 'drop'],
    invite: ['share', 'add friend', 'friend request', 'visit'],
    move: ['drag', 'transform'],
    multiplayer: ['peer', 'visit', 'friends', 'network'],
    people: ['peer', 'friends'],
    phone: ['touch', 'mobile'],
    picture: ['image'],
    remove: ['delete'],
    resize: ['scale'],
    revert: ['undo', 'restore'],
    room: ['space', 'layer'],
    sound: ['audio'],
    together: ['share', 'visit'],
    world: ['space', 'layer']
};

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Enough to join "colors"/"color" and "sharing"/"share" without a stemmer.
function stem(word) {
    if (word.length > 5 && word.endsWith('ing')) return word.slice(0, -3);
    if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1);
    if (word.length > 4 && word.endsWith('e')) return word.slice(0, -1);
    return word;
}

// Words match from their start. One or two letters would match nearly every
// page that way, so those have to be the whole word.
const wordPattern = (word) => new RegExp(
    `(?<![\\p{L}\\p{N}])${escapeRegExp(stem(word))}${word.length < 3 ? '(?![\\p{L}\\p{N}])' : ''}`, 'iu'
);

function queryTerms(query) {
    const words = query.match(/[\p{L}\p{N}]+/gu) || [];
    const useful = words.filter((word) => !STOP_WORDS.has(word));
    return [...new Set(useful.length ? useful : words)].map((word) => ({
        exact: [wordPattern(word)],
        related: (SYNONYMS[word] || SYNONYMS[stem(word)] || []).map(wordPattern)
    }));
}

function matchTerm(term, title, keywords, text) {
    const inspect = (patterns, penalty) => {
        for (const pattern of patterns) if (pattern.test(title)) return { score: penalty, index: -1 };
        for (const pattern of patterns) {
            if (keywords.some((keyword) => pattern.test(keyword))) return { score: 1 + penalty, index: -1 };
        }
        for (const pattern of patterns) {
            const match = pattern.exec(text);
            if (match) return { score: 2 + penalty, index: match.index, length: match[0].length };
        }
        return null;
    };
    const exact = inspect(term.exact, 0);
    const related = inspect(term.related, 0.5);
    return !exact || (related && related.score < exact.score) ? related : exact;
}

export function searchHelpPages(pages, query, textOf) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return [];
    const terms = queryTerms(q);
    const results = [];

    for (const page of pages) {
        const text = textOf(page);
        const keywords = page.keywords || [];
        const phraseIndex = text.toLowerCase().indexOf(q);
        const inTitle = page.title.toLowerCase().includes(q);
        const inKeywords = keywords.some((keyword) => keyword.includes(q));
        if (inTitle || inKeywords || phraseIndex !== -1) {
            results.push({
                page, text,
                missing: 0,
                score: inTitle ? 0 : (inKeywords ? 1 : 2),
                matchIndex: phraseIndex,
                matchLength: phraseIndex === -1 ? 0 : q.length
            });
            continue;
        }

        const matches = terms.map((term) => matchTerm(term, page.title, keywords, text)).filter(Boolean);
        if (!matches.length) continue;
        const located = matches.find((match) => match.index !== -1);
        results.push({
            page, text,
            missing: terms.length - matches.length,
            // Always after a phrase match of any kind.
            score: 3 + matches.reduce((sum, match) => sum + match.score, 0) / matches.length,
            matchIndex: located?.index ?? -1,
            matchLength: located?.length ?? 0
        });
    }

    // Pages covering every word hide the partial ones. Without any, the closest
    // pages are more use than "No results", as long as most words are there.
    const fewestMissing = Math.min(...results.map((result) => result.missing));
    if (fewestMissing > terms.length / 2) return [];
    return results
        .filter((result) => result.missing === fewestMissing)
        .sort((a, b) => a.score - b.score
            || a.page.order - b.page.order
            || a.page.title.localeCompare(b.page.title));
}
