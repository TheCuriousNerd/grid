// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { splitSerializedColor } from './color.js';
import {
    AVATAR_DISC_DESIGN_VERSION,
    lowerAvatarDiscDesign,
    normalizeAvatarDiscDesign,
    resolveDiscPalette
} from './avatarDiscDesign.js';

// Avatar positions are body roots shared by presence, physics, and movement.
// The disc itself rests above that root and adds a small visual-only hover bob.
// Camera rigs must use this stable center height rather than the animated child.
export const AVATAR_DISC_CENTER_HEIGHT = 0.3;

// Every pattern primitive is drawn twice — the composed face is cloned onto the
// underside — and a busy room can hold dozens of discs. Patterns that scale
// their segment counts with `detail` are trimmed against this budget rather
// than being allowed to grow without bound.
export const MAX_AVATAR_DISC_PRIMITIVES = 48;

const TAU = Math.PI * 2;

// Layer radii are fractions of the disc radius so the same descriptors can be
// rasterized by the Three.js entity and by the Cyberdeck's SVG preview.
// Authoring helpers stay convenient; `sanitizeLayer` expands all of them into
// the small explicit form both renderers consume.
const ring = (inner, outer, role, opacity, extra = {}) =>
    ({ kind: 'arcs', inner, outer, count: 1, gap: 0, role, opacity, full: true, ...extra });
const arcs = (inner, outer, count, gap, role, opacity, extra = {}) =>
    ({ kind: 'arcs', inner, outer, count, gap, role, opacity, ...extra });
const dots = (radius, size, count, role, opacity, extra = {}) =>
    ({ kind: 'dots', radius, size, count, role, opacity, ...extra });
const disc = (outer, role, opacity, extra = {}) =>
    ({ kind: 'disc', outer, role, opacity, ...extra });

// Explicit placement. Uniform rings can only ever vary in count and width,
// which is why every identity disc used to read the same; `at` variants let a
// pattern put marks where it wants them, including per-mark radii.
const arcsAt = (inner, outer, marks, role, opacity, extra = {}) =>
    ({ kind: 'arcs', inner, outer, marks, role, opacity, ...extra });
const dotsAt = (radius, size, marks, role, opacity, extra = {}) =>
    ({ kind: 'dots', radius, size, marks, role, opacity, ...extra });
const polygon = (inner, outer, sides, role, opacity, extra = {}) =>
    ({ kind: 'polygon', inner, outer, sides, role, opacity, ...extra });

/**
 * FNV-1a over the identity string. A disc signature has to be derivable
 * synchronously wherever an avatar or a preview is built, so this deliberately
 * avoids `crypto.subtle` — it is a layout seed, never a security primitive.
 */
export function hashAvatarSeed(value) {
    const text = typeof value === 'string' ? value : String(value ?? '');
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
    }
    return hash >>> 0;
}

