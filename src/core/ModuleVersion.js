import { inspectModuleTokens } from './ModuleScanner.js';

function endsConstantBinding(source, literal, next) {
    if (!next || [';', ','].includes(next.value)) return true;
    // A line break permits ASI when the next token cannot continue the string
    // expression. Calls, indexing, templates and operators must stay excluded.
    return /[\r\n\u2028\u2029]/.test(source.slice(literal.end, next.start)) &&
        next.type === 'identifier' && !['in', 'instanceof'].includes(next.value);
}

// Discovery reads literal metadata only. It must never import module code.
export function inspectModuleMetadata(source) {
    const tokens = inspectModuleTokens(source);
    const constants = new Map();
    let scopeDepth = 0;
    for (let i = 0; i < tokens.length - 4; i++) {
        const token = tokens[i];
        if (scopeDepth === 0 && token.value === 'const' && tokens[i + 1]?.type === 'identifier' &&
            tokens[i + 2]?.value === '=' && tokens[i + 3]?.type === 'string' &&
            endsConstantBinding(source, tokens[i + 3], tokens[i + 4])) {
            constants.set(tokens[i + 1].value, tokens[i + 3].value);
        }
        if (token.type === 'punctuation' && ['{', '[', '('].includes(token.value)) scopeDepth++;
        if (token.type === 'punctuation' && ['}', ']', ')'].includes(token.value)) scopeDepth--;
        if (scopeDepth !== 0) continue;
        if (tokens[i].value !== 'export' ||
            !['const', 'let', 'var'].includes(tokens[i + 1]?.value) ||
            tokens[i + 2]?.value !== 'manifest' || tokens[i + 3]?.value !== '=' ||
            tokens[i + 4]?.value !== '{') continue;
        const metadata = {};
        let depth = 1, boundary = true;
        for (let j = i + 5; j < tokens.length && depth; j++) {
            const token = tokens[j];
            if (depth === 1 && boundary && token.type === 'punctuation' && ['.', '['].includes(token.value)) return {};
            if (depth === 1 && boundary && ['id', 'version'].includes(token.value)) {
                const value = tokens[j + 2];
                const literal = value?.type === 'string' ? value.value
                    : value?.type === 'identifier' ? constants.get(value.value) : undefined;
                if (Object.hasOwn(metadata, token.value) || tokens[j + 1]?.value !== ':' ||
                    literal === undefined || ![',', '}'].includes(tokens[j + 3]?.value)) return {};
                metadata[token.value] = literal;
            }
            if (token.type === 'punctuation' && ['{', '[', '('].includes(token.value)) depth++;
            if (token.type === 'punctuation' && ['}', ']', ')'].includes(token.value)) depth--;
            boundary = depth === 1 && token.type === 'punctuation' && token.value === ',';
        }
        return metadata;
    }
    return {};
}

function versionParts(value) {
    if (typeof value !== 'string' || value.length > 128) return null;
    const match = /^v?(0|[1-9]\d*)(?:\.(0|[1-9]\d*))?(?:\.(0|[1-9]\d*))?(?:-([\w.-]+))?(?:\+([\w.-]+))?$/.exec(value);
    if (!match) return null;
    const pre = match[4]?.split('.') || [];
    if ([...pre, ...(match[5]?.split('.') || [])].some(part => !part || !/^[0-9A-Za-z-]+$/.test(part)) ||
        pre.some(part => /^\d+$/.test(part) && part.length > 1 && part[0] === '0')) return null;
    return { numbers: [match[1], match[2] || '0', match[3] || '0'].map(BigInt), pre };
}

export function compareModuleVersions(left, right) {
    const a = versionParts(left), b = versionParts(right);
    if (!a || !b) return null;
    for (let i = 0; i < 3; i++) {
        if (a.numbers[i] !== b.numbers[i]) return a.numbers[i] > b.numbers[i] ? 1 : -1;
    }
    if (!a.pre.length || !b.pre.length) return a.pre.length === b.pre.length ? 0 : a.pre.length ? -1 : 1;
    for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
        const x = a.pre[i], y = b.pre[i];
        if (x === y) continue;
        if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
        const xn = /^\d+$/.test(x), yn = /^\d+$/.test(y);
        if (xn && yn) return BigInt(x) > BigInt(y) ? 1 : -1;
        if (xn !== yn) return xn ? -1 : 1;
        return x > y ? 1 : -1;
    }
    return 0;
}

export const isNewerModuleVersion = (available, installed) => compareModuleVersions(available, installed) === 1;
