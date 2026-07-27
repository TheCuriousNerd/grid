import { splitSerializedColor } from './color.js';

// Avatar positions are body roots shared by presence, physics, and movement.
// The disc itself rests above that root and adds a small visual-only hover bob.
// Camera rigs must use this stable center height rather than the animated child.
export const AVATAR_DISC_CENTER_HEIGHT = 0.3;

// Every pattern primitive is drawn twice — the composed face is cloned onto the
// underside — and a busy room can hold dozens of discs. Patterns that scale
// their segment counts with `detail` are trimmed against this budget rather
// than being allowed to grow without bound.
export const MAX_AVATAR_DISC_PRIMITIVES = 48;

// Layer radii are fractions of the disc radius so the same descriptors can be
// rasterized by the Three.js entity and by the Cyberdeck's SVG preview.
const ring = (inner, outer, role, opacity, extra = {}) =>
    ({ kind: 'ring', inner, outer, role, opacity, ...extra });
const arcs = (inner, outer, count, gap, role, opacity, extra = {}) =>
    ({ kind: 'arcs', inner, outer, count, gap, role, opacity, ...extra });
const dots = (radius, size, count, role, opacity, extra = {}) =>
    ({ kind: 'dots', radius, size, count, role, opacity, ...extra });
const disc = (outer, role, opacity, extra = {}) =>
    ({ kind: 'disc', outer, role, opacity, ...extra });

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
function seededRandom(seed) {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/**
 * The identity-derived pattern. Everything it chooses comes out of the seeded
 * stream, so a public key (plus the user's chosen variant) always produces the
 * same disc for every observer without transmitting the layout itself.
 */
function signatureLayers({ detail, random }) {
    const pick = (list) => list[Math.floor(random() * list.length)];
    const between = (min, max) => min + random() * (max - min);
    const layers = [];

    // Every signature keeps a readable outer identity band; only its
    // construction varies, so discs stay recognizable as Grid avatars.
    const rim = pick(['ring', 'arcs', 'arcs', 'dots']);
    if (rim === 'ring') {
        layers.push(ring(between(0.88, 0.93), 1, 'primary', 0.92));
    } else if (rim === 'arcs') {
        layers.push(arcs(0.9, 1, 6 + Math.round(detail * 10), between(0.04, 0.11),
            'primary', 0.9, {
                altRole: 'accent',
                altEvery: 2 + Math.floor(random() * 3),
                spin: between(0.18, 0.62)
            }));
    } else {
        layers.push(dots(0.95, 0.032, 8 + Math.round(detail * 12), 'primary', 0.9,
            { spin: between(-0.55, 0.55) }));
    }

    // Two to four interior tracks walking inward from the rim.
    const trackCount = 2 + Math.floor(random() * 3);
    let edge = between(0.8, 0.86);
    for (let i = 0; i < trackCount; i++) {
        const width = between(0.05, 0.13);
        const inner = edge - width;
        if (inner < 0.22) break;
        const role = random() < 0.45 ? 'accent' : 'primary';
        const opacity = between(0.68, 0.94);
        const spin = between(-0.6, 0.6);
        const kind = pick(['ring', 'ring', 'arcs', 'arcs', 'dots']);
        if (kind === 'ring') {
            // Partial rings read as telemetry; full rings read as structure.
            const partial = random() < 0.45;
            layers.push(ring(inner, edge, role, opacity, partial
                ? { start: between(0, Math.PI * 2), sweep: between(Math.PI * 0.4, Math.PI * 1.6), spin }
                : {}));
        } else if (kind === 'arcs') {
            layers.push(arcs(inner, edge, 3 + Math.round(detail * 9), between(0.06, 0.5),
                role, opacity, {
                    offset: between(0, Math.PI),
                    spin,
                    ...(random() < 0.5
                        ? { altRole: role === 'accent' ? 'primary' : 'accent', altEvery: 2 + Math.floor(random() * 3) }
                        : {})
                }));
        } else {
            layers.push(dots((inner + edge) / 2, Math.min(0.034, width / 2),
                4 + Math.round(detail * 10), role, opacity, { spin }));
        }
        edge = inner - between(0.05, 0.12);
    }

    layers.push(disc(between(0.1, 0.2), random() < 0.5 ? 'accent' : 'primary', 0.9));
    return layers;
}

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

export const MAX_AVATAR_DISC_VARIANT = 999;

export const DEFAULT_AVATAR_DISC = Object.freeze({
    style: 'relay',
    body: '#252936',
    accent: null,
    marker: null,
    detail: 76,
    motion: 34,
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
 * Public/network-safe avatar-disc schema. Keeping it tiny and normalized
 * makes it suitable for encrypted profiles and the 10 Hz presence payload:
 * the pattern itself is never transmitted, only the handful of scalars a peer
 * needs to rebuild it locally.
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
    return {
        style,
        body,
        accent,
        marker,
        detail: boundedPercent(raw.detail, styleDefaults.detail),
        motion: boundedPercent(raw.motion, styleDefaults.motion),
        effect,
        glow: boundedPercent(raw.glow, EFFECT_BY_ID.get(effect).glow),
        variant: Number.isFinite(variantNumber)
            ? Math.min(MAX_AVATAR_DISC_VARIANT, Math.max(0, Math.round(variantNumber)))
            : DEFAULT_AVATAR_DISC.variant
    };
}

export function getAvatarDiscStyle(id) {
    return STYLE_BY_ID.get(id) || STYLE_BY_ID.get(DEFAULT_AVATAR_DISC.style);
}

export function getAvatarDiscEffect(id) {
    return EFFECT_BY_ID.get(id) || EFFECT_BY_ID.get(DEFAULT_AVATAR_DISC.effect);
}

function primitiveCost(layer) {
    if (layer.kind === 'arcs' || layer.kind === 'dots') {
        return Math.max(1, Math.round(layer.count) || 1);
    }
    return 1;
}

function sanitizeLayer(layer, budget) {
    const inner = Math.min(0.99, Math.max(0, Number(layer.inner) || 0));
    const outer = Math.min(1, Math.max(inner + 0.01, Number(layer.outer) || 0.01));
    const base = {
        kind: layer.kind,
        role: layer.role === 'accent' ? 'accent' : 'primary',
        opacity: Math.min(1, Math.max(0.05, Number(layer.opacity) || 0.8)),
        spin: Number.isFinite(layer.spin) ? layer.spin : 0
    };
    if (layer.kind === 'disc') {
        return { ...base, kind: 'disc', outer: Math.min(1, Math.max(0.02, Number(layer.outer) || 0.1)) };
    }
    if (layer.kind === 'dots') {
        const count = Math.max(1, Math.min(budget, Math.round(Number(layer.count) || 1)));
        return {
            ...base,
            kind: 'dots',
            count,
            step: Math.PI * 2 / count,
            offset: Number(layer.offset) || 0,
            radius: Math.min(1, Math.max(0.03, Number(layer.radius) || 0.5)),
            size: Math.min(0.12, Math.max(0.008, Number(layer.size) || 0.03))
        };
    }
    if (layer.kind === 'arcs') {
        const count = Math.max(1, Math.min(budget, Math.round(Number(layer.count) || 1)));
        const step = Math.PI * 2 / count;
        const gap = Math.min(step * 0.98, Math.max(0, Number(layer.gap) || 0));
        return {
            ...base,
            kind: 'arcs',
            inner,
            outer,
            count,
            gap,
            // `offset` is the start angle of the first arc, so a renderer only
            // has to walk `offset + index * step`. A centered run starts
            // halfway through a step so paired tracks interlock instead of
            // lining their seams up.
            offset: (Number(layer.offset) || 0) + gap / 2 + (layer.centered ? step / 2 : 0),
            step,
            sweep: Math.max(0.025, step - gap),
            ...(layer.altRole
                ? {
                    altRole: layer.altRole === 'accent' ? 'accent' : 'primary',
                    altEvery: Math.max(2, Math.round(Number(layer.altEvery) || 2)),
                    altOffset: Math.max(0, Math.round(Number(layer.altOffset) || 0)),
                    altOpacity: Math.min(1, Math.max(0.05,
                        Number(layer.altOpacity) || base.opacity))
                }
                : {})
        };
    }
    const sweep = Number.isFinite(layer.sweep)
        ? Math.min(Math.PI * 2, Math.max(0.02, layer.sweep))
        : Math.PI * 2;
    return {
        ...base,
        kind: 'ring',
        inner,
        outer,
        start: Number.isFinite(layer.start) ? layer.start : 0,
        sweep
    };
}

/**
 * Turn a normalized appearance into renderer-agnostic layer descriptors. Both
 * `AvatarEntity` and the Cyberdeck preview consume this, so a new pattern is a
 * data change in one catalog rather than two parallel drawing routines.
 *
 * `seed` is the owner's public key: identity patterns hash it locally so the
 * layout never has to ride the presence payload.
 */
export function buildAvatarDiscLayers(appearance, { seed = '' } = {}) {
    const resolved = appearance && typeof appearance.style === 'string'
        ? appearance
        : normalizeAvatarDisc(appearance);
    const style = getAvatarDiscStyle(resolved.style);
    const random = style.identity
        ? seededRandom(hashAvatarSeed(`${seed}#${resolved.variant || 0}`))
        // Non-identity patterns must not consume entropy, but a generator is
        // always supplied so a catalog entry can never read undefined.
        : seededRandom(hashAvatarSeed(style.id));
    let produced = [];
    try {
        produced = style.layers({ detail: resolved.detail / 100, random, seed }) || [];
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