// mulberry32: small, fast, and stable across engines, which matters because
// two peers must derive the identical pattern from the same public key.
export function seededRandom(seed) {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/**
 * Structural archetypes for the identity pattern. Seeding parameters alone
 * only ever produced concentric bands with a centre dot — every disc differed
 * in count and width but shared one silhouette. Each archetype below builds a
 * genuinely different structure, and the seed picks between them first, so two
 * identities usually differ in kind rather than only in degree.
 */
const SIGNATURE_ARCHETYPES = Object.freeze({
    // Dense stacked telemetry bands — the classic Grid disc.
    telemetry({ detail, pick, between, chance, other }) {
        const layers = [];
        const rimRole = chance(0.5) ? 'primary' : 'accent';
        layers.push(arcs(0.9, 1, 6 + Math.round(detail * 10), between(0.04, 0.11),
            rimRole, 0.9, {
                altRole: other(rimRole),
                altEvery: 2 + Math.floor(between(0, 3)),
                spin: between(0.18, 0.62)
            }));
        let edge = between(0.78, 0.85);
        const tracks = 2 + Math.floor(between(0, 3));
        for (let i = 0; i < tracks; i++) {
            const width = between(0.05, 0.13);
            const inner = edge - width;
            if (inner < 0.2) break;
            const role = chance(0.45) ? 'accent' : 'primary';
            const opacity = between(0.68, 0.94);
            const spin = between(-0.6, 0.6);
            if (chance(0.4)) {
                layers.push(ring(inner, edge, role, opacity, chance(0.5)
                    ? { start: between(0, TAU), sweep: between(TAU * 0.2, TAU * 0.8), spin }
                    : {}));
            } else {
                layers.push(arcs(inner, edge, 3 + Math.round(detail * 9),
                    between(0.06, 0.5), role, opacity, {
                        offset: between(0, Math.PI),
                        spin,
                        ...(chance(0.5)
                            ? { altRole: other(role), altEvery: 2 + Math.floor(between(0, 3)) }
                            : {})
                    }));
            }
            edge = inner - between(0.05, 0.12);
        }
        layers.push(disc(between(0.1, 0.2), chance(0.5) ? 'accent' : 'primary', 0.9));
        return layers;
    },

    // Heavy shapes and clear space — bold rather than busy. It still has to
    // read as a designed disc, so a thick rim is paired with a weighted band
    // and a tick run instead of being left bare.
    bold({ detail, between, chance, other, alpha }) {
        const role = chance(0.5) ? 'primary' : 'accent';
        const layers = [
            ring(between(0.8, 0.88), 1, role, alpha(0.9, 1)),
            ring(between(0.58, 0.66), between(0.72, 0.78), other(role),
                alpha(0.7, 0.95), {
                    start: between(0, TAU),
                    sweep: between(TAU * 0.25, TAU * 0.7),
                    spin: between(-0.4, 0.4)
                })
        ];
        layers.push(arcs(between(0.4, 0.48), between(0.52, 0.56),
            8 + Math.round(detail * 10), between(0.12, 0.3), role,
            alpha(0.6, 0.85), { spin: between(-0.5, 0.5) }));
        layers.push(disc(between(0.1, 0.18), other(role), 0.95, {
            cx: between(-0.26, 0.26),
            cz: between(-0.26, 0.26)
        }));
        return layers;
    },

    // Two segmented bands sharing a radius, interlocked half a step apart.
    weave({ detail, between, chance, other, alpha }) {
        const role = chance(0.5) ? 'primary' : 'accent';
        const count = 6 + Math.round(detail * 8);
        const outer = between(0.9, 1);
        const inner = outer - between(0.13, 0.22);
        const mid = (inner + outer) / 2;
        const layers = [
            arcs(mid, outer, count, between(0.08, 0.2), role, alpha(0.85, 1),
                { spin: between(0.15, 0.5) }),
            arcs(inner, mid, count, between(0.08, 0.2), other(role),
                alpha(0.8, 0.95), { centered: true, spin: between(-0.5, -0.15) })
        ];
        const second = inner - between(0.08, 0.16);
        if (second > 0.3) {
            layers.push(arcs(second - between(0.08, 0.14), second,
                Math.max(3, count - 3), between(0.1, 0.35), role, alpha(0.6, 0.85),
                { offset: between(0, Math.PI), spin: between(-0.4, 0.4) }));
        }
        layers.push(ring(between(0.12, 0.2), between(0.24, 0.3), other(role), 0.9));
        layers.push(disc(between(0.06, 0.11), role, 0.95));
        return layers;
    },

    // Many thin partial arcs at stepped radii — contour lines.
    strata({ detail, between, chance, other, random, alpha }) {
        const role = chance(0.5) ? 'primary' : 'accent';
        const lines = 5 + Math.round(detail * 6);
        const marks = [];
        const drift = between(0, TAU);
        for (let i = 0; i < lines; i++) {
            const r = 0.98 - i * (0.76 / lines);
            const width = (0.76 / lines) * between(0.28, 0.5);
            marks.push({
                start: drift + i * between(0.18, 0.55),
                sweep: between(TAU * 0.3, TAU * 0.92),
                inner: r - width,
                outer: r,
                role: i % 3 === 0 ? other(role) : role,
                opacity: alpha(0.6, 0.95)
            });
        }
        return [
            arcsAt(0.2, 1, marks, role, 0.85, { spin: between(-0.3, 0.3) }),
            ring(0.985, 1, other(role), alpha(0.5, 0.8)),
            disc(between(0.07, 0.13), other(role), 0.95)
        ];
    },

    // Radial spokes of uneven length firing out of a small core.
    burst({ detail, between, chance, other, random, alpha }) {
        const role = chance(0.5) ? 'primary' : 'accent';
        const count = 5 + Math.round(detail * 11);
        const core = between(0.12, 0.24);
        const width = between(0.03, 0.1);
        const marks = [];
        for (let i = 0; i < count; i++) {
            // A repeating long/short rhythm reads as deliberate rather than noisy.
            const reach = random() < 0.32
                ? between(0.55, 0.72)
                : between(0.86, 1);
            marks.push({
                start: i * (TAU / count),
                sweep: width,
                inner: core + between(0.02, 0.1),
                outer: reach,
                role: i % (2 + Math.floor(between(0, 3))) === 0 ? other(role) : role,
                opacity: alpha(0.7, 0.98)
            });
        }
        return [
            ring(between(0.96, 0.98), 1, other(role), alpha(0.65, 0.95)),
            arcsAt(core, 1, marks, role, 0.9, { spin: between(-0.45, 0.45) }),
            ring(core, core + between(0.04, 0.09), other(role), 0.9),
            // Tips glowing where the longest spokes end.
            dotsAt(0.93, 0.028, marks
                .filter((mark) => mark.outer > 0.85)
                .map((mark) => ({
                    angle: mark.start + mark.sweep / 2,
                    radius: mark.outer - 0.03,
                    size: between(0.022, 0.032)
                })), other(role), alpha(0.75, 0.95), { spin: between(-0.45, 0.45) }),
            disc(between(0.05, 0.11), role, 0.95)
        ];
    },

    // Scattered points at irregular angles over a ruled field. The dots are
    // deliberately varied in size — a uniform scatter reads as noise, a graded
    // one reads as a chart.
    constellation({ detail, between, chance, other, random, alpha }) {
        const role = chance(0.5) ? 'primary' : 'accent';
        const layers = [
            ring(0.94, 1, role, alpha(0.7, 0.95)),
            // Faint ruling so the field has structure behind the points.
            arcs(between(0.5, 0.62), between(0.64, 0.72),
                8 + Math.round(detail * 8), between(0.2, 0.45), role,
                alpha(0.28, 0.45), { spin: between(-0.25, 0.25) })
        ];
        const clusters = 2 + Math.floor(between(0, 2));
        for (let c = 0; c < clusters; c++) {
            const count = 7 + Math.round(detail * 9);
            const band = between(0.26, 0.88);
            const spread = between(0.08, 0.22);
            const marks = [];
            for (let i = 0; i < count; i++) {
                // A few bright anchors among many small points.
                const anchor = random() < 0.22;
                marks.push({
                    angle: random() * TAU,
                    radius: band + between(-spread, spread),
                    size: anchor ? between(0.045, 0.065) : between(0.02, 0.036),
                    role: anchor ? other(role) : role,
                    opacity: anchor ? alpha(0.9, 1) : alpha(0.55, 0.9)
                });
            }
            layers.push(dotsAt(band, 0.03, marks, role, 0.9,
                { spin: between(-0.5, 0.5) }));
        }
        layers.push(ring(between(0.14, 0.2), between(0.22, 0.28), other(role), 0.85));
        layers.push(disc(between(0.06, 0.11), other(role), 0.95));
        return layers;
    },

    // Eccentric partial rings that read as orbits rather than tracks.
    orbital({ detail, between, chance, other, alpha }) {
        const role = chance(0.5) ? 'primary' : 'accent';
        const layers = [ring(0.97, 1, role, alpha(0.6, 0.9))];
        const orbits = 3 + Math.floor(between(0, 3));
        for (let i = 0; i < orbits; i++) {
            const radius = 0.92 - i * between(0.13, 0.2);
            if (radius < 0.22) break;
            const width = between(0.035, 0.08);
            layers.push(ring(radius - width, radius, chance(0.4) ? other(role) : role,
                alpha(0.7, 0.98), {
                    start: between(0, TAU),
                    sweep: between(TAU * 0.4, TAU * 0.95),
                    spin: between(-0.7, 0.7),
                    cx: between(-0.14, 0.14),
                    cz: between(-0.14, 0.14)
                }));
            // Motes riding the orbit, plus tick marks along the widest one.
            layers.push(dotsAt(radius, 0.032, Array.from(
                { length: 1 + Math.floor(between(0, 3)) }, () => ({
                    angle: between(0, TAU), radius: radius - width / 2,
                    size: between(0.03, 0.05)
                })), other(role), 0.95, { spin: between(-0.7, 0.7) }));
            if (i === 0) {
                layers.push(arcs(radius + 0.01, radius + between(0.03, 0.05),
                    10 + Math.round(detail * 10), between(0.2, 0.4), role,
                    alpha(0.4, 0.65), { spin: between(-0.3, 0.3) }));
            }
        }
        layers.push(disc(between(0.08, 0.16), role, 0.95));
        return layers;
    },

    // The face divided into wedges of alternating weight, some left empty.
    sector({ between, chance, other, random, alpha }) {
        const role = chance(0.5) ? 'primary' : 'accent';
        const count = 4 + Math.floor(between(0, 5));
        const step = TAU / count;
        const gap = between(0.03, 0.12);
        const marks = [];
        for (let i = 0; i < count; i++) {
            if (random() < 0.22) continue; // a missing wedge is the signature
            marks.push({
                start: i * step + gap / 2,
                sweep: step - gap,
                inner: between(0.14, 0.3),
                outer: random() < 0.4 ? between(0.6, 0.78) : between(0.88, 1),
                role: i % 2 ? other(role) : role,
                opacity: alpha(0.55, 0.95)
            });
        }
        if (!marks.length) marks.push({ start: 0, sweep: step, inner: 0.2, outer: 0.95 });
        return [
            arcsAt(0.14, 1, marks, role, 0.85, { spin: between(-0.3, 0.3) }),
            ring(0.96, 1, other(role), alpha(0.6, 0.9)),
            disc(between(0.06, 0.12), other(role), 0.95)
        ];
    },

    // Nested polygons — the only archetype not built from circles. Vertex
    // dots pin the corners so the frames read as constructed, not sketched.
    nested({ between, chance, other, random, alpha }) {
        const role = chance(0.5) ? 'primary' : 'accent';
        const layers = [];
        const frames = 3 + Math.floor(between(0, 3));
        const sides = 3 + Math.floor(between(0, 5));
        let radius = between(0.94, 1);
        for (let i = 0; i < frames; i++) {
            const width = between(0.04, 0.085);
            if (radius - width < 0.16) break;
            const faces = random() < 0.5 ? sides : sides + 1 + Math.floor(between(0, 2));
            const rotation = between(0, TAU);
            const spin = between(-0.45, 0.45);
            layers.push(polygon(radius - width, radius, faces,
                i % 2 ? other(role) : role, alpha(0.75, 1), { rotation, spin }));
            if (i === 0 || random() < 0.5) {
                layers.push(dotsAt(radius, 0.03, Array.from({ length: faces }, (_, v) => ({
                    angle: rotation + v * (TAU / faces),
                    radius: radius - width / 2,
                    size: between(0.022, 0.036)
                })), i % 2 ? role : other(role), alpha(0.7, 0.95), { spin }));
            }
            radius -= width + between(0.07, 0.15);
        }
        layers.push(disc(between(0.07, 0.15), other(role), 0.95));
        return layers;
    },

    // One dense half against one bare half.
    split({ detail, between, chance, other, alpha }) {
        const role = chance(0.5) ? 'primary' : 'accent';
        const axis = between(0, TAU);
        const layers = [];
        const bands = 3 + Math.round(detail * 4);
        for (let i = 0; i < bands; i++) {
            const outer = 0.98 - i * (0.72 / bands);
            const inner = outer - (0.72 / bands) * between(0.4, 0.75);
            if (inner < 0.14) break;
            layers.push(ring(inner, outer, i % 2 ? other(role) : role,
                alpha(0.65, 0.95), {
                    start: axis + between(-0.12, 0.12),
                    sweep: between(Math.PI * 0.72, Math.PI * 1.05),
                    spin: between(-0.25, 0.25)
                }));
        }
        // A single bold stroke closing the empty side.
        layers.push(ring(between(0.86, 0.93), 1, other(role), 0.95, {
            start: axis + Math.PI + between(-0.1, 0.1),
            sweep: between(Math.PI * 0.5, Math.PI * 0.9)
        }));
        layers.push(disc(between(0.06, 0.12), role, 0.95, {
            cx: Math.cos(axis) * between(0, 0.2),
            cz: -Math.sin(axis) * between(0, 0.2)
        }));
        return layers;
    }
});

const SIGNATURE_ARCHETYPE_IDS = Object.freeze(Object.keys(SIGNATURE_ARCHETYPES));

/**
 * The identity-derived pattern. Everything it chooses comes out of the seeded
 * stream, so a public key (plus the user's chosen variant) always produces the
 * same disc for every observer without transmitting the layout itself.
 */
function signatureLayers({ detail, random }) {
    const between = (min, max) => min + random() * (max - min);
    const context = {
        detail,
        random,
        between,
        // Seeded OPACITY comes off a ladder rather than the continuous range.
        // A renderer shares one material per (role, opacity) pair, so a
        // continuous draw would mint a material per mark and undo the sharing
        // the shared catalog exists for. Nobody picked 0.6237 on purpose;
        // authored catalog values stay exact because they never come through
        // here. Eight rungs is finer than the eye resolves on a glowing track.
        alpha: (min, max) => Math.round(between(min, max) * 8) / 8,
        chance: (p) => random() < p,
        pick: (list) => list[Math.floor(random() * list.length)],
        other: (role) => role === 'accent' ? 'primary' : 'accent'
    };
    // The archetype is drawn FIRST so it is the coarsest thing the key decides
    // — and so `avatarDiscSignatureArchetype` can recover it from one draw.
    const id = SIGNATURE_ARCHETYPE_IDS[
        Math.floor(random() * SIGNATURE_ARCHETYPE_IDS.length)];
    return SIGNATURE_ARCHETYPES[id](context);
}

/**
 * Which structure a key (and variant) lands on, without building the disc.
 * The Cyberdeck names it next to the reroll so a reroll reports what it did
 * rather than silently redrawing.
 */
export function avatarDiscSignatureArchetype(seed = '', variant = 0) {
    const random = seededRandom(hashAvatarSeed(`${seed}#${variant || 0}`));
    return SIGNATURE_ARCHETYPE_IDS[
        Math.floor(random() * SIGNATURE_ARCHETYPE_IDS.length)];
}

export function avatarDiscSignatureArchetypeLabel(id) {
    if (!id) return '';
    return id.charAt(0).toUpperCase() + id.slice(1);
}

export { SIGNATURE_ARCHETYPE_IDS };

/**
 * Pattern catalog. `layers(context)` is a pure function of the normalized
 * detail (0..1) and — for identity patterns — a seeded random stream, so both
 * renderers and the tests describe exactly the same disc.
 */
export const AVATAR_DISC_STYLES = Object.freeze([
    Object.freeze({
        id: 'signature',
        label: 'Signature',
        description: 'Generated from your public key — nobody else has it.',
        group: 'Identity',
        detail: 60,
        motion: 30,
        identity: true,
        layers: signatureLayers
    }),
    Object.freeze({
        id: 'data',
        label: 'Data',
        description: 'Clean concentric tracks inspired by data discs.',
        group: 'Signal',
        detail: 52,
        motion: 18,
        layers: ({ detail }) => [
            ring(0.92, 1, 'primary', 0.92),
            ring(0.525, 0.59, 'accent', 0.82),
            arcs(0.695, 0.83, 5 + Math.round(detail * 7), 0.055, 'primary', 0.72,
                { altRole: 'accent', altEvery: 3, altOpacity: 0.9, spin: 0.34 })
        ]
    }),
    Object.freeze({
        id: 'relay',
        label: 'Relay',
        description: 'Dense segmented telemetry with a bright core.',
        group: 'Signal',
        detail: 76,
        motion: 34,
        layers: ({ detail }) => [
            arcs(0.905, 1, 7 + Math.round(detail * 8), 0.045, 'primary', 0.9,
                { altRole: 'accent', altEvery: 4, altOffset: 3, altOpacity: 0.96, spin: 0.46 }),
            arcs(0.715, 0.845, 5 + Math.round(detail * 6), 0.075, 'accent', 0.86,
                { altRole: 'primary', altEvery: 3, altOffset: 1, altOpacity: 0.72, centered: true, spin: -0.31 }),
            ring(0.505, 0.58, 'primary', 0.86)
        ]
    }),
    Object.freeze({
        id: 'circuit',
        label: 'Circuit',
        description: 'Board traces, vias, and short jumps.',
        group: 'Signal',
        detail: 66,
        motion: 20,
        layers: ({ detail }) => [
            ring(0.96, 1, 'primary', 0.9),
            arcs(0.86, 0.94, 6 + Math.round(detail * 10), 0.5, 'accent', 0.8),
            arcs(0.6, 0.66, 3 + Math.round(detail * 5), 0.4, 'primary', 0.8, { spin: 0.2 }),
            dots(0.75, 0.03, 4 + Math.round(detail * 8), 'accent', 0.9, { spin: -0.15 }),
            disc(0.14, 'primary', 0.9)
        ]
    }),
    Object.freeze({
        id: 'glyph',
        label: 'Glyph',
        description: 'Falling code rendered as three dot rings.',
        group: 'Signal',
        detail: 70,
        motion: 44,
        layers: ({ detail }) => [
            dots(0.95, 0.028, 10 + Math.round(detail * 14), 'primary', 0.9, { spin: 0.25 }),
            dots(0.72, 0.026, 7 + Math.round(detail * 10), 'accent', 0.85, { spin: -0.4 }),
            dots(0.48, 0.024, 4 + Math.round(detail * 6), 'primary', 0.75, { spin: 0.6 })
        ]
    }),
    Object.freeze({
        id: 'classic',
        label: 'Classic',
        description: 'A quiet single identity ring.',
        group: 'Structure',
        detail: 20,
        motion: 0,
        layers: () => [ring(0.9, 1, 'primary', 0.9)]
    }),
    Object.freeze({
        id: 'halo',
        label: 'Halo',
        description: 'One heavy rim over an empty face.',
        group: 'Structure',
        detail: 24,
        motion: 6,
        layers: () => [
            ring(0.86, 1, 'primary', 0.95),
            ring(0.78, 0.83, 'primary', 0.35),
            disc(0.28, 'accent', 0.9)
        ]
    }),
    Object.freeze({
        id: 'ripple',
        label: 'Ripple',
        description: 'Evenly spaced rings falling inward.',
        group: 'Structure',
        detail: 55,
        motion: 8,
        layers: ({ detail }) => {
            const count = 2 + Math.round(detail * 4);
            const out = [ring(0.95, 1, 'primary', 0.9)];
            for (let i = 0; i < count; i++) {
                const outer = 0.86 - i * (0.72 / (count + 1));
                out.push(ring(outer - 0.04, outer, i % 2 ? 'accent' : 'primary',
                    0.82 - i * 0.08));
            }
            return out;
        }
    }),
    Object.freeze({
        id: 'lattice',
        label: 'Lattice',
        description: 'A rigid grid of spokes between two rails.',
        group: 'Structure',
        detail: 58,
        motion: 12,
        layers: ({ detail }) => [
            ring(0.94, 1, 'primary', 0.9),
            arcs(0.62, 0.93, 12 + Math.round(detail * 12), 0.16, 'accent', 0.6, { spin: 0.12 }),
            ring(0.55, 0.6, 'accent', 0.85),
            disc(0.18, 'primary', 0.85)
        ]
    }),
    Object.freeze({
        id: 'iris',
        label: 'Iris',
        description: 'Petal blades closing on a bright pupil.',
        group: 'Structure',
        detail: 60,
        motion: 22,
        layers: ({ detail }) => [
            arcs(0.62, 1, 5 + Math.round(detail * 7), 0.42, 'primary', 0.75,
                { altRole: 'accent', altEvery: 2, altOpacity: 0.9, spin: 0.18 }),
            ring(0.5, 0.56, 'accent', 0.9),
            disc(0.16, 'primary', 0.95)
        ]
    }),
    Object.freeze({
        id: 'eclipse',
        label: 'Eclipse',
        description: 'A dark face crossed by two thin arcs.',
        group: 'Structure',
        detail: 30,
        motion: 16,
        layers: () => [
            ring(0.93, 1, 'primary', 0.9),
            arcs(0.72, 0.86, 2, 1.4, 'accent', 0.7, { spin: 0.22 }),
            ring(0.55, 0.62, 'accent', 0.9),
            disc(0.3, 'primary', 0.85)
        ]
    }),
    Object.freeze({
        id: 'orbit',
        label: 'Orbit',
        description: 'Asymmetric arcs with more visible motion.',
        group: 'Motion',
        detail: 62,
        motion: 58,
        layers: ({ detail }) => [
            ring(0.935, 1, 'primary', 0.72, { start: 0.18, sweep: Math.PI * 1.42 }),
            ring(0.755, 0.845, 'accent', 0.9, { start: Math.PI * 0.92, sweep: Math.PI * 0.86 }),
            ring(0.58, 0.65, 'primary', 0.86, { start: Math.PI * 1.58, sweep: Math.PI * 0.72 }),
            arcs(0.87, 0.905, 3 + Math.round(detail * 4), 0.22, 'accent', 0.74,
                { offset: 0.4, spin: -0.54 })
        ]
    }),
    Object.freeze({
        id: 'helix',
        label: 'Helix',
        description: 'Twin bands winding in opposite directions.',
        group: 'Motion',
        detail: 50,
        motion: 64,
        layers: ({ detail }) => [
            arcs(0.88, 1, 2 + Math.round(detail * 3), 0.9, 'primary', 0.9, { spin: 0.6 }),
            arcs(0.7, 0.82, 2 + Math.round(detail * 3), 0.9, 'accent', 0.9,
                { offset: Math.PI / 2, spin: -0.6 }),
            ring(0.42, 0.48, 'primary', 0.8)
        ]
    }),
    Object.freeze({
        id: 'shard',
        label: 'Shard',
        description: 'Few long blades, split across the axis.',
        group: 'Motion',
        detail: 34,
        motion: 26,
        layers: ({ detail }) => [
            arcs(0.9, 1, 2, 0.9, 'primary', 0.88, { offset: 0.9, spin: 0.22 }),
            arcs(0.68, 0.8, 2 + Math.round(detail * 2), 1.5, 'accent', 0.9,
                { offset: Math.PI * 0.35, spin: -0.4 }),
            disc(0.22, 'accent', 0.9)
        ]
    }),
    Object.freeze({
        id: 'radar',
        label: 'Radar',
        description: 'Range rings under a rotating sweep.',
        group: 'Motion',
        detail: 42,
        motion: 70,
        layers: ({ detail }) => [
            ring(0.96, 1, 'primary', 0.85),
            ring(0.7, 0.72, 'primary', 0.45),
            ring(0.44, 0.46, 'primary', 0.4),
            ring(0.08, 0.94, 'accent', 0.32,
                { start: 0, sweep: 0.35 + detail * 0.5, spin: 1 }),
            disc(0.06, 'accent', 0.95)
        ]
    }),
    Object.freeze({
        id: 'vector',
        label: 'Vector',
        description: 'Long light trails reaching the rim.',
        group: 'Motion',
        detail: 46,
        motion: 40,
        layers: ({ detail }) => [
            ring(0.9, 1, 'accent', 0.85),
            arcs(0.3, 0.88, 3 + Math.round(detail * 5), 1.6, 'primary', 0.7, { spin: -0.28 }),
            ring(0.24, 0.3, 'primary', 0.9)
        ]
    })
]);

const STYLE_BY_ID = new Map(AVATAR_DISC_STYLES.map((style) => [style.id, style]));

/**
 * Ambient effects layered on top of whatever pattern is selected. `glow` is
 * the default intensity applied when a user switches to the effect; they can
 * move it afterwards.
 */
export const AVATAR_DISC_EFFECTS = Object.freeze([
    Object.freeze({
        id: 'none',
        label: 'None',
        description: 'Just the disc.',
        glow: 0
    }),
    Object.freeze({
        id: 'bloom',
        label: 'Bloom',
        description: 'A soft halo bleeding past the rim.',
        glow: 55
    }),
    Object.freeze({
        id: 'pulse',
        label: 'Pulse',
        description: 'The luminous tracks breathe.',
        glow: 50
    }),
    Object.freeze({
        id: 'scan',
        label: 'Scan',
        description: 'A bright wedge sweeps the face.',
        glow: 60
    }),
    Object.freeze({
        id: 'echo',
        label: 'Echo',
        description: 'Rings shed outward on a slow cycle.',
        glow: 45
    }),
    Object.freeze({
        id: 'flicker',
        label: 'Flicker',
        description: 'An unstable hologram.',
        glow: 40
    }),
    Object.freeze({
        id: 'column',
        label: 'Column',
        description: 'A light shaft standing on the disc.',
        glow: 35
    }),
    Object.freeze({
        id: 'satellites',
        label: 'Satellites',
        description: 'Motes orbiting outside the rim.',
        glow: 60
    })
]);

const EFFECT_BY_ID = new Map(AVATAR_DISC_EFFECTS.map((effect) => [effect.id, effect]));

/**
 * How the pattern layers move. `motion` says how fast; this says in what
 * manner. Every style is a pure function of an accumulated angle, so a peer
 * that joins mid-animation lands in the same place as everyone else rather
 * than starting its own cycle.
 */
export const AVATAR_DISC_MOTION_STYLES = Object.freeze([
    Object.freeze({
        id: 'steady',
        label: 'Steady',
        description: 'Constant rotation.'
    }),
    Object.freeze({
        id: 'sway',
        label: 'Sway',
        description: 'Rocks back and forth instead of turning.'
    }),
    Object.freeze({
        id: 'tick',
        label: 'Tick',
        description: 'Jumps in discrete steps, like a clock hand.'
    }),
    Object.freeze({
        id: 'drift',
        label: 'Drift',
        description: 'Speeds up and slows down on a long cycle.'
    }),
    Object.freeze({
        id: 'surge',
        label: 'Surge',
        description: 'Holds still, then sweeps.'
    })
]);

const MOTION_STYLE_IDS = new Set(AVATAR_DISC_MOTION_STYLES.map((entry) => entry.id));

// Discrete step for `tick`, in radians — twelve positions per turn reads as
// mechanical without becoming a stutter.
export const AVATAR_DISC_TICK_STEP = TAU / 12;

// How far `sway` travels either side of centre.
export const AVATAR_DISC_SWAY_AMPLITUDE = 0.55;

/**
 * Map an accumulated angle onto the displayed rotation for a motion style.
 * Shared by the entity and the preview so a style cannot mean two things.
 */
export function applyAvatarDiscMotionStyle(style, angle) {
    if (style === 'sway') return Math.sin(angle) * AVATAR_DISC_SWAY_AMPLITUDE;
    if (style === 'tick') {
        // Truncate rather than floor so the staircase is symmetric about zero:
        // with floor, a reversed disc jumps a step the instant it starts while
        // a forward one holds. Both are monotonic in their own direction.
        // The `|| 0` normalizes the -0 that truncating a small negative gives.
        return Math.trunc(angle / AVATAR_DISC_TICK_STEP) * AVATAR_DISC_TICK_STEP || 0;
    }
    return angle;
}

/**
 * Speed multiplier at a point in the cycle. `drift` and `surge` shape the rate
 * rather than the position, so they stay monotonic — a layer never runs
 * backwards unless the user asked it to.
 */
export function avatarDiscMotionRate(style, phase) {
    if (style === 'drift') return 0.55 + 0.45 * Math.sin(phase * 0.5);
    if (style === 'surge') {
        const wave = 0.5 + 0.5 * Math.sin(phase * 0.55);
        return wave * wave * wave * wave * 3.4;
    }
    return 1;
}

// The phase period of each rate function, in accumulated-phase units. Drift
// and surge are periodic; the flat styles are trivially so.
const MOTION_RATE_PERIOD = Object.freeze({
    drift: TAU / 0.5,
    surge: TAU / 0.55
});

/**
 * Sample one full rate cycle as cumulative travel, normalized to 0..1 in both
 * axes. The Cyberdeck preview builds its SMIL keyframes from this instead of
 * hand-authored numbers, so a style cannot be paced one way in the world and
 * another way in the preview. Returns `null` for styles that advance at a
 * constant rate, which need no keyframes at all.
 */
export function sampleAvatarDiscMotionCurve(style, samples = 24) {
    const period = MOTION_RATE_PERIOD[style];
    if (!period) return null;
    const step = period / samples;
    const travel = [0];
    let total = 0;
    for (let i = 0; i < samples; i++) {
        // Midpoint rule: the rate is smooth, so this integrates it closely
        // enough that the preview and the world stay in step.
        total += avatarDiscMotionRate(style, (i + 0.5) * step) * step;
        travel.push(total);
    }
    return {
        // Mean multiplier over the cycle — the preview's duration scales by
        // its reciprocal so a full turn takes the same wall-clock time it does
        // in the world.
        meanRate: total / period,
        keyTimes: travel.map((_, i) => i / samples),
        values: travel.map((value) => value / total)
    };
}

export const MAX_AVATAR_DISC_VARIANT = 999;

export const DEFAULT_AVATAR_DISC = Object.freeze({
    style: 'relay',
    body: '#252936',
    accent: null,
    marker: null,
    detail: 76,
    motion: 34,
    motionStyle: 'steady',
    reverse: false,
    bob: 100,
    markerAlpha: 100,
    effect: 'none',
    glow: 0,
    variant: 0
});

function boundedPercent(value, fallback) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return fallback;
    return Math.round(Math.min(100, Math.max(0, numeric)));
}

