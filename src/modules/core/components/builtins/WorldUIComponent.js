// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import {
    normalizeWorldUIDocument,
    renderWorldUIDocument,
    WORLD_UI_LOCALIZATION_HOOK
} from '../WorldUIDocument.js';

export const DEFAULT_WORLD_UI_DOCUMENT = Object.freeze({
    version: 1,
    id: 'panel',
    initialFocus: 'action',
    width: 640,
    height: 360,
    pixelsPerUnit: 100,
    root: {
        id: 'root',
        type: 'canvas',
        ariaLabel: { key: '', fallback: 'World panel' },
        style: {
            display: 'flex',
            direction: 'column',
            gap: 16,
            padding: 24,
            radius: 18,
            background: '#0f172ae8',
            color: '#f8fafc'
        },
        children: [
            {
                id: 'title',
                type: 'text',
                text: { key: 'title', fallback: 'World UI' },
                style: { fontSize: 28, color: '#f8fafc' }
            },
            {
                id: 'action',
                type: 'button',
                text: { key: 'action', fallback: 'Activate' },
                event: 'activate',
                ariaLabel: { key: 'action', fallback: 'Activate' },
                style: { padding: 12, radius: 8, background: '#2563ebff' }
            }
        ]
    }
});

function clone(value) {
    try {
        return JSON.parse(JSON.stringify(value));
    } catch {
        return null;
    }
}

function normalizeOffset(value = {}) {
    const source = value && typeof value === 'object' ? value : {};
    return {
        x: Math.max(-10000, Math.min(10000,
            Number.isFinite(Number(source.x)) ? Number(source.x) : 0)),
        y: Math.max(-10000, Math.min(10000,
            Number.isFinite(Number(source.y)) ? Number(source.y) : 0)),
        z: Math.max(-10000, Math.min(10000,
            Number.isFinite(Number(source.z)) ? Number(source.z) : 0.01))
    };
}

function normalizeScale(value) {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? Math.max(0.01, Math.min(100, numeric)) : 1;
}

export class WorldUIComponentRuntime {
    constructor(context) {
        this.context = context;
        this.destroyed = false;
        this.generation = 0;
        this.anchor = null;
        this.surface = null;
        this.view = null;
        this.urls = new Set();
        this.references = new Set();
        this.hostActive = this._readHostActive();
        this.requestedInteractive = true;
        this._build();
    }

    start() {
        if (this.context.target?.kind !== 'object' || !this.context.object?.mesh) {
            throw new Error('World UI requires an object host');
        }
        this._mount();
    }

    _build() {
        const properties = this.context.getComponent()?.properties || {};
        this.model = normalizeWorldUIDocument(properties.document || DEFAULT_WORLD_UI_DOCUMENT);
        this.requestedInteractive = properties.interactive !== false;
    }

    _readHostActive() {
        if (typeof this.context.isHostActive !== 'function') return true;
        try {
            return this.context.isHostActive() === true;
        } catch {
            // A replaced runtime must never retain an interactive overlay.
            return false;
        }
    }

    _effectiveInteractive() {
        return this.hostActive && this.requestedInteractive;
    }

    _applyInteractionPolicy() {
        const enabled = this._effectiveInteractive();
        // Gate the document before WindowManager blurs descendants so the
        // blur cannot escape as an authored event after input is disabled.
        if (!enabled) this.view?.setInteractive?.(false);
        const changed = this.surface?.setInteractive?.(enabled) || false;
        if (enabled && changed) this.view?.setInteractive?.(true);
        return changed;
    }

    _syncHostActivity() {
        const active = this._readHostActive();
        return this.setHostActive(active);
    }

    _canInteract() {
        // Re-read at the action/event boundary too. This closes the brief
        // interval between SpaceManager changing its active layer and emitting
        // the lifecycle event that updates the DOM surface.
        this._syncHostActivity();
        return this._effectiveInteractive() && this.surface?.interactive === true;
    }

    async _localize(key, fallback, metadata = {}) {
        const ui = this.context.grid.modules.get('core.ui');
        if (typeof ui?.api?.localize === 'function') {
            try {
                const translated = await ui.api.localize(key, fallback, metadata);
                if (typeof translated === 'string') return translated;
            } catch {
                // A localization provider cannot prevent the authored fallback.
            }
        }
        const translated = await this.context.grid.hooks?.first?.(
            WORLD_UI_LOCALIZATION_HOOK,
            Object.freeze({
                key,
                fallback,
                documentId: String(metadata.documentId || this.model.id),
                componentId: String(this.context.component?.id || ''),
                nodeId: String(metadata.nodeId || ''),
                property: String(metadata.property || '')
            })
        );
        return typeof translated === 'string' ? translated : fallback;
    }

