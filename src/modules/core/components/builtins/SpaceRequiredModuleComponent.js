// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { fetchModuleText } from '../../../../core/ModuleLoader.js';
import { computeCodeIntegrity, verifyCodeIntegrity } from '../../../../core/ModuleManager.js';
import { scanModuleSource, summarizeScanFindings } from '../../../../core/ModuleScanner.js';
import { readSpaceModuleSource, MAX_SPACE_MODULES } from '../SpaceModuleSources.js';

// The shared confirmation surface shows one dialog at a time. Serialize space
// requirements so adding several cards cannot dismiss another card's review.
let reviews = Promise.resolve();

export function requiredModuleProperties(properties = {}) {
    const moduleId = String(properties.moduleId || '').trim();
    const source = String(properties.url || '').trim();
    if (!moduleId) return null;
    if (!/^ext\.[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(moduleId)) {
        throw new Error('Required modules must use an ext.* module ID');
    }
    const url = source ? new URL(source, globalThis.location?.href || 'http://localhost/') : null;
    if (url && (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)) {
        throw new Error('Module URL must use HTTP or HTTPS without credentials');
    }
    return {
        moduleId, url: url?.href || null, artifact: properties.artifact || null,
        purpose: String(properties.purpose || '').trim(),
        integrity: String(properties.integrity || '').trim()
    };
}

export function requiredModuleList(properties = {}) {
    const entries = Array.isArray(properties.modules) && properties.modules.length
        ? properties.modules : [properties];
    if (entries.length > MAX_SPACE_MODULES) throw new Error('A space module list supports up to 16 modules');
    const seen = new Set();
    return entries.map(requiredModuleProperties).filter((entry) => {
        if (!entry || seen.has(entry.moduleId)) return false;
        seen.add(entry.moduleId);
        return true;
    });
}

export class SpaceRequiredModuleComponentRuntime {
    constructor(context) {
        this.context = context;
        this.controller = new AbortController();
        this.destroyed = false;
        this.staging = context.isStaging === true;
        this.lastRequest = null;
        this.pending = null;
        this.onComponentsDisabled = ({ id } = {}) => {
            if (id === 'core.components') { this.controller.abort(); this.lastRequest = null; }
        };
        this.onComponentsEnabled = ({ id } = {}) => {
            if (id === 'core.components' && !this.context.joining) { this.lastRequest = null; this.request(); }
        };
        this.onContextChanged = () => {
            this.lastRequest = null;
            if (!this.context.joining) this.request();
        };
        this.onUIUnload = ({ id } = {}) => {
            if (id !== 'core.ui') return;
            this.controller.abort();
            this.lastRequest = null;
        };
        this.onUILoad = ({ id } = {}) => {
            if (id === 'core.ui' && !this.staging && !this.context.joining) this.request();
        };
    }

    start() {
        if (this.context.target?.kind !== 'space') throw new Error('Required Module requires a space host');
        this.context.grid.modules.on?.('module:disabled', this.onComponentsDisabled);
        this.context.grid.modules.on?.('module:enabled', this.onComponentsEnabled);
        this.context.grid.modules.on?.('context:changed', this.onContextChanged);
        this.context.grid.modules.on?.('module:before-unload', this.onUIUnload);
        this.context.grid.modules.on?.('module:loaded', this.onUILoad);
        if (!this.staging) this.request();
    }

    promote() {
        this.staging = false;
        this.request();
    }

    handleEvent(name) {
        return name === 'space-enter' ? this.request() : false;
    }

    update() {
        // Changed requirements need fresh review, including edits received from
        // the host while visiting. Never reuse consent for different bytes.
        if (!this.staging) this.request();
    }

    request({ retry = false } = {}) {
        if (this.destroyed || this.staging) return Promise.resolve(false);
        const spaces = this.context.grid.modules.get('core.spaces')?.api;
        const host = spaces?.getLayerContext?.(this.context.target?.id);
        const active = spaces?.getContext?.();
        if (!this.context.joining && host && active
            && (host.owner !== active.owner || Number(host.targetLayer) !== Number(active.targetLayer))) {
            return Promise.resolve(false); // SpaceManager has not committed the context yet.
        }
        const properties = this.context.getComponent()?.properties || {};
        const key = JSON.stringify(properties);
        if (!retry && key === this.lastRequest) return this.pending || Promise.resolve(false);
        this.controller.abort();
        const controller = this.controller = new AbortController();
        this.lastRequest = key;
        const current = () => !controller.signal.aborted
            && (this.context.isCurrent?.() ?? true)
            && key === JSON.stringify(this.context.getComponent()?.properties || {});
        const run = async () => {
            if (!current()) return false;
            try {
                const requirements = requiredModuleList(properties);
                if (!requirements.length) return false;
                for (const { moduleId, url, purpose, integrity, artifact } of requirements) {
                    const modules = this.context.grid.modules;
                    if (typeof modules.acquireSpaceModule !== 'function') {
                        throw new Error('Space module activation requires an updated Grid application, not only a core image.');
                    }
                    const refuseJoin = this.context.joining === true;
                    const context = modules.get('core.spaces')?.api?.getContext?.();
                    const space = this.context.space || { owner: context?.owner, layerId: context?.targetLayer };
                    const acquire = (source = {}) => modules.acquireSpaceModule({
                        id: moduleId, space, componentId: this.context.getComponent()?.id || moduleId,
                        forceEnable: properties.forceEnable !== false, pending: refuseJoin,
                        isCurrent: current, ...source
                    });
                    const known = modules.getInstalled?.().some((entry) => entry.id === moduleId);
                    if (modules.getState(moduleId) === 'active' || modules.getState(moduleId) === 'disabled' || known) {
                        // Preflight and the active runtime both reconcile this
                        // requirement. Routine reconciliation must stay quiet.
                        if (!await acquire()) return false;
                        continue;
                    }
                    if (modules.has(moduleId)) throw new Error(`${moduleId} is unavailable; review it in Cyberdeck first`);
                    if (!artifact && !url) throw new Error(`No shared source for ${moduleId}. Add it from the space owner's installed modules.`);
                    const code = artifact ? await readSpaceModuleSource(this.context.grid, artifact, { signal: controller.signal, space }) : await fetchModuleText(url, {
                        maxBytes: 1024 * 1024,
                        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30000)])
                    });
                    const digest = (integrity || (artifact?.hash && `sha256-${artifact.hash}`))
                        ? await verifyCodeIntegrity(code, integrity || `sha256-${artifact.hash}`)
                        : await computeCodeIntegrity(code);
                    const findings = scanModuleSource(code);
                    if (!current()) return false;
                    const accepted = await this.context.grid.modules.get('core.ui')?.api?.confirm?.({
                        title: 'Required space module',
                        confirmLabel: properties.forceEnable === false ? 'Add to library' : 'Load module',
                        signal: controller.signal,
                        blocks: [
                            { label: 'Module requested by this space', text: moduleId },
                            { label: artifact ? 'Shared by this space' : 'Source URL', text: artifact ? `Peer-to-peer file: ${artifact.name || moduleId + '.js'}` : url },
                            { label: 'Purpose supplied by the space author', text: purpose || 'No purpose provided.' },
                            { label: 'Source fingerprint', type: 'code', text: digest },
                            { label: 'Source scan', text: [
                                summarizeScanFindings(findings),
                                ...findings.map((finding) => `${finding.severity}: ${finding.message}`)
                            ].join('\n') },
                            { text: 'Modules run JavaScript with access to your Grid session and the network. The scan is advisory and does not guarantee safety. Load only sources you trust. The reviewed source is kept in your module library, disabled at launch by default. Space activation ends when you leave. To keep it enabled elsewhere, choose Keep enabled outside this space in Cyberdeck or explicitly enable it yourself.' },
                            { text: properties.forceEnable !== false ? 'This space automatically enables this module while you are here. Turning it off will warn that space features may break.' : 'Automatic space activation is off. The module will be kept disabled unless you enable it yourself.' },
                            { text: refuseJoin
                                ? 'This space requires this module. Cancelling or closing this review cancels the join. You stay where you are and can try joining again to review and accept it later.'
                                : 'Cancelling leaves this requirement unmet. You can remain in the space.' }
                        ]
                    });
                    if (!current()) return false;
                    if (!accepted) {
                        if (refuseJoin) {
                            this.notify(`Join cancelled: required module ${moduleId} was not loaded.`);
                            return false;
                        }
                        this.notify(`Required module ${moduleId} was not loaded. This space may not work fully.`);
                        return false;
                    }
                    const ready = await acquire({ code, integrity: digest, artifact: artifact || { source: 'space', url } });
                    if (!ready) return false;
                }
                return true;
            } catch (error) {
                if (current()) this.notify(`Required module could not load: ${error.message}`);
                return false;
            }
        };
        this.pending = reviews.then(run, run);
        reviews = this.pending.catch(() => false);
        return this.pending;
    }

    notify(message) {
        this.context.grid.modules.get('core.ui')?.api?.showNotification?.(message, 6000);
    }

    destroy() {
        this.destroyed = true;
        this.controller.abort();
        this.context.grid.modules.off?.('module:disabled', this.onComponentsDisabled);
        this.context.grid.modules.off?.('module:enabled', this.onComponentsEnabled);
        this.context.grid.modules.off?.('context:changed', this.onContextChanged);
        this.context.grid.modules.off?.('module:before-unload', this.onUIUnload);
        this.context.grid.modules.off?.('module:loaded', this.onUILoad);
    }
}