function byte(value) {
    return Math.min(255, Math.max(0, Math.round(value)));
}

/**
 * Derive a bright secondary color from the identity color. The small channel
 * rotation keeps legacy profiles distinctive without assigning everyone the
 * same cyan accent.
 */
export function deriveAvatarDiscAccent(primaryColor = '#6366f1') {
    const rgb = splitSerializedColor(primaryColor, '#6366f1').rgb;
    const red = parseInt(rgb.slice(1, 3), 16);
    const green = parseInt(rgb.slice(3, 5), 16);
    const blue = parseInt(rgb.slice(5, 7), 16);
    const lift = (value) => byte(value * 0.58 + 107);
    return `#${[lift(green), lift(blue), lift(red)]
        .map((value) => value.toString(16).padStart(2, '0')).join('')}`;
}

/**
 * Public/network-safe avatar-disc schema.
 *
 * A CLASSIC disc is the thirteen scalars below and nothing else: the pattern
 * itself is never transmitted, only what a peer needs to rebuild it locally.
 * That shape is frozen — a classic disc normalizes to exactly these keys, so
 * profiles, saved discs, and presence written before composed discs existed
 * keep the look they had.
 *
 * A COMPOSED disc carries the same thirteen scalars plus `v` and a `design`
 * (see avatarDiscDesign.js). The scalars stay meaningful: colours and motion
 * are shared, and `style`/`detail`/`variant`/`effect`/`glow` are the look a
 * build that predates composed discs falls back to, because it reads the
 * fields it knows and ignores the rest.
 */
