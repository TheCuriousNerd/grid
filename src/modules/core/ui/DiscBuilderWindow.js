// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import {
    AVATAR_DISC_EFFECTS,
    AVATAR_DISC_MOTION_STYLES,
    AVATAR_DISC_STYLES,
    MAX_AVATAR_DISC_VARIANT,
    avatarDiscSignatureArchetype,
    avatarDiscSignatureArchetypeLabel,
    buildAvatarDiscLayers,
    getAvatarDiscStyle,
    normalizeAvatarDisc,
    resolveAvatarDiscColors,
    toClassicAvatarDisc
} from '../../../core/avatarDisc.js';
import {
    DISC_COLOR_ROLES,
    DISC_COLOR_ROLE_LABELS,
    DISC_DESIGN_EFFECTS,
    DISC_LAYER_COMMON,
    DISC_LAYER_KINDS,
    DISC_MARKER_PARAMS,
    DISC_PALETTE_SLOTS,
    DISC_SHELL_PARAMS,
    MAX_AVATAR_DISC_TRIANGLES,
    MAX_DISC_DESIGN_EFFECTS,
    MAX_DISC_GLYPH_LAYERS,
    MAX_DISC_DESIGN_LAYERS,
    MAX_DISC_LAYER_MARKS,
    createDiscLayer,
    describeDiscLayer,
    getDiscDesignEffect,
    getDiscLayerKind,
    lowerAvatarDiscDesign,
    normalizeAvatarDiscDesign,
    resolveDiscLayer,
    resolveDiscMarker,
    resolveDiscShell,
    summarizeAvatarDiscDesign
} from '../../../core/avatarDiscDesign.js';
import {
    avatarDiscLayerIconMarkup,
    avatarDiscLayerIconViewBox,
    avatarDiscSvgMarkup
} from '../../../core/avatarDiscSvg.js';
import {
    DISC_DESIGN_TEMPLATES,
    blankDiscDesign,
    composeAvatarDisc,
    generateSignatureDesign,
    generateSignatureMotion
} from '../../../core/avatarDiscTemplates.js';
import { serializeColor, splitSerializedColor } from '../../../core/color.js';
import { DiscBuilderModel } from './DiscBuilderModel.js';
import { DiscPreview3D } from './DiscPreview3D.js';
import {
    MAX_DISC_PRESETS,
    deleteDiscPreset,
    readDiscPresets,
    saveDiscPreset
} from './DiscPresets.js';
import { enableTabStripWheelScroll } from './TabStripScroll.js';
import { appendIconLabel, setGridIcon } from './icons/GridIcon.js';

export const DISC_BUILDER_WINDOW_KIND = 'disc-builder';

const STYLE_ID = 'disc-builder-styles';
const DRAFT_KEY = 'discBuilderDraft';
// Carried by a layer row while it is dragged to a new place in the stack.
const LAYER_DRAG_MIME = 'application/x-grid-disc-layer';
const DRAFT_WRITE_DELAY_MS = 500;

const TABS = Object.freeze([
    ['start', 'Start'],
    ['layers', 'Layers'],
    ['body', 'Body'],
    ['colors', 'Colors'],
    ['effects', 'Effects'],
    ['motion', 'Motion'],
    ['library', 'Library']
]);
const TAB_IDS = new Set(TABS.map(([id]) => id));

// How many key-generated candidates one page of the Start tab offers.
const GENERATED_PER_PAGE = 6;

// What each kind looks like in the "add a layer" menu. A layer's defaults are
// chosen to sit well on a disc, which at thirty-four pixels means a ring of
// dots too small to see; these are the same kinds drawn large enough to read.
const KIND_ICON_SAMPLES = Object.freeze({
    ring: { inner: 0.62, outer: 0.92 },
    segments: { inner: 0.58, outer: 0.92, count: 6, gap: 0.22 },
    arcset: { marks: [{ s: 20, w: 80, i: 0.55, o: 0.8 }, { s: 150, w: 130, i: 0.72, o: 0.95 }, { s: 300, w: 40, i: 0.35, o: 0.62 }] },
    dots: { radius: 0.72, size: 0.11, count: 8 },
    dotset: { marks: [{ g: 30, d: 0.76, z: 0.13 }, { g: 140, d: 0.46, z: 0.09 }, { g: 250, d: 0.68, z: 0.16 }] },
    spokes: { inner: 0.4, outer: 0.94, count: 12, width: 0.07 },
    chevrons: { radius: 0.68, size: 0.34, count: 5 },
    lattice: { radius: 0.86, spacing: 0.32, size: 0.085 },
    core: { outer: 0.5 },
    polygon: { inner: 0.62, outer: 0.9, sides: 6 },
    star: { outer: 0.94, inner: 0.42, points: 5 },
    wave: { radius: 0.7, amplitude: 0.14, waves: 6, width: 0.14 },
    spiral: { inner: 0.12, outer: 0.94, arms: 3, turns: 0.5, width: 0.13, taper: 0.4 },
    glyphs: { text: 'ABC', radius: 0.6, size: 0.4, start: 90 }
});

// What a free layer starts with: an empty one would add a layer that draws
// nothing, which reads as the button not having worked.
const KIND_STARTING_MARKS = Object.freeze({
    arcset: [{ s: 20, w: 80, i: 0.55, o: 0.8 }, { s: 150, w: 130, i: 0.75, o: 0.95 }, { s: 300, w: 40, i: 0.4, o: 0.6 }],
    dotset: [{ g: 30, d: 0.8, z: 0.07 }, { g: 140, d: 0.5, z: 0.05 }, { g: 250, d: 0.7, z: 0.09 }]
});

const el = (tag, className = '', text = undefined) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
};

/**
 * Where a dragged layer lands. The list is drawn topmost-first, so "above" on
 * screen is a HIGHER index in the design; and `moveLayer` removes before it
 * inserts, which shifts every index past the one that left. `over` is the
 * layer the drop happened on, `above` whether it was that row's upper half.
 */
export function layerDropIndex(from, over, above) {
    return from < over ? (above ? over : over - 1) : (above ? over + 1 : over);
}

let controlSequence = 0;
const nextId = (prefix) => `${prefix}-${++controlSequence}`;

function formatNumber(value, definition) {
    const digits = definition.integer ? 0
        : definition.step >= 1 ? (definition.digits ?? 0)
            : definition.step >= 0.1 ? 1 : definition.step >= 0.01 ? 2 : 3;
    const fixed = Number(value).toFixed(digits);
    // Trailing zeros are noise after a decimal point and the value itself
    // before one: 0.50 reads as 0.5, but 100 must not read as 1.
    return fixed.includes('.') ? fixed.replace(/\.?0+$/, '') : fixed;
}

/**
 * The Identity Disk Builder: a pop-out workshop for the disc that stands for
 * you in the world.
 *
 * The controller owns what is shared — one draft model, the profile
 * subscription, the saved draft — and each open window is a view onto it. The
 * builder is also where the two disc formats meet: classic patterns are
 * offered as they have always been, and every other tab works on a composed
 * design, opening a classic disc as layers the first time one is needed.
 */
export class DiscBuilderWindow {
    constructor(grid, windowManager) {
        this.grid = grid;
        this.windowManager = windowManager;
        this.model = null;
        this.views = new Set();
        this._draftTimer = null;
        this._destroyed = false;
        this.applying = false;
        this.applyError = null;
    }

    init() {
        this._injectStyles();
        this._unregisterKind = this.windowManager?.registerKind?.(DISC_BUILDER_WINDOW_KIND,
            (params, context) => this._buildOptions(params, context));

        // Foreign private emitter: kept so destroy() and a core.users reload
        // can both unhook it.
        this._profileHandler = (profile) => this._onProfileUpdated(profile);
        this._bindUsers();
        this.grid.modules.on('module:before-unload', ({ id }) => {
            if (id === 'core.users') this._unbindUsers();
        });
        this.grid.modules.on('module:loaded', ({ id }) => {
            if (id === 'core.users') this._bindUsers();
        });
    }

    destroy() {
        this._destroyed = true;
        this._flushDraft();
        this._unbindUsers();
        this._unregisterKind?.();
        this._unregisterKind = null;
        for (const view of [...this.views]) view.dispose();
        this.views.clear();
        this._modelOff?.();
        this._modelOff = null;
        this.model = null;
        document.getElementById(STYLE_ID)?.remove();
    }

    _users() {
        return this.grid.modules.get('core.users')?.api || null;
    }

    _bindUsers() {
        const users = this._users();
        if (!users?.on || this._boundUsers === users) return;
        this._unbindUsers();
        users.on('profile-updated', this._profileHandler);
        this._boundUsers = users;
    }

    _unbindUsers() {
        this._boundUsers?.off?.('profile-updated', this._profileHandler);
        this._boundUsers = null;
    }

    _profile() {
        const profile = this._users()?.getCurrentUser?.() || null;
        const color = splitSerializedColor(profile?.color, '#6366f1').serialized;
        return {
            name: profile?.name || 'You',
            publicKey: profile?.publicKey || '',
            color,
            disc: normalizeAvatarDisc(profile?.avatarDisc, color)
        };
    }

    /**
     * The one draft every builder window edits. It is created from the
     * profile, and picks up a draft left behind by a window that closed, a
     * reload, or a crash — unapplied work is the user's until they revert it.
     */
    _ensureModel() {
        if (this.model) return this.model;
        const profile = this._profile();
        const model = new DiscBuilderModel({
            disc: profile.disc, color: profile.color, seed: profile.publicKey
        });
        const saved = this.grid.storage?.get?.(DRAFT_KEY, null);
        if (saved && typeof saved === 'object' && saved.disc && typeof saved.disc === 'object') {
            model.setDisc(saved.disc, {
                color: typeof saved.color === 'string' ? saved.color : profile.color
            });
        }
        this._modelOff = model.on((reason) => {
            if (reason !== 'select') this._scheduleDraftWrite();
        });
        this.model = model;
        return model;
    }

    _onProfileUpdated(profile) {
        if (!this.model || !profile) return;
        const color = splitSerializedColor(profile.color, this.model.applied.color).serialized;
        this.model.syncProfile(normalizeAvatarDisc(profile.avatarDisc, color), color);
        for (const view of this.views) view.setName(profile.name);
    }

    _scheduleDraftWrite() {
        if (this._destroyed) return;
        clearTimeout(this._draftTimer);
        this._draftTimer = setTimeout(() => this._flushDraft(), DRAFT_WRITE_DELAY_MS);
    }

