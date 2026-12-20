// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { Entity } from '../Entity.js';
import { NameTag } from '../NameTag.js';

export const FALLBACK_PRESENTATION_FIELD = 'fallbackPresentation';

export const UNAVAILABLE_ENTITY_LIMITS = Object.freeze({
    maxRendered: 512,
    maxLabels: 64,
    maxLabelLength: 96,
    maxMaterialColors: 64,
    minBound: 0.05,
    maxBound: 16,
    maxVisualScale: 100
});

const FALLBACK_SHAPES = new Set([
    'box', 'sphere', 'cylinder', 'pyramid', 'capsule'
]);
const FALLBACK_COLORS = Object.freeze([
    '#f59e0b', '#f97316', '#ef4444', '#ec4899',
    '#a855f7', '#8b5cf6', '#6366f1', '#0ea5e9'
]);
const RESOURCE_KEY = Symbol.for('grid.unavailableEntity.resources');

function boundedFinite(value, fallback, min, max) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return fallback;
    return Math.min(max, Math.max(min, numeric));
}

function normalizeLabel(value) {
    if (typeof value !== 'string') return null;
    const label = value.replace(/\s+/g, ' ').trim();
    return label ? label.slice(0, UNAVAILABLE_ENTITY_LIMITS.maxLabelLength) : null;
}

function normalizeColor(value) {
    if (typeof value !== 'string') return null;
    const color = value.trim().toLowerCase();
    return /^#[0-9a-f]{6}$/.test(color) ? color : null;
}

function typeHash(type) {
    let hash = 2166136261;
    const text = String(type || 'unknown');
    for (let index = 0; index < text.length; index++) {
        hash ^= text.charCodeAt(index);
        hash = Math.imul(hash, 16777619);
    }
    return hash >>> 0;
}

function defaultColor(type) {
    return FALLBACK_COLORS[typeHash(type) % FALLBACK_COLORS.length];
}

/**
 * Normalize the only custom data the fallback renderer interprets.
 *
 * The original value is never rewritten. Invalid fields fall back to a small
 * fixed primitive, so URLs, HTML, shaders, assets, and provider-specific data
 * remain opaque while the serialized entity continues to round-trip intact.
 */
export function normalizeFallbackPresentation(value, type = 'unknown') {
    const fallback = Object.freeze({
        version: 1,
        shape: 'box',
        color: defaultColor(type),
        label: null,
        bounds: Object.freeze({ x: 1, y: 1, z: 1 })
    });
    if (!value || typeof value !== 'object' || Array.isArray(value)
        || value.version !== 1) return fallback;

    const shape = FALLBACK_SHAPES.has(value.shape) ? value.shape : fallback.shape;
    const color = normalizeColor(value.color) || fallback.color;
    const label = normalizeLabel(value.label);
    const bounds = value.bounds && typeof value.bounds === 'object'
        && !Array.isArray(value.bounds)
        ? Object.freeze({
            x: boundedFinite(
                value.bounds.x,
                1,
                UNAVAILABLE_ENTITY_LIMITS.minBound,
                UNAVAILABLE_ENTITY_LIMITS.maxBound
            ),
            y: boundedFinite(
                value.bounds.y,
                1,
                UNAVAILABLE_ENTITY_LIMITS.minBound,
                UNAVAILABLE_ENTITY_LIMITS.maxBound
            ),
            z: boundedFinite(
                value.bounds.z,
                1,
                UNAVAILABLE_ENTITY_LIMITS.minBound,
                UNAVAILABLE_ENTITY_LIMITS.maxBound
            )
        })
        : fallback.bounds;

    return Object.freeze({ version: 1, shape, color, label, bounds });
}

function createGeometry(shape) {
    switch (shape) {
        case 'sphere':
            return new THREE.SphereGeometry(0.5, 12, 8);
        case 'cylinder':
            return new THREE.CylinderGeometry(0.5, 0.5, 1, 12);
        case 'pyramid':
            return new THREE.ConeGeometry(0.6, 1, 4);
        case 'capsule':
            return new THREE.CapsuleGeometry(0.35, 0.3, 4, 8);
        default:
            return new THREE.BoxGeometry(1, 1, 1);
    }
}

function resources() {
    let state = globalThis[RESOURCE_KEY];
    if (!state?.geometries || !state?.materials) {
        state = {
            geometries: new Map(),
            materials: new Map(),
            renderedIds: new Set(),
            labelledIds: new Set()
        };
        globalThis[RESOURCE_KEY] = state;
    }
    return state;
}

function sharedGeometry(shape) {
    const state = resources();
    if (!state.geometries.has(shape)) {
        state.geometries.set(shape, createGeometry(shape));
    }
    return state.geometries.get(shape);
}

