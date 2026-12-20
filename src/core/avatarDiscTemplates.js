// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
/**
 * Where composed identity discs come from: the bridge out of a classic
 * pattern, a gallery of authored starting points, and a generator seeded by
 * the owner's key.
 *
 * Everything here PRODUCES a design and then steps out of the way. A design is
 * authored data that travels with the profile, so — unlike the classic
 * `signature` pattern — nothing below has to stay reproducible across
 * versions: changing a template or the generator changes what the next person
 * starts from, never a disc somebody already has.
 */
import {
    buildAvatarDiscLayers,
    hashAvatarSeed,
    isComposedAvatarDisc,
    normalizeAvatarDisc,
    seededRandom,
    toClassicAvatarDisc
} from './avatarDisc.js';
import { getDiscDesignEffect, normalizeAvatarDiscDesign } from './avatarDiscDesign.js';

const TAU = Math.PI * 2;
const toDegrees = (radians) => radians * 360 / TAU;
const near = (a, b, tolerance = 1e-6) => Math.abs(a - b) <= tolerance;

/**
 * Keep the classic fields of a composed disc useful to a build that predates
 * composed discs. Such a build draws `style` and runs `effect`; the style is
 * left as authored, and the effect follows the first of the design's effects
 * that the classic catalog also has.
 */
export function syncClassicFallback(disc) {
    if (!isComposedAvatarDisc(disc)) return disc;
    const fallback = (disc.design.effects || [])
        .find((entry) => getDiscDesignEffect(entry.id)?.classic && entry.glow > 0);
    return { ...disc, effect: fallback?.id || 'none', glow: fallback?.glow || 0 };
}

/**
 * Attach `design` to a disc and return the normalized composed disc. The
 * classic fields come from `disc` (composed or not), plus any `overrides`.
 */
export function composeAvatarDisc(disc, design, primaryColor = '#6366f1', overrides = {}) {
    return syncClassicFallback(normalizeAvatarDisc(
        { ...toClassicAvatarDisc(disc || {}), ...overrides, design }, primaryColor));
}

// --- Classic → composed ------------------------------------------------------

// Which period and phase of alternation reproduces a run of marks, if any.
function detectAlternation(marks, base) {
    const same = (mark, role, opacity) => mark.role === role && near(mark.opacity, opacity, 1e-9);
    const odd = marks.filter((mark) => !same(mark, base.role, base.opacity));
    if (!odd.length) return { alt: 0 };
    const alternate = { role: odd[0].role, opacity: odd[0].opacity };
    if (!odd.every((mark) => same(mark, alternate.role, alternate.opacity))) return null;
    for (let period = 2; period <= 12; period++) {
        for (let shift = 0; shift < period; shift++) {
            if (marks.every((mark, index) =>
                (index % period === shift) === !same(mark, base.role, base.opacity))) {
                return {
                    alt: period, altShift: shift,
                    altRole: alternate.role, altOpacity: alternate.opacity
                };
            }
        }
    }
    return null;
}

function arcsFromClassic(layer) {
    const marks = layer.marks;
    if (marks.length === 1) {
        const [mark] = marks;
        return {
            kind: 'ring',
            inner: mark.inner,
            outer: mark.outer,
            start: toDegrees(mark.start),
            sweep: mark.sweep >= TAU - 0.01 ? 360 : toDegrees(mark.sweep),
            role: mark.role,
            opacity: mark.opacity
        };
    }
    const step = TAU / marks.length;
    const [first] = marks;
    const even = marks.every((mark, index) =>
        near(mark.inner, first.inner) && near(mark.outer, first.outer)
        && near(mark.sweep, first.sweep) && near(mark.start - first.start, index * step, 1e-5));
    const alternation = even ? detectAlternation(marks, layer) : null;
    if (even && alternation) {
        return {
            kind: 'segments',
            inner: first.inner,
            outer: first.outer,
            count: marks.length,
            gap: 1 - first.sweep / step,
            // Derived from where the first piece is CENTRED, so rounding the
            // gap can only change a piece's width, never where it sits.
            offset: toDegrees(first.start + first.sweep / 2 - step / 2),
            ...alternation,
            role: layer.role,
            opacity: layer.opacity
        };
    }
    return {
        kind: 'arcset',
        marks: marks.map((mark) => ({
            s: toDegrees(mark.start),
            w: toDegrees(mark.sweep),
            i: mark.inner,
            o: mark.outer,
            ...(mark.role !== layer.role ? { r: mark.role } : {}),
            ...(!near(mark.opacity, layer.opacity, 1e-9) ? { a: mark.opacity } : {})
        })),
        role: layer.role,
        opacity: layer.opacity
    };
}

