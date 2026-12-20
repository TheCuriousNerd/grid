// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Static, advisory risk scan of external module source.
//
// Grid never blocks an install on these findings — the user owns the
// decision — but every scan of a module about to load should tell the
// reviewer what the code is *able* to do: run code that is not in the
// reviewed bytes, capture input or media, talk to the network, reach
// around the scoped module facade, or resist being read at all.
//
// The scan is a lexical heuristic, not a proof. It sees identifiers and
// literal data after comments are stripped, so it cannot follow aliases or
// computed names (`const f = window['fe' + 'tch']`) and it deliberately reports
// obfuscation itself as a finding instead of trying to win that race.
// Absence of findings is never presented as a safety guarantee.

const REGEX_PREFIX_PUNCTUATION = new Set([
    '(', '[', '{', '=', ':', ',', ';', '!', '?', '+', '-', '*', '%', '&', '|',
    '^', '~', '<', '>'
]);
const REGEX_PREFIX_KEYWORDS = new Set([
    'return', 'throw', 'case', 'delete', 'void', 'typeof', 'instanceof', 'in',
    'of', 'yield', 'await', 'else', 'do'
]);
const CONTROL_HEAD_KEYWORDS = new Set(['if', 'while', 'for', 'with', 'switch', 'catch']);

function followsControlHead(tokens) {
    if (tokens.at(-1)?.value !== ')') return false;
    let depth = 0;
    for (let index = tokens.length - 1; index >= 0; index--) {
        const value = tokens[index].value;
        if (value === ')') {
            depth++;
        } else if (value === '(') {
            depth--;
            if (depth === 0) {
                return CONTROL_HEAD_KEYWORDS.has(tokens[index - 1]?.value);
            }
        }
    }
    return false;
}

function canStartRegex(tokens) {
    const previous = tokens.at(-1);
    return !previous ||
        (previous.type === 'punctuation' && REGEX_PREFIX_PUNCTUATION.has(previous.value)) ||
        (previous.type === 'identifier' && REGEX_PREFIX_KEYWORDS.has(previous.value)) ||
        followsControlHead(tokens);
}

// A deliberately small lexer for pre-install inspection. It does not execute
// or transform source; it only recognizes identifiers, punctuation, quoted
// strings, regular expressions, and template literals while skipping comments.
//
// A template's `${…}` interpolations are executable code, so they are lexed
// recursively into the template token's `parts`. Literal template text is kept
// separately in `quasis`: it is data-only context for endpoint, persistence-key,
// and encoded-payload rules, and never reaches execution rules such as `eval`.
// Keeping interpolations off the main stream is deliberate: each interpolation
// is its own expression context, and positional callers must not see fragments
// of one spliced into another.
export function inspectModuleTokens(source) {
    return lexTokens(source, 0, false).tokens;
}