export function createSpaceRequiredModuleComponentDefinition() {
    return {
        type: 'space-required-module', version: 3,
        displayName: 'Required Module', category: 'Modules',
        description: 'Requests a module when someone enters this space. Each user reviews the source before keeping it, with temporary space activation.',
        targets: ['space'], runtimeScope: 'active', allowMultiple: true,
        defaultProperties: { modules: [], kickOnDecline: false, forceEnable: true },
        migrations: {
            1(component) { return { ...component, version: 2,
                properties: { ...(component.properties || {}), forceEnable: true } }; },
            2(component) {
                const { moduleId, url, purpose, integrity, ...rest } = component.properties || {};
                return { ...component, version: 3, properties: { ...rest, modules: moduleId
                    ? [{ moduleId, url: url || '', purpose: purpose || '', integrity: integrity || '' }] : [] } };
            }
        },
        propertySchema: {
            forceEnable: { type: 'boolean', label: 'Force enable in this space', description: 'Automatically enable accepted modules while this space is active. New modules remain installed but disabled afterward unless the user explicitly keeps them enabled. Turning one off warns that space features may break.' },
            modules: { type: 'list', editor: 'module-list', label: 'Required modules', maxItems: MAX_SPACE_MODULES,
                description: 'Add installed modules to share their source peer-to-peer with visitors. Each visitor reviews new source before it can run. External dependencies are added first.',
                items: { type: 'struct', fields: {
                    moduleId: { type: 'string' }, url: { type: 'string' }, purpose: { type: 'string' },
                    integrity: { type: 'string' }, artifact: { type: 'asset' }
                } } },
            kickOnDecline: { type: 'boolean', label: 'Kick visitors who decline', description: 'Cancel the join if a visitor declines a required module, keeping them where they came from. Off by default. Does not affect the space owner.' }
        },
        actions: {
            review: { displayName: 'Review required module', execute: (runtime) => runtime.request({ retry: true }) }
        },
        runtimeControls: [{ type: 'button', action: 'review', label: 'Review / retry loading' }],
        createRuntime: (context) => new SpaceRequiredModuleComponentRuntime(context)
    };
}

// Mandatory requirements are reviewed before SpaceManager leaves the current
// layer, replaces entities, or applies destination spawn/camera components.
export async function reviewRequiredSpaceModules(grid, components, { signal, isCurrent, space } = {}) {
    for (const component of components || []) {
        if (component?.type !== 'space-required-module' || component.enabled === false
            || component.properties?.kickOnDecline !== true) continue;
        if (signal?.aborted || isCurrent?.() === false) return false;
        const runtime = new SpaceRequiredModuleComponentRuntime({
            grid, target: { kind: 'space' }, getComponent: () => component,
            joining: true, isCurrent, space
        });
        const abort = () => runtime.destroy();
        signal?.addEventListener('abort', abort, { once: true });
        try {
            runtime.start();
            if (await runtime.pending !== true) return false;
        } finally {
            signal?.removeEventListener('abort', abort);
            runtime.destroy();
        }
    }
    return !signal?.aborted && (isCurrent?.() ?? true);
}