function dotsFromClassic(layer) {
    const marks = layer.marks;
    const step = TAU / marks.length;
    const [first] = marks;
    const even = marks.every((mark, index) =>
        near(mark.radius, first.radius) && near(mark.size, first.size)
        && near(mark.angle - first.angle, index * step, 1e-5));
    const alternation = even ? detectAlternation(marks, layer) : null;
    if (even && alternation) {
        return {
            kind: 'dots',
            radius: first.radius,
            size: first.size,
            count: marks.length,
            offset: toDegrees(first.angle),
            ...alternation,
            role: layer.role,
            opacity: layer.opacity
        };
    }
    return {
        kind: 'dotset',
        marks: marks.map((mark) => ({
            g: toDegrees(mark.angle),
            d: mark.radius,
            z: mark.size,
            ...(mark.role !== layer.role ? { r: mark.role } : {}),
            ...(!near(mark.opacity, layer.opacity, 1e-9) ? { a: mark.opacity } : {})
        })),
        role: layer.role,
        opacity: layer.opacity
    };
}

function layerFromClassic(layer) {
    const authored = layer.kind === 'disc'
        ? { kind: 'core', outer: layer.outer, role: layer.role, opacity: layer.opacity }
        : layer.kind === 'polygon'
            ? {
                kind: 'polygon', inner: layer.inner, outer: layer.outer, sides: layer.sides,
                rotation: toDegrees(layer.rotation), role: layer.role, opacity: layer.opacity
            }
            : layer.kind === 'dots' ? dotsFromClassic(layer) : arcsFromClassic(layer);
    return { ...authored, spin: layer.spin, cx: layer.cx, cz: layer.cz };
}

/**
 * Open a classic disc as layers. The result draws the same disc — same marks,
 * same spins, same effect, the untouched classic shell and marker — but every
 * part of it is now something the author can move.
 *
 * `seed` matters only for the `signature` pattern, which is derived from the
 * owner's key: converting it freezes the arrangement that key produced.
 */
export function discDesignFromClassic(disc, { seed = '' } = {}) {
    const classic = normalizeAvatarDisc(toClassicAvatarDisc(disc || {}),
        typeof disc?.marker === 'string' ? disc.marker : '#6366f1');
    const layers = buildAvatarDiscLayers(classic, { seed }).map(layerFromClassic);
    return normalizeAvatarDiscDesign({
        layers,
        effects: classic.effect !== 'none' && classic.glow > 0
            ? [{ id: classic.effect, glow: classic.glow }] : []
    });
}

// --- Authored templates ------------------------------------------------------
//
// A template sets layers, shell, marker, effects, and a motion speed. It never
// sets a colour: every one of them is drawn in the owner's identity colour,
// secondary glow, and the palette derived from them, so a template looks like
// the person wearing it.

const template = (id, label, description, group, motion, design) =>
    Object.freeze({ id, label, description, group, motion, design: Object.freeze(design) });