// `stopAtInterpolationEnd` makes the lexer return at the `}` that closes an
// interpolation, leaving it unconsumed for the template branch to check.
function lexTokens(source, start, stopAtInterpolationEnd) {
    const tokens = [];
    const isStart = (char) => /[A-Za-z_$]/.test(char);
    const isPart = (char) => /[A-Za-z0-9_$]/.test(char);
    let index = start;
    let braceDepth = 0;
    while (index < source.length) {
        const char = source[index];
        if (stopAtInterpolationEnd && char === '}' && braceDepth === 0) break;
        if (/\s/.test(char)) {
            index++;
            continue;
        }
        if (char === '/' && source[index + 1] === '/') {
            index += 2;
            while (index < source.length && source[index] !== '\n') index++;
            continue;
        }
        if (char === '/' && source[index + 1] === '*') {
            const end = source.indexOf('*/', index + 2);
            if (end === -1) throw new Error('Module source contains an unterminated comment');
            index = end + 2;
            continue;
        }
        if (char === '/' && canStartRegex(tokens)) {
            const regexStart = index++;
            let inCharacterClass = false;
            let closed = false;
            while (index < source.length) {
                const next = source[index++];
                if (next === '\\') {
                    index++;
                } else if (next === '[') {
                    inCharacterClass = true;
                } else if (next === ']' && inCharacterClass) {
                    inCharacterClass = false;
                } else if (next === '/' && !inCharacterClass) {
                    closed = true;
                    break;
                } else if (next === '\n' || next === '\r') {
                    break;
                }
            }
            if (!closed) throw new Error('Module source contains an unterminated regular expression');
            while (/[A-Za-z]/.test(source[index] || '')) index++;
            tokens.push({ type: 'regex', value: null, start: regexStart, end: index });
            continue;
        }
        if (char === '"' || char === "'") {
            const quote = char;
            const stringStart = index++;
            let value = '';
            let closed = false;
            while (index < source.length) {
                const next = source[index++];
                if (next === quote) {
                    closed = true;
                    break;
                }
                if (next === '\\') {
                    if (index >= source.length) break;
                    const escaped = source[index++];
                    const simple = {
                        n: '\n', r: '\r', t: '\t', b: '\b', f: '\f',
                        v: '\v', 0: '\0'
                    };
                    value += Object.prototype.hasOwnProperty.call(simple, escaped)
                        ? simple[escaped]
                        : escaped;
                } else {
                    value += next;
                }
            }
            if (!closed) throw new Error('Module source contains an unterminated string');
            tokens.push({ type: 'string', value, start: stringStart, end: index });
            continue;
        }
        if (char === '`') {
            const templateStart = index++;
            const parts = [];
            const quasis = [];
            let quasiStart = index;
            let closed = false;
            while (index < source.length) {
                const next = source[index];
                if (next === '\\') {
                    index += 2;
                    continue;
                }
                if (next === '`') {
                    quasis.push({ value: source.slice(quasiStart, index), start: quasiStart });
                    index++;
                    closed = true;
                    break;
                }
                if (next === '$' && source[index + 1] === '{') {
                    quasis.push({ value: source.slice(quasiStart, index), start: quasiStart });
                    index += 2;
                    const inner = lexTokens(source, index, true);
                    parts.push(inner.tokens);
                    index = inner.index;
                    if (source[index] !== '}') {
                        throw new Error('Module source contains an unterminated template literal');
                    }
                    index++;
                    quasiStart = index;
                    continue;
                }
                index++;
            }
            if (!closed) throw new Error('Module source contains an unterminated template literal');
            tokens.push({
                type: 'template', value: null, start: templateStart, end: index,
                parts, quasis
            });
            continue;
        }
        if (isStart(char)) {
            const identifierStart = index++;
            while (index < source.length && isPart(source[index])) index++;
            tokens.push({
                type: 'identifier',
                value: source.slice(identifierStart, index),
                start: identifierStart,
                end: index
            });
            continue;
        }
        if (char === '{') braceDepth++;
        else if (char === '}') braceDepth--;
        tokens.push({ type: 'punctuation', value: char, start: index, end: index + 1 });
        index++;
    }
    return { tokens, index };
}

// Severity vocabulary, most severe first. 'high' marks capabilities that
// defeat the review itself or reach clearly sensitive data; 'caution'
// marks powerful-but-often-legitimate surfaces worth a careful look;
// 'info' is context that helps the reviewer without implying danger.
export const SCAN_SEVERITY_RANK = Object.freeze({ high: 0, caution: 1, info: 2 });

