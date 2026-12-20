// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Runtime import of module code that isn't part of the built bundle:
// user/external modules fetched from a URL or provided as source text.
//
// Both paths go through fetch-text -> Blob -> import(blobURL). Importing
// the source URL directly would work for same-origin files, but the blob
// route also covers the storage server (which serves JS with a non-module
// MIME type) and gives every load a fresh module instance — exactly what
// a reload needs, since the ES module cache would otherwise hand back the
// old, already-mutated singleton forever.
//
// External modules cannot use bare imports ('three' etc.) — there is no
// import map at runtime. They receive everything through onLoad(grid, ctx).

export async function importFromCode(code) {
    const blob = new Blob([code], { type: 'text/javascript' });
    const url = URL.createObjectURL(blob);
    try {
        const ns = await import(/* @vite-ignore */ url);
        return normalize(ns);
    } finally {
        URL.revokeObjectURL(url);
    }
}

// Fetch a module's source text without evaluating it, so callers can
// inspect/scan the exact bytes before anything runs.
export async function fetchModuleText(url, { maxBytes = Infinity, signal } = {}) {
    const response = await fetch(url, { cache: 'no-store', ...(signal ? { signal } : {}) });
    if (!response.ok) {
        throw new Error(`Failed to fetch module from ${url}: ${response.status}`);
    }
    if (!Number.isFinite(maxBytes)) return response.text();

    const declaredLength = Number(response.headers?.get?.('content-length'));
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
        throw moduleSourceTooLargeError(url, maxBytes);
    }

    // Read bounded responses incrementally so a changed URL cannot force the
    // renderer to buffer an arbitrarily large body before the limit is checked.
    const reader = response.body?.getReader?.();
    if (reader) {
        const decoder = new TextDecoder();
        const parts = [];
        let totalBytes = 0;
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            totalBytes += value.byteLength;
            if (totalBytes > maxBytes) {
                try {
                    await reader.cancel();
                } catch {
                    // The size error below is the useful result even if the
                    // transport has already closed while cancellation races.
                }
                throw moduleSourceTooLargeError(url, maxBytes);
            }
            parts.push(decoder.decode(value, { stream: true }));
        }
        parts.push(decoder.decode());
        return parts.join('');
    }

    // Lightweight test doubles and older fetch implementations may expose
    // only text(). Keep the same byte-accurate limit in that fallback.
    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
        throw moduleSourceTooLargeError(url, maxBytes);
    }
    return text;
}

function moduleSourceTooLargeError(url, maxBytes) {
    const maximum = maxBytes === 1024 * 1024
        ? '1 MiB'
        : `${Math.round(maxBytes / 1024)} KiB`;
    return new Error(`Module source from ${url} is too large (maximum ${maximum})`);
}

export async function importFromURL(url) {
    return importFromCode(await fetchModuleText(url));
}

function normalize(ns) {
    const def = ns.default;
    if (!def || (typeof def !== 'object' && typeof def !== 'function')) {
        throw new Error('Module file must default-export a module definition (object or class)');
    }
    const manifest = ns.manifest && typeof ns.manifest === 'object' ? ns.manifest : {};
    return { def, manifest };
}

// Fallback id when a module ships no manifest: 'hello-grid.js' -> 'ext.hello-grid'.
export function deriveIdFromURL(url) {
    const base = url.split('/').pop().split('?')[0].replace(/\.m?js$/, '');
    return `ext.${base || 'module'}`;
}