    _flushDraft() {
        clearTimeout(this._draftTimer);
        this._draftTimer = null;
        const model = this.model;
        const storage = this.grid.storage;
        if (!model || !storage) return;
        try {
            if (model.dirty) storage.set?.(DRAFT_KEY, { disc: model.disc, color: model.color });
            else storage.remove?.(DRAFT_KEY);
        } catch (error) {
            console.warn('[DiscBuilder] Could not keep the draft:', error?.message || error);
        }
    }

    /** Publish the draft: this is the only path from the builder to the profile. */
    async apply() {
        const model = this.model;
        const users = this._users();
        if (this._destroyed || this.applying || !model) return false;
        this.applyError = null;
        this._flushDraft();
        if (!users?.updateProfilePersisted) {
            this.applyError = 'Profile saving is unavailable. Your draft is still here.';
            return false;
        }
        const disc = model.settleForPublish();
        const color = model.color;
        const fields = { avatarDisc: disc };
        if (color !== model.applied.color) fields.color = color;
        // Keep a recoverable draft throughout the write, including a close or
        // reload while the vault/index is still being saved.
        this._flushDraft();
        this.applying = true;
        for (const view of this.views) view._renderStatus();
        try {
            const saved = await users.updateProfilePersisted(fields);
            if (!saved) throw new Error('Could not save the profile.');
            if (this._destroyed || this.model !== model) return false;
            // Edits made during the save remain dirty relative to this snapshot.
            model.markApplied(disc, color);
            return true;
        } catch (error) {
            this.applyError = `Could not apply the disc: ${error?.message || error}. Your draft is still here.`;
            return false;
        } finally {
            this.applying = false;
            if (!this._destroyed) {
                this._flushDraft();
                for (const view of this.views) view._renderStatus();
            }
        }
    }

    open({ tab = null } = {}) {
        if (!this.windowManager) return null;
        const existing = [...this.windowManager.windows].find(
            (win) => win.kind === DISC_BUILDER_WINDOW_KIND && !win.entityId);
        if (existing) {
            if (existing.minimized) existing.restore?.();
            existing.activate?.();
            if (tab) existing.el?.querySelector?.('.dsk-root')?._dskView?.selectTab(tab);
            return existing;
        }
        const params = { tab: TAB_IDS.has(tab) ? tab : 'start' };
        const options = this._buildOptions(params);
        return this.windowManager.create({
            ...options,
            x: Math.max(20, Math.round(window.innerWidth / 2 - options.width / 2)),
            y: Math.max(20, Math.round(window.innerHeight / 2 - options.height / 2)),
            kind: DISC_BUILDER_WINDOW_KIND,
            params,
            // The draft is unpublished work. Placed in the world, the builder
            // stays its owner's: a private anchor stores nothing a peer could
            // rebuild the window from.
            privatePlacement: true
        });
    }

    _buildOptions(params = {}, context = {}) {
        const view = new DiscBuilderView(this, params, context);
        this.views.add(view);
        return {
            title: 'Identity Disk Builder',
            content: view.root,
            contentPadding: false,
            width: Math.min(1040, Math.max(620, window.innerWidth - 80)),
            height: Math.min(680, Math.max(440, window.innerHeight - 120)),
            minWidth: 420,
            minHeight: 380,
            onDispose: () => {
                view.dispose();
                this.views.delete(view);
            },
            captureReloadState: () => view.captureState()
        };
    }

    _injectStyles() {
        if (document.getElementById(STYLE_ID)) return;
        const style = document.createElement('style');
        style.id = STYLE_ID;
        style.textContent = DISC_BUILDER_STYLES;
        document.head.appendChild(style);
    }
}

class DiscBuilderView {
    constructor(controller, params = {}, context = {}) {
        this.controller = controller;
        this.grid = controller.grid;
        this.model = controller._ensureModel();
        this.params = params;
        const restored = context?.reloadState || {};
        this.tab = TAB_IDS.has(restored.tab) ? restored.tab
            : TAB_IDS.has(params.tab) ? params.tab : 'start';
        this.adding = false;
        this.generatedPage = 0;
        this.message = null;
        this._disposed = false;
        this._scroll = new Map();

        this.root = el('div', 'dsk-root');
        this.root._dskView = this;
        this._build();
        this._modelOff = this.model.on((reason) => this._onModel(reason));
        this._startPreview();
    }

    captureState() {
        return { tab: this.tab };
    }

    dispose() {
        if (this._disposed) return;
        this._disposed = true;
        clearTimeout(this._messageTimer);
        this._modelOff?.();
        this._resizeObserver?.disconnect();
        this.preview?.dispose();
        this.preview = null;
        this.root._dskView = null;
    }

    setName(name) {
        if (name) this.preview?.setName(name);
    }

    // --- Frame ---

    _build() {
        const stage = el('section', 'dsk-stage');
        stage.setAttribute('aria-label', 'Preview');
        this.viewport = el('div', 'dsk-viewport');
        this.fallback = el('div', 'dsk-fallback');
        this.fallback.hidden = true;
        this.viewport.appendChild(this.fallback);
        const hint = el('div', 'dsk-viewport-hint', 'Drag to orbit · Scroll to zoom');
        this.viewport.appendChild(hint);
        stage.appendChild(this.viewport);

        this.stageBar = el('div', 'dsk-stagebar');
        stage.appendChild(this.stageBar);
        this._buildStageBar();

        this.status = el('div', 'dsk-status');
        this.status.setAttribute('role', 'status');
        stage.appendChild(this.status);

        const actions = el('div', 'dsk-actions');
        this.undoButton = this._iconButton('chevronLeft', 'Undo', () => this.model.undo());
        this.redoButton = this._iconButton('chevronRight', 'Redo', () => this.model.redo());
        this.revertButton = el('button', 'cyb-btn dsk-revert');
        this.revertButton.type = 'button';
        appendIconLabel(this.revertButton, 'reset', 'Revert', { size: 15 });
        this.revertButton.title = 'Discard the draft and go back to the disc you are wearing';
        this.revertButton.onclick = () => this.model.revert();
        this.applyButton = el('button', 'cyb-btn cyb-btn-primary dsk-apply');
        this.applyButton.type = 'button';
        appendIconLabel(this.applyButton, 'check', 'Apply to my avatar', { size: 15 });
        this.applyButton.onclick = async () => {
            const applied = await this.controller.apply();
            if (this._disposed) return;
            if (applied) this._say('Applied. Everyone in your space sees the new disc.');
            else if (this.controller.applyError) this._say(this.controller.applyError, 'error');
        };
        const spacer = el('span', 'dsk-actions-spacer');
        actions.append(this.undoButton, this.redoButton, spacer, this.revertButton, this.applyButton);
        stage.appendChild(actions);

        const panel = el('section', 'dsk-panel');
        this.tabStrip = el('div', 'dsk-tabs');
        this.tabStrip.setAttribute('role', 'tablist');
        this.tabStrip.setAttribute('aria-label', 'Identity disk builder sections');
        this.tabButtons = new Map();
        for (const [id, label] of TABS) {
            const button = el('button', 'dsk-tab', label);
            button.type = 'button';
            button.setAttribute('role', 'tab');
            button.dataset.dskTab = id;
            button.onclick = () => this.selectTab(id);
            button.addEventListener('keydown', (event) => this._onTabKey(event, id));
            this.tabButtons.set(id, button);
            this.tabStrip.appendChild(button);
        }
        enableTabStripWheelScroll(this.tabStrip);
        this.body = el('div', 'dsk-body');
        this.body.setAttribute('role', 'tabpanel');
        panel.append(this.tabStrip, this.body);

        this.root.append(stage, panel);

        // Typing in the builder must not drive the world, and Ctrl/Cmd+Z here
        // means the draft's history, not the world's.
        this.root.addEventListener('keydown', (event) => this._onKeyDown(event));
        if (typeof ResizeObserver === 'function') {
            this._resizeObserver = new ResizeObserver(() => this._layout());
            this._resizeObserver.observe(this.root);
        }
        this._renderAll();
    }

    _layout() {
        const narrow = this.root.clientWidth > 0 && this.root.clientWidth < 720;
        this.root.classList.toggle('dsk-narrow', narrow);
    }

    _onKeyDown(event) {
        const target = event.target;
        const editable = target?.tagName === 'TEXTAREA'
            || (target?.tagName === 'INPUT' && !['range', 'checkbox', 'color', 'file'].includes(target.type));
        if ((event.ctrlKey || event.metaKey) && !event.altKey
            && String(event.key || '').toLowerCase() === 'z' && !editable) {
            event.preventDefault();
            event.stopPropagation();
            if (event.shiftKey) this.model.redo();
            else this.model.undo();
            return;
        }
        if (target?.tagName === 'INPUT' || target?.tagName === 'TEXTAREA'
            || target?.tagName === 'SELECT') {
            event.stopPropagation();
            if (event.key === 'Enter' && editable && target.tagName === 'INPUT') target.blur();
        }
    }

    _onTabKey(event, id) {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        const index = TABS.findIndex(([key]) => key === id);
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? TABS.length - 1
            : (index + (event.key === 'ArrowRight' ? 1 : TABS.length - 1)) % TABS.length;
        this.selectTab(TABS[next][0]);
        this.tabButtons.get(TABS[next][0])?.focus();
    }

    selectTab(id) {
        if (!TAB_IDS.has(id) || id === this.tab) return;
        this._scroll.set(this.tab, this.body.scrollTop);
        this.tab = id;
        this.params.tab = id;
        this.adding = false;
        this._renderAll();
    }

    _iconButton(icon, label, onClick, className = '') {
        const button = el('button', `cyb-btn cyb-btn-icon dsk-icon-button ${className}`.trim());
        button.type = 'button';
        setGridIcon(button, icon, { size: 15 });
        button.title = label;
        button.setAttribute('aria-label', label);
        button.onclick = onClick;
        return button;
    }

    _say(text, tone = 'ok') {
        this.message = { text, tone };
        this._renderStatus();
        clearTimeout(this._messageTimer);
        this._messageTimer = setTimeout(() => {
            this.message = null;
            if (!this._disposed) this._renderStatus();
        }, 4200);
    }

    // --- Stage ---

    async _startPreview() {
        const profile = this.controller._profile();
        const preview = new DiscPreview3D(this.viewport);
        this.preview = preview;
        let started = false;
        try {
            started = await preview.start({
                name: profile.name,
                color: this.model.color,
                publicKey: profile.publicKey,
                disc: this.model.disc
            });
        } catch (error) {
            console.warn('[DiscBuilder] 3D preview failed to start:', error);
        }
        if (this._disposed) return;
        if (!started) {
            // No WebGL context to be had: a flat likeness still shows the
            // design, and every control keeps working.
            this.fallback.hidden = false;
            this._renderFallback();
        }
        this._renderStageBar();
    }