const MAX_FINDING_LINES = 8;
const MAX_EVIDENCE_ITEMS = 4;
const LONG_ENCODED_LITERAL = 200;
const ESCAPE_RUN = /(?:\\x[0-9a-fA-F]{2}|\\u[0-9a-fA-F]{4}|\\u\{[0-9a-fA-F]+\}){10,}/;
const MINIFIED_MIN_BYTES = 4096;
const MINIFIED_AVG_LINE = 400;
const EMBEDDED_ENDPOINT = /(?:https?|wss?):\/\/([^/\s?#"'`\\${}]+)/gi;
const REMOTE_CODE_SPECIFIER = /^(?:(?:https?:)?\/\/|data:|blob:)/i;

// Objects whose members are the real globals; `foo.fetch` on anything else
// is somebody's own API and stays unflagged.
const GLOBAL_BASES = new Set(['window', 'globalThis', 'self', 'top', 'parent', 'frames']);

const KEY_EVENTS = new Set(['keydown', 'keyup', 'keypress']);
const INJECTED_ELEMENTS = new Set(['script', 'webview', 'iframe', 'embed', 'object']);

const RULES = {
    'dynamic-code': {
        severity: 'high',
        message: (list) =>
            `Builds and runs code at runtime (${list}) — what executes may not be the source reviewed here.`
    },
    'dynamic-import': {
        severity: 'high',
        message: (list) =>
            `Loads additional code at runtime (${list}) that is outside this file and its integrity pin.`
    },
    'script-injection': {
        severity: 'high',
        message: (list) =>
            `Injects embedded web content or script elements into the page (${list}).`
    },
    'service-worker': {
        severity: 'high',
        message: () =>
            'Touches service workers, which persist and keep running even after the module is uninstalled.'
    },
    'media-capture': {
        severity: 'high',
        message: (list) =>
            `Can capture camera, microphone, or screen (${list}).`
    },
    'geolocation': {
        severity: 'high',
        message: () =>
            'Reads the device’s physical location (geolocation).'
    },
    'clipboard-read': {
        severity: 'high',
        message: () =>
            'Reads the clipboard, which may hold passwords or other sensitive data.'
    },
    'grid-internals': {
        severity: 'high',
        message: (list) =>
            `References Grid’s own persistence keys (${list}) — these can alter installed modules or read other modules’ and profiles’ data.`
    },
    'network': {
        severity: 'caution',
        message: (list) =>
            `Talks to the network (${list}) — data can leave this machine.`
    },
    // Contextual: caution when the module also holds network APIs (the
    // URLs are then places data can go), info when they are bare strings
    // (documentation links and the like).
    'external-endpoints': {
        severity: 'caution',
        message: (list) =>
            `References external endpoints: ${list}.`
    },
    'profile-storage': {
        severity: 'caution',
        message: (list) =>
            `Uses browser storage directly (${list}) instead of the scoped grid.storage, so it can read or change data belonging to other modules and profiles.`
    },
    'input-capture': {
        severity: 'caution',
        message: (list) =>
            `Listens to keyboard events globally (${list}) and can observe everything typed; modules should register core.input actions instead.`
    },
    'clipboard-write': {
        severity: 'caution',
        message: () =>
            'Writes to the clipboard.'
    },
    'raw-engine': {
        severity: 'caution',
        message: () =>
            'Reaches for the raw window.grid engine instead of the scoped module facade, bypassing ownership tracking and hot-reload cleanup.'
    },
    'desktop-bridge': {
        severity: 'caution',
        message: () =>
            'Uses Grid’s Electron desktop bridge (gridDesktop), which can open browser surfaces and invoke user-authorized desktop/file workflows.'
    },
    'navigation': {
        severity: 'caution',
        message: (list) =>
            `Can navigate this window or open new ones outside Grid’s outbound-link policy (${list}).`
    },
    'workers': {
        severity: 'caution',
        message: (list) =>
            `Starts background workers (${list}) whose code runs outside this reviewed file.`
    },
    'wasm': {
        severity: 'caution',
        message: () =>
            'Compiles or instantiates WebAssembly at runtime.'
    },
    'obfuscation': {
        severity: 'caution',
        message: (list) =>
            `Contains obfuscation signals (${list}) that make the source hard to review.`
    },
    'scan-error': {
        severity: 'caution',
        message: (list) =>
            `The automatic scan could not fully read this source (${list}); review it with extra care.`
    },
    'encoded-data': {
        severity: 'info',
        message: () =>
            'Embeds large encoded (base64-like) data whose contents this review cannot show.'
    },
    'node-probe': {
        severity: 'info',
        message: (list) =>
            `References Node/Electron globals (${list}); Grid’s renderer does not provide them, but the probe is worth knowing about.`
    },
    'minified': {
        severity: 'info',
        message: () =>
            'Source is dense (very long lines) — likely minified or bundled; consider reviewing the original source.'
    }
};

function lineIndexer(source) {
    const starts = [0];
    for (let index = 0; index < source.length; index++) {
        if (source[index] === '\n') starts.push(index + 1);
    }
    return (offset) => {
        let low = 0;
        let high = starts.length - 1;
        while (low < high) {
            const mid = (low + high + 1) >> 1;
            if (starts[mid] <= offset) low = mid;
            else high = mid - 1;
        }
        return low + 1;
    };
}

// Turn only literal computed members into the same token shape as dot access:
// `window['eval']` -> `window.eval`. Computed/concatenated names remain outside
// this heuristic by design. The raw token list is still used for literal-data
// checks before this normalization, so a persistence key in brackets is not lost.
function normalizeStaticMemberAccess(tokens) {
    const normalized = [];
    for (let index = 0; index < tokens.length; index++) {
        const token = tokens[index];
        if (token.value === '[' &&
            tokens[index + 1]?.type === 'string' &&
            tokens[index + 2]?.value === ']') {
            const last = normalized.at(-1);
            const optionalAccess = last?.value === '.' && normalized.at(-2)?.value === '?';
            if (last?.type === 'identifier' || optionalAccess) {
                if (!optionalAccess) {
                    normalized.push({
                        type: 'punctuation', value: '.', start: token.start, end: token.end
                    });
                }
                const member = tokens[index + 1];
                normalized.push({ ...member, type: 'identifier', computed: true });
                index += 2;
                continue;
            }
        }
        normalized.push(token);
    }
    return normalized;
}

// Identifier chain helpers. `a?.b` tokenizes as a ? . b, so the base of an
// optional access sits one token further back.
function baseBefore(tokens, index) {
    if (tokens[index - 1]?.value !== '.') return null;
    let cursor = index - 2;
    if (tokens[cursor]?.value === '?') cursor--;
    const base = tokens[cursor];
    return base?.type === 'identifier' ? base.value : null;
}

function bareOrGlobal(tokens, index) {
    if (tokens[index - 1]?.value !== '.') return true;
    return GLOBAL_BASES.has(baseBefore(tokens, index));
}

function bareOrNavigator(tokens, index) {
    if (tokens[index - 1]?.value !== '.') return true;
    const base = baseBefore(tokens, index);
    return base === 'navigator' || GLOBAL_BASES.has(base);
}

// `document`, `ownerDocument`, `contentDocument`, `doc`, `frameDoc`, … — the
// bases a real DOM factory call is reached through. A bare call has no base.
function isDocumentBase(base) {
    if (base === null) return true;
    return /^(.*[a-z])?doc(ument)?$/i.test(base);
}

function truncateLiteral(value, max = 40) {
    return value.length > max ? `${value.slice(0, max)}…` : value;
}

function endpointHost(value) {
    const match = value.match(/^[a-z][a-z0-9+.-]*:\/\/([^/\s?#]+)/i);
    return match ? match[1] : null;
}

/**
 * Scan module source text for potential issues and high-risk code.
 *
 * Returns a deeply frozen array of aggregated findings, most severe first:
 *   { rule, severity, message, count, lines }
 * `lines` holds up to the first eight distinct 1-based line numbers and
 * `count` the total number of occurrences. Freezing is intentional: the same
 * array is published through `module:scan`, and one module must not be able to
 * rewrite another module's stored badge/result through the event payload.
 *
 * Never throws for unreadable source: lexer failures yield a 'scan-error'
 * finding plus whatever the raw-text heuristics still see.
 */
export function scanModuleSource(source) {
    if (typeof source !== 'string') {
        throw new TypeError('Module source must be a string');
    }
    const lineOf = lineIndexer(source);
    const hits = new Map(); // rule -> { evidence:Set, lines:Set(cap), count, first }

    const record = (rule, offset, evidence = null) => {
        let entry = hits.get(rule);
        if (!entry) {
            entry = {
                evidence: new Set(), evidenceOverflow: false,
                lines: new Set(), count: 0, first: offset
            };
            hits.set(rule, entry);
        }
        entry.count++;
        entry.first = Math.min(entry.first, offset);
        if (evidence && !entry.evidence.has(evidence)) {
            if (entry.evidence.size < MAX_EVIDENCE_ITEMS) entry.evidence.add(evidence);
            else entry.evidenceOverflow = true;
        }
        if (entry.lines.size < MAX_FINDING_LINES) entry.lines.add(lineOf(offset));
    };

    let tokens = [];
    try {
        tokens = inspectModuleTokens(source);
    } catch (error) {
        record('scan-error', 0, String(error?.message || error));
    }

    let sawLongEncodedLiteral = false;
    let decoderOffset = -1; // first atob/fromCharCode, only meaningful with a payload

    const inspectLiteralData = (value, offset, { templateText = false } = {}) => {
        if (!value) return;
        if (value === 'installedModules' || value === 'disabledModules' ||
            value.startsWith('moduleData:v1:') || value.startsWith('grid-profile-')) {
            const quote = templateText ? '`' : "'";
            record('grid-internals', offset,
                `${quote}${truncateLiteral(value)}${quote}`);
        }
        if (templateText) {
            EMBEDDED_ENDPOINT.lastIndex = 0;
            let match;
            while ((match = EMBEDDED_ENDPOINT.exec(value))) {
                record('external-endpoints', offset + match.index, match[1]);
            }
        } else if (/^(https?|wss?):\/\//i.test(value)) {
            const host = endpointHost(value);
            if (host) record('external-endpoints', offset, host);
        }
        if (value.length >= LONG_ENCODED_LITERAL &&
            (/^[A-Za-z0-9+/=]+$/.test(value) || /^data:[^,]*;base64,/.test(value))) {
            sawLongEncodedLiteral = true;
            record('encoded-data', offset);
        }
    };

    // Every rule runs over one expression context at a time: the module body,
    // then each template interpolation's own token list. Neighbour lookups
    // therefore never cross an interpolation boundary.
    const inspect = (rawTokens) => {
        // Literal strings and template quasis are data. Scan them for endpoints,
        // Grid persistence keys, and opaque encoded payloads, but never feed
        // their prose to executable-identifier rules.
        for (const token of rawTokens) {
            if (token.type === 'string') {
                inspectLiteralData(token.value, token.start);
            } else if (token.type === 'template') {
                for (const quasi of token.quasis || []) {
                    inspectLiteralData(quasi.value, quasi.start, { templateText: true });
                }
                for (const interpolation of token.parts || []) inspect(interpolation);
            }
        }

        const tokens = normalizeStaticMemberAccess(rawTokens);
        for (let index = 0; index < tokens.length; index++) {
            const token = tokens[index];
            const next = tokens[index + 1];
            if (token.type !== 'identifier') continue;

            const previous = tokens[index - 1];
            const name = token.value;

            switch (name) {
                case 'eval':
                    if (bareOrGlobal(tokens, index)) record('dynamic-code', token.start, 'eval');
                    break;
                case 'Function':
                    if (bareOrGlobal(tokens, index) &&
                        (previous?.value === 'new' || next?.value === '(')) {
                        record('dynamic-code', token.start, 'new Function');
                    }
                    break;
                case 'setTimeout':
                case 'setInterval': {
                    const firstArgument = next?.value === '(' ? tokens[index + 2] : null;
                    if (bareOrGlobal(tokens, index) &&
                        (firstArgument?.type === 'string' || firstArgument?.type === 'template')) {
                        record('dynamic-code', token.start, `${name}(string)`);
                    }
                    break;
                }
                case 'write':
                case 'writeln':
                    if (baseBefore(tokens, index) === 'document') {
                        record('dynamic-code', token.start, `document.${name}`);
                    }
                    break;
                case 'import':
                    if (previous?.value === '.') break; // property named import
                    if (next?.value === '(') {
                        record('dynamic-import', token.start, 'import(…)');
                        break;
                    }
                    recordRemoteSpecifier(tokens, index, 'import');
                    break;
                case 'export':
                    // `export * from '…'` and `export { x } from '…'` fetch and
                    // execute the remote module exactly like an import does.
                    if (previous?.value === '.') break;
                    if (next?.value === '*' || next?.value === '{') {
                        recordRemoteSpecifier(tokens, index, 'export');
                    }
                    break;
                case 'createElement': {
                    // Only DOM factories inject markup. A module's own
                    // `factory.createElement('script')` (or React's) would
                    // otherwise wear a high-risk badge it has not earned.
                    const base = baseBefore(tokens, index);
                    const created = next?.value === '(' && tokens[index + 2]?.type === 'string'
                        ? tokens[index + 2].value.toLowerCase()
                        : null;
                    if (created && isDocumentBase(base) && INJECTED_ELEMENTS.has(created)) {
                        record('script-injection', token.start, `createElement('${created}')`);
                    }
                    break;
                }
                case 'srcdoc':
                    record('script-injection', token.start, 'srcdoc');
                    break;
                case 'serviceWorker':
                    if (bareOrNavigator(tokens, index)) record('service-worker', token.start);
                    break;
                case 'getUserMedia':
                case 'getDisplayMedia':
                    if (next?.value === '(') record('media-capture', token.start, name);
                    break;
                case 'MediaRecorder':
                    if (previous?.value === 'new') record('media-capture', token.start, name);
                    break;
                case 'geolocation':
                    if (bareOrNavigator(tokens, index)) record('geolocation', token.start);
                    break;
                case 'clipboard': {
                    if (!bareOrNavigator(tokens, index)) break;
                    const dot = next?.value === '.' ? 2 : (next?.value === '?' ? 3 : 0);
                    const method = dot ? tokens[index + dot]?.value : null;
                    if (method === 'read' || method === 'readText') {
                        record('clipboard-read', token.start);
                    } else if (method === 'write' || method === 'writeText') {
                        record('clipboard-write', token.start);
                    }
                    break;
                }
                case 'fetch':
                    if (bareOrGlobal(tokens, index) && next?.value === '(') {
                        record('network', token.start, 'fetch');
                    }
                    break;
                case 'XMLHttpRequest':
                case 'WebSocket':
                case 'EventSource':
                case 'RTCPeerConnection':
                case 'RTCDataChannel':
                case 'WebTransport':
                    if (bareOrGlobal(tokens, index)) record('network', token.start, name);
                    break;
                case 'sendBeacon':
                    if (bareOrNavigator(tokens, index) && next?.value === '(') {
                        record('network', token.start, name);
                    }
                    break;
                case 'localStorage':
                case 'sessionStorage':
                case 'indexedDB':
                    if (bareOrGlobal(tokens, index)) record('profile-storage', token.start, name);
                    break;
                case 'cookie':
                    if (baseBefore(tokens, index) === 'document') {
                        record('profile-storage', token.start, 'document.cookie');
                    }
                    break;
                case 'addEventListener': {
                    const base = baseBefore(tokens, index);
                    if ((base === 'document' || GLOBAL_BASES.has(base)) &&
                        next?.value === '(' && tokens[index + 2]?.type === 'string' &&
                        KEY_EVENTS.has(tokens[index + 2].value)) {
                        record('input-capture', token.start,
                            `${base}.addEventListener('${tokens[index + 2].value}')`);
                    }
                    break;
                }
                case 'grid':
                    if (GLOBAL_BASES.has(baseBefore(tokens, index))) {
                        record('raw-engine', token.start);
                    }
                    break;
                case 'gridDesktop':
                    if (bareOrGlobal(tokens, index)) {
                        record('desktop-bridge', token.start);
                    }
                    break;
                case 'open':
                    if (GLOBAL_BASES.has(baseBefore(tokens, index))) {
                        record('navigation', token.start, 'window.open');
                    }
                    break;
                case 'location': {
                    const base = baseBefore(tokens, index);
                    if (previous?.value === '.' && base !== 'document' && !GLOBAL_BASES.has(base)) break;
                    if (next?.value === '=' && tokens[index + 2]?.value !== '=') {
                        record('navigation', token.start, 'location = …');
                    } else if (next?.value === '.') {
                        const member = tokens[index + 2]?.value;
                        if ((member === 'assign' || member === 'replace') &&
                            tokens[index + 3]?.value === '(') {
                            record('navigation', token.start, `location.${member}(…)`);
                        } else if (member === 'href' &&
                            tokens[index + 3]?.value === '=' && tokens[index + 4]?.value !== '=') {
                            record('navigation', token.start, 'location.href = …');
                        }
                    }
                    break;
                }
                case 'Worker':
                case 'SharedWorker':
                    if (previous?.value === 'new') record('workers', token.start, `new ${name}`);
                    break;
                case 'WebAssembly':
                    record('wasm', token.start);
                    break;
                case 'require':
                    if (bareOrGlobal(tokens, index) && next?.value === '(') {
                        record('node-probe', token.start, 'require(…)');
                    }
                    break;
                case 'process':
                    if (bareOrGlobal(tokens, index) && next?.value === '.') {
                        record('node-probe', token.start, 'process');
                    }
                    break;
                case '__dirname':
                case '__filename':
                    record('node-probe', token.start, name);
                    break;
                case 'atob':
                    if (bareOrGlobal(tokens, index) && decoderOffset === -1) {
                        decoderOffset = token.start;
                    }
                    break;
                case 'fromCharCode':
                    if (decoderOffset === -1) decoderOffset = token.start;
                    break;
                default:
                    break;
            }
        }
    };

    // A static `import`/`export … from` whose specifier is an absolute URL,
    // data URL, or blob URL runs code the reviewed bytes and their integrity
    // pin do not fully cover. Relative and bare specifiers cannot resolve from
    // Grid's blob imports; the Cyberdeck explains that as compatibility instead.
    function recordRemoteSpecifier(contextTokens, index, keyword) {
        for (let cursor = index + 1; cursor < contextTokens.length; cursor++) {
            const part = contextTokens[cursor];
            if (part.value === ';' || part.value === ')') break;
            if (part.type !== 'string') continue;
            if (REMOTE_CODE_SPECIFIER.test(part.value)) {
                record('dynamic-import', contextTokens[index].start,
                    `${keyword} from '${truncateLiteral(part.value)}'`);
            }
            break;
        }
    }

    inspect(tokens);

    // Raw-text heuristics run even when tokenization failed — obfuscated
    // source is exactly the kind most likely to defeat the lexer.
    const escapeRun = ESCAPE_RUN.exec(source);
    if (escapeRun) record('obfuscation', escapeRun.index, 'long \\x/\\u escape sequences');
    if (sawLongEncodedLiteral && decoderOffset !== -1) {
        record('obfuscation', decoderOffset, 'decodes a large embedded payload');
    }
    if (source.length >= MINIFIED_MIN_BYTES) {
        const lines = source.split('\n');
        if (source.length / lines.length >= MINIFIED_AVG_LINE) {
            record('minified', 0);
        }
    }

    const findings = [...hits.entries()].map(([rule, entry]) => {
        const template = RULES[rule];
        const list = [...entry.evidence].join(', ') +
            (entry.evidenceOverflow ? ', …' : '');
        const severity = rule === 'external-endpoints' && !hits.has('network')
            ? 'info'
            : template.severity;
        return {
            rule,
            severity,
            message: template.message(list),
            count: entry.count,
            lines: [...entry.lines].sort((a, b) => a - b),
            first: entry.first
        };
    });
    findings.sort((a, b) =>
        (SCAN_SEVERITY_RANK[a.severity] - SCAN_SEVERITY_RANK[b.severity]) ||
        (a.first - b.first));

    return Object.freeze(findings.map((finding) => {
        const { first: _first, ...publicFinding } = finding;
        return Object.freeze({
            ...publicFinding,
            lines: Object.freeze([...publicFinding.lines])
        });
    }));
}

// One-line rollup for notifications, console output, and badges:
// "2 high-risk, 1 caution, 3 notes" / "no risky patterns detected".
export function summarizeScanFindings(findings) {
    const counts = { high: 0, caution: 0, info: 0 };
    for (const finding of findings || []) {
        if (finding.severity in counts) counts[finding.severity]++;
    }
    const parts = [];
    if (counts.high) parts.push(`${counts.high} high-risk`);
    if (counts.caution) parts.push(`${counts.caution} caution`);
    if (counts.info) parts.push(`${counts.info} note${counts.info === 1 ? '' : 's'}`);
    return parts.length ? parts.join(', ') : 'no risky patterns detected';
}