export function normalizeAvatarDisc(value, primaryColor = '#6366f1') {
    const raw = value && typeof value === 'object' && !Array.isArray(value)
        ? value
        : {};
    const style = STYLE_BY_ID.has(raw.style) ? raw.style : DEFAULT_AVATAR_DISC.style;
    const styleDefaults = STYLE_BY_ID.get(style) || STYLE_BY_ID.get(DEFAULT_AVATAR_DISC.style);
    const accent = typeof raw.accent === 'string' && /^#[0-9a-f]{6}$/i.test(raw.accent)
        ? raw.accent.toLowerCase()
        : deriveAvatarDiscAccent(primaryColor);
    const body = typeof raw.body === 'string' && /^#[0-9a-f]{6}$/i.test(raw.body)
        ? raw.body.toLowerCase()
        : DEFAULT_AVATAR_DISC.body;
    const marker = typeof raw.marker === 'string' && /^#[0-9a-f]{6}$/i.test(raw.marker)
        ? raw.marker.toLowerCase()
        : splitSerializedColor(primaryColor, '#6366f1').rgb;
    const effect = EFFECT_BY_ID.has(raw.effect) ? raw.effect : DEFAULT_AVATAR_DISC.effect;
    const variantNumber = Number(raw.variant);
    const classic = {
        style,
        body,
        accent,
        marker,
        detail: boundedPercent(raw.detail, styleDefaults.detail),
        motion: boundedPercent(raw.motion, styleDefaults.motion),
        motionStyle: MOTION_STYLE_IDS.has(raw.motionStyle)
            ? raw.motionStyle
            : DEFAULT_AVATAR_DISC.motionStyle,
        reverse: raw.reverse === true,
        bob: boundedPercent(raw.bob, DEFAULT_AVATAR_DISC.bob),
        // The marker carries its own alpha rather than borrowing the identity
        // colour's: it is the one mark that has to stay readable as a facing
        // cue, so fading it is a separate decision from fading the tracks.
        markerAlpha: boundedPercent(raw.markerAlpha, DEFAULT_AVATAR_DISC.markerAlpha),
        effect,
        glow: boundedPercent(raw.glow, EFFECT_BY_ID.get(effect).glow),
        variant: Number.isFinite(variantNumber)
            ? Math.min(MAX_AVATAR_DISC_VARIANT, Math.max(0, Math.round(variantNumber)))
            : DEFAULT_AVATAR_DISC.variant
    };
    // The version marker follows the design rather than the other way round:
    // a claimed `v` with no usable design is a classic disc.
    const design = normalizeAvatarDiscDesign(raw.design);
    return design
        ? { ...classic, v: AVATAR_DISC_DESIGN_VERSION, design }
        : classic;
}

