// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Pure data contracts shared by the renderer and the packaged Node transport.
// Keep this file under shared/: renderer source files are not packaged in ASAR.
export const SANDBOX_NETWORK_LIMITS = Object.freeze({
    requestBytes: 8192, responseBytes: 65536, networkConcurrency: 2,
    networkTimeoutMs: 10000, networkOrigins: 8,
});
const encoder = new TextEncoder();
const requestHeaders = new Set(['accept', 'content-type']);
const responseHeaders = new Set(['content-type', 'content-language', 'cache-control', 'etag', 'last-modified', 'expires']);

function record(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return (proto === Object.prototype || proto === null) && Reflect.ownKeys(value).every(key =>
        typeof key === 'string' && Object.getOwnPropertyDescriptor(value, key)?.enumerable === true &&
        Object.prototype.hasOwnProperty.call(Object.getOwnPropertyDescriptor(value, key), 'value'));
}

function exact(args, required, optional = []) {
    if (!record(args) || required.some(key => !Object.hasOwn(args, key)) ||
        Object.keys(args).some(key => !required.includes(key) && !optional.includes(key))) {
        throw new Error('Invalid sandbox data arguments');
    }
}

function publicHostname(hostname) {
    // URL canonicalization converts numeric IPv4 aliases to dotted literals.
    // DNS answers are independently validated and pinned by the Node transport.
    if (!hostname || hostname.length > 253 || hostname.endsWith('.') || !hostname.includes('.') ||
        hostname.includes(':') || /^[\d.]+$/.test(hostname) ||
        /(^|\.)(localhost|local|internal|intranet|lan|home|test|invalid|example)$/.test(hostname)) return false;
    return hostname.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}

function networkUrl(value) {
    if (typeof value !== 'string' || value.length > 4096 || /[\s\\]/.test(value)) throw new Error('Invalid sandbox network URL');
    let url;
    try { url = new URL(value); } catch { throw new Error('Invalid sandbox network URL'); }
    if (url.protocol !== 'https:' || url.username || url.password || url.hash || !publicHostname(url.hostname)) {
        throw new Error('Sandbox network requires a public HTTPS DNS destination');
    }
    return url;
}

export function normalizeNetworkOrigins(origins = []) {
    if (!Array.isArray(origins) || origins.length > SANDBOX_NETWORK_LIMITS.networkOrigins) throw new Error('Invalid sandbox network origins');
    const result = [];
    for (const input of origins) {
        const url = networkUrl(input);
        if (url.pathname !== '/' || url.search || !/^https:\/\/[^/]+\/?$/i.test(input)) throw new Error('Sandbox network declaration requires exact origins');
        if (result.includes(url.origin)) throw new Error('Duplicate sandbox network origin');
        result.push(url.origin);
    }
    return result.sort();
}

export function normalizeNetworkRequest(args, networkOrigins = []) {
    exact(args, ['url'], ['method', 'headers', 'body']);
    const url = networkUrl(args.url);
    if (!normalizeNetworkOrigins(networkOrigins).includes(url.origin)) throw new Error('Sandbox network origin is not declared');
    const method = args.method ?? 'GET';
    if (!['GET', 'HEAD', 'POST'].includes(method)) throw new Error('Unsupported sandbox network method');
    const headers = {};
    if (args.headers !== undefined) {
        if (!record(args.headers) || Object.keys(args.headers).length > 2) throw new Error('Invalid sandbox network headers');
        for (const [name, value] of Object.entries(args.headers)) {
            const lower = name.toLowerCase();
            if (!requestHeaders.has(lower) || Object.hasOwn(headers, lower) || typeof value !== 'string' ||
                value.length > 256 || /[^\x20-\x7e]/.test(value)) throw new Error('Unsupported sandbox network header');
            if (lower === 'content-type' && !['application/json', 'text/plain', 'application/x-www-form-urlencoded'].includes(value.toLowerCase())) {
                throw new Error('Unsupported sandbox network content type');
            }
            headers[lower] = value;
        }
    }
    if (args.body !== undefined && (method !== 'POST' || typeof args.body !== 'string' || encoder.encode(args.body).byteLength > SANDBOX_NETWORK_LIMITS.requestBytes)) {
        throw new Error('Invalid sandbox network body');
    }
    return { url: url.href, method, headers, ...(args.body !== undefined ? { body: args.body } : {}) };
}

export function sanitizeNetworkResult(value) {
    exact(value, ['status', 'headers', 'text']);
    if (!Number.isInteger(value.status) || value.status < 200 || value.status > 599 || (value.status >= 300 && value.status < 400)) {
        throw new Error('Sandbox network redirect or invalid response rejected');
    }
    if (typeof value.text !== 'string' || encoder.encode(value.text).byteLength > SANDBOX_NETWORK_LIMITS.responseBytes || !record(value.headers)) {
        throw new Error('Sandbox network response size quota exceeded');
    }
    const headers = {};
    for (const [name, data] of Object.entries(value.headers)) {
        const lower = name.toLowerCase();
        if (responseHeaders.has(lower) && typeof data === 'string' && data.length <= 512 && !/[\r\n]/.test(data)) headers[lower] = data;
    }
    return { status: value.status, headers, text: value.text };
}
