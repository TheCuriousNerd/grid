// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Anonymous HTTPS for opt-in sandbox modules. This helper has no HTTP route;
// callers must authenticate the window/generation and declared grants first.
import https from 'node:https';
import { isIP } from 'node:net';
import { parsePeerEndpoint, resolvePeerEndpoint } from './peer-endpoints.js';
import { normalizeNetworkRequest, sanitizeNetworkResult, SANDBOX_NETWORK_LIMITS } from '../shared/module-sandbox-network.js';

const exposedHeaders = new Set(['content-type', 'content-language', 'cache-control', 'etag', 'last-modified', 'expires']);

export async function requestSandboxNetwork(args, {
    networkOrigins = [], signal, lookup, requestImpl = https.request,
    timeoutMs = SANDBOX_NETWORK_LIMITS.networkTimeoutMs,
} = {}) {
    const request = normalizeNetworkRequest(args, networkOrigins);
    const url = new URL(request.url);
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > SANDBOX_NETWORK_LIMITS.networkTimeoutMs) throw new Error('Invalid sandbox network timeout');
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(abort, timeoutMs);
    let outgoing;
    let incoming;
    try {
        return await new Promise((resolve, reject) => {
            let finished = false;
            const finish = (error, value) => {
                if (finished) return;
                finished = true;
                controller.signal.removeEventListener('abort', cancelled);
                if (error) { outgoing?.destroy(); incoming?.destroy(); reject(error); }
                else resolve(value);
            };
            const cancelled = () => finish(new Error('Sandbox network request cancelled or timed out'));
            if (controller.signal.aborted) { cancelled(); return; }
            controller.signal.addEventListener('abort', cancelled, { once: true });
            (async () => {
                // Every A/AAAA answer must be public. resolvePeerEndpoint rejects
                // mapped IPv6, link-local, CGNAT, mixed public/private answers,
                // metadata ranges and reserved/documentation destinations.
                const endpoint = await resolvePeerEndpoint(parsePeerEndpoint(url.host, { defaultPort: 443 }), { lookup });
                if (finished || controller.signal.aborted) return;
                if (endpoint.kind !== 'dns' || endpoint.mode !== 'public') throw new Error('Sandbox network destination is not public');
                const address = endpoint.pinnedAddress;
                const family = isIP(address);
                const headers = { ...request.headers };
                if (request.body !== undefined) headers['content-length'] = Buffer.byteLength(request.body);
                outgoing = requestImpl({
                    protocol: 'https:', hostname: endpoint.hostname, port: endpoint.port,
                    path: url.pathname + url.search, method: request.method, headers,
                    // A fresh connection cannot reuse a socket to a previous DNS
                    // answer. Keep the name for WebPKI validation and TLS SNI.
                    agent: false, servername: endpoint.hostname, rejectUnauthorized: true,
                    maxHeaderSize: 8192,
                    lookup: (hostname, options, callback) => {
                        if (hostname !== endpoint.hostname) { callback(new Error('Sandbox network hostname changed')); return; }
                        if (options?.all) callback(null, [{ address, family }]);
                        else callback(null, address, family);
                    },
                }, response => {
                    incoming = response;
                    if (finished || controller.signal.aborted) { response.destroy(); return; }
                    const status = response.statusCode;
                    if (!Number.isInteger(status) || status < 200 || (status >= 300 && status < 400)) {
                        finish(new Error('Sandbox network redirect or invalid response rejected')); return;
                    }
                    const declaredLength = response.headers['content-length'];
                    if (declaredLength !== undefined && (typeof declaredLength !== 'string' || !/^\d+$/.test(declaredLength) || Number(declaredLength) > SANDBOX_NETWORK_LIMITS.responseBytes)) {
                        finish(new Error('Sandbox network response size quota exceeded')); return;
                    }
                    const chunks = [];
                    let bytes = 0;
                    response.on('data', chunk => {
                        if (finished) return;
                        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                        if ((bytes += buffer.byteLength) > SANDBOX_NETWORK_LIMITS.responseBytes) {
                            finish(new Error('Sandbox network response size quota exceeded')); return;
                        }
                        chunks.push(buffer);
                    });
                    response.on('error', () => finish(new Error('Sandbox network response failed')));
                    response.on('aborted', () => finish(new Error('Sandbox network response aborted')));
                    response.on('end', () => {
                        if (finished || controller.signal.aborted) return;
                        const safeHeaders = {};
                        for (const [name, value] of Object.entries(response.headers)) {
                            if (exposedHeaders.has(name) && typeof value === 'string') safeHeaders[name] = value;
                        }
                        try { finish(null, sanitizeNetworkResult({ status, headers: safeHeaders, text: Buffer.concat(chunks, bytes).toString('utf8') })); }
                        catch { finish(new Error('Sandbox network response size quota exceeded')); }
                    });
                });
                outgoing.on('error', () => finish(new Error('Sandbox network request failed')));
                if (finished || controller.signal.aborted) { outgoing.destroy(); return; }
                outgoing.end(request.body);
            })().catch(() => finish(new Error('Sandbox network public DNS validation or request failed')));
        });
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
    }
}