/** True when a disc carries an authored design rather than a catalog pattern. */
export function isComposedAvatarDisc(disc) {
    return !!(disc && disc.design && typeof disc.design === 'object'
        && Array.isArray(disc.design.layers));
}

/**
 * The classic disc underneath a composed one: the thirteen scalars with the
 * design removed. It is what an older build renders for the same profile.
 */
export function toClassicAvatarDisc(disc) {
    if (!disc || typeof disc !== 'object') return disc;
    const { v: _version, design: _design, ...classic } = disc;
    return classic;
}

/**
 * Every colour a disc's luminous layers can take, as `#rrggbb`. Both
 * renderers and the builder resolve roles through this, so a palette slot the
 * author left unset means the same colour everywhere.
 */
export function resolveAvatarDiscColors(disc, primaryColor = '#6366f1') {
    const primary = splitSerializedColor(primaryColor, '#6366f1').rgb;
    const accent = typeof disc?.accent === 'string' && /^#[0-9a-f]{6}$/i.test(disc.accent)
        ? disc.accent.toLowerCase()
        : deriveAvatarDiscAccent(primary);
    return { primary, accent, ...resolveDiscPalette(disc?.design, primary) };
}

/**
 * The ambient effects a disc runs. A classic disc has at most one; a composed
 * disc lists its own and its classic `effect` field is only the fallback.
 */
