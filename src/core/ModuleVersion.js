// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { inspectModuleTokens } from './ModuleScanner.js';

function endsConstantBinding(source, literal, next) {
    if (!next || [';', ','].includes(next.value)) return true;
    // A line break permits ASI when the next token cannot continue the string
    // expression. Calls, indexing, templates and operators must stay excluded.
    return /[\r\n\u2028\u2029]/.test(source.slice(literal.end, next.start)) &&
        next.type === 'identifier' && !['in', 'instanceof'].includes(next.value);
}

function literalString(source, token, constants) {
    // Scanner values are lexical, not fully decoded JavaScript strings. Do not
    // stage escaped values that could mean something different when evaluated.
    if (token?.type === 'string') {
        return source.slice(token.start, token.end).includes('\\') ? undefined : token.value;
    }
    return token?.type === 'identifier' ? constants.get(token.value) : undefined;
}

function literalConstraints(source, tokens, start, constants, allowMap) {
    if (tokens[start]?.type === 'identifier' && tokens[start].value === 'null') return { value: null, end: start + 1 };
    const opener = tokens[start];
    if (opener?.type !== 'punctuation' ||
        !(opener.value === '[' || (allowMap && opener.value === '{'))) return null;
    const array = opener.value === '[';
    const close = array ? ']' : '}';
    const value = array ? [] : Object.create(null);
    let cursor = start + 1;
    while (cursor < tokens.length) {
        if (tokens[cursor]?.type === 'punctuation' && tokens[cursor].value === close) {
            return { value, end: cursor + 1 };
        }
        if (array) {
            const item = literalString(source, tokens[cursor++], constants);
            if (item === undefined) return null;
            value.push(item);
        } else {
            const key = tokens[cursor++];
            const name = key?.type === 'string' ? literalString(source, key, constants)
                : key?.type === 'identifier' ? key.value : undefined;
            if (name === undefined || Object.hasOwn(value, name) ||
                tokens[cursor++]?.value !== ':') return null;
            const range = literalString(source, tokens[cursor++], constants);
            if (range === undefined) return null;
            value[name] = range;
        }
        if (tokens[cursor]?.type !== 'punctuation') return null;
        if (tokens[cursor].value === ',') cursor++;
        else if (tokens[cursor].value !== close) return null;
    }
    return null;
}

function hasUninspectableManifestUse(tokens, declaration) {
    // The lexer cannot prove a reference read-only: aliases, callbacks and
    // nested dependency objects can all change the eventual manifest. Check
    // the whole source, including earlier closures and template expressions.
    // Direct eval and escaped identifiers can conceal the binding's name.
    return tokens.some(token => token !== declaration && (
        (token.type === 'identifier' && ['manifest', 'eval'].includes(token.value)) ||
        (token.type === 'punctuation' && token.value === '\\') ||
        token.parts?.some(part => hasUninspectableManifestUse(part, declaration))
    ));
}

// Discovery reads literal metadata only. It must never import module code.
export function inspectModuleMetadata(source, { install = false } = {}) {
    const tokens = inspectModuleTokens(source);
    const constants = new Map();
    const fields = install ? ['id', 'version', 'type', 'dependencies', 'loadAfter', 'dataLifecycle'] : ['id', 'version'];
    let scopeDepth = 0;
    for (let i = 0; i < tokens.length - 4; i++) {
        const token = tokens[i];
        if (scopeDepth === 0 && token.value === 'const' && tokens[i + 1]?.type === 'identifier' &&
            tokens[i + 2]?.value === '=' && tokens[i + 3]?.type === 'string' &&
            endsConstantBinding(source, tokens[i + 3], tokens[i + 4])) {
            const value = literalString(source, tokens[i + 3], constants);
            if (value !== undefined) constants.set(tokens[i + 1].value, value);
        }
        if (token.type === 'punctuation' && ['{', '[', '('].includes(token.value)) scopeDepth++;
        if (token.type === 'punctuation' && ['}', ']', ')'].includes(token.value)) scopeDepth--;
        if (scopeDepth !== 0) continue;
        if (tokens[i].value !== 'export' ||
            !['const', 'let', 'var'].includes(tokens[i + 1]?.value) ||
            tokens[i + 2]?.value !== 'manifest' || tokens[i + 3]?.value !== '=' ||
            tokens[i + 4]?.value !== '{') continue;
        // Loaded updates validate the evaluated manifest. Unevaluated staging
        // must instead leave the working install intact whenever source can
        // reference or mutate that manifest beyond its literal declaration.
        if (install && hasUninspectableManifestUse(tokens, tokens[i + 2])) return {};
        const metadata = {};
        let depth = 1, boundary = true;
        for (let j = i + 5; j < tokens.length && depth; j++) {
            const token = tokens[j];
            if (depth === 1 && boundary && !(token.type === 'punctuation' && token.value === '}')) {
                // Escaped keys can conceal known fields or prototype setters.
                if (token.type === 'string' && literalString(source, token, constants) === undefined) return {};
                const next = tokens[j + 1];
                const plainProperty = ['identifier', 'string'].includes(token.type) &&
                    token.value !== '__proto__' && next?.type === 'punctuation' && next.value === ':';
                const unrelatedShorthand = token.type === 'identifier' && !fields.includes(token.value) &&
                    next?.type === 'punctuation' && [',', '}'].includes(next.value);
                // Accessors and methods can override an earlier inspected
                // field without spelling that field at a property boundary.
                // Prototype setters can also hide metadata on inheritance.
                // Only plain properties and unrelated shorthand are readable.
                if (!plainProperty && !unrelatedShorthand) return {};
            }
            if (depth === 1 && boundary && fields.includes(token.value)) {
                let literal, end = j + 3;
                if (['dependencies', 'loadAfter'].includes(token.value)) {
                    const parsed = literalConstraints(source, tokens, j + 2, constants, token.value === 'dependencies');
                    if (!parsed) return {};
                    ({ value: literal, end } = parsed);
                } else if (token.value === 'dataLifecycle') {
                    const value = tokens[j + 2];
                    if (value?.type !== 'identifier' || !['true', 'false', 'null'].includes(value.value)) return {};
                    literal = value.value === 'true';
                } else {
                    literal = literalString(source, tokens[j + 2], constants);
                }
                if (Object.hasOwn(metadata, token.value) || tokens[j + 1]?.value !== ':' ||
                    literal === undefined || ![',', '}'].includes(tokens[end]?.value)) return {};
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
