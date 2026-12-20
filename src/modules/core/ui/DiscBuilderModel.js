// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import {
    isComposedAvatarDisc,
    normalizeAvatarDisc,
    toClassicAvatarDisc
} from '../../../core/avatarDisc.js';
import {
    DISC_PALETTE_SLOTS,
    MAX_DISC_DESIGN_EFFECTS,
    MAX_DISC_DESIGN_LAYERS,
    createDiscLayer,
    getDiscDesignEffect,
    getDiscLayerKind,
    resolveDiscLayer
} from '../../../core/avatarDiscDesign.js';
import {
    discDesignFromClassic,
    syncClassicFallback
} from '../../../core/avatarDiscTemplates.js';
import { splitSerializedColor } from '../../../core/color.js';

export const DISC_SHARE_FORMAT = 'grid-identity-disc';
export const DISC_SHARE_VERSION = 1;

// A share code is a single disc; anything this large is not one.
const MAX_IMPORT_CHARS = 64 * 1024;
const MAX_HISTORY = 100;

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * The Identity Disk Builder's working copy.
 *
 * The builder edits a DRAFT. Nothing reaches the profile — and so nothing is
 * broadcast — until the draft is applied, which is what lets someone drag
 * forty sliders without their peers watching the disc flicker through every
 * intermediate state. The model owns that draft, its undo history, and every
 * edit the window can make; it has no DOM, so all of it is testable.
 *
 * Every write goes through `normalizeAvatarDisc`, so the draft is always a
 * disc the rest of Grid would accept, and the controls can read back exactly
 * what was kept.
 */
export class DiscBuilderModel {
    constructor({ disc = null, color = '#6366f1', seed = '' } = {}) {
        this.seed = String(seed || '');
        this._color = splitSerializedColor(color, '#6366f1').serialized;
        this._disc = normalizeAvatarDisc(disc, this._color);
        this._applied = { disc: this._disc, color: this._color };
        this._undo = [];
        this._redo = [];
        this._gesture = null;
        this._selected = isComposedAvatarDisc(this._disc) && this._disc.design.layers.length
            ? this._disc.design.layers.length - 1 : -1;
        this._listeners = new Set();
    }

    // --- Reading ---

    get disc() { return this._disc; }
    get color() { return this._color; }
    get design() { return isComposedAvatarDisc(this._disc) ? this._disc.design : null; }
    get isComposed() { return isComposedAvatarDisc(this._disc); }
    get layers() { return this.design?.layers || []; }
    get selected() { return this._selected; }
    get selectedLayer() { return this.layers[this._selected] || null; }
    get canUndo() { return this._undo.length > 0; }
    get canRedo() { return this._redo.length > 0; }
    get applied() { return this._applied; }

    /** True when the draft is not what the profile currently holds. */
    get dirty() {
        return this._color !== this._applied.color || !same(this._disc, this._applied.disc);
    }

    /**
     * The disc as it should be written to the profile: the draft with its
     * classic fallback brought up to date.
     */
    get publishable() { return syncClassicFallback(this._disc); }

    /**
     * Bring the draft's classic fallback up to date and return the disc to
     * publish. Not a history step: the fallback follows the design, and
     * undoing it would only un-follow it.
     */
    settleForPublish() {
        this._gesture = null;
        this._disc = this.publishable;
        return this._disc;
    }

    on(listener) {
        this._listeners.add(listener);
        return () => this._listeners.delete(listener);
    }

    _emit(reason) {
        for (const listener of [...this._listeners]) {
            try {
                listener(reason);
            } catch (error) {
                console.error('[DiscBuilder] Listener failed:', error);
            }
        }
    }

    // --- History ---

    _snapshot() {
        return { disc: this._disc, color: this._color, selected: this._selected };
    }

    _restore(snapshot) {
        this._disc = snapshot.disc;
        this._color = snapshot.color;
        this._selected = this._clampSelection(snapshot.selected);
    }

    _clampSelection(index) {
        const count = this.layers.length;
        if (!count) return -1;
        return Math.min(count - 1, Math.max(0, Number.isInteger(index) ? index : count - 1));
    }

    /**
     * Write a new draft. `preview` is a control mid-gesture: the draft moves
     * but history does not, and the entry is recorded when the gesture
     * commits — so a whole slider drag is one undo step, from where the
     * slider started.
     */
    _write(disc, { preview = false, color = this._color, selected = this._selected } = {}) {
        const nextColor = splitSerializedColor(color, this._color).serialized;
        const next = normalizeAvatarDisc(disc, nextColor);
        const before = this._gesture || this._snapshot();
        if (preview) {
            this._gesture = before;
        } else {
            this._gesture = null;
        }
        const changed = nextColor !== this._color || !same(next, this._disc);
        const movedFromStart = nextColor !== before.color || !same(next, before.disc);
        this._disc = next;
        this._color = nextColor;
        this._selected = this._clampSelection(selected);
        if (!preview && movedFromStart) {
            this._undo.push(before);
            if (this._undo.length > MAX_HISTORY) this._undo.shift();
            this._redo.length = 0;
        }
        if (changed || !preview) this._emit(preview ? 'preview' : 'change');
        return changed;
    }

