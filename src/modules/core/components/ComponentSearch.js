// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
/**
 * Plain-word search over component definitions.
 *
 * People look for what they want to happen ("bounce", "glow", "door"), not for
 * the type that does it. Each definition can carry `keywords`, most relevant
 * first, and results are ordered by how well they match rather than by
 * category, so the first result is a sensible one to add with Enter.
 */

/** Shown before anything is typed, and preferred when two matches are close. */
export const COMMON_COMPONENT_TYPES = Object.freeze([
    'rigid-body',
    'material-surface',
    'audio-source',
    'text-sign',
    'light',
    'transform-animator',
    'trigger',
    'media-screen',
    'space-lighting',
    'space-skybox',
    'space-grid',
    'space-spawn-point'
]);

const NAME_WORD = 95;
const KEYWORD = 90;
const KEYWORD_FLOOR = 76;
const NAME_PREFIX = 75;
const NAME_PART = 70;
const KEYWORD_PREFIX = 60;
const KEYWORD_PREFIX_FLOOR = 40;
const DESCRIPTION = 20;
const COMMON_BONUS = 6;
const STEM_PENALTY = 5;

const FILLER_WORDS = new Set([
    'a', 'an', 'and', 'for', 'is', 'it', 'make', 'my', 'of', 'on', 'the', 'this', 'to', 'when', 'with'
]);

function words(value) {
    return String(value || '').toLocaleLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

/** "bouncing" -> "bounc", "spinning" -> "spin", "sounds" -> "sound". */
function stem(term) {
    const base = term.replace(/(?:ing|ed|s)$/u, '');
    if (base === term || base.length < 4) return null;
    return base.length > 4 && base.at(-1) === base.at(-2) && !/(?:ll|ss)$/u.test(base)
        ? base.slice(0, -1)
        : base;
}

function searchEntry(definition) {
    return {
        definition,
        type: String(definition?.type || '').toLocaleLowerCase(),
        name: String(definition?.displayName || '').toLocaleLowerCase(),
        nameWords: words(definition?.displayName),
        keywords: (Array.isArray(definition?.keywords) ? definition.keywords : []).flatMap(words),
        // Whole-word starts only: "fall" must not find "fallback" in passing,
        // but a half-typed word should still narrow the list.
        descriptionWords: [...words(definition?.description), ...words(definition?.category)]
    };
}

function scoreTerm(entry, term) {
    if (entry.nameWords.includes(term)) return NAME_WORD;
    const exact = entry.keywords.indexOf(term);
    if (exact >= 0) return Math.max(KEYWORD_FLOOR, KEYWORD - exact);
    if (entry.nameWords.some((word) => word.startsWith(term))) return NAME_PREFIX;
    if (entry.name.includes(term) || entry.type.includes(term)) return NAME_PART;
    const partial = entry.keywords.findIndex((word) => word.startsWith(term));
    if (partial >= 0) return Math.max(KEYWORD_PREFIX_FLOOR, KEYWORD_PREFIX - partial);
    return entry.descriptionWords.some((word) => word.startsWith(term)) ? DESCRIPTION : 0;
}

function scoreWithStem(entry, term) {
    const direct = scoreTerm(entry, term);
    if (direct) return direct;
    const base = stem(term);
    return base ? Math.max(0, scoreTerm(entry, base) - STEM_PENALTY) : 0;
}

function queryTerms(query) {
    const terms = String(query || '').toLocaleLowerCase().split(/[\s/&,]+/u).filter(Boolean);
    const meaningful = terms.filter((term) => !FILLER_WORDS.has(term));
    return meaningful.length ? meaningful : terms;
}

/**
 * Definitions matching `query`, best first. Every word has to match; if no
 * component matches them all, components matching some of them are returned.
 * A blank query returns nothing.
 */
export function searchComponentDefinitions(definitions, query) {
    const terms = queryTerms(query);
    if (!terms.length) return [];
    const scored = [];
    for (const definition of definitions || []) {
        const entry = searchEntry(definition);
        const scores = terms.map((term) => scoreWithStem(entry, term));
        const matched = scores.filter(Boolean).length;
        if (!matched) continue;
        const common = COMMON_COMPONENT_TYPES.includes(definition?.type) ? COMMON_BONUS : 0;
        scored.push({
            definition,
            matched,
            score: scores.reduce((sum, score) => sum + score, 0) + common
        });
    }
    const complete = scored.filter((entry) => entry.matched === terms.length);
    return (complete.length ? complete : scored)
        .sort((a, b) => b.score - a.score ||
            String(a.definition.displayName || a.definition.type)
                .localeCompare(String(b.definition.displayName || b.definition.type)))
        .map((entry) => entry.definition);
}

/** The everyday starting set, limited to what this target accepts. */
export function commonComponentDefinitions(definitions) {
    return COMMON_COMPONENT_TYPES
        .map((type) => (definitions || []).find((definition) => definition?.type === type))
        .filter(Boolean);
}