export const DISC_DESIGN_TEMPLATES = Object.freeze([
    template('gyroscope', 'Gyroscope', 'Three rings swinging around a banded face.', 'Spatial', 62, {
        layers: [
            { kind: 'ring', inner: 0.94, outer: 1, glow: 0.35 },
            { kind: 'segments', inner: 0.72, outer: 0.86, count: 12, gap: 0.18, role: 'accent', alt: 3, altRole: 'c1', altOpacity: 0.95, spin: 0.25 },
            { kind: 'ring', inner: 0.5, outer: 0.56, sweep: 300, spin: -0.22 },
            { kind: 'core', outer: 0.12, role: 'accent', glow: 0.7, pulse: 0.4 },
            { kind: 'ring', inner: 1.1, outer: 1.15, role: 'c1', tilt: 64, orbit: 0.8, blend: 'add', glow: 0.5 },
            { kind: 'ring', inner: 1.2, outer: 1.24, role: 'accent', tilt: 64, heading: 120, orbit: -0.6, blend: 'add', glow: 0.5 },
            { kind: 'ring', inner: 1.3, outer: 1.33, tilt: 64, heading: 240, orbit: 0.45, blend: 'add', glow: 0.4 }
        ],
        shell: { edge: 'primary' },
        effects: [{ id: 'underglow', glow: 45 }]
    }),
    template('halo-stack', 'Halo Stack', 'Rings floating in a narrowing column above the face.', 'Spatial', 48, {
        layers: [
            { kind: 'ring', inner: 0.92, outer: 1 },
            { kind: 'segments', inner: 0.7, outer: 0.82, count: 16, gap: 0.4, role: 'accent', spin: 0.3 },
            { kind: 'core', outer: 0.2, role: 'accent', glow: 0.5 },
            { kind: 'ring', inner: 0.82, outer: 0.88, sweep: 300, lift: 0.35, float: 0.3, spin: 0.2, blend: 'add', glow: 0.5 },
            { kind: 'ring', inner: 0.62, outer: 0.67, sweep: 280, role: 'accent', lift: 0.7, float: 0.4, spin: -0.3, blend: 'add', glow: 0.5 },
            { kind: 'ring', inner: 0.42, outer: 0.46, sweep: 250, role: 'c1', lift: 1.05, float: 0.5, spin: 0.4, blend: 'add', glow: 0.6 },
            { kind: 'dots', radius: 0.2, size: 0.03, count: 6, role: 'c3', lift: 1.4, float: 0.6, spin: 0.6, glow: 0.6 }
        ],
        effects: [{ id: 'column', glow: 30 }]
    }),
    template('crown', 'Crown', 'A faceted metal body under a ring of light blades.', 'Spatial', 40, {
        layers: [
            { kind: 'ring', inner: 0.93, outer: 1 },
            { kind: 'polygon', inner: 0.7, outer: 0.78, sides: 8, rotation: 22, role: 'accent', spin: 0.15 },
            { kind: 'spokes', inner: 0.3, outer: 0.66, count: 8, width: 0.045, taper: 1, role: 'c1', spin: -0.2 },
            { kind: 'core', outer: 0.14, role: 'accent', glow: 0.6 },
            { kind: 'polygon', inner: 0.5, outer: 0.54, sides: 8, role: 'c1', lift: 0.5, float: 0.4, spin: 0.4, blend: 'add', glow: 0.5 }
        ],
        shell: { sides: 8, thickness: 1.6, finish: 'metal', edge: 'accent' },
        marker: { shape: 'diamond', size: 1.3 },
        effects: [{ id: 'crown', glow: 60 }, { id: 'underglow', glow: 40 }]
    }),
    template('planetarium', 'Planetarium', 'Worlds on their own orbits around a bright sun.', 'Spatial', 55, {
        layers: [
            { kind: 'ring', inner: 0.96, outer: 1 },
            { kind: 'ring', inner: 0.795, outer: 0.805, role: 'accent', opacity: 0.45 },
            { kind: 'ring', inner: 0.595, outer: 0.605, role: 'accent', opacity: 0.45 },
            { kind: 'ring', inner: 0.395, outer: 0.405, role: 'accent', opacity: 0.45 },
            { kind: 'core', outer: 0.16, role: 'c3', glow: 0.9 },
            { kind: 'dots', radius: 0.8, size: 0.055, count: 1, role: 'c1', spin: 0.5, glow: 0.5 },
            { kind: 'dots', radius: 0.6, size: 0.04, count: 1, offset: 120, role: 'c2', spin: 0.9, glow: 0.5 },
            { kind: 'dots', radius: 0.4, size: 0.03, count: 1, offset: 250, role: 'accent', spin: 1.6, glow: 0.5 },
            { kind: 'ring', inner: 1.15, outer: 1.17, role: 'c4', opacity: 0.45, tilt: 22, heading: 40, orbit: 0.2, blend: 'add' },
            { kind: 'dots', radius: 1.16, size: 0.03, count: 2, role: 'c4', tilt: 22, heading: 40, orbit: 0.2, spin: 0.7, glow: 0.5 }
        ],
        effects: [{ id: 'bloom', glow: 35 }]
    }),
    template('hologram', 'Hologram', 'An open hoop projecting rings of light above itself.', 'Spatial', 52, {
        layers: [
            { kind: 'segments', inner: 0.86, outer: 0.97, count: 20, gap: 0.3, blend: 'add', spin: 0.3 },
            { kind: 'lattice', radius: 0.78, spacing: 0.2, size: 0.016, role: 'c1', opacity: 0.6, lift: -0.25, blend: 'add' },
            { kind: 'ring', inner: 0.88, outer: 0.9, role: 'accent', lift: 0.22, blend: 'add', glow: 0.5, pulse: 0.4 },
            { kind: 'segments', inner: 0.66, outer: 0.7, count: 6, gap: 0.2, role: 'c1', lift: 0.46, spin: -0.4, blend: 'add', glow: 0.5 },
            { kind: 'ring', inner: 0.46, outer: 0.48, role: 'accent', lift: 0.7, blend: 'add', glow: 0.5, pulse: 0.4, tempo: 1.4 },
            { kind: 'glyphs', source: 'key', radius: 0.3, size: 0.09, repeat: true, role: 'c4', lift: 0.95, spin: 0.3, blend: 'add' }
        ],
        shell: { faceOpacity: 0, finish: 'ghost', rim: 0.06 },
        effects: [{ id: 'flicker', glow: 35 }, { id: 'scan', glow: 40 }]
    }),
    template('chronograph', 'Chronograph', 'A gauge face with a ticking sweep hand.', 'Instruments', 60, {
        layers: [
            { kind: 'ring', inner: 0.955, outer: 1 },
            { kind: 'spokes', inner: 0.8, outer: 0.94, count: 60, width: 0.01, every: 5, minor: 0.45, role: 'accent' },
            { kind: 'glyphs', text: '00 15 30 45', radius: 0.66, size: 0.1, repeat: true, role: 'c4', opacity: 0.8 },
            { kind: 'ring', inner: 0.1, outer: 0.55, sweep: 8, role: 'accent', spin: 0.12 },
            { kind: 'ring', inner: 0.1, outer: 0.78, sweep: 5, role: 'c1', spin: 1.2, manner: 'tick', glow: 0.4 },
            { kind: 'core', outer: 0.07 }
        ],
        shell: { finish: 'metal', edge: 'accent' },
        marker: { shape: 'bar' },
        effects: []
    }),
    template('compass', 'Compass', 'Cardinal points over a fine bearing ring.', 'Instruments', 20, {
        layers: [
            { kind: 'ring', inner: 0.95, outer: 1 },
            { kind: 'spokes', inner: 0.82, outer: 0.94, count: 72, width: 0.008, every: 9, minor: 0.4, role: 'accent' },
            { kind: 'star', outer: 0.52, inner: 0.14, points: 4, opacity: 0.5 },
            { kind: 'star', outer: 0.34, inner: 0.1, points: 4, rotation: 45, role: 'accent' },
            { kind: 'chevrons', radius: 0.7, size: 0.2, count: 4, offset: 90, aspect: 0.8, notch: 0.3, role: 'c1', spin: 0.08 },
            { kind: 'chevrons', radius: 0.63, size: 0.1, count: 4, offset: 45, notch: 0.3, role: 'accent', spin: 0.08 },
            { kind: 'core', outer: 0.06, role: 'c4' }
        ],
        marker: { shape: 'arrow', size: 1.5 },
        effects: []
    }),
    template('reactor', 'Reactor', 'Counter-rotating gears around a burning core.', 'Energy', 58, {
        layers: [
            { kind: 'wave', radius: 0.9, amplitude: 0.05, waves: 16, width: 0.07, shape: 'square', spin: 0.3 },
            { kind: 'wave', radius: 0.68, amplitude: 0.05, waves: 12, width: 0.06, shape: 'square', role: 'accent', spin: -0.4 },
            { kind: 'ring', inner: 0.56, outer: 0.59 },
            { kind: 'spokes', inner: 0.2, outer: 0.55, count: 6, width: 0.05, taper: 0.5, role: 'c1', spin: 0.6, glow: 0.4 },
            { kind: 'core', outer: 0.16, role: 'c1', glow: 0.9, pulse: 0.6, tempo: 1.4 }
        ],
        shell: { sides: 6, thickness: 1.8 },
        effects: [{ id: 'column', glow: 45 }, { id: 'pulse', glow: 40 }]
    }),
    template('nebula', 'Nebula', 'Spiral arms and scattered stars.', 'Energy', 45, {
        layers: [
            { kind: 'spiral', inner: 0.1, outer: 0.96, arms: 2, turns: 0.9, width: 0.09, taper: 0.7, glow: 0.5, spin: 0.35 },
            { kind: 'spiral', inner: 0.1, outer: 0.96, arms: 2, turns: 0.9, width: 0.05, taper: 0.7, offset: 90, role: 'accent', glow: 0.4, spin: 0.35 },
            { kind: 'dots', radius: 0.6, size: 0.018, count: 40, scatter: 1, seed: 7, role: 'c4', opacity: 0.8, spin: 0.15 },
            { kind: 'dots', radius: 0.85, size: 0.014, count: 28, scatter: 0.8, seed: 3, role: 'c1', spin: -0.1 },
            { kind: 'core', outer: 0.1, role: 'c4', glow: 1 }
        ],
        shell: { faceOpacity: 0.75, finish: 'gloss' },
        effects: [{ id: 'bloom', glow: 50 }]
    }),
    template('comet', 'Comet', 'Four tails chasing each other at different speeds.', 'Energy', 70, {
        layers: [
            { kind: 'ring', inner: 0.93, outer: 1, sweep: 300, fade: 0.95, spin: 1.1, glow: 0.5 },
            { kind: 'ring', inner: 0.74, outer: 0.8, sweep: 240, fade: 0.95, role: 'accent', spin: -0.8, glow: 0.5 },
            { kind: 'ring', inner: 0.55, outer: 0.6, sweep: 200, fade: 0.95, role: 'c1', spin: 1.4, glow: 0.5 },
            { kind: 'ring', inner: 0.36, outer: 0.4, sweep: 160, fade: 0.95, role: 'c2', spin: -1.7, glow: 0.4 },
            { kind: 'core', outer: 0.08, role: 'c4', glow: 0.8 }
        ],
        shell: { faceOpacity: 0.8 },
        effects: [{ id: 'echo', glow: 35 }]
    }),
    template('callsign', 'Callsign', 'Your words set around the rim. Change the text.', 'Text', 30, {
        layers: [
            { kind: 'ring', inner: 0.955, outer: 1 },
            { kind: 'glyphs', text: 'GRID ZERO', radius: 0.82, size: 0.15, repeat: true, role: 'c4', spin: 0.1 },
            { kind: 'ring', inner: 0.66, outer: 0.68, role: 'accent' },
            { kind: 'segments', inner: 0.5, outer: 0.62, count: 24, gap: 0.5, role: 'accent', spin: -0.2 },
            { kind: 'polygon', inner: 0.26, outer: 0.34, sides: 6, spin: 0.3 },
            { kind: 'core', outer: 0.1, role: 'c4', glow: 0.6 }
        ],
        effects: []
    }),
    template('keyring', 'Keyring', 'A fingerprint of your public key, readable around the rim.', 'Text', 34, {
        layers: [
            { kind: 'ring', inner: 0.955, outer: 1 },
            { kind: 'glyphs', source: 'key', radius: 0.85, size: 0.11, repeat: true, role: 'accent', spin: 0.08 },
            { kind: 'ring', inner: 0.72, outer: 0.74 },
            { kind: 'segments', inner: 0.5, outer: 0.66, count: 8, gap: 0.12, alt: 2, altRole: 'c1', altOpacity: 0.9, spin: -0.25 },
            { kind: 'lattice', radius: 0.4, spacing: 0.12, size: 0.02, role: 'c4', opacity: 0.7 }
        ],
        effects: [{ id: 'scan', glow: 40 }]
    }),
    template('lotus', 'Lotus', 'Layered petals with one ring of them adrift.', 'Organic', 36, {
        layers: [
            { kind: 'wave', radius: 0.78, amplitude: 0.16, waves: 8, shape: 'scallop', fill: true, opacity: 0.35 },
            { kind: 'wave', radius: 0.6, amplitude: 0.14, waves: 8, shape: 'scallop', phase: 180, fill: true, role: 'accent', opacity: 0.4, spin: 0.1 },
            { kind: 'wave', radius: 0.88, amplitude: 0.07, waves: 16, width: 0.03, role: 'c1', spin: -0.15, glow: 0.4 },
            { kind: 'star', outer: 0.4, inner: 0.2, points: 8, width: 0.03, role: 'c4', spin: 0.2 },
            { kind: 'core', outer: 0.1, role: 'c4', glow: 0.8, pulse: 0.4 },
            { kind: 'wave', radius: 0.5, amplitude: 0.1, waves: 8, width: 0.025, shape: 'scallop', role: 'accent', lift: 0.3, float: 0.5, spin: 0.3, blend: 'add', glow: 0.5 }
        ],
        effects: [{ id: 'motes', glow: 45 }]
    }),
    template('sigil', 'Sigil', 'Interlocked triangles around a seven-pointed star.', 'Organic', 26, {
        layers: [
            { kind: 'ring', inner: 0.95, outer: 1 },
            { kind: 'polygon', inner: 0.78, outer: 0.84, sides: 3, rotation: 90, role: 'accent', spin: 0.12 },
            { kind: 'polygon', inner: 0.78, outer: 0.84, sides: 3, rotation: 270, role: 'c1', spin: 0.12 },
            { kind: 'star', outer: 0.7, inner: 0.32, points: 7, width: 0.035, spin: -0.2, glow: 0.3 },
            { kind: 'dots', radius: 0.9, size: 0.03, count: 7, role: 'c4' },
            { kind: 'core', outer: 0.1, role: 'accent', pulse: 0.5 }
        ],
        effects: []
    })
]);

