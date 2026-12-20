// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Data-only host capabilities. Network contracts are shared with the packaged
// main-process transport; no renderer source is imported by the Node runtime.
import { normalizeNetworkOrigins, normalizeNetworkRequest, sanitizeNetworkResult, SANDBOX_NETWORK_LIMITS } from '../../../shared/module-sandbox-network.js';
export { normalizeNetworkOrigins, normalizeNetworkRequest, sanitizeNetworkResult } from '../../../shared/module-sandbox-network.js';
export const SANDBOX_DATA_LIMITS = Object.freeze({
    storageKeys: 64, storageBytes: 65536, valueBytes: 8192,
    ...SANDBOX_NETWORK_LIMITS,
});

const encoder = new TextEncoder();
const dangerousKeys = new Set(['__proto__', 'prototype', 'constructor']);
const internalStorageKey = 'sandbox.data.v1';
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

function storageKey(key) {
    if (typeof key !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(key) || dangerousKeys.has(key)) {
        throw new Error('Invalid sandbox storage key');
    }
    return key;
}

// Do not call toJSON/getters from a purported data object. Limit traversal before
// serialization as well as the final UTF-8 representation.
function cloneJson(value, maxBytes) {
    let nodes = 0;
    let characters = 0;
    const visit = (item, depth) => {
        if (++nodes > 4096 || depth > 16) throw new Error('Sandbox JSON structure quota exceeded');
        if (item === null || typeof item === 'boolean') return;
        if (typeof item === 'number' && Number.isFinite(item)) return;
        if (typeof item === 'string') {
            characters += item.length;
            if (characters > maxBytes) throw new Error('Sandbox JSON size quota exceeded');
            return;
        }
        if (Array.isArray(item)) {
            if (item.length > 256 || Reflect.ownKeys(item).length !== item.length + 1) throw new Error('Invalid sandbox JSON array');
            for (let index = 0; index < item.length; index++) {
                const property = Object.getOwnPropertyDescriptor(item, String(index));
                if (!property || !Object.hasOwn(property, 'value')) throw new Error('Invalid sandbox JSON array');
                visit(property.value, depth + 1);
            }
            return;
        }
        if (!record(item) || Object.keys(item).length > 128) throw new Error('Invalid sandbox JSON value');
        for (const [key, property] of Object.entries(Object.getOwnPropertyDescriptors(item))) {
            if (dangerousKeys.has(key) || key.length > 128) throw new Error('Invalid sandbox JSON key');
            characters += key.length;
            if (characters > maxBytes) throw new Error('Sandbox JSON size quota exceeded');
            visit(property.value, depth + 1);
        }
    };
    visit(value, 0);
    const text = JSON.stringify(value);
    if (encoder.encode(text).byteLength > maxBytes) throw new Error('Sandbox JSON size quota exceeded');
    return JSON.parse(text);
}

function abortable(promise, signal) {
    if (signal.aborted) return Promise.reject(new Error('Sandbox network request cancelled'));
    return new Promise((resolve, reject) => {
        const abort = () => reject(new Error('Sandbox network request cancelled'));
        signal.addEventListener('abort', abort, { once: true });
        Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    });
}

// Explicit fetch injection is for transport unit tests. Production code must
// supply requestNetwork, whose privileged transport validates DNS and pins TLS.
async function fetchResponse(fetchImpl, request, signal) {
    const response = await abortable(fetchImpl(request.url, {
        method: request.method, headers: request.headers, body: request.body,
        credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store', signal,
    }), signal);
    if (response.redirected || response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
        await response.body?.cancel?.();
        throw new Error('Sandbox network redirect rejected');
    }
    if (response.url && response.url !== request.url) {
        await response.body?.cancel?.();
        throw new Error('Sandbox network destination changed');
    }
    const length = response.headers?.get?.('content-length');
    if (length && (!/^\d+$/.test(length) || Number(length) > SANDBOX_DATA_LIMITS.responseBytes)) {
        await response.body?.cancel?.();
        throw new Error('Sandbox network response size quota exceeded');
    }
    const reader = response.body?.getReader?.();
    const chunks = [];
    let bytes = 0;
    if (reader) {
        try {
            for (;;) {
                const { done, value } = await abortable(reader.read(), signal);
                if (done) break;
                if (!(value instanceof Uint8Array) || (bytes += value.byteLength) > SANDBOX_DATA_LIMITS.responseBytes) throw new Error('Sandbox network response size quota exceeded');
                chunks.push(value);
            }
        } catch (error) {
            Promise.resolve(reader.cancel()).catch(() => {});
            throw error;
        } finally { reader.releaseLock?.(); }
    } else if (response.body) throw new Error('Sandbox network response streaming unavailable');
    const body = new Uint8Array(bytes);
    let offset = 0;
    for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
    const headers = {};
    response.headers?.forEach?.((value, name) => { if (responseHeaders.has(name.toLowerCase())) headers[name.toLowerCase()] = value; });
    return { status: response.status, headers, text: new TextDecoder().decode(body) };
}