    _renderFallback() {
        if (this.fallback.hidden) return;
        this.fallback.innerHTML = '<svg viewBox="0 0 120 120" aria-hidden="true">' +
            avatarDiscSvgMarkup(this.model.disc, this.model.color,
                { seed: this.model.seed, animated: true }) + '</svg>';
    }

    _buildStageBar() {
        this.stageToggles = { autoTurn: true, label: true, floor: true, speaking: false, away: false };
        this._renderStageBar();
    }

    _renderStageBar() {
        const bar = this.stageBar;
        bar.innerHTML = '';
        const views = el('div', 'dsk-chips');
        for (const [id, label] of [['angle', 'Angle'], ['top', 'Top'], ['side', 'Side'], ['under', 'Below']]) {
            const chip = el('button', 'dsk-chip', label);
            chip.type = 'button';
            chip.title = `View the disc from ${label.toLowerCase()}`;
            chip.onclick = () => {
                this.preview?.setView(id);
                this.stageToggles.autoTurn = id === 'angle';
                this._renderStageBar();
            };
            views.appendChild(chip);
        }
        const toggles = el('div', 'dsk-chips');
        const toggle = (key, label, title, apply) => {
            const chip = el('button', 'dsk-chip' + (this.stageToggles[key] ? ' active' : ''), label);
            chip.type = 'button';
            chip.title = title;
            chip.setAttribute('aria-pressed', String(this.stageToggles[key]));
            chip.onclick = () => {
                this.stageToggles[key] = !this.stageToggles[key];
                apply();
                this._renderStageBar();
            };
            toggles.appendChild(chip);
        };
        const state = () => this.preview?.setState({
            speaking: this.stageToggles.speaking, away: this.stageToggles.away
        });
        toggle('autoTurn', 'Turn', 'Slowly turn the stage',
            () => this.preview?.setAutoTurn(this.stageToggles.autoTurn));
        toggle('label', 'Name', 'Show your name label',
            () => this.preview?.setLabelVisible(this.stageToggles.label));
        toggle('floor', 'Floor', 'Show the floor grid',
            () => this.preview?.setFloorVisible(this.stageToggles.floor));
        toggle('speaking', 'Speaking', 'Preview the rings peers see while you talk', state);
        toggle('away', 'Away', 'Preview how the disc dims when you are away', state);
        bar.append(views, toggles);
        bar.hidden = !this.preview?.supported;
    }

    _renderStatus() {
        const model = this.model;
        this.status.innerHTML = '';
        const summary = el('div', 'dsk-status-line');
        if (model.isComposed) {
            const weight = summarizeAvatarDiscDesign(model.design, { seed: model.seed });
            summary.textContent = `Custom design · ${weight.layers} ` +
                `${weight.layers === 1 ? 'layer' : 'layers'} · ` +
                `${weight.triangles.toLocaleString()} triangles · ` +
                `${(weight.chars / 1024).toFixed(1)} KB`;
            if (weight.trimmed) {
                const glyphRings = model.layers.filter(
                    (layer) => layer.kind === 'glyphs' && !layer.hidden).length;
                const over = el('div', 'dsk-status-warn', glyphRings > MAX_DISC_GLYPH_LAYERS
                    ? `A disc draws ${MAX_DISC_GLYPH_LAYERS} glyph rings; the rest are not shown.`
                    : `Past the drawing budget (${MAX_AVATAR_DISC_TRIANGLES.toLocaleString()} ` +
                        'triangles): some marks are not drawn. Lower a count or remove a glow.');
                this.status.appendChild(over);
            }
        } else {
            const style = getAvatarDiscStyle(model.disc.style);
            summary.textContent = `Classic disc · ${style.label}` +
                (style.identity ? ` · variant ${model.disc.variant}` : '');
        }
        this.status.prepend(summary);
        const state = el('div', 'dsk-status-state' + (model.dirty ? ' dirty' : ''));
        state.textContent = this.message?.text
            || (model.dirty ? 'Draft — not applied yet. Only you can see it.'
                : 'This is the disc you are wearing.');
        if (this.message?.tone === 'error') state.classList.add('error');
        this.status.appendChild(state);

        this.undoButton.disabled = !model.canUndo;
        this.redoButton.disabled = !model.canRedo;
        this.revertButton.disabled = !model.dirty;
        this.applyButton.disabled = !model.dirty || this.controller.applying;
    }

    _onModel(reason) {
        if (this._disposed) return;
        if (reason !== 'select') {
            this.preview?.setColor(this.model.color);
            this.preview?.setDisc(this.model.disc);
            this._renderFallback();
        }
        this._renderStatus();
        // A control mid-drag must keep its element: rebuilding the panel under
        // a slider ends the drag. The panel is rebuilt when the gesture commits.
        if (reason === 'preview') return;
        this._renderBody();
    }

    _renderAll() {
        for (const [id, button] of this.tabButtons) {
            const active = id === this.tab;
            button.className = 'dsk-tab' + (active ? ' active' : '');
            button.setAttribute('aria-selected', String(active));
            button.tabIndex = active ? 0 : -1;
        }
        this.body.setAttribute('aria-label', TABS.find(([id]) => id === this.tab)[1]);
        this._renderStatus();
        this._renderBody({ restoreScroll: this._scroll.get(this.tab) ?? 0 });
    }

    /**
     * Rebuild the active section. Where the user was — the scroll offset and
     * the focused control — outranks the rebuild, so a keyboard user stepping
     * a slider keeps their place across every commit.
     */
    _renderBody({ restoreScroll = this.body.scrollTop } = {}) {
        const focusedKey = this.root.contains(document.activeElement)
            ? document.activeElement?.dataset?.dskKey : null;
        const selection = focusedKey && typeof document.activeElement.selectionStart === 'number'
            ? [document.activeElement.selectionStart, document.activeElement.selectionEnd] : null;
        this.body.innerHTML = '';
        this.colors = resolveAvatarDiscColors(this.model.disc, this.model.color);
        const render = {
            start: () => this._renderStart(),
            layers: () => this._renderLayers(),
            body: () => this._renderShell(),
            colors: () => this._renderColors(),
            effects: () => this._renderEffects(),
            motion: () => this._renderMotion(),
            library: () => this._renderLibrary()
        }[this.tab];
        render();
        this.body.scrollTop = restoreScroll;
        if (focusedKey) {
            const again = [...this.body.querySelectorAll('[data-dsk-key]')]
                .find((node) => node.dataset.dskKey === focusedKey);
            if (again && !again.disabled) {
                again.focus({ preventScroll: true });
                if (selection && typeof again.setSelectionRange === 'function') {
                    try { again.setSelectionRange(...selection); } catch { /* not a text field */ }
                }
            }
        }
    }

    // --- Shared pieces ---

    _section(title, description = '', badge = '') {
        const section = el('section', 'dsk-section');
        const head = el('div', 'dsk-section-head');
        head.appendChild(el('h3', 'dsk-section-title', title));
        if (badge) {
            head.appendChild(el('span',
                'dsk-badge' + (badge === 'Legacy' ? ' dsk-badge-legacy' : ''), badge));
        }
        section.appendChild(head);
        if (description) section.appendChild(el('p', 'dsk-help', description));
        this.body.appendChild(section);
        return section;
    }

    _thumb(disc, size = 56) {
        const wrap = el('span', 'dsk-thumb');
        wrap.style.width = `${size}px`;
        wrap.style.height = `${size}px`;
        wrap.innerHTML = `<svg viewBox="0 0 120 120" width="${size}" height="${size}" ` +
            'aria-hidden="true">' +
            avatarDiscSvgMarkup(disc, this.model.color, { seed: this.model.seed }) + '</svg>';
        return wrap;
    }

    _tile(label, disc, { active = false, title = '', onClick }) {
        const tile = el('button', 'dsk-tile' + (active ? ' active' : ''));
        tile.type = 'button';
        if (title) tile.title = title;
        tile.append(this._thumb(disc), el('strong', '', label));
        tile.onclick = onClick;
        return tile;
    }

    _button(label, icon, onClick, { primary = false, title = '', disabled = false } = {}) {
        const button = el('button', 'cyb-btn cyb-btn-small' + (primary ? ' cyb-btn-primary' : ''));
        button.type = 'button';
        if (icon) appendIconLabel(button, icon, label, { size: 15 });
        else button.textContent = label;
        if (title) button.title = title;
        button.disabled = disabled;
        button.onclick = onClick;
        return button;
    }

    /**
     * One control for one parameter spec. `preview` moves the draft without
     * recording history (a slider mid-drag); `commit` records it.
     */
    _control(definition, value, key, { preview, commit, values = null, none = null }) {
        if (definition.type === 'number') return this._numberControl(definition, value, key, preview, commit);
        if (definition.type === 'choice') return this._choiceControl(definition, value, key, commit);
        if (definition.type === 'bool') return this._boolControl(definition, value, key, commit);
        if (definition.type === 'role') return this._roleControl(definition, value, key, commit, none);
        if (definition.type === 'color') return this._colorControl(definition.label, value, key, preview, commit);
        if (definition.type === 'text') return this._textControl(definition, value, key, commit);
        if (definition.type === 'marks') return this._marksControl(definition, value, key, commit, values);
        return el('div');
    }

    _row(definition, key) {
        const row = el('div', 'dsk-control');
        row.setAttribute('role', 'group');
        const labelId = nextId('dsk-label');
        const head = el('div', 'dsk-control-head');
        const label = el('span', 'dsk-control-label', definition.label);
        label.id = labelId;
        head.appendChild(label);
        row.appendChild(head);
        row.setAttribute('aria-labelledby', labelId);
        if (definition.hint) row.title = definition.hint;
        row.dataset.dskParam = key;
        return { row, head, labelId };
    }

    _numberControl(definition, value, key, preview, commit) {
        const { row, head, labelId } = this._row(definition, key);
        const number = el('input', 'dsk-number');
        number.type = 'number';
        number.min = String(definition.min);
        number.max = String(definition.max);
        number.step = String(definition.step);
        number.value = formatNumber(value, definition);
        number.setAttribute('aria-labelledby', labelId);
        number.dataset.dskKey = `${key}:number`;
        head.appendChild(number);
        if (definition.unit) head.appendChild(el('span', 'dsk-unit', definition.unit));

        const range = el('input', 'dsk-range');
        range.type = 'range';
        range.min = String(definition.min);
        range.max = String(definition.max);
        range.step = String(definition.step);
        range.value = String(value);
        range.setAttribute('aria-labelledby', labelId);
        range.dataset.dskKey = `${key}:range`;
        range.addEventListener('input', () => {
            number.value = formatNumber(range.value, definition);
            preview?.(Number(range.value));
        });
        range.addEventListener('change', () => commit(Number(range.value)));
        number.addEventListener('change', () => {
            const numeric = Number(number.value);
            if (number.value === '' || !Number.isFinite(numeric)) {
                number.value = formatNumber(value, definition);
                return;
            }
            commit(numeric);
        });
        row.appendChild(range);
        return row;
    }