function sharedMaterial(color, type) {
    const state = resources();
    let resolved = color;
    if (!state.materials.has(resolved)
        && state.materials.size >= UNAVAILABLE_ENTITY_LIMITS.maxMaterialColors) {
        const existing = [...state.materials.keys()];
        resolved = existing[typeHash(type) % existing.length];
    }
    if (!state.materials.has(resolved)) {
        state.materials.set(resolved, new THREE.MeshStandardMaterial({
            color: resolved,
            emissive: resolved,
            emissiveIntensity: 0.12,
            roughness: 0.7,
            metalness: 0,
            transparent: true,
            opacity: 0.72,
            wireframe: true,
            depthWrite: false
        }));
    }
    return state.materials.get(resolved);
}

function safeTransformPart(value, fallback, { scale = false } = {}) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return fallback;
    if (!scale) return numeric;
    return Math.min(
        UNAVAILABLE_ENTITY_LIMITS.maxVisualScale,
        Math.max(-UNAVAILABLE_ENTITY_LIMITS.maxVisualScale, numeric)
    );
}

/**
 * A data-preserving visual for an entity whose registered implementation is
 * unavailable. `type` and `data` deliberately remain the original record;
 * every placeholder marker lives on the instance, outside persistence.
 */
export class UnavailableEntity extends Entity {
    constructor(id, type, data, moduleManager, { reason = 'unregistered' } = {}) {
        super(id, type, data, moduleManager);
        this.isUnavailableType = true;
        this.unavailableReason = reason;
        this._deferComponentRuntime = true;
        this.presentation = normalizeFallbackPresentation(
            data?.[FALLBACK_PRESENTATION_FIELD],
            type
        );
        this._renderBudgetClaimed = false;
        this._labelBudgetClaimed = false;
    }

    async onCreate() {
        this.mesh = new THREE.Group();
        this.mesh.userData.unavailableEntityType = this.type;

        const state = resources();
        if (state.renderedIds.has(this.id)
            || state.renderedIds.size < UNAVAILABLE_ENTITY_LIMITS.maxRendered) {
            state.renderedIds.add(this.id);
            this._renderBudgetClaimed = true;
            const visual = new THREE.Mesh(
                sharedGeometry(this.presentation.shape),
                sharedMaterial(this.presentation.color, this.type)
            );
            visual.scale.set(
                this.presentation.bounds.x,
                this.presentation.bounds.y,
                this.presentation.bounds.z
            );
            visual.castShadow = false;
            visual.receiveShadow = false;
            visual.userData.entityId = this.id;
            visual.userData.unavailableEntityType = this.type;
            this.mesh.add(visual);
            this.placeholderVisual = visual;
        }

        if (typeof document !== 'undefined'
            && (state.labelledIds.has(this.id)
                || state.labelledIds.size < UNAVAILABLE_ENTITY_LIMITS.maxLabels)) {
            state.labelledIds.add(this.id);
            this._labelBudgetClaimed = true;
            const boundedType = String(this.type || 'unknown')
                .replace(/\s+/g, ' ')
                .slice(0, UNAVAILABLE_ENTITY_LIMITS.maxLabelLength);
            const label = this.presentation.label
                ? `${this.presentation.label} (unavailable)`
                : `Unavailable: ${boundedType}`;
            this.nameTag = new NameTag(
                label.slice(0, UNAVAILABLE_ENTITY_LIMITS.maxLabelLength),
                { bold: true, fontSize: 18 }
            );
            this.nameTag.attach(this.mesh, this.id);
        }

        this._applySafeTransform();
    }

    // Opaque provider fields such as color, opacity, animation, and components
    // are intentionally ignored. Only the normalized fallback schema above and
    // the universal transform/visibility fields affect presentation.
    applyStoredAppearance() {
        return false;
    }

    applyWireframe() {}

    _applySafeTransform() {
        if (!this.mesh) return;
        this.mesh.position.set(
            safeTransformPart(this.position.x, 0),
            safeTransformPart(this.position.y, 0),
            safeTransformPart(this.position.z, 0)
        );
        this.mesh.rotation.set(
            safeTransformPart(this.rotation.x, 0),
            safeTransformPart(this.rotation.y, 0),
            safeTransformPart(this.rotation.z, 0)
        );
        this.mesh.scale.set(
            safeTransformPart(this.scale.x, 1, { scale: true }),
            safeTransformPart(this.scale.y, 1, { scale: true }),
            safeTransformPart(this.scale.z, 1, { scale: true })
        );
    }

    onUpdate() {
        this._applySafeTransform();
        this.nameTag?.update(this);
    }

    onDestroy() {
        const state = resources();
        if (this._renderBudgetClaimed) state.renderedIds.delete(this.id);
        if (this._labelBudgetClaimed) state.labelledIds.delete(this.id);
        this._renderBudgetClaimed = false;
        this._labelBudgetClaimed = false;
        this.nameTag?.dispose();
        this.nameTag = null;
        this.placeholderVisual?.removeFromParent();
        this.placeholderVisual = null;
        this.mesh?.removeFromParent();
        // Geometry and materials are shared, globally bounded resources and
        // intentionally survive individual placeholders and core hot reloads.
        this.mesh = null;
    }
}
