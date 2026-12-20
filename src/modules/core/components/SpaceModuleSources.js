// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { fetchModuleText } from '../../../core/ModuleLoader.js';
import { computeCodeIntegrity, verifyCodeIntegrity } from '../../../core/ModuleManager.js';

export const MAX_SPACE_MODULES = 16;
export const MAX_SPACE_MODULE_BYTES = 1024 * 1024;

// Make installed source portable through the same signed, content-addressed
// file path as component assets. No import/evaluation happens here.
export async function prepareSpaceModuleSources(grid, moduleId, { isCurrent = () => true } = {}) {
    const installed = grid.modules.getInstalled?.() || [];
    const result = [];
    const visiting = new Set();
    const done = new Set();
    const assertCurrent = () => { if (!isCurrent()) throw new Error('Space editor changed; module sharing cancelled'); };
    const prepare = async (id) => {
        if (done.has(id) || id.startsWith('core.')) return;
        if (!/^ext\.[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id)) throw new Error('Choose an external ext.* module');
        if (visiting.has(id)) throw new Error('Module dependencies contain a cycle');
        if (visiting.size + done.size >= MAX_SPACE_MODULES) throw new Error('A space module list supports up to 16 modules');
        visiting.add(id);
        const entry = installed.find((item) => item.id === id);
        if (!entry) throw new Error(`Install ${id} before sharing it with this space`);
        const deps = entry.dependencies || [];
        for (const dependency of Array.isArray(deps) ? deps : Object.keys(deps)) await prepare(dependency);
        assertCurrent();
        const files = grid.modules.get('core.files')?.api;
        if (!files?.storeFile || !files.prepareManifestForCurrentSpace) throw new Error('File sharing is unavailable');
        let code = entry.code;
        if (typeof code !== 'string' && entry.artifact?.hash) {
            const blob = await files.ensureBlob?.(null, entry.artifact);
            if (!blob || blob.size > MAX_SPACE_MODULE_BYTES) throw new Error(`Source for ${id} is unavailable or too large`);
            code = await blob.text();
        }
        if (typeof code !== 'string' && entry.url) code = await fetchModuleText(entry.url, { maxBytes: MAX_SPACE_MODULE_BYTES, signal: AbortSignal.timeout(30000) });
        if (typeof code !== 'string' || new Blob([code]).size > MAX_SPACE_MODULE_BYTES) throw new Error(`No shareable source for ${id} (maximum 1 MiB)`);
        const integrity = entry.integrity
            ? await verifyCodeIntegrity(code, entry.integrity) : await computeCodeIntegrity(code);
        assertCurrent();
        const stored = await files.storeFile(new File([code], `${id}.js`, { type: 'text/javascript' }));
        if (!stored?.hash || `sha256-${stored.hash}` !== integrity) throw new Error(`Stored source does not match ${id}`);
        const artifact = await files.prepareManifestForCurrentSpace({ ...stored, integrity });
        assertCurrent();
        if (!artifact?.shareCapability) throw new Error(`Could not authorize sharing ${id} with this space`);
        result.push({ moduleId: id, artifact, integrity, purpose: '' });
        visiting.delete(id);
        done.add(id);
    };
    await prepare(moduleId);
    return result;
}

export async function readSpaceModuleSource(grid, artifact, { signal, space } = {}) {
    if (!/^[a-f0-9]{64}$/.test(artifact?.hash || '')
        || !Number.isSafeInteger(artifact.size) || artifact.size < 0 || artifact.size > MAX_SPACE_MODULE_BYTES) {
        throw new Error('Invalid shared module artifact (maximum 1 MiB)');
    }
    const files = grid.modules.get('core.files')?.api;
    if (!files?.ensureBlob || !files.registerAssetReference) throw new Error('File sharing is unavailable');
    const binding = artifact.shareCapability?.data?.space;
    if (space && (binding?.type !== 'personal' || binding.ownerPublicKey !== space.owner
        || Number(binding.layerId) !== Number(space.layerId))) throw new Error('Shared module belongs to a different space');
    const reference = `space-module:${crypto.randomUUID()}`;
    if (files.registerAssetReference(reference, artifact) === false) throw new Error('Could not register shared module source');
    try {
        let blob = await files.ensureBlob(null, artifact);
        if (!blob) {
            const requested = await files.requestTransfer?.(reference, artifact.owner, { automatic: true });
            if (!requested?.ok) throw new Error(`Module transfer could not start: ${requested?.reason || 'unavailable'}`);
            const deadline = Date.now() + 30000;
            while (!blob && Date.now() < deadline) {
                signal?.throwIfAborted();
                await new Promise((resolve) => setTimeout(resolve, 100));
                blob = await grid.modules.get('core.files')?.api?.ensureBlob?.(null, artifact);
            }
        }
        signal?.throwIfAborted();
        if (!blob || blob.size > MAX_SPACE_MODULE_BYTES) throw new Error('Shared module source is unavailable or too large');
        const code = await blob.text();
        await verifyCodeIntegrity(code, `sha256-${artifact.hash}`);
        return code;
    } finally {
        grid.modules.get('core.files')?.api?.unregisterAssetReference?.(reference);
    }
}