    _choiceControl(definition, value, key, commit) {
        const { row, labelId } = this._row(definition, key);
        const labelOf = (choice) => definition.choiceLabels?.[choice]
            ?? (choice ? choice.charAt(0).toUpperCase() + choice.slice(1) : 'Default');
        if (definition.choices.length > 4) {
            const select = el('select', 'cyb-input dsk-select');
            select.setAttribute('aria-labelledby', labelId);
            select.dataset.dskKey = key;
            for (const choice of definition.choices) {
                const option = el('option', '', labelOf(choice));
                option.value = choice;
                select.appendChild(option);
            }
            select.value = value;
            select.onchange = () => commit(select.value);
            row.appendChild(select);
            return row;
        }
        const chips = el('div', 'dsk-chips');
        chips.setAttribute('role', 'radiogroup');
        chips.setAttribute('aria-labelledby', labelId);
        for (const choice of definition.choices) {
            const chip = el('button', 'dsk-chip' + (choice === value ? ' active' : ''), labelOf(choice));
            chip.type = 'button';
            chip.setAttribute('role', 'radio');
            chip.setAttribute('aria-checked', String(choice === value));
            chip.dataset.dskKey = `${key}:${choice}`;
            chip.onclick = () => commit(choice);
            chips.appendChild(chip);
        }
        row.appendChild(chips);
        return row;
    }

    _boolControl(definition, value, key, commit) {
        const row = el('div', 'dsk-control dsk-control-inline');
        row.setAttribute('role', 'group');
        const id = nextId('dsk-check');
        const box = el('input', 'dsk-check');
        box.type = 'checkbox';
        box.id = id;
        box.checked = value === true;
        box.dataset.dskKey = key;
        box.onchange = () => commit(box.checked);
        const label = el('label', 'dsk-control-label', definition.label);
        label.setAttribute('for', id);
        row.append(box, label);
        row.dataset.dskParam = key;
        return row;
    }

    _roleControl(definition, value, key, commit, none = null) {
        const { row, labelId } = this._row(definition, key);
        const swatches = el('div', 'dsk-roles');
        swatches.setAttribute('role', 'radiogroup');
        swatches.setAttribute('aria-labelledby', labelId);
        const add = (role, label, color) => {
            const active = (role || null) === (value || null);
            const swatch = el('button', 'dsk-role' + (active ? ' active' : '')
                + (role ? '' : ' dsk-role-none'));
            swatch.type = 'button';
            swatch.title = label;
            swatch.setAttribute('role', 'radio');
            swatch.setAttribute('aria-checked', String(active));
            swatch.setAttribute('aria-label', label);
            swatch.dataset.dskKey = `${key}:${role || 'none'}`;
            if (color) swatch.style.background = color;
            else swatch.textContent = label;
            swatch.onclick = () => commit(role);
            swatches.appendChild(swatch);
        };
        if (none) add(null, none, null);
        for (const role of DISC_COLOR_ROLES) add(role, DISC_COLOR_ROLE_LABELS[role], this.colors[role]);
        row.appendChild(swatches);
        return row;
    }

    _colorControl(label, value, key, preview, commit, { auto = null } = {}) {
        const { row, head, labelId } = this._row({ label }, key);
        const output = el('span', 'dsk-unit', String(value).toUpperCase());
        head.appendChild(output);
        const line = el('div', 'dsk-color-line');
        const picker = el('input', 'dsk-color');
        picker.type = 'color';
        picker.value = value;
        picker.setAttribute('aria-labelledby', labelId);
        picker.dataset.dskKey = key;
        picker.addEventListener('input', () => {
            output.textContent = picker.value.toUpperCase();
            preview?.(picker.value);
        });
        picker.addEventListener('change', () => commit(picker.value));
        line.appendChild(picker);
        if (auto) {
            const button = el('button', 'dsk-chip' + (auto.active ? ' active' : ''), auto.label);
            button.type = 'button';
            button.title = auto.title;
            button.dataset.dskKey = `${key}:auto`;
            button.onclick = auto.onClick;
            line.appendChild(button);
        }
        row.appendChild(line);
        return row;
    }

    _textControl(definition, value, key, commit) {
        const { row, labelId } = this._row(definition, key);
        const input = el('input', 'cyb-input dsk-text');
        input.type = 'text';
        input.maxLength = definition.max;
        input.value = value;
        input.setAttribute('aria-labelledby', labelId);
        input.dataset.dskKey = key;
        input.onchange = () => commit(input.value);
        row.appendChild(input);
        return row;
    }

    // Free arcs and free dots: one row of numbers per mark.
    _marksControl(definition, marks, key, commit) {
        const { row } = this._row(definition, key);
        row.classList.add('dsk-marks');
        const table = el('div', 'dsk-marks-table');
        table.style.gridTemplateColumns =
            `repeat(${definition.fields.length}, minmax(0, 1fr)) 24px`;
        for (const field of definition.fields) {
            table.appendChild(el('span', 'dsk-marks-head', field.label));
        }
        table.appendChild(el('span', 'dsk-marks-head', ''));
        const write = (next) => commit(next);
        marks.forEach((mark, index) => {
            for (const field of definition.fields) {
                const cellKey = `${key}:${index}:${field.key}`;
                if (field.type === 'role') {
                    const select = el('select', 'cyb-input dsk-marks-cell');
                    select.dataset.dskKey = cellKey;
                    select.setAttribute('aria-label', `${field.label} of mark ${index + 1}`);
                    const inherit = el('option', '', 'Layer');
                    inherit.value = '';
                    select.appendChild(inherit);
                    for (const role of DISC_COLOR_ROLES) {
                        const option = el('option', '', DISC_COLOR_ROLE_LABELS[role]);
                        option.value = role;
                        select.appendChild(option);
                    }
                    select.value = mark[field.key] || '';
                    select.onchange = () => write(marks.map((entry, at) => {
                        if (at !== index) return entry;
                        const next = { ...entry };
                        if (select.value) next[field.key] = select.value;
                        else delete next[field.key];
                        return next;
                    }));
                    table.appendChild(select);
                    continue;
                }
                const input = el('input', 'cyb-input dsk-marks-cell');
                input.type = 'number';
                input.step = String(field.step);
                input.min = String(field.min);
                input.max = String(field.max);
                input.dataset.dskKey = cellKey;
                input.setAttribute('aria-label', `${field.label} of mark ${index + 1}`);
                const current = mark[field.key];
                input.value = current === undefined || current === null ? '' : String(current);
                if (field.optional) input.placeholder = 'Layer';
                input.onchange = () => write(marks.map((entry, at) => {
                    if (at !== index) return entry;
                    const next = { ...entry };
                    if (input.value === '' && field.optional) delete next[field.key];
                    else next[field.key] = Number(input.value);
                    return next;
                }));
                table.appendChild(input);
            }
            const remove = this._iconButton('close', `Remove mark ${index + 1}`,
                () => write(marks.filter((_, at) => at !== index)), 'dsk-marks-remove');
            remove.dataset.dskKey = `${key}:${index}:remove`;
            table.appendChild(remove);
        });
        row.appendChild(table);
        const add = this._button('Add one', 'plus', () => {
            const seed = {};
            for (const field of definition.fields) {
                if (!field.optional) seed[field.key] = field.fallback;
            }
            // Step each new mark round the disc so it does not land on the last.
            const angle = definition.fields[0].key;
            seed[angle] = (marks.length * 47) % 360;
            write([...marks, seed]);
        }, { disabled: marks.length >= MAX_DISC_LAYER_MARKS });
        add.dataset.dskKey = `${key}:add`;
        row.appendChild(add);
        return row;
    }

    _grid(parent) {
        const grid = el('div', 'dsk-grid');
        parent.appendChild(grid);
        return grid;
    }

    // Controls for a flat record of specs (the shell, the marker).
    _recordControls(parent, params, values, keyPrefix, update, options = {}) {
        const grid = this._grid(parent);
        for (const definition of params) {
            if (definition.when && !definition.when(values)) continue;
            grid.appendChild(this._control(definition, values[definition.key],
                `${keyPrefix}.${definition.key}`, {
                    preview: (value) => update({ [definition.key]: value }, { preview: true }),
                    commit: (value) => update({ [definition.key]: value }),
                    none: options.none?.[definition.key] || null
                }));
        }
        return grid;
    }

    _classicNote(parent, text) {
        if (this.model.isComposed) return;
        const note = el('div', 'dsk-note');
        note.appendChild(el('span', '', text));
        parent.appendChild(note);
    }

    // --- Start ---