const TEMPLATE_BY_ID = new Map(DISC_DESIGN_TEMPLATES.map((entry) => [entry.id, entry]));

export function getDiscDesignTemplate(id) {
    return TEMPLATE_BY_ID.get(id) || null;
}

/** The design every "start from nothing" begins with: one rim and a core. */
export function blankDiscDesign() {
    return normalizeAvatarDiscDesign({
        layers: [
            { kind: 'ring', inner: 0.92, outer: 1 },
            { kind: 'core', outer: 0.12, role: 'accent' }
        ],
        effects: []
    });
}

// --- Generated from the owner's key ------------------------------------------

/**
 * Compose a design from the owner's key. The classic `signature` pattern has
 * to be rebuilt by every peer from the key alone, which limits it to what a
 * stable seeded routine can draw; this one runs once, on the owner's machine,
 * and its output is ordinary authored data — so it can reach for everything
 * the composed format has, and the owner can keep editing what it made.
 */
export function generateSignatureDesign(seed = '', variant = 0) {
    const random = seededRandom(hashAvatarSeed(`${seed}#design#${variant || 0}`));
    const between = (min, max) => min + random() * (max - min);
    const whole = (min, max) => Math.floor(between(min, max + 1));
    const chance = (probability) => random() < probability;
    const pick = (list) => list[Math.floor(random() * list.length)];
    const turn = () => (chance(0.5) ? 1 : -1) * between(0.12, 0.6);
    const lead = chance(0.5) ? 'primary' : 'accent';
    const other = lead === 'primary' ? 'accent' : 'primary';
    const tone = () => pick(['c1', 'c1', 'c2', 'c4']);
    const layers = [];

    // The rim decides the silhouette, so it is drawn first and from the
    // widest set of choices.
    const rim = pick(['band', 'ticks', 'segments', 'gear', 'frame', 'key']);
    if (rim === 'band') {
        layers.push({ kind: 'ring', inner: between(0.9, 0.95), outer: 1, role: lead, glow: between(0, 0.4) });
    } else if (rim === 'ticks') {
        layers.push({ kind: 'ring', inner: 0.965, outer: 1, role: lead });
        layers.push({
            kind: 'spokes', inner: between(0.8, 0.86), outer: 0.95, count: pick([36, 48, 60, 72]),
            width: 0.01, every: pick([3, 4, 5, 6]), minor: between(0.35, 0.6), role: other
        });
    } else if (rim === 'segments') {
        layers.push({
            kind: 'segments', inner: between(0.88, 0.92), outer: 1, count: whole(8, 22),
            gap: between(0.08, 0.3), role: lead, alt: whole(2, 5), altRole: other,
            altOpacity: 0.95, spin: turn()
        });
    } else if (rim === 'gear') {
        layers.push({
            kind: 'wave', radius: 0.93, amplitude: between(0.03, 0.05), waves: whole(10, 22),
            width: 0.06, shape: pick(['square', 'saw', 'sine']), role: lead, spin: turn()
        });
    } else if (rim === 'frame') {
        const sides = whole(5, 9);
        layers.push({ kind: 'polygon', inner: 0.9, outer: 1, sides, rotation: whole(0, 60), role: lead });
        layers.push({ kind: 'dots', radius: 0.95, size: 0.03, count: sides, role: other, glow: 0.4 });
    } else {
        layers.push({ kind: 'ring', inner: 0.965, outer: 1, role: lead });
        layers.push({ kind: 'glyphs', source: 'key', radius: 0.87, size: 0.1, repeat: true, role: other, spin: between(0.05, 0.12) });
    }

    // Two bands across the face, never the same motif twice.
    const motifs = ['segments', 'comets', 'scatter', 'burst', 'chevrons', 'star',
        'spiral', 'lattice', 'strata', 'wave'];
    let edge = between(0.74, 0.8);
    for (let band = 0; band < 2; band++) {
        const motif = motifs.splice(Math.floor(random() * motifs.length), 1)[0];
        const role = band === 0 ? other : chance(0.5) ? lead : tone();
        const depth = between(0.12, 0.2);
        const inner = Math.max(0.24, edge - depth);
        if (motif === 'segments') {
            layers.push({
                kind: 'segments', inner, outer: edge, count: whole(5, 16), gap: between(0.1, 0.45),
                role, alt: chance(0.5) ? whole(2, 4) : 0, altRole: tone(), altOpacity: 0.95, spin: turn()
            });
        } else if (motif === 'comets') {
            layers.push({
                kind: 'segments', inner: edge - 0.06, outer: edge, count: whole(2, 4), gap: between(0.3, 0.6),
                fade: 0.9, role, spin: turn() * 1.8, glow: 0.4
            });
        } else if (motif === 'scatter') {
            layers.push({
                kind: 'dots', radius: (inner + edge) / 2, size: between(0.018, 0.03), count: whole(16, 36),
                scatter: between(0.5, 1), seed: whole(0, 999), role, spin: turn() * 0.5
            });
        } else if (motif === 'burst') {
            layers.push({
                kind: 'spokes', inner, outer: edge, count: whole(8, 24), width: between(0.014, 0.04),
                taper: between(0, 1), jitter: between(0.3, 0.9), seed: whole(0, 999),
                fromCenter: true, role, spin: turn()
            });
        } else if (motif === 'chevrons') {
            layers.push({
                kind: 'chevrons', radius: (inner + edge) / 2, size: depth * 0.9, count: whole(4, 12),
                notch: between(0.2, 0.5), point: pick(['out', 'in', 'ccw', 'cw']), role, spin: turn()
            });
        } else if (motif === 'star') {
            layers.push({
                kind: 'star', outer: edge, inner: Math.max(0.12, inner - 0.12), points: whole(4, 9),
                rotation: whole(0, 90), width: between(0.025, 0.05), role, spin: turn() * 0.6, glow: 0.3
            });
        } else if (motif === 'spiral') {
            layers.push({
                kind: 'spiral', inner: Math.max(0.14, inner - 0.15), outer: edge, arms: whole(2, 5),
                turns: between(0.25, 0.8), width: between(0.03, 0.06), taper: between(0.3, 0.8),
                role, spin: turn()
            });
        } else if (motif === 'lattice') {
            layers.push({
                kind: 'lattice', radius: edge, inner: Math.max(0, inner - 0.1), spacing: between(0.12, 0.18),
                size: 0.02, pattern: pick(['hex', 'square']), role, opacity: 0.75
            });
        } else if (motif === 'strata') {
            const lines = whole(3, 5);
            const drift = whole(0, 360);
            layers.push({
                kind: 'arcset',
                marks: Array.from({ length: lines }, (_, index) => ({
                    s: drift + index * whole(20, 60),
                    w: whole(110, 320),
                    i: edge - (index + 1) * (depth / lines) + 0.012,
                    o: edge - index * (depth / lines)
                })),
                role, spin: turn() * 0.5
            });
        } else {
            layers.push({
                kind: 'wave', radius: (inner + edge) / 2, amplitude: depth * 0.3, waves: whole(6, 16),
                width: 0.03, shape: pick(['sine', 'scallop', 'saw']), role, spin: turn()
            });
        }
        edge = inner - between(0.05, 0.1);
    }

    // The centre.
    const heart = pick(['core', 'ringed', 'star', 'frame']);
    const centre = Math.max(0.08, Math.min(0.2, edge - 0.04));
    if (heart === 'core') {
        layers.push({ kind: 'core', outer: centre, role: other, glow: between(0.4, 0.9), pulse: chance(0.5) ? 0.4 : 0 });
    } else if (heart === 'ringed') {
        layers.push({ kind: 'ring', inner: centre + 0.03, outer: centre + 0.07, role: lead });
        layers.push({ kind: 'core', outer: centre * 0.6, role: other, glow: 0.6 });
    } else if (heart === 'star') {
        layers.push({ kind: 'star', outer: centre + 0.06, inner: centre * 0.45, points: whole(4, 8), role: other, glow: 0.5, spin: turn() });
    } else {
        layers.push({ kind: 'polygon', inner: centre, outer: centre + 0.05, sides: whole(3, 8), role: lead, spin: turn() });
        layers.push({ kind: 'core', outer: centre * 0.5, role: other, glow: 0.6 });
    }

    // Most discs lift something off the face — that is the part a classic
    // signature could never do.
    const space = pick(['gyro', 'gyro', 'halo', 'motes', 'frame', 'none']);
    if (space === 'gyro') {
        const rings = whole(1, 3);
        const lean = whole(48, 72);
        for (let index = 0; index < rings; index++) {
            const reach = 1.08 + index * 0.09;
            layers.push({
                kind: 'ring', inner: reach, outer: reach + 0.04, role: index % 2 ? other : tone(),
                tilt: lean, heading: Math.round(index * 360 / rings), orbit: turn() * 1.4,
                blend: 'add', glow: 0.5
            });
        }
    } else if (space === 'halo') {
        layers.push({
            kind: 'ring', inner: between(0.5, 0.7), outer: between(0.74, 0.8), sweep: whole(220, 360),
            role: tone(), lift: between(0.35, 0.7), float: between(0.2, 0.5), spin: turn(),
            blend: 'add', glow: 0.5
        });
    } else if (space === 'motes') {
        layers.push({
            kind: 'dots', radius: between(0.45, 0.8), size: 0.03, count: whole(4, 9), role: tone(),
            lift: between(0.4, 0.8), float: between(0.3, 0.6), spin: turn() * 1.5, glow: 0.6
        });
    } else if (space === 'frame') {
        layers.push({
            kind: 'polygon', inner: 1.06, outer: 1.11, sides: whole(3, 6), role: tone(),
            tilt: whole(20, 40), orbit: turn(), blend: 'add', glow: 0.4
        });
    }

    const design = { layers, effects: [] };
    if (chance(0.38)) {
        design.shell = {
            sides: chance(0.7) ? whole(5, 8) : 0,
            thickness: between(1, 1.9),
            ...(chance(0.5) ? { edge: lead } : {}),
            ...(chance(0.3) ? { finish: 'metal' } : {})
        };
    }
    const marker = pick(['dot', 'dot', 'arrow', 'diamond', 'bar']);
    if (marker !== 'dot') design.marker = { shape: marker, size: between(1.1, 1.5) };
    if (chance(0.45)) {
        design.effects.push({
            id: pick(['bloom', 'underglow', 'motes', 'echo', 'scan']),
            glow: whole(35, 55)
        });
    }
    return normalizeAvatarDiscDesign(design);
}

/** A motion speed that suits a generated design: the key picks that too. */
export function generateSignatureMotion(seed = '', variant = 0) {
    const random = seededRandom(hashAvatarSeed(`${seed}#motion#${variant || 0}`));
    return 30 + Math.round(random() * 40);
}
