// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// PDF.js checks instanceof in the renderer realm. Files dropped over Monaco
// return an ArrayBuffer from its iframe. A local view passes the check without
// duplicating the document, and PDF.js may transfer it to the worker.
export async function pdfSource(source) {
    if (typeof source === 'string') {
        return { url: source, disableAutoFetch: true, rangeChunkSize: 256 * 1024 };
    }
    return { data: new Uint8Array(await source.arrayBuffer()) };
}

// Stored files intentionally use octet-stream on Grid's HTTP origin. Only
// create a typed copy for the desktop plugin after checking size and header.
// Normal PDF.js rendering continues to use range requests for large files.
export async function pdfFallbackBlob(source, signal) {
    const limit = 64 * 1024 * 1024;
    const tooLarge = 'Basic PDF view requires a known size up to 64 MiB. Use Open External.';
    let blob = source;
    if (typeof source === 'string') {
        const response = await fetch(source, { signal });
        const length = Number(response.headers.get('content-length') ?? NaN);
        if (!response.ok || !Number.isSafeInteger(length) || length < 0 || length > limit) {
            await response.body?.cancel();
            throw new Error(response.ok ? tooLarge : 'PDF unavailable.');
        }
        blob = await response.blob();
    }
    if (blob.size > limit) throw new Error(tooLarge);
    if (!(await blob.slice(0, 1024).text()).includes('%PDF-')) {
        throw new Error('Invalid PDF header.');
    }
    return blob.slice(0, blob.size, 'application/pdf');
}