    _renderStart() {
        const model = this.model;
        const classic = toClassicAvatarDisc(model.disc);

        const generated = this._section('From your key',
            'Designs composed from your public key. Pick one as a starting point — ' +
            'it becomes an ordinary design you can keep editing.', 'New');
        const generatedGrid = el('div', 'dsk-tiles');
        const first = this.generatedPage * GENERATED_PER_PAGE;
        for (let variant = first; variant < first + GENERATED_PER_PAGE; variant++) {
            const design = generateSignatureDesign(model.seed, variant);
            const motion = generateSignatureMotion(model.seed, variant);
            const disc = composeAvatarDisc(classic, design, model.color, { motion });
            generatedGrid.appendChild(this._tile(`No. ${variant + 1}`, disc, {
                title: `${design.layers.length} layers, generated from your key`,
                active: model.isComposed && JSON.stringify(model.design) === JSON.stringify(design),
                onClick: () => model.setDesign(design, { motion })
            }));
        }
        generated.appendChild(generatedGrid);
        const pager = el('div', 'dsk-inline');
        pager.append(
            this._button('More', 'refresh', () => {
                this.generatedPage += 1;
                this._renderBody();
            }, { title: 'Show six more designs from your key' }),
            this._button('First', 'reset', () => {
                this.generatedPage = 0;
                this._renderBody();
            }, { disabled: this.generatedPage === 0 })
        );
        generated.appendChild(pager);

        const templates = this._section('Designs',
            'Authored starting points, drawn in your own colors. Everything in them is ' +
            'a layer you can change.', 'New');
        const templateGrid = el('div', 'dsk-tiles');
        let group = null;
        for (const entry of DISC_DESIGN_TEMPLATES) {
            if (entry.group !== group) {
                group = entry.group;
                templateGrid.appendChild(el('div', 'dsk-tiles-group', group));
            }
            const design = normalizeAvatarDiscDesign(entry.design);
            templateGrid.appendChild(this._tile(entry.label,
                composeAvatarDisc(classic, design, model.color, { motion: entry.motion }), {
                    title: entry.description,
                    active: model.isComposed && JSON.stringify(model.design) === JSON.stringify(design),
                    onClick: () => model.setDesign(design, { motion: entry.motion })
                }));
        }
        templates.appendChild(templateGrid);
        const blank = el('div', 'dsk-inline');
        blank.appendChild(this._button('Start blank', 'plus',
            () => model.setDesign(blankDiscDesign()),
            { title: 'A rim and a core, and nothing else' }));
        templates.appendChild(blank);

        const classics = this._section('Classic discs',
            'The original patterns, kept exactly as they have always looked. A classic ' +
            'disc is drawn the same by every version of Grid.', 'Legacy');
        const classicGrid = el('div', 'dsk-tiles');
        group = null;
        for (const style of AVATAR_DISC_STYLES) {
            if (style.group !== group) {
                group = style.group;
                classicGrid.appendChild(el('div', 'dsk-tiles-group', group));
            }
            classicGrid.appendChild(this._tile(style.label,
                normalizeAvatarDisc({
                    ...classic, style: style.id, detail: style.detail, effect: 'none', glow: 0
                }, model.color), {
                    title: style.description,
                    active: !model.isComposed && model.disc.style === style.id,
                    onClick: () => model.setClassic(
                        { style: style.id, detail: style.detail, motion: style.motion })
                }));
        }
        classics.appendChild(classicGrid);

        if (!model.isComposed) {
            const tune = this._grid(classics);
            tune.appendChild(this._numberControl(
                { label: 'Detail', min: 0, max: 100, step: 1, integer: true, unit: '%' },
                model.disc.detail, 'classic.detail',
                (detail) => model.updateClassic({ detail }, { preview: true }),
                (detail) => model.updateClassic({ detail })));
            if (getAvatarDiscStyle(model.disc.style).identity) {
                const variant = el('div', 'dsk-control');
                variant.setAttribute('role', 'group');
                const archetype = avatarDiscSignatureArchetypeLabel(
                    avatarDiscSignatureArchetype(model.seed, model.disc.variant));
                variant.appendChild(el('div', 'dsk-control-label',
                    `Signature variant ${model.disc.variant} · ${archetype}`));
                const line = el('div', 'dsk-inline');
                line.append(
                    this._button('Reroll', 'refresh', () => model.updateClassic({
                        variant: (model.disc.variant + 1) % (MAX_AVATAR_DISC_VARIANT + 1)
                    })),
                    this._button('First', 'reset', () => model.updateClassic({ variant: 0 }),
                        { disabled: model.disc.variant === 0 })
                );
                variant.appendChild(line);
                tune.appendChild(variant);
            }
            const bridge = el('div', 'dsk-note dsk-note-action');
            bridge.appendChild(el('span', '',
                'Open this disc as layers to change any part of it. It keeps its look, ' +
                'and gains shells, floating rings, stacked effects, and a full palette.'));
            bridge.appendChild(this._button('Open as layers', 'layers', () => {
                model.convertToLayers();
                this.selectTab('layers');
            }, { primary: true }));
            classics.appendChild(bridge);
        }
    }

    // --- Layers ---

    _layerIcon(layer, size = 30) {
        const wrap = el('span', 'dsk-layer-icon');
        const lowered = lowerAvatarDiscDesign(
            { layers: [{ ...layer, hidden: false }] }, { seed: this.model.seed })[0];
        if (lowered) {
            wrap.innerHTML = `<svg viewBox="${avatarDiscLayerIconViewBox(lowered)}" ` +
                `width="${size}" height="${size}" aria-hidden="true">` +
                avatarDiscLayerIconMarkup(lowered, this.colors) + '</svg>';
        }
        return wrap;
    }

    _layerPlacement(stored) {
        const layer = resolveDiscLayer(stored);
        const tags = [];
        if (layer.tilt > 0) tags.push(`tilted ${formatNumber(layer.tilt, { step: 1 })}°`);
        if (layer.lift !== 0) tags.push(layer.lift > 0 ? 'lifted' : 'below');
        else if (layer.float > 0) tags.push('floating');
        if (layer.orbit !== 0) tags.push('orbiting');
        return tags.join(' · ');
    }

    /**
     * Drag a layer row to restack it. The arrows on each row do the same job
     * for the keyboard; dragging is the quicker way to move a layer far.
     */
    _makeLayerDraggable(row, index) {
        row.draggable = true;
        const clear = () => row.classList.remove('dsk-drop-above', 'dsk-drop-below');
        const above = (event) => {
            const box = row.getBoundingClientRect();
            return event.clientY < box.top + box.height / 2;
        };
        row.addEventListener('dragstart', (event) => {
            // Dragging out of a field should select text, not lift the row.
            if (event.target !== row && event.target?.closest?.('input, select, textarea')) {
                event.preventDefault();
                return;
            }
            event.dataTransfer.setData(LAYER_DRAG_MIME, String(index));
            event.dataTransfer.effectAllowed = 'move';
            row.classList.add('dsk-dragging');
        });
        row.addEventListener('dragend', () => {
            row.classList.remove('dsk-dragging');
            clear();
        });
        row.addEventListener('dragover', (event) => {
            if (!event.dataTransfer?.types?.includes(LAYER_DRAG_MIME)) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = 'move';
            row.classList.toggle('dsk-drop-above', above(event));
            row.classList.toggle('dsk-drop-below', !above(event));
        });
        row.addEventListener('dragleave', clear);
        row.addEventListener('drop', (event) => {
            const from = Number(event.dataTransfer?.getData(LAYER_DRAG_MIME));
            clear();
            if (!event.dataTransfer?.types?.includes(LAYER_DRAG_MIME)
                || !Number.isInteger(from) || from === index) return;
            event.preventDefault();
            event.stopPropagation();
            this.model.moveLayer(from, layerDropIndex(from, index, above(event)));
        });
    }

    _renderLayers() {
        const model = this.model;
        if (!model.isComposed) {
            const section = this._section('Layers',
                'A composed disc is a stack of layers: bands, marks, shapes, and text, ' +
                'each with its own color, motion, and place in space.');
            const note = el('div', 'dsk-note dsk-note-action');
            note.appendChild(el('span', '',
                'You are wearing a classic disc, which is a fixed pattern. Open it as ' +
                'layers to edit every part of it — it keeps its look — or pick a design ' +
                'from Start.'));
            note.appendChild(this._button('Open as layers', 'layers',
                () => model.convertToLayers(), { primary: true }));
            section.appendChild(note);
            return;
        }

        const list = this._section(`Layers (${model.layers.length}/${MAX_DISC_DESIGN_LAYERS})`,
            'Drawn from the bottom of this list to the top. Drag a layer to restack it.');
        const add = this._button(this.adding ? 'Cancel' : 'Add layer', this.adding ? 'close' : 'plus',
            () => {
                this.adding = !this.adding;
                this._renderBody();
            }, { primary: !this.adding, disabled: !this.adding && !model.canAddLayer });
        add.dataset.dskKey = 'layers.add';
        const head = el('div', 'dsk-inline');
        head.appendChild(add);
        list.appendChild(head);

        if (this.adding) {
            const picker = el('div', 'dsk-kinds');
            let group = null;
            for (const kind of DISC_LAYER_KINDS) {
                if (kind.group !== group) {
                    group = kind.group;
                    picker.appendChild(el('div', 'dsk-tiles-group', group));
                }
                const choice = el('button', 'dsk-kind');
                choice.type = 'button';
                choice.title = kind.description;
                choice.dataset.dskKey = `layers.add.${kind.id}`;
                choice.append(
                    this._layerIcon(createDiscLayer(kind.id, KIND_ICON_SAMPLES[kind.id] || {}), 34),
                    el('strong', '', kind.label));
                choice.onclick = () => {
                    this.adding = false;
                    const marks = KIND_STARTING_MARKS[kind.id];
                    model.addLayer(kind.id, marks ? { marks } : {});
                };
                picker.appendChild(choice);
            }
            list.appendChild(picker);
        }

        const rows = el('div', 'dsk-layers');
        rows.setAttribute('role', 'list');
        rows.setAttribute('aria-label', 'Layers, topmost first');
        for (let index = model.layers.length - 1; index >= 0; index--) {
            const layer = model.layers[index];
            const row = el('div', 'dsk-layer' + (index === model.selected ? ' active' : '')
                + (layer.hidden ? ' hidden-layer' : ''));
            // A row holds its own buttons, so it is a list item with a
            // "current" one rather than a listbox option, which may not.
            row.setAttribute('role', 'listitem');
            this._makeLayerDraggable(row, index);
            const pick = el('button', 'dsk-layer-pick');
            pick.type = 'button';
            pick.dataset.dskKey = `layer.${index}.pick`;
            pick.title = 'Select this layer to edit it';
            if (index === model.selected) pick.setAttribute('aria-current', 'true');
            pick.append(this._layerIcon(layer), el('span', 'dsk-layer-name', describeDiscLayer(layer)));
            // Where a layer sits is what tells three rings apart in the list.
            const placement = this._layerPlacement(layer);
            if (placement) pick.appendChild(el('span', 'dsk-layer-tags', placement));
            pick.onclick = () => model.select(index);
            row.appendChild(pick);
            const tools = el('div', 'dsk-layer-tools');
            const tool = (icon, label, onClick, disabled = false) => {
                const button = this._iconButton(icon, label, onClick);
                button.disabled = disabled;
                button.dataset.dskKey = `layer.${index}.${icon}`;
                tools.appendChild(button);
            };
            tool('arrowUp', 'Bring forward', () => model.moveLayer(index, index + 1),
                index === model.layers.length - 1);
            tool('arrowDown', 'Send back', () => model.moveLayer(index, index - 1), index === 0);
            tool(layer.hidden ? 'visibilityOff' : 'visibility',
                layer.hidden ? 'Show layer' : 'Hide layer', () => model.toggleLayer(index));
            tool('copy', 'Duplicate layer', () => model.duplicateLayer(index), !model.canAddLayer);
            tool('delete', 'Delete layer', () => model.removeLayer(index));
            row.appendChild(tools);
            rows.appendChild(row);
        }
        if (!model.layers.length) {
            rows.appendChild(el('div', 'dsk-help', 'No layers yet. Add one to begin.'));
        }
        list.appendChild(rows);

        const stored = model.selectedLayer;
        if (!stored) return;
        const index = model.selected;
        const layer = resolveDiscLayer(stored);
        const kind = getDiscLayerKind(stored.kind);
        const update = (patch, options) => model.updateLayer(index, patch, options);
        const controlsFor = (title, description, params) => {
            const visible = params.filter((definition) => !definition.when || definition.when(layer));
            if (!visible.length) return;
            const section = this._section(title, description);
            const grid = this._grid(section);
            for (const definition of visible) {
                const control = this._control(definition, layer[definition.key],
                    `layer.${index}.${definition.key}`, {
                        preview: (value) => update({ [definition.key]: value }, { preview: true }),
                        commit: (value) => update({ [definition.key]: value }),
                        values: layer
                    });
                if (definition.type === 'marks') control.classList.add('dsk-span');
                grid.appendChild(control);
            }
        };
        controlsFor(`${kind.label} shape`, kind.description, kind.params);
        const common = (groupName) => DISC_LAYER_COMMON.filter(
            (definition) => definition.group === groupName && definition.key !== 'hidden');
        controlsFor('Look', '', common('Look'));
        controlsFor('Motion', 'Spin is relative to the disc speed on the Motion tab.', common('Motion'));
        controlsFor('Space', 'Lift a layer off the face, lean it, or send it around the disc.',
            common('Space'));
    }

