// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Gzip for the two sets of files that make up the app itself: the built
// renderer in dist/ and the files of a running core image. Together they are
// about 18 MB of JavaScript, which a phone otherwise downloads in full.
//
// Deliberately NOT general response compression. Storage, blob, partial and
// file routes promise exact byte ranges and lengths, and their contents are
// private; nothing here may be mounted in front of them.
//
// Each file is compressed once, on first request, and the result kept in
// memory under a key that changes when the bytes do.
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';

const gzip = promisify(zlib.gzip);

const COMPRESSIBLE = new Set([
    '.js', '.mjs', '.css', '.html', '.json', '.svg', '.txt', '.wasm'
]);
const MIN_BYTES = 1024;
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_CACHE_BYTES = 48 * 1024 * 1024;

export function isCompressiblePath(value) {
    return COMPRESSIBLE.has(path.extname(value).toLowerCase());
}

// Range responses describe positions in the plain file, so a ranged request
// always gets the plain file.
export function acceptsGzip(req) {
    return req.headers.range === undefined &&
        req.headers['accept-encoding'] !== undefined &&
        req.acceptsEncodings(['gzip', 'identity']) === 'gzip';
}

export function createGzipCache({ maxBytes = MAX_CACHE_BYTES } = {}) {
    const entries = new Map(); // key -> { promise, bytes }, oldest use first
    let total = 0;
    const drop = (key) => {
        total -= entries.get(key)?.bytes || 0;
        entries.delete(key);
    };
    return {
        get size() { return entries.size; },
        // `load` supplies the plain bytes and runs only on a miss. Concurrent
        // requests for one file share a single compression.
        get(key, load) {
            const known = entries.get(key);
            if (known) {
                entries.delete(key);
                entries.set(key, known);
                return known.promise;
            }
            const entry = { bytes: 0, promise: null };
            entry.promise = (async () => gzip(await load()))();
            entries.set(key, entry);
            entry.promise.then((body) => {
                if (entries.get(key) !== entry) return;
                entry.bytes = body.length;
                total += body.length;
                for (const oldest of entries.keys()) {
                    if (total <= maxBytes) break;
                    drop(oldest);
                }
            }, () => {
                if (entries.get(key) === entry) drop(key);
            });
            return entry.promise;
        }
    };
}

function resolveInside(root, requestPath) {
    let decoded;
    try { decoded = decodeURIComponent(requestPath); } catch { return null; }
    // Dotfiles and anything unusual are left to express.static's own rules.
    if (decoded.includes('\0') || decoded.includes('\\') || /(^|\/)\./.test(decoded)) return null;
    const absolute = path.join(root, decoded);
    return absolute.startsWith(root + path.sep) ? absolute : null;
}

// Mount directly in front of express.static(staticDir), behind the same access
// check. Every request it does not answer falls through unchanged.
export function compressedStatic(staticDir, {
    cache = createGzipCache(),
    // The machine running Grid gains nothing from decompressing its own files.
    skip = () => false
} = {}) {
    const root = path.resolve(staticDir);
    return async (req, res, next) => {
        if ((req.method !== 'GET' && req.method !== 'HEAD') || !isCompressiblePath(req.path)) {
            return next();
        }
        // Applies to the plain answer as well, or a shared cache could hand a
        // compressed copy to a client that never asked for one.
        res.vary('Accept-Encoding');
        if (skip(req) || !acceptsGzip(req)) return next();
        const absolute = resolveInside(root, req.path);
        if (!absolute) return next();
        let stat;
        let version;
        let body;
        try {
            stat = await fs.promises.stat(absolute);
            if (!stat.isFile() || stat.size < MIN_BYTES || stat.size > MAX_FILE_BYTES) return next();
            version = `${stat.size.toString(16)}-${Math.trunc(stat.mtimeMs).toString(16)}`;
            body = await cache.get(`${absolute}\0${version}`, () => fs.promises.readFile(absolute));
        } catch {
            return next(); // missing or unreadable: express.static reports it
        }
        res.set({
            'Cache-Control': 'public, max-age=0',
            'Content-Encoding': 'gzip',
            ETag: `W/"${version}-gzip"`,
            'Last-Modified': stat.mtime.toUTCString()
        });
        res.type(path.extname(absolute));
        return res.send(body); // handles HEAD, Content-Length and 304
    };
}