export function resolveAvatarDiscEffects(disc) {
    if (isComposedAvatarDisc(disc)) {
        return (disc.design.effects || []).filter((entry) => entry.glow > 0);
    }
    return disc && disc.effect && disc.effect !== 'none' && disc.glow > 0
        ? [{ id: disc.effect, glow: disc.glow }]
        : [];
}

export function getAvatarDiscStyle(id) {
    return STYLE_BY_ID.get(id) || STYLE_BY_ID.get(DEFAULT_AVATAR_DISC.style);
}

export function getAvatarDiscEffect(id) {
    return EFFECT_BY_ID.get(id) || EFFECT_BY_ID.get(DEFAULT_AVATAR_DISC.effect);
}

function primitiveCost(layer) {
    if (layer.kind === 'arcs') return layer.marks.length;
    if (layer.kind === 'dots') return layer.marks.length;
    return 1;
}

const clamp = (value, min, max, fallback) => {
    const numeric = Number(value);
    return Number.isFinite(numeric)
        ? Math.min(max, Math.max(min, numeric))
        : fallback;
};

const roleOf = (value, fallback = 'primary') =>
    value === 'accent' ? 'accent' : value === 'primary' ? 'primary' : fallback;

/**
 * Expand an authored layer into the one explicit form both renderers consume.
 * Every angular layer ends up as a `marks` array whose entries carry their own
 * placement, role, and opacity, so a renderer never has to re-derive spacing,
 * alternation, or per-mark radii — and a pattern is free to place marks
 * irregularly, which uniform counts alone could never express.
 */