    // --- Body: shell and marker ---

    _renderShell() {
        const model = this.model;
        const shellSection = this._section('Shell',
            'The physical body under the light: its outline, thickness, rim, and face.');
        this._classicNote(shellSection,
            'Changing the shell opens your classic disc as layers. It keeps its look.');
        this._recordControls(shellSection, DISC_SHELL_PARAMS, resolveDiscShell(model.design),
            'shell', (patch, options) => model.updateShell(patch, options),
            { none: { edge: 'None' } });
        const body = this._grid(shellSection);
        body.appendChild(this._colorControl('Shell color', model.disc.body, 'classic.body',
            (value) => model.updateClassic({ body: value }, { preview: true }),
            (value) => model.updateClassic({ body: value })));

        const markerSection = this._section('Facing marker',
            'The one mark that does not turn: it shows which way you are facing.');
        this._recordControls(markerSection, DISC_MARKER_PARAMS, resolveDiscMarker(model.design),
            'marker', (patch, options) => model.updateMarker(patch, options));
        const marker = this._grid(markerSection);
        marker.appendChild(this._colorControl('Marker color', model.disc.marker, 'classic.marker',
            (value) => model.updateClassic({ marker: value }, { preview: true }),
            (value) => model.updateClassic({ marker: value })));
        marker.appendChild(this._numberControl(
            { label: 'Marker opacity', min: 0, max: 100, step: 1, integer: true, unit: '%' },
            model.disc.markerAlpha, 'classic.markerAlpha',
            (markerAlpha) => model.updateClassic({ markerAlpha }, { preview: true }),
            (markerAlpha) => model.updateClassic({ markerAlpha })));
    }

    // --- Colors ---

    _renderColors() {
        const model = this.model;
        const identity = this._section('Identity glow',
            'Your primary light and your public profile color — the same one beside your ' +
            'name everywhere else in Grid. Transparency thins the luminous layers, not the shell.');
        const current = splitSerializedColor(model.color, '#6366f1');
        const identityGrid = this._grid(identity);
        identityGrid.appendChild(this._colorControl('Identity glow', current.rgb, 'color.rgb',
            (value) => model.setColor(serializeColor(value, current.alpha), { preview: true }),
            (value) => model.setColor(serializeColor(value, current.alpha)), {
                auto: {
                    label: 'From key',
                    title: 'Back to the color derived from your public key',
                    active: false,
                    onClick: () => {
                        const derived = this.grid.modules.get('core.crypto')?.api
                            ?.generateColorFromKey?.(model.seed);
                        if (derived) {
                            model.setColor(serializeColor(
                                splitSerializedColor(derived, '#6366f1').rgb, current.alpha));
                        }
                    }
                }
            }));
        identityGrid.appendChild(this._numberControl(
            { label: 'Glow opacity', min: 0, max: 100, step: 1, integer: true, unit: '%' },
            Math.round(current.alpha * 100), 'color.alpha',
            (percent) => model.setColor(serializeColor(current.rgb, percent / 100), { preview: true }),
            (percent) => model.setColor(serializeColor(current.rgb, percent / 100))));

        const second = this._section('Secondary glow',
            'The supporting light. Layers set to "Secondary glow" take it.');
        const derivedAccent = normalizeAvatarDisc({ ...model.disc, accent: null }, model.color).accent;
        this._grid(second).appendChild(this._colorControl(
            'Secondary glow', model.disc.accent, 'classic.accent',
            (value) => model.updateClassic({ accent: value }, { preview: true }),
            (value) => model.updateClassic({ accent: value }), {
                auto: {
                    label: 'Match identity',
                    title: 'Derive it from your identity glow',
                    active: model.disc.accent === derivedAccent,
                    onClick: () => model.updateClassic({ accent: null })
                }
            }));

        const palette = this._section('Palette',
            'Four more colors for your layers. Left on Auto, a slot follows your identity ' +
            'glow, so recoloring yourself carries the whole disc with it.');
        this._classicNote(palette,
            'Classic discs use two colors. Setting a palette color opens yours as layers.');
        const paletteGrid = this._grid(palette);
        for (let slot = 0; slot < DISC_PALETTE_SLOTS; slot++) {
            const role = `c${slot + 1}`;
            const authored = model.design?.palette?.[slot] || null;
            paletteGrid.appendChild(this._colorControl(
                DISC_COLOR_ROLE_LABELS[role], this.colors[role], `palette.${slot}`,
                (value) => model.setPalette(slot, value, { preview: true }),
                (value) => model.setPalette(slot, value), {
                    auto: {
                        label: 'Auto',
                        title: 'Follow your identity glow',
                        active: !authored,
                        onClick: () => model.setPalette(slot, null)
                    }
                }));
        }
    }

    // --- Effects ---

    _renderEffects() {
        const model = this.model;
        const section = this._section(
            `Ambient effects (${model.isComposed ? model.effects.length : 0}/${MAX_DISC_DESIGN_EFFECTS})`,
            'Volumes of light around the whole disc. They run on their own clock, so a ' +
            'still pattern under a live effect is a valid combination.');
        if (!model.isComposed) {
            this._classicNote(section,
                'A classic disc runs one effect. Stacking several, or coloring one, opens ' +
                'yours as layers.');
            const chips = el('div', 'dsk-chips');
            for (const effect of AVATAR_DISC_EFFECTS) {
                const chip = el('button',
                    'dsk-chip' + (effect.id === model.disc.effect ? ' active' : ''), effect.label);
                chip.type = 'button';
                chip.title = effect.description;
                chip.dataset.dskKey = `classic.effect.${effect.id}`;
                chip.onclick = () => model.updateClassic({ effect: effect.id, glow: effect.glow });
                chips.appendChild(chip);
            }
            section.appendChild(chips);
            if (model.disc.effect !== 'none') {
                this._grid(section).appendChild(this._numberControl(
                    { label: 'Intensity', min: 0, max: 100, step: 1, integer: true, unit: '%' },
                    model.disc.glow, 'classic.glow',
                    (glow) => model.updateClassic({ glow }, { preview: true }),
                    (glow) => model.updateClassic({ glow })));
            }
            const stack = el('div', 'dsk-inline');
            stack.appendChild(this._button('Stack more effects', 'layers', () => {
                model.convertToLayers();
            }, { title: 'Open this disc as layers so it can run up to three effects' }));
            section.appendChild(stack);
            return;
        }

        model.effects.forEach((entry, index) => {
            const definition = getDiscDesignEffect(entry.id);
            const card = el('div', 'dsk-card');
            const head = el('div', 'dsk-card-head');
            head.appendChild(el('strong', '', definition.label));
            head.appendChild(el('span', 'dsk-help', definition.description));
            const remove = this._iconButton('close', `Remove ${definition.label}`,
                () => model.removeEffect(index));
            remove.dataset.dskKey = `effect.${index}.remove`;
            head.appendChild(remove);
            card.appendChild(head);
            const grid = el('div', 'dsk-grid');
            grid.appendChild(this._numberControl(
                { label: 'Intensity', min: 0, max: 100, step: 1, integer: true, unit: '%' },
                entry.glow, `effect.${index}.glow`,
                (glow) => model.updateEffect(index, { glow }, { preview: true }),
                (glow) => model.updateEffect(index, { glow })));
            if (!['pulse', 'flicker'].includes(entry.id)) {
                grid.appendChild(this._roleControl({ label: 'Color' }, entry.role || null,
                    `effect.${index}.role`, (role) => model.updateEffect(index, { role }), 'Auto'));
            }
            card.appendChild(grid);
            section.appendChild(card);
        });
        if (!model.effects.length) {
            section.appendChild(el('div', 'dsk-help', 'No effects. Add up to three below.'));
        }

        const available = DISC_DESIGN_EFFECTS.filter(
            (effect) => !model.effects.some((entry) => entry.id === effect.id));
        const adder = this._section('Add an effect', model.canAddEffect ? ''
            : 'Three effects is the limit. Remove one to add another.');
        const chips = el('div', 'dsk-chips');
        for (const effect of available) {
            const chip = el('button', 'dsk-chip', effect.label);
            chip.type = 'button';
            chip.title = effect.description;
            chip.disabled = !model.canAddEffect;
            chip.dataset.dskKey = `effect.add.${effect.id}`;
            chip.onclick = () => model.addEffect(effect.id);
            chips.appendChild(chip);
        }
        adder.appendChild(chips);
    }

    // --- Motion ---

    _renderMotion() {
        const model = this.model;
        const disc = model.disc;
        const section = this._section('Motion',
            'How fast the whole disc moves, and in what manner. Each layer turns at its ' +
            'own rate relative to this speed' +
            (model.isComposed ? ', and may take a manner of its own on the Layers tab.' : '.'));
        const grid = this._grid(section);
        grid.appendChild(this._numberControl(
            { label: 'Speed', min: 0, max: 100, step: 1, integer: true, unit: '%' },
            disc.motion, 'classic.motion',
            (motion) => model.updateClassic({ motion }, { preview: true }),
            (motion) => model.updateClassic({ motion })));
        grid.appendChild(this._numberControl(
            { label: 'Hover', min: 0, max: 100, step: 1, integer: true, unit: '%',
                hint: 'How far the disc breathes up and down. 0 holds it perfectly still.' },
            disc.bob, 'classic.bob',
            (bob) => model.updateClassic({ bob }, { preview: true }),
            (bob) => model.updateClassic({ bob })));

        const manner = this._section('Manner', 'The way the turning layers move.');
        const chips = el('div', 'dsk-chips');
        for (const style of AVATAR_DISC_MOTION_STYLES) {
            const chip = el('button',
                'dsk-chip' + (style.id === disc.motionStyle ? ' active' : ''), style.label);
            chip.type = 'button';
            chip.title = style.description;
            chip.disabled = disc.motion === 0;
            chip.dataset.dskKey = `classic.motionStyle.${style.id}`;
            chip.onclick = () => model.updateClassic({ motionStyle: style.id });
            chips.appendChild(chip);
        }
        manner.appendChild(chips);
        const direction = el('div', 'dsk-inline');
        const reverse = this._button(disc.reverse ? 'Reversed' : 'Forward', 'rotate',
            () => model.updateClassic({ reverse: !disc.reverse }), {
                title: disc.reverse ? 'Every layer turns the other way; click to restore'
                    : 'Click to turn every layer the other way',
                disabled: disc.motion === 0
            });
        reverse.dataset.dskKey = 'classic.reverse';
        direction.appendChild(reverse);
        manner.appendChild(direction);
    }

