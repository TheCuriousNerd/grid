// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { pdfSource } from './pdfSource.js';

// Open a PDF with pdf.js, which is imported here so it stays out of the main
// bundle until a PDF is actually opened. Resolves to { pdfjs, doc, destroy }.
//
// The watchdog covers the whole bring-up. The module import can stall (a dev
// server mid-reoptimization) and an unsupported browser makes getDocument()
// hang rather than reject, so every step races the timer.
export async function openPdfDocument(source, { signal = null, timeoutMs = 12000 } = {}) {
    let task = null;
    let abandoned = false;
    let timer = null;
    const destroy = async () => {
        abandoned = true;
        const current = task;
        task = null;
        // v6 API: destroy lives on the loading task; it frees the document
        // and terminates its worker.
        await current?.destroy?.();
    };
    const checkCurrent = () => {
        signal?.throwIfAborted?.();
        if (abandoned) throw new Error('pdf.js startup was abandoned');
    };
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('pdf.js did not start')), timeoutMs);
    });
    try {
        return await Promise.race([timeout, (async () => {
            checkCurrent();
            // The legacy build also supports older hosted browsers.
            const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
            if (window.location.protocol === 'file:') {
                // A saved single-file page: real Workers can't be created from
                // file URLs. pdf.js uses globalThis.pdfjsWorker instead when
                // it is registered; the module does not register itself.
                if (!globalThis.pdfjsWorker?.WorkerMessageHandler) {
                    globalThis.pdfjsWorker = await import('pdfjs-dist/legacy/build/pdf.worker.mjs');
                }
            } else if (!pdfjs.GlobalWorkerOptions.workerSrc) {
                pdfjs.GlobalWorkerOptions.workerSrc =
                    (await import('pdfjs-dist/legacy/build/pdf.worker.mjs?url')).default;
            }
            // cmaps for CJK text, standard fonts, and the wasm image decoders
            // (JPEG2000/JBIG2: without wasmUrl those images silently render
            // as blanks).
            const assetBase = import.meta.env.DEV
                ? '/node_modules/pdfjs-dist/'
                : new URL('pdfjs/', document.baseURI).href;
            const input = await pdfSource(source);
            checkCurrent();
            task = pdfjs.getDocument({
                ...input,
                cMapUrl: `${assetBase}cmaps/`,
                cMapPacked: true,
                standardFontDataUrl: `${assetBase}standard_fonts/`,
                wasmUrl: `${assetBase}wasm/`,
                iccUrl: `${assetBase}iccs/`
            });
            const doc = await task.promise;
            checkCurrent();
            return { pdfjs, doc, destroy };
        })()]);
    } catch (error) {
        await destroy();
        throw error;
    } finally {
        clearTimeout(timer);
    }
}