function sanitizeLayer(layer, budget) {
    const inner = clamp(layer.inner, 0, 0.99, 0);
    const outer = clamp(layer.outer, inner + 0.01, 1, Math.min(1, inner + 0.01));
    const role = roleOf(layer.role);
    const opacity = clamp(layer.opacity, 0.05, 1, 0.8);
    const base = {
        role,
        opacity,
        spin: Number.isFinite(layer.spin) ? layer.spin : 0,
        // Eccentric layers read as orbits rather than tracks. Bounded so an
        // offset element cannot wander off the disc it belongs to.
        cx: clamp(layer.cx, -0.6, 0.6, 0),
        cz: clamp(layer.cz, -0.6, 0.6, 0)
    };

    if (layer.kind === 'disc') {
        return { ...base, kind: 'disc', outer: clamp(layer.outer, 0.02, 1, 0.1) };
    }

    if (layer.kind === 'polygon') {
        return {
            ...base,
            kind: 'polygon',
            inner,
            outer,
            sides: Math.round(clamp(layer.sides, 3, 12, 6)),
            rotation: Number.isFinite(layer.rotation) ? layer.rotation : 0
        };
    }

    if (layer.kind === 'dots') {
        const radius = clamp(layer.radius, 0.03, 1, 0.5);
        const size = clamp(layer.size, 0.008, 0.12, 0.03);
        const authored = Array.isArray(layer.marks) ? layer.marks : null;
        const count = authored
            ? authored.length
            : Math.max(1, Math.round(clamp(layer.count, 1, budget, 1)));
        const step = TAU / Math.max(1, count);
        const offset = Number(layer.offset) || 0;
        const marks = [];
        for (let i = 0; i < Math.min(count, budget); i++) {
            const mark = authored ? authored[i] : null;
            marks.push({
                angle: Number.isFinite(mark?.angle) ? mark.angle : offset + i * step,
                radius: clamp(mark?.radius, 0.02, 1.2, radius),
                size: clamp(mark?.size, 0.006, 0.14, size),
                role: roleOf(mark?.role, role),
                opacity: clamp(mark?.opacity, 0.05, 1, opacity)
            });
        }
        return { ...base, kind: 'dots', marks };
    }

    // arcs — the general angular band, which `ring()` also lowers into.
    const authored = Array.isArray(layer.marks) ? layer.marks : null;
    if (authored) {
        const marks = authored.slice(0, budget).map((mark) => ({
            start: Number.isFinite(mark?.start) ? mark.start : 0,
            sweep: clamp(mark?.sweep, 0.02, TAU, 0.4),
            inner: clamp(mark?.inner, 0, 0.99, inner),
            outer: clamp(mark?.outer, 0.01, 1, outer),
            role: roleOf(mark?.role, role),
            opacity: clamp(mark?.opacity, 0.05, 1, opacity)
        })).map((mark) => ({ ...mark, outer: Math.max(mark.inner + 0.01, mark.outer) }));
        return { ...base, kind: 'arcs', inner, outer, marks };
    }

    if (layer.full === true) {
        const sweep = Number.isFinite(layer.sweep)
            ? clamp(layer.sweep, 0.02, TAU, TAU)
            : TAU;
        return {
            ...base,
            kind: 'arcs',
            inner,
            outer,
            marks: [{
                start: Number.isFinite(layer.start) ? layer.start : 0,
                sweep, inner, outer, role, opacity
            }]
        };
    }

    const count = Math.max(1, Math.round(clamp(layer.count, 1, budget, 1)));
    const step = TAU / count;
    const gap = clamp(layer.gap, 0, step * 0.98, 0);
    // A centered run starts halfway through a step so paired tracks interlock
    // instead of lining their seams up.
    const offset = (Number(layer.offset) || 0) + gap / 2
        + (layer.centered ? step / 2 : 0);
    const sweep = Math.max(0.025, step - gap);
    const altRole = layer.altRole ? roleOf(layer.altRole) : null;
    const altEvery = Math.max(2, Math.round(Number(layer.altEvery) || 2));
    const altOffset = Math.max(0, Math.round(Number(layer.altOffset) || 0));
    const altOpacity = clamp(layer.altOpacity, 0.05, 1, opacity);
    const marks = [];
    for (let i = 0; i < Math.min(count, budget); i++) {
        const alternate = altRole && i % altEvery === altOffset % altEvery;
        marks.push({
            start: offset + i * step,
            sweep,
            inner,
            outer,
            role: alternate ? altRole : role,
            opacity: alternate ? altOpacity : opacity
        });
    }
    return { ...base, kind: 'arcs', inner, outer, marks };
}