    // --- Library ---

    _renderLibrary() {
        const model = this.model;
        const storage = this.grid.storage;

        const saved = this._section('Saved discs',
            'Keep a disc you like and come back to it. Saved discs stay on this device ' +
            'and are only published when you apply one.');
        const saveLine = el('div', 'dsk-inline');
        const name = el('input', 'cyb-input dsk-text');
        name.type = 'text';
        name.maxLength = 32;
        name.placeholder = 'Name this disc…';
        name.setAttribute('aria-label', 'Name for the saved disc');
        name.dataset.dskKey = 'library.name';
        const save = this._button('Save draft', 'save', () => {
            if (!saveDiscPreset(storage, name.value, model.publishable)) {
                this._say('Give the disc a name first.', 'error');
                return;
            }
            this._say(`Saved “${name.value.trim().slice(0, 32)}”.`);
            this._renderBody();
        });
        save.dataset.dskKey = 'library.save';
        name.addEventListener('keydown', (event) => {
            if (event.key === 'Enter') save.onclick();
        });
        saveLine.append(name, save);
        saved.appendChild(saveLine);

        const presets = readDiscPresets(storage);
        const list = el('div', 'dsk-presets');
        for (const preset of presets) {
            const entry = el('div', 'dsk-preset');
            const load = el('button', 'dsk-preset-load');
            load.type = 'button';
            load.title = `Load “${preset.name}” into the draft`;
            const label = el('span', 'dsk-preset-name', preset.name);
            const kind = el('span', 'dsk-badge' + (preset.disc.design ? '' : ' dsk-badge-legacy'),
                preset.disc.design ? 'Custom' : 'Classic');
            load.append(this._thumb(preset.disc, 40), label, kind);
            load.onclick = () => model.setDisc({ ...preset.disc });
            const remove = this._iconButton('close', `Forget “${preset.name}”`, () => {
                deleteDiscPreset(storage, preset.name);
                this._renderBody();
            });
            entry.append(load, remove);
            list.appendChild(entry);
        }
        if (!presets.length) list.appendChild(el('div', 'dsk-help', 'Nothing saved yet.'));
        else if (presets.length >= MAX_DISC_PRESETS) {
            list.appendChild(el('div', 'dsk-help',
                `The library holds ${MAX_DISC_PRESETS} discs; saving another drops the oldest.`));
        }
        saved.appendChild(list);

        const share = this._section('Share',
            'A disc code is the draft as text. It carries the design, not your identity ' +
            'color: whoever loads it wears it in their own.');
        const shareLine = el('div', 'dsk-inline');
        shareLine.append(
            this._button('Copy disc code', 'clipboardCopy', () => this._copyCode()),
            this._button('Download', 'download', () => this._downloadCode())
        );
        share.appendChild(shareLine);
        const paste = el('textarea', 'cyb-input cyb-textarea dsk-code');
        paste.rows = 3;
        paste.placeholder = 'Paste a disc code here…';
        paste.setAttribute('aria-label', 'Disc code to load');
        paste.dataset.dskKey = 'library.code';
        share.appendChild(paste);
        const loadLine = el('div', 'dsk-inline');
        const file = el('input', 'dsk-file');
        file.type = 'file';
        file.accept = '.json,application/json,text/plain';
        file.hidden = true;
        file.onchange = async () => {
            const [picked] = file.files || [];
            file.value = '';
            if (!picked) return;
            // A disc code is a few kilobytes; do not read something that
            // obviously is not one.
            if (picked.size > 64 * 1024) {
                this._say('That file is too large to be a disc.', 'error');
                return;
            }
            this._importCode(await picked.text());
        };
        loadLine.append(
            this._button('Load pasted code', 'paste', () => this._importCode(paste.value)),
            this._button('Load from file…', 'upload', () => file.click()),
            file
        );
        share.appendChild(loadLine);

        if (model.isComposed) {
            const compatibility = this._section('Older versions of Grid',
                'A build from before composed discs cannot draw this design. It reads the ' +
                'classic fields that travel with it and shows this pattern instead, in ' +
                'your colors.', 'Legacy');
            const fallback = toClassicAvatarDisc(model.publishable);
            const line = el('div', 'dsk-inline');
            line.appendChild(this._thumb(normalizeAvatarDisc(fallback, model.color), 64));
            const select = el('select', 'cyb-input dsk-select');
            select.setAttribute('aria-label', 'Classic pattern shown to older versions');
            select.dataset.dskKey = 'classic.style';
            for (const style of AVATAR_DISC_STYLES) {
                const option = el('option', '', style.label);
                option.value = style.id;
                select.appendChild(option);
            }
            select.value = model.disc.style;
            select.onchange = () => {
                const style = getAvatarDiscStyle(select.value);
                model.updateClassic({ style: style.id, detail: style.detail });
            };
            line.appendChild(select);
            compatibility.appendChild(line);
            const marks = buildAvatarDiscLayers(normalizeAvatarDisc(fallback, model.color),
                { seed: model.seed }).length;
            compatibility.appendChild(el('p', 'dsk-help',
                `${getAvatarDiscStyle(model.disc.style).label}, ${marks} tracks` +
                (fallback.effect !== 'none' ? `, with ${fallback.effect}` : '') + '.'));
        }
    }

    _importCode(text) {
        const error = this.model.importText(text);
        if (error) this._say(error, 'error');
        else this._say('Loaded into the draft. Apply it to wear it.');
    }

    async _copyCode() {
        const text = this.model.exportText();
        try {
            await navigator.clipboard.writeText(text);
            this._say('Disc code copied.');
        } catch {
            // No clipboard permission: put the code where it can be copied by hand.
            const box = this.body.querySelector('.dsk-code');
            if (box) {
                box.value = text;
                box.focus();
                box.select();
            }
            this._say('Copy the code from the box below.', 'error');
        }
    }