export function createDataCapabilities({ grid, ctx, moduleId, isCurrent, emit, networkOrigins = [], requestNetwork, fetchImpl }) {
    if (!moduleId || grid?.moduleId !== moduleId || (ctx?.moduleId && ctx.moduleId !== moduleId)) throw new Error('Sandbox module-scoped storage facade required');
    const origins = normalizeNetworkOrigins(networkOrigins);
    let disposed = false;
    const controllers = new Set();
    const dispose = () => {
        if (disposed) return;
        disposed = true;
        for (const controller of controllers) controller.abort();
        controllers.clear();
        ctx?.signal?.removeEventListener('abort', dispose);
    };
    const current = () => {
        if (disposed || ctx?.signal?.aborted || !isCurrent()) { dispose(); throw new Error('Sandbox generation revoked'); }
    };
    ctx?.signal?.addEventListener('abort', dispose, { once: true });
    const storage = () => {
        current();
        const facade = grid.storage;
        if (!facade?.get || !facade?.set || !facade?.remove) throw new Error('Sandbox module storage unavailable');
        return facade;
    };
    const read = () => {
        const data = cloneJson(storage().get(internalStorageKey, {}), SANDBOX_DATA_LIMITS.storageBytes);
        if (!record(data) || Object.keys(data).length > SANDBOX_DATA_LIMITS.storageKeys) throw new Error('Sandbox storage quota exceeded');
        for (const [key, value] of Object.entries(data)) { storageKey(key); cloneJson(value, SANDBOX_DATA_LIMITS.valueBytes); }
        return data;
    };
    const operations = {
        'storage.get': { permission: 'storage', run(args) {
            exact(args, ['key']); const key = storageKey(args.key); const data = read(); current();
            return Object.hasOwn(data, key) ? data[key] : null;
        } },
        'storage.set': { permission: 'storage', run(args) {
            exact(args, ['key', 'value']); const key = storageKey(args.key);
            const value = cloneJson(args.value, SANDBOX_DATA_LIMITS.valueBytes);
            const data = read(); data[key] = value;
            if (Object.keys(data).length > SANDBOX_DATA_LIMITS.storageKeys) throw new Error('Sandbox storage key quota exceeded');
            const bounded = cloneJson(data, SANDBOX_DATA_LIMITS.storageBytes);
            storage().set(internalStorageKey, bounded); current(); return null;
        } },
        'storage.remove': { permission: 'storage', run(args) {
            exact(args, ['key']); const key = storageKey(args.key); const data = read();
            const existed = Object.hasOwn(data, key);
            if (existed) {
                delete data[key];
                if (Object.keys(data).length) storage().set(internalStorageKey, data);
                else storage().remove(internalStorageKey);
            }
            current(); return existed;
        } },
        'storage.keys': { permission: 'storage', run(args) { exact(args, []); const keys = Object.keys(read()).sort(); current(); return keys; } },
        'network.request': { permission: 'network', async run(args) {
            current();
            const request = normalizeNetworkRequest(args, origins);
            if (!requestNetwork && !fetchImpl) throw new Error('Sandbox network transport unavailable in this runtime');
            if (controllers.size >= SANDBOX_DATA_LIMITS.networkConcurrency) throw new Error('Sandbox network concurrency quota exceeded');
            const controller = new AbortController();
            controllers.add(controller);
            const timer = setTimeout(() => controller.abort(), SANDBOX_DATA_LIMITS.networkTimeoutMs);
            try {
                const result = await abortable(requestNetwork
                    ? requestNetwork(request, { signal: controller.signal, networkOrigins: [...origins] })
                    : fetchResponse(fetchImpl, request, controller.signal), controller.signal);
                current();
                const value = sanitizeNetworkResult(result);
                current(); return value;
            } catch (error) {
                current();
                if (controller.signal.aborted) throw new Error('Sandbox network request cancelled or timed out');
                // Avoid passing transport exceptions containing host paths, DNS
                // answers, TLS details, or credentials across the broker.
                if (/^Sandbox network/.test(error?.message || '')) throw error;
                throw new Error('Sandbox network request failed');
            } finally { clearTimeout(timer); controllers.delete(controller); }
        } },
    };
    return { operations, dispose };
}