    undo() {
        if (!this._undo.length) return false;
        this._gesture = null;
        this._redo.push(this._snapshot());
        this._restore(this._undo.pop());
        this._emit('change');
        return true;
    }

    redo() {
        if (!this._redo.length) return false;
        this._gesture = null;
        this._undo.push(this._snapshot());
        this._restore(this._redo.pop());
        this._emit('change');
        return true;
    }

    // --- The profile ---

    /**
     * The profile now holds this disc and colour. Called after an apply, and
     * when the profile changed elsewhere while the draft was untouched.
     */
    markApplied(disc = this._disc, color = this._color) {
        this._applied = {
            disc: normalizeAvatarDisc(disc, color),
            color: splitSerializedColor(color, '#6366f1').serialized
        };
        this._emit('applied');
    }

    /**
     * Adopt a profile change made somewhere else. A clean draft follows it; a
     * dirty one keeps the user's work and only moves what "revert" returns to.
     */
    syncProfile(disc, color) {
        const wasDirty = this.dirty;
        this.markApplied(disc, color);
        if (wasDirty) return false;
        this._disc = this._applied.disc;
        this._color = this._applied.color;
        this._selected = this._clampSelection(this._selected);
        this._gesture = null;
        this._emit('change');
        return true;
    }

    revert() {
        return this._write(this._applied.disc, { color: this._applied.color });
    }

    // --- Whole-disc edits ---

    setDisc(disc, options = {}) {
        return this._write(disc, options);
    }

    setColor(color, options = {}) {
        return this._write(this._disc, { ...options, color });
    }

    /** Edit the fields classic and composed discs share: colours and motion. */
    updateClassic(patch, options = {}) {
        return this._write({ ...this._disc, ...patch }, options);
    }

    /**
     * Switch to a classic pattern. The design is dropped: a classic disc is
     * its thirteen scalars, and that is what makes it look the same on every
     * build that has ever drawn one.
     */
    setClassic(patch = {}, options = {}) {
        return this._write({ ...toClassicAvatarDisc(this._disc), ...patch },
            { ...options, selected: -1 });
    }

    /** Replace the design, keeping the colours and motion the disc already had. */
    setDesign(design, overrides = {}, options = {}) {
        const count = Array.isArray(design?.layers) ? design.layers.length : 0;
        return this._write({ ...toClassicAvatarDisc(this._disc), ...overrides, design },
            { selected: count - 1, ...options });
    }

    /** Open the current classic disc as layers it can be edited through. */
    convertToLayers() {
        if (this.isComposed) return false;
        return this.setDesign(discDesignFromClassic(this._disc, { seed: this.seed }));
    }

    /**
     * The design an edit should land in. A classic disc has none, so the
     * first edit that needs one works on the classic pattern opened as layers
     * — which looks the same — and both happen in a single history step.
     */
    _editableDesign() {
        return this.design || discDesignFromClassic(this._disc, { seed: this.seed });
    }

    _writeDesign(change, options = {}) {
        const design = this._editableDesign();
        const next = change({ ...design, layers: [...design.layers] });
        if (!next) return false;
        const { selected, ...rest } = options;
        return this._write({ ...this._disc, design: next },
            { ...rest, ...(selected === undefined ? {} : { selected }) });
    }

    // --- Layers ---

    select(index) {
        const next = this._clampSelection(index);
        if (next === this._selected) return false;
        this._selected = next;
        this._emit('select');
        return true;
    }

    get canAddLayer() { return this.layers.length < MAX_DISC_DESIGN_LAYERS; }

    addLayer(kind, overrides = {}) {
        if (!getDiscLayerKind(kind)) return false;
        const layer = createDiscLayer(kind, overrides);
        return this._writeDesign((design) => {
            if (design.layers.length >= MAX_DISC_DESIGN_LAYERS) return null;
            design.layers.push(layer);
            return design;
        }, { selected: MAX_DISC_DESIGN_LAYERS });
    }

    updateLayer(index, patch, options = {}) {
        const current = this.layers[index];
        if (!current) return false;
        return this._writeDesign((design) => {
            // Patch the RESOLVED layer: a field the stored form omitted at its
            // default (or because it did nothing) must still be there to keep
            // when a neighbouring field switches it back on.
            design.layers[index] = { ...resolveDiscLayer(current), ...patch, kind: current.kind };
            return design;
        }, options);
    }