    _mount(preservedState = null) {
        this._disposeSurface();
        const ui = this.context.grid.modules.get('core.ui');
        if (!ui?.api?.createWorldSurface) throw new Error('World UI surfaces are unavailable');
        const properties = this.context.getComponent()?.properties || {};
        const generation = ++this.generation;
        this.hostActive = this._readHostActive();
        const interactive = this._effectiveInteractive();
        const anchor = new THREE.Group();
        anchor.name = `grid-world-ui:${this.context.component?.id || 'unknown'}`;
        const offset = normalizeOffset(properties.offset);
        anchor.position.set(offset.x, offset.y, offset.z);
        const scale = normalizeScale(properties.scale)
            / Math.max(10, this.model.pixelsPerUnit);
        anchor.scale.setScalar(scale);
        this.context.object.mesh.add(anchor);
        this.anchor = anchor;
        try {
            this.view = renderWorldUIDocument(this.model, {
                interactive,
                localize: (key, fallback, metadata) => this._localize(key, fallback, metadata),
                resolveAssetURL: async (asset) => {
                    const resolved = await this.context.resolveAsset(asset, 'document');
                    if (this.destroyed || generation !== this.generation) {
                        this.context.releaseAsset(resolved.referenceId);
                        return null;
                    }
                    this.references.add(resolved.referenceId);
                    const url = URL.createObjectURL(resolved.blob);
                    this.urls.add(url);
                    return url;
                },
                onEvent: (event) => this._emit(event)
            });
            this.view.element.classList.add('grid-component-world-ui');
            this.view.element.style.userSelect = 'none';
            const surface = ui.api.createWorldSurface({
                element: this.view.element,
                anchor,
                interactive,
                doubleSided: properties.doubleSided === true,
                // Authored documents may contain translucent colors, rounded
                // corners, images, and nested DOM alpha. Their scene backdrop
                // cannot be reconstructed through a full canvas punch, so the
                // safe contract is the above-canvas overlay path.
                compositingMode: 'overlay'
            });
            if (!surface || typeof surface.destroy !== 'function') {
                throw new Error('World UI surface manager returned an invalid handle');
            }
            this.surface = surface;
        } catch (error) {
            this._disposeSurface();
            throw error;
        }
        if (preservedState) this.view.restoreState(preservedState);
        this.context.setStatus('ready',
            `${this.model.nodeCount} authored UI nodes; local-only behavior events`);
    }

    _emit(event) {
        if (this.destroyed || !this._canInteract()) return false;
        const payload = {
            version: 1,
            documentId: String(event.documentId || this.model.id),
            nodeId: String(event.nodeId || ''),
            event: String(event.event || event.kind || 'ui'),
            kind: String(event.kind || 'ui'),
            value: clone(event.value),
            componentId: String(this.context.component?.id || ''),
            source: 'world-ui'
        };
        // Authored UI produces the same bounded component-message event used
        // by triggers and sandboxed creator behaviors. It never receives raw
        // DOM nodes, Event objects, HTML, or ambient engine authority.
        return this.context.manager?.emitMessage?.(
            this.context.target,
            payload.event,
            payload,
            {
                target: this.context.target,
                componentId: this.context.component?.id,
                type: 'world-ui'
            }
        ) ?? false;
    }

    getEditorState() {
        const diagnostics = this.view?.diagnostics || {};
        return {
            documentId: this.model?.id || null,
            nodeCount: this.model?.nodeCount || 0,
            focusableNodes: diagnostics.focusableNodes || 0,
            activeNodeId: diagnostics.activeNodeId || null,
            droppedEvents: diagnostics.droppedEvents || 0,
            trust: 'authored serializable document; trusted local native rendering; local-only events'
        };
    }

    update() {
        const preservedState = this.view?.captureState?.() || null;
        this._build();
        this._mount(preservedState);
    }

    setInteractive(value = true) {
        const enabled = value !== false;
        this._syncHostActivity();
        // An inactive overlay may display authored UI, but no action may arm a
        // previously disabled surface for input after the user returns.
        if (enabled && !this.hostActive) return false;
        this.requestedInteractive = enabled;
        return this._applyInteractionPolicy();
    }

    setHostActive(active) {
        const enabled = active === true;
        if (enabled === this.hostActive) return false;
        this.hostActive = enabled;
        this._applyInteractionPolicy();
        return true;
    }

    focus(nodeId) {
        if (!this._canInteract()) return false;
        return nodeId ? this.view?.focus?.(nodeId) || false : this.view?.focusInitial?.() || false;
    }