    _downloadCode() {
        const blob = new Blob([this.model.exportText()], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = 'identity-disk.griddisc.json';
        link.click();
        URL.revokeObjectURL(url);
        this._say('Disc code downloaded.');
    }
}

const DISC_BUILDER_STYLES = `
    .dsk-root {
        display: flex;
        height: 100%;
        min-height: 0;
        color: rgba(255,255,255,0.82);
        font: 12px/1.45 'Inter', system-ui, sans-serif;
    }
    .dsk-root.dsk-narrow { flex-direction: column; }
    .dsk-stage {
        display: flex;
        flex: 1 1 44%;
        flex-direction: column;
        min-width: 240px;
        min-height: 0;
        border-right: 1px solid rgba(255,255,255,0.08);
        background:
            radial-gradient(ellipse at 50% 42%, rgba(99,102,241,0.2), rgba(10,11,22,0) 64%),
            #0a0b16;
    }
    .dsk-narrow .dsk-stage {
        flex: 0 0 auto;
        border-right: 0;
        border-bottom: 1px solid rgba(255,255,255,0.08);
    }
    .dsk-viewport { position: relative; flex: 1; min-height: 170px; overflow: hidden; }
    .dsk-narrow .dsk-viewport { flex: 0 0 210px; }
    .dsk-canvas {
        position: absolute;
        inset: 0;
        display: block;
        width: 100%;
        height: 100%;
        cursor: grab;
        touch-action: none;
        outline: none;
    }
    .dsk-canvas:active { cursor: grabbing; }
    .dsk-fallback {
        position: absolute;
        inset: 0;
        display: flex;
        align-items: center;
        justify-content: center;
    }
    .dsk-fallback[hidden] { display: none; }
    .dsk-fallback svg { width: min(78%, 320px); height: auto; }
    .dsk-viewport-hint {
        position: absolute;
        right: 10px;
        bottom: 8px;
        z-index: 1;
        color: rgba(255,255,255,0.3);
        font-size: 10px;
        letter-spacing: 0.04em;
        pointer-events: none;
    }
    .dsk-stagebar {
        display: flex;
        flex-wrap: wrap;
        gap: 6px 12px;
        justify-content: space-between;
        padding: 8px 12px 0;
    }
    .dsk-stagebar[hidden] { display: none; }
    .dsk-status { padding: 8px 12px 0; }
    .dsk-status-line {
        color: rgba(165,243,252,0.78);
        font: 10px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace;
        letter-spacing: 0.02em;
    }
    .dsk-status-state { margin-top: 2px; color: rgba(255,255,255,0.45); font-size: 11px; }
    .dsk-status-state.dirty { color: #fcd34d; }
    .dsk-status-state.error { color: #fca5a5; }
    .dsk-status-warn {
        margin-top: 4px;
        padding: 5px 8px;
        border: 1px solid rgba(251,191,36,0.4);
        border-radius: 6px;
        background: rgba(251,191,36,0.08);
        color: #fde68a;
        font-size: 10px;
    }
    .dsk-actions { display: flex; gap: 6px; align-items: center; padding: 10px 12px 12px; }
    .dsk-actions-spacer { flex: 1; }
    .dsk-apply { font-weight: 600; }
    .dsk-icon-button { display: inline-flex; align-items: center; justify-content: center; }

    .dsk-panel { display: flex; flex: 1 1 56%; flex-direction: column; min-width: 0; min-height: 0; }
    .dsk-tabs {
        display: flex;
        flex-shrink: 0;
        gap: 4px;
        overflow-x: auto;
        padding: 10px 12px 6px;
        border-bottom: 1px solid rgba(255,255,255,0.1);
        scrollbar-width: thin;
    }
    .dsk-tab {
        flex: 0 0 auto;
        padding: 5px 11px;
        border: 1px solid transparent;
        border-radius: 7px;
        background: none;
        color: rgba(255,255,255,0.6);
        cursor: pointer;
        font: inherit;
        font-size: 12px;
        white-space: nowrap;
    }
    .dsk-tab:hover { color: #fff; background: rgba(255,255,255,0.06); }
    .dsk-tab:focus-visible { outline: 2px solid #6366f1; outline-offset: 1px; }
    .dsk-tab.active {
        border-color: rgba(99,102,241,0.65);
        background: rgba(99,102,241,0.24);
        color: #e0e7ff;
    }
    .dsk-body {
        flex: 1;
        min-height: 0;
        overflow-y: auto;
        padding: 4px 14px 18px;
        scrollbar-width: thin;
    }

    .dsk-section { padding-top: 14px; }
    .dsk-section-head { display: flex; align-items: center; gap: 8px; }
    .dsk-section-title {
        margin: 0;
        color: rgba(255,255,255,0.5);
        font-size: 11px;
        font-weight: 600;
        letter-spacing: 0.1em;
        text-transform: uppercase;
    }
    .dsk-badge {
        padding: 1px 7px;
        border: 1px solid rgba(103,232,249,0.45);
        border-radius: 999px;
        color: #a5f3fc;
        font-size: 9px;
        letter-spacing: 0.08em;
        text-transform: uppercase;
    }
    .dsk-badge-legacy {
        border-color: rgba(255,255,255,0.22);
        color: rgba(255,255,255,0.55);
    }
    .dsk-help { margin: 5px 0 9px; color: rgba(255,255,255,0.46); font-size: 11px; line-height: 1.5; }
    .dsk-note {
        display: flex;
        gap: 10px;
        align-items: center;
        margin: 8px 0;
        padding: 8px 10px;
        border: 1px solid rgba(99,102,241,0.32);
        border-radius: 8px;
        background: rgba(99,102,241,0.08);
        color: rgba(224,231,255,0.86);
        font-size: 11px;
        line-height: 1.5;
    }
    .dsk-note > span { flex: 1; }
    .dsk-inline { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; margin: 8px 0 2px; }
    .dsk-inline .dsk-text { flex: 1; min-width: 120px; }

    .dsk-tiles,
    .dsk-kinds {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(78px, 1fr));
        gap: 6px;
    }
    .dsk-tiles-group {
        grid-column: 1 / -1;
        margin-top: 4px;
        color: rgba(255,255,255,0.32);
        font-size: 9px;
        letter-spacing: 0.14em;
        text-transform: uppercase;
    }
    .dsk-tiles-group:first-child { margin-top: 0; }
    .dsk-tile,
    .dsk-kind {
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 3px;
        min-width: 0;
        padding: 6px 4px;
        border: 1px solid rgba(255,255,255,0.11);
        border-radius: 8px;
        background: rgba(255,255,255,0.035);
        color: rgba(255,255,255,0.75);
        cursor: pointer;
        font: inherit;
    }
    .dsk-tile strong,
    .dsk-kind strong {
        overflow: hidden;
        max-width: 100%;
        color: #f8fafc;
        font-size: 10px;
        font-weight: 600;
        text-overflow: ellipsis;
        white-space: nowrap;
    }
    .dsk-tile:hover, .dsk-tile:focus-visible,
    .dsk-kind:hover, .dsk-kind:focus-visible {
        border-color: rgba(129,140,248,0.6);
        background: rgba(99,102,241,0.13);
        outline: none;
    }
    .dsk-tile.active {
        border-color: rgba(103,232,249,0.75);
        box-shadow: inset 0 0 18px rgba(34,211,238,0.1);
    }
    .dsk-thumb { display: inline-flex; flex-shrink: 0; align-items: center; justify-content: center; }
    .dsk-thumb svg { display: block; }

    .dsk-chips { display: flex; flex-wrap: wrap; gap: 5px; }
    .dsk-chip {
        padding: 4px 10px;
        border: 1px solid rgba(255,255,255,0.14);
        border-radius: 999px;
        background: rgba(255,255,255,0.04);
        color: rgba(255,255,255,0.72);
        cursor: pointer;
        font: inherit;
        font-size: 11px;
    }
    .dsk-chip:hover:not(:disabled), .dsk-chip:focus-visible {
        border-color: rgba(129,140,248,0.6);
        background: rgba(99,102,241,0.15);
        color: #fff;
        outline: none;
    }
    .dsk-chip.active {
        border-color: rgba(103,232,249,0.72);
        background: rgba(34,211,238,0.16);
        color: #cffafe;
    }
    .dsk-chip:disabled { opacity: 0.35; cursor: default; }

    .dsk-grid {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(168px, 1fr));
        gap: 12px 14px;
        margin-top: 8px;
    }
    .dsk-span { grid-column: 1 / -1; }
    .dsk-control { display: flex; min-width: 0; flex-direction: column; gap: 5px; }
    .dsk-control-inline { flex-direction: row; align-items: center; gap: 7px; }
    .dsk-control-head { display: flex; gap: 6px; align-items: center; min-height: 22px; }
    .dsk-control-label { flex: 1; min-width: 0; color: rgba(255,255,255,0.62); font-size: 11px; }
    .dsk-unit {
        color: rgba(255,255,255,0.34);
        font: 9px ui-monospace, SFMono-Regular, Menlo, monospace;
    }
    .dsk-number {
        width: 58px;
        padding: 2px 5px;
        border: 1px solid rgba(255,255,255,0.16);
        border-radius: 5px;
        background: rgba(255,255,255,0.05);
        color: #fff;
        font: 11px ui-monospace, SFMono-Regular, Menlo, monospace;
        text-align: right;
    }
    .dsk-number:focus { outline: none; border-color: rgba(99,102,241,0.7); }
    .dsk-range { width: 100%; margin: 0; accent-color: #67e8f9; }
    .dsk-check { width: 15px; height: 15px; margin: 0; accent-color: #67e8f9; }
    .dsk-select { width: 100%; padding: 4px 8px; font-size: 12px; }
    .dsk-select option { background: #1a1b2c; color: #fff; }
    .dsk-text { font-size: 12px; }
    .dsk-roles { display: flex; flex-wrap: wrap; gap: 5px; }
    .dsk-role {
        width: 24px;
        height: 24px;
        padding: 0;
        border: 2px solid rgba(255,255,255,0.14);
        border-radius: 6px;
        cursor: pointer;
    }
    .dsk-role-none {
        width: auto;
        padding: 0 8px;
        background: rgba(255,255,255,0.05);
        color: rgba(255,255,255,0.7);
        font: inherit;
        font-size: 10px;
    }
    .dsk-role:hover, .dsk-role:focus-visible { transform: scale(1.1); outline: none; }
    .dsk-role.active { border-color: #fff; box-shadow: 0 0 0 2px rgba(99,102,241,0.75); }
    .dsk-color-line { display: flex; gap: 6px; align-items: center; }
    .dsk-color {
        flex: 1;
        min-width: 44px;
        height: 28px;
        padding: 0;
        border: 1px solid rgba(255,255,255,0.2);
        border-radius: 6px;
        background: transparent;
        cursor: pointer;
    }

    .dsk-layers { display: flex; flex-direction: column; gap: 4px; margin-top: 8px; }
    .dsk-layer {
        display: flex;
        align-items: center;
        border: 1px solid rgba(255,255,255,0.1);
        border-radius: 8px;
        background: rgba(255,255,255,0.03);
    }
    .dsk-layer:hover { border-color: rgba(129,140,248,0.5); }
    .dsk-layer.active {
        border-color: rgba(103,232,249,0.72);
        background: rgba(34,211,238,0.1);
    }
    .dsk-layer.hidden-layer .dsk-layer-pick { opacity: 0.45; }
    .dsk-layer[draggable="true"] { cursor: grab; }
    .dsk-layer.dsk-dragging { opacity: 0.4; }
    .dsk-layer.dsk-drop-above { box-shadow: 0 -2px 0 #67e8f9; }
    .dsk-layer.dsk-drop-below { box-shadow: 0 2px 0 #67e8f9; }
    .dsk-layer-pick {
        display: flex;
        flex: 1;
        gap: 9px;
        align-items: center;
        min-width: 0;
        padding: 5px 8px;
        border: 0;
        background: none;
        color: rgba(255,255,255,0.86);
        cursor: pointer;
        font: inherit;
        text-align: left;
    }
    .dsk-layer-pick:focus-visible { outline: 2px solid #6366f1; outline-offset: -2px; border-radius: 7px; }
    .dsk-layer-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .dsk-layer-tags {
        flex-shrink: 0;
        color: rgba(165,243,252,0.6);
        font-size: 10px;
        white-space: nowrap;
    }
    .dsk-layer-icon {
        display: inline-flex;
        flex-shrink: 0;
        border-radius: 50%;
        background: #090b18;
    }
    .dsk-layer-icon svg { display: block; }
    .dsk-layer-tools { display: flex; gap: 2px; padding-right: 5px; }
    .dsk-layer-tools .cyb-btn { border-color: transparent; background: none; padding: 3px 5px; }
    .dsk-layer-tools .cyb-btn:hover:not(:disabled) { background: rgba(255,255,255,0.12); }

    .dsk-marks-table { display: grid; gap: 4px; align-items: center; }
    .dsk-marks-head { color: rgba(255,255,255,0.4); font-size: 9px; text-transform: uppercase; }
    .dsk-marks-cell { min-width: 0; padding: 3px 5px; font: 11px ui-monospace, Menlo, monospace; }
    .dsk-marks-remove { padding: 2px 4px; }

    .dsk-card {
        margin-top: 8px;
        padding: 9px 10px 11px;
        border: 1px solid rgba(255,255,255,0.11);
        border-radius: 9px;
        background: rgba(255,255,255,0.03);
    }
    .dsk-card-head { display: flex; gap: 8px; align-items: center; }
    .dsk-card-head strong { color: #f8fafc; font-size: 12px; }
    .dsk-card-head .dsk-help { flex: 1; margin: 0; }
    .dsk-card .dsk-grid { margin-top: 6px; }

    .dsk-presets { display: flex; flex-direction: column; gap: 5px; margin-top: 8px; }
    .dsk-preset {
        display: flex;
        align-items: stretch;
        overflow: hidden;
        border: 1px solid rgba(255,255,255,0.12);
        border-radius: 8px;
        background: rgba(255,255,255,0.035);
    }
    .dsk-preset:hover { border-color: rgba(129,140,248,0.55); }
    .dsk-preset-load {
        display: flex;
        flex: 1;
        gap: 9px;
        align-items: center;
        min-width: 0;
        padding: 3px 8px;
        border: 0;
        background: none;
        color: rgba(255,255,255,0.86);
        cursor: pointer;
        font: inherit;
        text-align: left;
    }
    .dsk-preset-name { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .dsk-preset > .cyb-btn { border: 0; border-left: 1px solid rgba(255,255,255,0.1); border-radius: 0; background: none; }
    .dsk-preset > .cyb-btn:hover { background: rgba(248,113,113,0.2); color: #fecaca; }
    .dsk-code { width: 100%; box-sizing: border-box; font: 11px ui-monospace, Menlo, monospace; }
`;
