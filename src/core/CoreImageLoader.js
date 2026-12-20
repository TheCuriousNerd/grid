// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import {
    CORE_IMAGE_API_VERSION,
    CORE_IMAGE_MODULE_IDS
} from '../../shared/core-image-contract.js';
import { BUNDLED_CORE_MODULES } from './coreImageDefinitions.js';
import { resolveServerApiBase } from './serverEndpoint.js';

const BOOT_REQUEST_TIMEOUT_MS = 5000;

function errorMessage(error) {
    return String(error?.message || error || 'Unknown core image failure').slice(0, 500);
}

function bundledCoreImage({ shellVersion = null, fallbackReason = null } = {}) {
    return {
        source: 'bundled',
        shellVersion,
        image: null,
        modules: BUNDLED_CORE_MODULES,
        fallbackReason,
        bootToken: null,
        async confirmBoot() {
            return { confirmed: true, bundled: true };
        },
        async reportBootFailure() {
            return { rolledBack: false, bundled: true };
        }
    };
}

function validateLoadedCoreImage(namespace, selection) {
    const exported = namespace?.coreImage || namespace?.default;
    if (!exported || typeof exported !== 'object' || exported.coreApi !== CORE_IMAGE_API_VERSION ||
        !exported.modules || typeof exported.modules !== 'object') {
        throw new Error('Core image entry does not export the supported core image contract');
    }
    const actual = Object.keys(exported.modules);
    if (actual.length !== CORE_IMAGE_MODULE_IDS.length ||
        actual.some((id, index) => id !== CORE_IMAGE_MODULE_IDS[index])) {
        throw new Error('Core image entry does not export the complete ordered core module set');
    }
    for (const id of CORE_IMAGE_MODULE_IDS) {
        if (!exported.modules[id] || typeof exported.modules[id] !== 'object') {
            throw new Error(`Core image definition '${id}' is invalid`);
        }
    }
    if (!selection?.image?.imageId || !selection.entry) {
        throw new Error('Core image boot selection is incomplete');
    }
    return exported.modules;
}

async function readJson(response, label) {
    let payload = null;
    try { payload = await response.json(); } catch { /* reported below */ }
    if (!response.ok) {
        throw new Error(payload?.error || `${label} failed (${response.status})`);
    }
    if (!payload || typeof payload !== 'object') {
        throw new Error(`${label} returned an invalid response`);
    }
    return payload;
}

/**
 * Select and import one coherent core image before Engine starts.
 *
 * Failure to reach the optional service, validate its response, or evaluate
 * the selected image always returns the signed bundle. A pending image gets a
 * boot token; only a full Engine boot promotes it to last-known-good.
 */
export async function loadCoreImage({
    location = globalThis.location,
    fetchImpl = globalThis.fetch,
    importModule = (url) => import(/* @vite-ignore */ url),
    logger = console
} = {}) {
    if (typeof fetchImpl !== 'function') return bundledCoreImage();
    const apiBase = resolveServerApiBase('/api/core-images', location);
    let selection;
    try {
        const response = await fetchImpl(`${apiBase}/boot`, {
            method: 'POST',
            cache: 'no-store',
            signal: typeof globalThis.AbortSignal?.timeout === 'function'
                ? globalThis.AbortSignal.timeout(BOOT_REQUEST_TIMEOUT_MS)
                : undefined
        });
        selection = await readJson(response, 'Core image selection');
    } catch (error) {
        logger?.warn?.('[CoreImages] Using bundled core; image service is unavailable:',
            errorMessage(error));
        return bundledCoreImage({ fallbackReason: errorMessage(error) });
    }

    if (selection.source !== 'overlay' || !selection.image) {
        return bundledCoreImage({ shellVersion: selection.shellVersion || null });
    }

    const encodedEntry = String(selection.entry || '').split('/')
        .map((part) => encodeURIComponent(part)).join('/');
    // Keep the image id in the path, not a query string. Relative imports from
    // entry.js then stay pinned to the same image even if another candidate is
    // selected while this renderer is still running.
    const encodedImageId = encodeURIComponent(selection.image.imageId);
    const entryUrl = `${apiBase}/active/${encodedImageId}/${encodedEntry}`;

    const postBootResult = async (route, body) => {
        const response = await fetchImpl(`${apiBase}/${route}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            cache: 'no-store'
        });
        return await readJson(response, `Core image ${route}`);
    };

    let modules;
    try {
        const namespace = await importModule(entryUrl);
        modules = validateLoadedCoreImage(namespace, selection);
    } catch (error) {
        logger?.error?.(`[CoreImages] Could not load ${selection.image.imageId}; using bundled core:`, error);
        if (selection.bootToken) {
            try {
                await postBootResult('boot-failed', {
                    imageId: selection.image.imageId,
                    bootToken: selection.bootToken,
                    reason: `Image import failed: ${errorMessage(error)}`
                });
            } catch (reportError) {
                logger?.warn?.('[CoreImages] Could not record image import failure:',
                    errorMessage(reportError));
            }
        }
        return bundledCoreImage({
            shellVersion: selection.shellVersion || null,
            fallbackReason: errorMessage(error)
        });
    }

    let settled = false;
    return {
        source: 'overlay',
        shellVersion: selection.shellVersion || null,
        image: selection.image,
        modules,
        fallbackReason: null,
        bootToken: selection.bootToken || null,
        async confirmBoot() {
            if (settled || !selection.bootToken) {
                return { confirmed: true, alreadyConfirmed: true };
            }
            const result = await postBootResult('boot-confirmed', {
                imageId: selection.image.imageId,
                bootToken: selection.bootToken
            });
            settled = true;
            return result;
        },
        async reportBootFailure(error) {
            if (settled || !selection.bootToken) return { rolledBack: false };
            const result = await postBootResult('boot-failed', {
                imageId: selection.image.imageId,
                bootToken: selection.bootToken,
                reason: errorMessage(error)
            });
            settled = true;
            return result;
        }
    };
}

export { bundledCoreImage, validateLoadedCoreImage };