    navigate(direction, fromNodeId = null) {
        if (!this._canInteract()) return false;
        return this.view?.navigate?.(direction, fromNodeId) || false;
    }

    activate(nodeId = null) {
        if (!this._canInteract()) return false;
        return this.view?.activate?.(nodeId || this.view?.diagnostics?.activeNodeId) || false;
    }

    setValue(nodeId, value, options = {}) {
        if (!this._canInteract()) return false;
        return this.view?.setValue?.(nodeId, value, { emit: options.emit === true }) || false;
    }

    _disposeSurface() {
        this.generation++;
        // Mark document listeners dead before the surface blurs/removes its
        // active DOM. Teardown must not look like authored user input.
        const view = this.view;
        this.view = null;
        try { view?.destroy?.({ removeElement: !this.surface }); } catch { /* continue teardown */ }
        const surface = this.surface;
        this.surface = null;
        try { surface?.destroy?.(); } catch { /* continue teardown */ }
        try { this.anchor?.removeFromParent?.(); } catch { /* continue teardown */ }
        this.anchor = null;
        for (const url of this.urls) {
            try { URL.revokeObjectURL(url); } catch { /* continue teardown */ }
        }
        this.urls.clear();
        for (const referenceId of this.references) {
            try { this.context.releaseAsset(referenceId); } catch { /* continue teardown */ }
        }
        this.references.clear();
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        this._disposeSurface();
    }
}

export function createWorldUIComponentDefinition() {
    return {
        type: 'world-ui',
        version: 1,
        displayName: 'World UI',
        description: 'Adds buttons and panels you can use in the world.',
        keywords: ['button', 'panel', 'menu', 'ui', 'slider', 'tooltip'],
        category: 'UI',
        targets: ['object'],
        runtimeScope: 'visible',
        allowMultiple: true,
        replication: {
            version: 1,
            runtime: 'local-only',
            fields: { '*': 'authored-configuration' },
            events: {
                activate: 'local-only',
                input: 'local-only',
                change: 'local-only',
                focus: 'local-only',
                blur: 'local-only'
            }
        },
        defaultProperties: {
            document: clone(DEFAULT_WORLD_UI_DOCUMENT),
            offset: { x: 0, y: 0, z: 0.01 },
            scale: 1,
            interactive: true,
            doubleSided: false
        },
        propertySchema: {
            document: {
                type: 'any',
                editor: 'json',
                rows: 12,
                label: 'UI document (JSON)',
                description: 'Versioned canvas/panel/text/image/button/input/scroll data with bounded flow/grid/anchor layout, focus navigation, localization keys, and authored event names. Values render through native DOM constructors, never innerHTML.'
            },
            offset: { type: 'vector3', label: 'Surface offset', min: -10000, max: 10000 },
            scale: { type: 'number', label: 'World scale', min: 0.01, max: 100, step: 0.01 },
            interactive: { type: 'boolean', label: 'Interactive' },
            doubleSided: { type: 'boolean', label: 'Double-sided' }
        },
        runtimeControls: [
            { type: 'button', action: 'focus', label: 'Focus initial control' },
            { type: 'button', action: 'enableInput', label: 'Enable local input' },
            { type: 'button', action: 'disableInput', label: 'Disable local input' }
        ],
        validate(component) {
            try {
                normalizeWorldUIDocument(component?.properties?.document);
                return [];
            } catch (error) {
                return [{ path: 'properties.document', message: error?.message || String(error) }];
            }
        },
        actions: {
            enableInput: {
                label: 'Enable input',
                execute: (runtime) => runtime?.setInteractive?.(true) || false
            },
            disableInput: {
                label: 'Disable input',
                execute: (runtime) => runtime?.setInteractive?.(false) || false
            },
            focus: {
                label: 'Focus UI node',
                execute: (runtime, args = {}) => runtime?.focus?.(args.nodeId) || false
            },
            navigate: {
                label: 'Navigate UI focus',
                execute: (runtime, args = {}) => runtime?.navigate?.(
                    args.direction,
                    args.fromNodeId || null
                ) || false
            },
            activate: {
                label: 'Activate UI button',
                execute: (runtime, args = {}) => runtime?.activate?.(args.nodeId || null) || false
            },
            setValue: {
                label: 'Set local UI input value',
                execute: (runtime, args = {}) => runtime?.setValue?.(
                    args.nodeId,
                    args.value,
                    { emit: args.emit === true }
                ) || false
            }
        },
        createRuntime: (context) => new WorldUIComponentRuntime(context)
    };
}
