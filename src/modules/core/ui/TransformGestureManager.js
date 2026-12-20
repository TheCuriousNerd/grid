// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
const DEFAULT_HISTORY_LABEL = 'transform';
const MAX_HISTORY_LABEL_LENGTH = 80;

function cleanHistoryLabel(value) {
    if (typeof value !== 'string') return DEFAULT_HISTORY_LABEL;
    return value.trim().slice(0, MAX_HISTORY_LABEL_LENGTH) || DEFAULT_HISTORY_LABEL;
}

/**
 * Owns one continuous, module-driven transform gesture at a time.
 *
 * The gesture previews through WorldInteractions' existing transform edit path,
 * then creates exactly one permission-checked persistence/sync commit and undo
 * entry when it finishes. The opaque handle prevents a stale module instance
 * from finishing or cancelling a replacement gesture after hot reload.
 */
export class TransformGestureManager {
    constructor(grid, worldInteractions) {
        this.grid = grid;
        this.world = worldInteractions;
        this.active = null;
        this.destroyed = false;
        this._onEntityRemoved = null;
        this._onWorldBeforeReplace = null;
    }

    init() {
        this.destroyed = false;
        this._onEntityRemoved = ({ id } = {}) => {
            if (id && this.active?.entityId === id) this.cancel(this.active.handle);
        };
        this._onWorldBeforeReplace = () => {
            if (this.active) this.cancel(this.active.handle);
        };
        this.grid.modules.on?.('entity:removed', this._onEntityRemoved);
        this.grid.modules.on?.('entity:implementation-replaced', this._onEntityRemoved);
        this.grid.modules.on?.('world:before-replace', this._onWorldBeforeReplace);
    }

    destroy() {
        if (this.active) this.cancel(this.active.handle);
        if (this._onEntityRemoved) {
            this.grid.modules.off?.('entity:removed', this._onEntityRemoved);
            this.grid.modules.off?.('entity:implementation-replaced', this._onEntityRemoved);
            this._onEntityRemoved = null;
        }
        if (this._onWorldBeforeReplace) {
            this.grid.modules.off?.('world:before-replace', this._onWorldBeforeReplace);
            this._onWorldBeforeReplace = null;
        }
        this.destroyed = true;
        this.world = null;
    }

    _matches(handle) {
        return !!handle && this.active?.handle === handle;
    }

    _worldGestureBusy() {
        const world = this.world;
        return !!(
            world?.moveState
            || world?.dragState
            || world?.rotateState
            || world?.boxState
            || world?.freeTransform
        );
    }

    _canTransform(entity) {
        return !!entity && this.world?._canSelectObjects?.() !== false && this.world?._canLocally?.(
            'entity:modify',
            entity.data?.owner,
            entity.data?.mutationAccess
        ) === true;
    }

    begin(entityId, options = {}) {
        if (this.destroyed || this.active || this._worldGestureBusy()) return null;
        const world = this.world;
        const entity = world?._getActiveEntity?.(entityId);
        if (!entity || entity.data?.movementLocked === true || !this._canTransform(entity)) {
            return null;
        }

        let before;
        try {
            before = world._beginTransformEdit?.([entity]);
        } catch (error) {
            console.warn('[UI] Could not begin external transform gesture:', error);
            return null;
        }
        if (!Array.isArray(before) || before.length !== 1) return null;

        const handle = Object.freeze({
            kind: 'grid-transform-gesture',
            entityId: entity.id,
            token: Symbol('grid-transform-gesture')
        });
        this.active = {
            handle,
            entityId: entity.id,
            before,
            historyLabel: cleanHistoryLabel(options.historyLabel)
        };
        return handle;
    }

    update(handle, patch) {
        if (!this._matches(handle) || this.destroyed) return false;
        const world = this.world;
        const state = this.active;
        const entity = world?._getActiveEntity?.(state.entityId);
        if (!entity || entity.data?.movementLocked === true || !this._canTransform(entity)) {
            this.cancel(handle);
            return false;
        }

        const normalized = world._normalizeTransformPatch?.(patch);
        if (!normalized) {
            this.cancel(handle);
            return false;
        }
        const next = world._plainTransform?.(entity);
        if (!next) {
            this.cancel(handle);
            return false;
        }
        for (const [group, axes] of Object.entries(normalized)) {
            for (const [axis, value] of Object.entries(axes)) {
                next[group][axis] = value;
            }
        }
        world._applyPlainTransform?.(entity, next);
        world._syncPreviewMesh?.(entity, next);
        world.selection?.get?.(entity.id)?.helper?.update?.();
        return world._activeEntitySummary?.(entity) || true;
    }

    finish(handle) {
        if (!this._matches(handle) || this.destroyed) return false;
        const world = this.world;
        const state = this.active;
        const entity = world?._getActiveEntity?.(state.entityId);
        if (!entity || entity.data?.movementLocked === true || !this._canTransform(entity)) {
            this.cancel(handle);
            return false;
        }

        // Clear ownership before committing. Attachment reconciliation and
        // persistence can emit synchronous events, and none of them should be
        // able to finish the same opaque gesture twice.
        this.active = null;
        let after;
        try {
            after = world._finishTransformEdit?.(state.before);
            const recorded = world._recordTransformUndo?.(
                state.historyLabel,
                state.before,
                after
            );
            // WorldInteractions returns false both for a true no-op and when an
            // attachment edit was rejected and restored. A continuous XR grab
            // only calls finish after crossing its motion threshold, so either
            // case means there is no committed placement to report.
            if (recorded === false) return false;
        } catch (error) {
            console.warn('[UI] Could not finish external transform gesture:', error);
            // Keep the durable world and the local preview aligned. If finishing
            // failed before commit this restores the suspended edit; if undo
            // registration failed afterward, applying the original snapshot
            // performs an ordinary persisted rollback.
            try {
                world._applyTransformSnapshots?.(state.before);
            } catch (rollbackError) {
                console.warn('[UI] Could not roll back failed external transform gesture:', rollbackError);
            }
            return false;
        }
        return world._activeEntitySummary?.(entity) || true;
    }

    cancel(handle) {
        if (!this._matches(handle)) return false;
        const state = this.active;
        // Clear first: restoring attachment/component state may emit events that
        // would otherwise try to cancel the same gesture a second time.
        this.active = null;
        try {
            this.world?._cancelTransformEdit?.(state.before);
        } catch (error) {
            console.warn('[UI] Could not cancel external transform gesture:', error);
        }
        return true;
    }
}