    removeLayer(index) {
        if (!this.layers[index]) return false;
        return this._writeDesign((design) => {
            design.layers.splice(index, 1);
            return design;
        }, { selected: Math.max(0, index - 1) });
    }

    duplicateLayer(index) {
        const current = this.layers[index];
        if (!current || !this.canAddLayer) return false;
        return this._writeDesign((design) => {
            design.layers.splice(index + 1, 0, { ...current });
            return design;
        }, { selected: index + 1 });
    }

    moveLayer(from, to) {
        const count = this.layers.length;
        if (!this.layers[from]) return false;
        const target = Math.min(count - 1, Math.max(0, to));
        if (target === from) return false;
        return this._writeDesign((design) => {
            const [moved] = design.layers.splice(from, 1);
            design.layers.splice(target, 0, moved);
            return design;
        }, { selected: target });
    }

    toggleLayer(index) {
        const current = this.layers[index];
        if (!current) return false;
        return this.updateLayer(index, { hidden: !current.hidden });
    }

    // --- Shell, marker, palette, effects ---

    updateShell(patch, options = {}) {
        return this._writeDesign((design) => {
            design.shell = { ...(design.shell || {}), ...patch };
            return design;
        }, options);
    }

    updateMarker(patch, options = {}) {
        return this._writeDesign((design) => {
            design.marker = { ...(design.marker || {}), ...patch };
            return design;
        }, options);
    }

    /** Set a palette slot (0-based) to a colour, or to null to derive it again. */
    setPalette(slot, value, options = {}) {
        if (!(slot >= 0 && slot < DISC_PALETTE_SLOTS)) return false;
        return this._writeDesign((design) => {
            const palette = Array.from({ length: DISC_PALETTE_SLOTS },
                (_, index) => design.palette?.[index] ?? null);
            palette[slot] = value;
            design.palette = palette;
            return design;
        }, options);
    }

    get effects() { return this.design?.effects || []; }
    get canAddEffect() { return this.effects.length < MAX_DISC_DESIGN_EFFECTS; }

    addEffect(id) {
        const definition = getDiscDesignEffect(id);
        if (!definition || !this.canAddEffect) return false;
        if (this.effects.some((entry) => entry.id === id)) return false;
        return this._writeDesign((design) => {
            design.effects = [...(design.effects || []), { id, glow: definition.glow }];
            return design;
        });
    }

    updateEffect(index, patch, options = {}) {
        if (!this.effects[index]) return false;
        return this._writeDesign((design) => {
            design.effects = design.effects.map((entry, at) => {
                if (at !== index) return entry;
                const next = { ...entry, ...patch };
                // "Auto" colour is the absence of a role, not a role named null.
                if (next.role === null || next.role === undefined || next.role === '') delete next.role;
                return next;
            });
            return design;
        }, options);
    }

    removeEffect(index) {
        if (!this.effects[index]) return false;
        return this._writeDesign((design) => {
            design.effects = design.effects.filter((_, at) => at !== index);
            return design;
        });
    }

    // --- Sharing ---

    /**
     * The draft as text someone else can paste into their own builder. The
     * identity colour is deliberately not part of it: a shared disc is worn
     * in the colours of whoever wears it.
     */
    exportText() {
        return JSON.stringify({
            format: DISC_SHARE_FORMAT,
            version: DISC_SHARE_VERSION,
            disc: this.publishable
        });
    }

    /**
     * Load a shared disc into the draft. Accepts a share envelope or a bare
     * disc, and returns an error message instead of throwing: this text came
     * from a clipboard, and "that was not a disc" is an ordinary outcome.
     */
    importText(text) {
        if (typeof text !== 'string' || !text.trim()) return 'Paste a disc code first.';
        if (text.length > MAX_IMPORT_CHARS) return 'That is too large to be a disc.';
        let parsed;
        try {
            parsed = JSON.parse(text);
        } catch {
            return 'That is not a disc code.';
        }
        const candidate = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? (parsed.format === DISC_SHARE_FORMAT ? parsed.disc : parsed)
            : null;
        if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
            return 'That is not a disc code.';
        }
        if (parsed.format === DISC_SHARE_FORMAT && Number(parsed.version) > DISC_SHARE_VERSION) {
            return 'That disc was made by a newer version of Grid.';
        }
        // A bare object with none of a disc's fields would "import" as the
        // default disc, which reads as success and is not.
        if (typeof candidate.style !== 'string' && !candidate.design) {
            return 'That is not a disc code.';
        }
        this.setDisc(candidate);
        return null;
    }
}