/**
 * Turn a normalized appearance into renderer-agnostic layer descriptors. Both
 * `AvatarEntity` and the Cyberdeck preview consume this, so a new pattern is a
 * data change in one catalog rather than two parallel drawing routines.
 *
 * `seed` is the owner's public key: identity patterns hash it locally so the
 * layout never has to ride the presence payload.
 *
 * Classic patterns return the four classic kinds with explicit `marks`.
 * Composed discs return layers that carry `shapes` instead (see
 * `lowerAvatarDiscDesign`); a renderer tells the two apart by that field.
 */
export function buildAvatarDiscLayers(appearance, { seed = '' } = {}) {
    const resolved = appearance && typeof appearance.style === 'string'
        ? appearance
        : normalizeAvatarDisc(appearance);
    // A composed disc is its design. The classic style beside it is only what
    // an older build falls back to, and must not leak into this one.
    if (isComposedAvatarDisc(resolved)) {
        return lowerAvatarDiscDesign(resolved.design, { seed });
    }
    const style = getAvatarDiscStyle(resolved.style);
    const random = style.identity
        ? seededRandom(hashAvatarSeed(`${seed}#${resolved.variant || 0}`))
        // Non-identity patterns must not consume entropy, but a generator is
        // always supplied so a catalog entry can never read undefined.
        : seededRandom(hashAvatarSeed(style.id));
    let produced = [];
    try {
        // The seed reaches identity styles ONLY. An authored pattern that
        // consulted it would render differently for every peer while looking
        // deliberate to its author — withholding it makes that impossible
        // rather than merely discouraged.
        produced = style.layers(style.identity
            ? { detail: resolved.detail / 100, random, seed }
            : { detail: resolved.detail / 100, random }) || [];
    } catch {
        produced = [ring(0.9, 1, 'primary', 0.9)];
    }

    const layers = [];
    let budget = MAX_AVATAR_DISC_PRIMITIVES;
    for (const layer of produced) {
        if (!layer || budget <= 0) break;
        const sanitized = sanitizeLayer(layer, budget);
        budget -= primitiveCost(sanitized);
        layers.push(sanitized);
    }
    return layers;
}

/**
 * Total primitive count for a composed pattern. The preview uses it for its
 * complexity readout and the tests use it to hold the budget.
 */
export function countAvatarDiscPrimitives(layers) {
    return layers.reduce((total, layer) => total + primitiveCost(layer), 0);
}
