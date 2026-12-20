// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
/**
 * Composed identity discs — avatar-disc format 2.
 *
 * A classic disc is thirteen scalars that select one catalog pattern. A
 * composed disc keeps every one of those scalars (they stay the palette, the
 * motion controls, and the look an older build falls back to) and adds a
 * `design`: an authored stack of layers, a shell, a facing marker, and a list
 * of ambient effects.
 *
 * This module owns the design schema and imports nothing from the classic
 * catalog, so `avatarDisc.js` can depend on it without a cycle. Three
 * properties hold the format together:
 *
 *  - A design is plain bounded JSON. Every number is clamped and rounded,
 *    every choice comes from a closed list, and the serialized size is capped,
 *    so a design is safe to accept from a peer and cheap to compare.
 *  - Layers lower into SHAPES (strips, fans, polygons) in disc-plane
 *    coordinates. Both renderers consume those shapes, so a new kind is one
 *    lowering function rather than a drawing routine per renderer.
 *  - An authored design never reads the owner's key, with one explicit
 *    exception: a glyph ring whose `source` is `key` prints a fingerprint of
 *    it, and that is a value every peer already holds.
 */

const TAU = Math.PI * 2;
const DEG = Math.PI / 180;

export const AVATAR_DISC_DESIGN_VERSION = 2;
export const MAX_DISC_DESIGN_LAYERS = 16;
export const MAX_DISC_DESIGN_EFFECTS = 3;
export const DISC_PALETTE_SLOTS = 4;
export const MAX_DISC_LAYER_MARKS = 48;
export const MAX_DISC_GLYPH_CHARS = 24;

// A glyph ring is the one layer that costs a texture rather than triangles,
// and every disc in the room pays for its own. Rings past this many are not
// drawn — by either renderer, for every peer alike.
export const MAX_DISC_GLYPH_LAYERS = 2;

// A design rides the appearance broadcast and the mesh roster, whose server
// cap is 8192 characters for the whole disc. Trimming to this leaves room for
// the classic fields that travel beside it.
export const MAX_DISC_DESIGN_CHARS = 6000;

// Composed layers are merged into one geometry per material, so the classic
// per-mark primitive budget does not describe their cost. Triangles do: this
// is the most one face may spend, and the face is drawn twice.
export const MAX_AVATAR_DISC_TRIANGLES = 6000;

// Layers may reach past the rim (a halo floating over the disc is the point of
// lifting one), but not so far that a disc claims the room.
export const MAX_DISC_RADIUS = 1.6;

/**
 * Colour roles a layer may take. `primary` is the profile's identity colour
 * and `accent` the disc's secondary glow — the same two the classic patterns
 * use — and `c1`..`c4` are the design's own palette slots.
 */
export const DISC_COLOR_ROLES = Object.freeze(['primary', 'accent', 'c1', 'c2', 'c3', 'c4']);
const ROLE_SET = new Set(DISC_COLOR_ROLES);

export const DISC_COLOR_ROLE_LABELS = Object.freeze({
    primary: 'Identity glow',
    accent: 'Secondary glow',
    c1: 'Palette 1',
    c2: 'Palette 2',
    c3: 'Palette 3',
    c4: 'Palette 4'
});

/**
 * Per-layer motion manners. These are the classic motion styles by id; a test
 * holds the two lists together so a new style reaches composed layers too.
 */
export const DISC_LAYER_MANNERS = Object.freeze(['steady', 'sway', 'tick', 'drift', 'surge']);

// --- Parameter specs ---------------------------------------------------------
//
// One spec drives three things: how an untrusted value is normalized, what the
// lowering reads when the value is absent, and which control the builder draws.
// Keeping them together is what stops the editor offering a value the format
// would then clamp away.

const spec = (type, key, label, fields) => Object.freeze({ type, key, label, ...fields });
const num = (key, label, min, max, step, fallback, extra = {}) =>
    spec('number', key, label, { min, max, step, fallback, ...extra });
const int = (key, label, min, max, fallback, extra = {}) =>
    spec('number', key, label, { min, max, step: 1, fallback, integer: true, ...extra });
// Angles step a whole degree at a time in the builder but keep a tenth, so a
// converted classic pattern lands its marks where they were rather than on the
// nearest degree.
const deg = (key, label, fallback = 0, extra = {}) =>
    spec('number', key, label,
        { min: 0, max: 360, step: 1, digits: 1, fallback, unit: '°', wrap: true, ...extra });
const pick = (key, label, choices, fallback, extra = {}) =>
    spec('choice', key, label, { choices: Object.freeze(choices), fallback, ...extra });
const flag = (key, label, extra = {}) => spec('bool', key, label, { fallback: false, ...extra });
const role = (key, label, fallback, extra = {}) => spec('role', key, label, { fallback, ...extra });
const color = (key, label, fallback, extra = {}) => spec('color', key, label, { fallback, ...extra });
const text = (key, label, max, fallback, extra = {}) =>
    spec('text', key, label, { max, fallback, ...extra });
const marks = (key, label, fields, extra = {}) =>
    spec('marks', key, label, { fields: Object.freeze(fields), fallback: Object.freeze([]), ...extra });

const radius = (key, label, fallback, extra = {}) =>
    num(key, label, 0, MAX_DISC_RADIUS, 0.005, fallback, extra);

function decimals(step) {
    if (!(step > 0) || step >= 1) return 0;
    return Math.min(4, Math.max(0, Math.ceil(-Math.log10(step) - 1e-9)));
}

function roundTo(value, digits) {
    const factor = 10 ** digits;
    // `+ 0` folds the -0 a negative value rounds to; -0 and 0 serialize alike
    // but compare unequal under deepStrictEqual, which is how designs are
    // compared everywhere else.
    return Math.round(value * factor) / factor + 0;
}

function readNumber(definition, value) {
    const numeric = typeof value === 'number' ? value
        : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
    if (!Number.isFinite(numeric)) return definition.fallback;
    let resolved = numeric;
    if (definition.wrap) {
        // 360 is a meaningful authored value for a sweep, but an angle that
        // only positions something is the same angle at 0.
        resolved = ((resolved % 360) + 360) % 360;
    }
    resolved = Math.min(definition.max, Math.max(definition.min, resolved));
    return definition.integer
        ? Math.round(resolved)
        : roundTo(resolved, definition.digits ?? decimals(definition.step));
}

const HEX = /^#[0-9a-f]{6}$/i;

// Unicode "Other": controls, format characters (bidi overrides, joiners),
// unpaired surrogates, private use, unassigned. A glyph ring is drawn on other
// people's screens, so it gets the same treatment a display name would.
const UNSAFE_TEXT = /\p{C}/u;

function readText(definition, value) {
    if (typeof value !== 'string') return definition.fallback;
    const kept = [];
    for (const character of value) {
        if (UNSAFE_TEXT.test(character)) continue;
        kept.push(character);
        if (kept.length >= definition.max) break;
    }
    const cleaned = kept.join('').replace(/\s+/g, ' ').trim();
    return cleaned || definition.fallback;
}

function readParam(definition, value) {
    switch (definition.type) {
        case 'number':
            return readNumber(definition, value);
        case 'choice':
            return definition.choices.includes(value) ? value : definition.fallback;
        case 'bool':
            return value === true;
        case 'role':
            return ROLE_SET.has(value) ? value : definition.fallback;
        case 'color':
            return typeof value === 'string' && HEX.test(value)
                ? value.toLowerCase() : definition.fallback;
        case 'text':
            return readText(definition, value);
        case 'marks':
            return readMarks(definition, value);
        default:
            return definition.fallback;
    }
}

function readMarks(definition, value) {
    if (!Array.isArray(value)) return [];
    const out = [];
    for (const entry of value) {
        if (out.length >= MAX_DISC_LAYER_MARKS) break;
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        const mark = {};
        for (const field of definition.fields) {
            const resolved = readParam(field, entry[field.key]);
            // Optional fields inherit from the layer when absent, so an
            // inherited value is simply not written.
            if (field.optional && (resolved === null || resolved === undefined)) continue;
            mark[field.key] = resolved;
        }
        out.push(mark);
    }
    return out;
}

// --- Layer kinds -------------------------------------------------------------

const ALT_FIELDS = [
    int('alt', 'Alternate every', 0, 12, 0,
        { hint: 'Every Nth mark takes the alternate color. 0 or 1 turns it off.' }),
    int('altShift', 'Alternate from', 0, 11, 0, { when: (l) => l.alt >= 2 }),
    role('altRole', 'Alternate color', 'accent', { when: (l) => l.alt >= 2 }),
    num('altOpacity', 'Alternate opacity', 0.05, 1, 0.01, 0.9, { when: (l) => l.alt >= 2 })
];

const SEED_FIELD = (when) => int('seed', 'Arrangement', 0, 999, 0, {
    when,
    hint: 'Picks which irregular arrangement is used. It is part of the design, so every peer sees the same one.'
});

const layerKind = (id, label, description, group, params, extra = {}) =>
    Object.freeze({ id, label, description, group, params: Object.freeze(params), ...extra });

export const DISC_LAYER_KINDS = Object.freeze([
    layerKind('ring', 'Ring', 'A solid band — a full circle or any slice of one.', 'Bands', [
        radius('inner', 'Inner radius', 0.86),
        radius('outer', 'Outer radius', 1, { min: 0.02 }),
        deg('start', 'Start angle'),
        num('sweep', 'Arc length', 4, 360, 1, 360, { unit: '°', digits: 1 }),
        num('fade', 'Tail fade', 0, 1, 0.01, 0,
            { hint: 'Fades the band toward its trailing end, like a comet.' })
    ]),
    layerKind('segments', 'Segments', 'A band cut into evenly spaced pieces.', 'Bands', [
        radius('inner', 'Inner radius', 0.7),
        radius('outer', 'Outer radius', 0.84, { min: 0.02 }),
        int('count', 'Pieces', 1, 72, 12),
        // Three places, not two: a classic pattern can leave pieces only a
        // fortieth of their step wide, and a coarser gap would double them.
        num('gap', 'Gap', 0, 0.99, 0.01, 0.25,
            { digits: 3, hint: 'How much of each step is left empty.' }),
        deg('offset', 'Rotation'),
        num('fade', 'Tail fade', 0, 1, 0.01, 0),
        ...ALT_FIELDS
    ]),
    layerKind('arcset', 'Free arcs', 'Arcs placed one by one, each with its own reach.', 'Bands', [
        marks('marks', 'Arcs', [
            num('s', 'Start', 0, 360, 0.1, 0, { unit: '°', wrap: true }),
            num('w', 'Length', 1, 360, 0.1, 40, { unit: '°' }),
            radius('i', 'Inner', 0.6),
            radius('o', 'Outer', 0.8, { min: 0.02 }),
            role('r', 'Color', null, { optional: true }),
            num('a', 'Opacity', 0.05, 1, 0.01, null, { optional: true })
        ])
    ]),
    layerKind('dots', 'Dots', 'Points spaced around a circle.', 'Marks', [
        radius('radius', 'Ring radius', 0.75, { min: 0.02 }),
        num('size', 'Dot size', 0.008, 0.2, 0.002, 0.03),
        int('count', 'Dots', 1, 96, 16),
        deg('offset', 'Rotation'),
        num('scatter', 'Scatter', 0, 1, 0.01, 0,
            { hint: 'Breaks the even spacing into a deliberate scatter.' }),
        SEED_FIELD((l) => l.scatter > 0),
        ...ALT_FIELDS
    ]),
    layerKind('dotset', 'Free dots', 'Points placed one by one.', 'Marks', [
        marks('marks', 'Dots', [
            num('g', 'Angle', 0, 360, 0.1, 0, { unit: '°', wrap: true }),
            radius('d', 'Distance', 0.7),
            num('z', 'Size', 0.006, 0.2, 0.002, 0.03),
            role('r', 'Color', null, { optional: true }),
            num('a', 'Opacity', 0.05, 1, 0.01, null, { optional: true })
        ])
    ]),
    layerKind('spokes', 'Spokes', 'Straight bars radiating from the center: ticks, rays, spikes.', 'Marks', [
        radius('inner', 'Inner radius', 0.72),
        radius('outer', 'Outer radius', 0.94, { min: 0.02 }),
        int('count', 'Spokes', 1, 120, 36),
        num('width', 'Width', 0.004, 0.2, 0.002, 0.014),
        deg('offset', 'Rotation'),
        num('taper', 'Taper', 0, 1, 0.01, 0,
            { hint: 'Narrows each spoke toward its outer end.' }),
        int('every', 'Major every', 0, 12, 0,
            { hint: 'Every Nth spoke stays full length; the rest are shortened.' }),
        num('minor', 'Minor length', 0.1, 1, 0.01, 0.5, { when: (l) => l.every >= 2 }),
        flag('fromCenter', 'Anchor at inner end', { when: (l) => l.every >= 2 || l.jitter > 0 }),
        num('jitter', 'Uneven lengths', 0, 1, 0.01, 0),
        SEED_FIELD((l) => l.jitter > 0)
    ]),
    layerKind('chevrons', 'Chevrons', 'Arrowheads pointing along or across a circle.', 'Marks', [
        radius('radius', 'Ring radius', 0.8, { min: 0.02 }),
        num('size', 'Size', 0.02, 0.5, 0.005, 0.12),
        int('count', 'Chevrons', 1, 48, 8),
        deg('offset', 'Rotation'),
        num('aspect', 'Width', 0.3, 3, 0.05, 1),
        num('notch', 'Notch', 0, 0.8, 0.01, 0.35,
            { hint: '0 is a solid triangle; higher cuts it into an arrowhead.' }),
        pick('point', 'Pointing', ['out', 'in', 'ccw', 'cw'], 'out', {
            choiceLabels: { out: 'Outward', in: 'Inward', ccw: 'Counter-clockwise', cw: 'Clockwise' }
        })
    ]),
    layerKind('lattice', 'Lattice', 'A field of points on a square or hexagonal grid.', 'Marks', [
        radius('radius', 'Outer limit', 0.82, { min: 0.1 }),
        radius('inner', 'Inner limit', 0, { max: 1.2 }),
        num('spacing', 'Spacing', 0.07, 0.6, 0.005, 0.17),
        num('size', 'Dot size', 0.008, 0.12, 0.002, 0.022),
        pick('pattern', 'Grid', ['hex', 'square'], 'hex',
            { choiceLabels: { hex: 'Hexagonal', square: 'Square' } }),
        deg('rotation', 'Rotation')
    ]),
    layerKind('core', 'Core', 'A filled disc.', 'Shapes', [
        radius('outer', 'Radius', 0.16, { min: 0.02, max: 1.2 })
    ]),
    layerKind('polygon', 'Polygon', 'A straight-sided frame.', 'Shapes', [
        radius('inner', 'Inner radius', 0.78),
        radius('outer', 'Outer radius', 0.86, { min: 0.02 }),
        int('sides', 'Sides', 3, 12, 6),
        deg('rotation', 'Rotation')
    ]),
    layerKind('star', 'Star', 'A pointed star, solid or as an outline.', 'Shapes', [
        radius('outer', 'Tip radius', 0.9, { min: 0.05 }),
        radius('inner', 'Valley radius', 0.45, { min: 0.02 }),
        int('points', 'Points', 3, 24, 5),
        deg('rotation', 'Rotation'),
        num('width', 'Outline width', 0, 0.4, 0.005, 0,
            { hint: '0 fills the star; anything above draws its outline.' })
    ]),
    layerKind('wave', 'Wave', 'A band that ripples: gears, petals, scallops.', 'Shapes', [
        radius('radius', 'Mid radius', 0.75, { min: 0.05 }),
        num('amplitude', 'Ripple height', 0, 0.4, 0.005, 0.08),
        int('waves', 'Ripples', 2, 48, 12),
        num('width', 'Band width', 0.01, 0.5, 0.005, 0.06, { when: (l) => !l.fill }),
        pick('shape', 'Profile', ['sine', 'square', 'saw', 'scallop'], 'sine', {
            choiceLabels: { sine: 'Smooth', square: 'Gear', saw: 'Sawtooth', scallop: 'Scallop' }
        }),
        deg('phase', 'Rotation'),
        flag('fill', 'Fill to center')
    ]),
    layerKind('spiral', 'Spiral', 'Arms winding outward from the center.', 'Shapes', [
        radius('inner', 'Inner radius', 0.15),
        radius('outer', 'Outer radius', 0.95, { min: 0.05 }),
        int('arms', 'Arms', 1, 12, 3),
        num('turns', 'Winding', 0.05, 3, 0.01, 0.6),
        num('width', 'Arm width', 0.008, 0.25, 0.002, 0.05),
        num('taper', 'Taper', 0, 1, 0.01, 0.6),
        deg('offset', 'Rotation')
    ]),
    layerKind('glyphs', 'Glyph ring', 'Characters set around a circle: a callsign or your key.', 'Text', [
        pick('source', 'Text from', ['text', 'key'], 'text', {
            choiceLabels: { text: 'What I type', key: 'My public key' }
        }),
        text('text', 'Text', MAX_DISC_GLYPH_CHARS, 'GRID', { when: (l) => l.source === 'text' }),
        radius('radius', 'Ring radius', 0.82, { min: 0.1 }),
        num('size', 'Letter size', 0.05, 0.5, 0.005, 0.15),
        num('spacing', 'Spacing', 0.5, 3, 0.05, 1),
        flag('repeat', 'Repeat around the ring'),
        pick('facing', 'Letters face', ['out', 'in'], 'out',
            { choiceLabels: { out: 'Outward', in: 'Inward' } }),
        pick('font', 'Typeface', ['mono', 'sans', 'serif'], 'mono',
            { choiceLabels: { mono: 'Monospace', sans: 'Sans', serif: 'Serif' } }),
        deg('start', 'Start angle', 90)
    ])
]);

const KIND_BY_ID = new Map(DISC_LAYER_KINDS.map((entry) => [entry.id, entry]));

export function getDiscLayerKind(id) {
    return KIND_BY_ID.get(id) || null;
}

/**
 * Fields every layer has, whatever its kind. Only `role` and `opacity` are
 * always written; the rest are omitted at their neutral value, which keeps a
 * design small and means a neutral value can never change meaning later.
 */
export const DISC_LAYER_COMMON = Object.freeze([
    role('role', 'Color', 'primary', { group: 'Look', always: true }),
    num('opacity', 'Opacity', 0.05, 1, 0.01, 0.9, { group: 'Look', always: true }),
    pick('blend', 'Blend', ['normal', 'add'], 'normal', {
        group: 'Look',
        choiceLabels: { normal: 'Normal', add: 'Additive' },
        hint: 'Additive light brightens what is behind it, like a projection.'
    }),
    num('glow', 'Glow', 0, 1, 0.01, 0,
        { group: 'Look', hint: 'A soft aura bleeding past the edges of every mark.' }),
    num('spin', 'Spin', -3, 3, 0.01, 0, {
        group: 'Motion',
        hint: 'How fast this layer turns relative to the disc speed. Negative turns the other way.'
    }),
    pick('manner', 'Manner', ['', ...DISC_LAYER_MANNERS], '', {
        group: 'Motion',
        choiceLabels: {
            '': 'Follow the disc', steady: 'Steady', sway: 'Sway',
            tick: 'Tick', drift: 'Drift', surge: 'Surge'
        }
    }),
    num('pulse', 'Pulse', 0, 1, 0.01, 0,
        { group: 'Motion', hint: 'How deeply this layer breathes in brightness.' }),
    num('tempo', 'Pulse tempo', 0.1, 4, 0.05, 1, { group: 'Motion', when: (l) => l.pulse > 0 }),
    num('lift', 'Height', -0.6, 2.5, 0.01, 0, {
        group: 'Space',
        hint: 'Floats the layer above the face (or below it). 1 is one disc radius.'
    }),
    num('float', 'Bobbing', 0, 1, 0.01, 0, { group: 'Space' }),
    num('tilt', 'Tilt', 0, 90, 1, 0, {
        group: 'Space', unit: '°',
        hint: 'Leans the layer out of the disc plane. 90° stands it upright.'
    }),
    deg('heading', 'Tilt direction', 0, { group: 'Space', when: (l) => l.tilt > 0 }),
    num('orbit', 'Precession', -3, 3, 0.01, 0, {
        group: 'Space',
        hint: 'Swings a tilted or off-center layer around the disc axis, like a gyroscope ring.'
    }),
    num('cx', 'Offset X', -0.6, 0.6, 0.005, 0, { group: 'Space' }),
    num('cz', 'Offset Z', -0.6, 0.6, 0.005, 0, { group: 'Space' }),
    flag('hidden', 'Hidden', { group: 'Look' })
]);

// Keeping a band the right way round is a property of the layer, not of
// either field alone, so it runs after both have been read.
function reconcileLayer(values) {
    if ('inner' in values && 'outer' in values && values.outer < values.inner + 0.01) {
        values.outer = roundTo(Math.min(MAX_DISC_RADIUS, values.inner + 0.01), 3);
        if (values.outer < values.inner + 0.01) {
            values.inner = roundTo(Math.max(0, values.outer - 0.01), 3);
        }
    }
    if (Array.isArray(values.marks)) {
        for (const mark of values.marks) {
            if ('i' in mark && 'o' in mark && mark.o < mark.i + 0.01) {
                mark.o = roundTo(Math.min(MAX_DISC_RADIUS, mark.i + 0.01), 3);
                if (mark.o < mark.i + 0.01) mark.i = roundTo(Math.max(0, mark.o - 0.01), 3);
            }
        }
    }
    if (values.alt === 1) values.alt = 0;
    if (values.every === 1) values.every = 0;
}

function readLayerValues(definition, raw) {
    const values = {};
    for (const param of definition.params) values[param.key] = readParam(param, raw[param.key]);
    for (const param of DISC_LAYER_COMMON) values[param.key] = readParam(param, raw[param.key]);
    reconcileLayer(values);
    return values;
}

function normalizeLayer(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const definition = KIND_BY_ID.get(raw.kind);
    if (!definition) return null;
    const values = readLayerValues(definition, raw);
    const layer = { kind: definition.id };
    for (const param of definition.params) {
        // A field that does nothing in this configuration is not written, so
        // two designs that look identical also serialize identically.
        if (param.when && !param.when(values)) continue;
        layer[param.key] = values[param.key];
    }
    for (const param of DISC_LAYER_COMMON) {
        if (param.when && !param.when(values)) continue;
        if (param.always || values[param.key] !== param.fallback) {
            layer[param.key] = values[param.key];
        }
    }
    return layer;
}

/**
 * Every field of a layer with its defaults filled in — the form the lowering,
 * the renderers, and the builder's controls all read. Accepts a stored
 * (normalized) layer or anything layer-shaped.
 */
export function resolveDiscLayer(layer) {
    const definition = KIND_BY_ID.get(layer?.kind);
    if (!definition) return null;
    return { kind: definition.id, ...readLayerValues(definition, layer) };
}

/**
 * A new layer of `kind` at its defaults, with `overrides` applied and
 * normalized. Returns null for an unknown kind.
 */
export function createDiscLayer(kind, overrides = {}) {
    return normalizeLayer({ ...overrides, kind });
}

export function describeDiscLayer(layer) {
    const definition = KIND_BY_ID.get(layer?.kind);
    if (!definition) return 'Layer';
    const resolved = resolveDiscLayer(layer);
    const count = resolved.count ?? resolved.points ?? resolved.sides ?? resolved.arms
        ?? resolved.waves ?? (Array.isArray(resolved.marks) ? resolved.marks.length : null);
    if (definition.id === 'glyphs') {
        return resolved.source === 'key' ? 'Glyph ring · key' : `Glyph ring · ${resolved.text}`;
    }
    return count ? `${definition.label} · ${count}` : definition.label;
}

// --- Shell, marker, effects --------------------------------------------------

/**
 * The physical body. Every default reproduces the classic shell exactly, so a
 * design that never touches the shell — including one converted from a
 * classic pattern — keeps the body it had.
 */
export const DISC_SHELL_PARAMS = Object.freeze([
    int('sides', 'Sides', 0, 12, 0, { hint: '0 is round; 3 to 12 cuts the body into a polygon.' }),
    deg('rotation', 'Rotation', 0, { when: (s) => s.sides >= 3 }),
    num('thickness', 'Thickness', 0.3, 4, 0.05, 1),
    num('rim', 'Rim width', 0.02, 0.5, 0.005, 0.095),
    num('hole', 'Center opening', 0, 0.85, 0.005, 0),
    color('face', 'Face color', '#090b18'),
    num('faceOpacity', 'Face opacity', 0, 1, 0.01, 0.9,
        { hint: '0 removes the face plate and leaves an open ring.' }),
    pick('finish', 'Finish', ['matte', 'metal', 'gloss', 'ghost'], 'matte', {
        choiceLabels: { matte: 'Matte', metal: 'Brushed metal', gloss: 'Gloss', ghost: 'Ghost' }
    }),
    role('edge', 'Edge light', null, { optional: true, hint: 'A luminous line around the rim.' })
]);

export const DISC_MARKER_PARAMS = Object.freeze([
    pick('shape', 'Shape', ['dot', 'arrow', 'bar', 'diamond', 'ring'], 'dot', {
        choiceLabels: { dot: 'Dot', arrow: 'Arrow', bar: 'Bar', diamond: 'Diamond', ring: 'Ring' }
    }),
    num('size', 'Size', 0.4, 4, 0.05, 1),
    num('radius', 'Distance from center', 0, 1.4, 0.005, 0.8),
    num('lift', 'Height', 0, 1.5, 0.01, 0)
]);

/**
 * Ambient effects a composed disc may stack. The first seven are the classic
 * effects by id (a test holds labels and default intensities together); the
 * rest exist only for composed discs.
 */
export const DISC_DESIGN_EFFECTS = Object.freeze([
    Object.freeze({ id: 'bloom', label: 'Bloom', description: 'A soft halo bleeding past the rim.', glow: 55, classic: true }),
    Object.freeze({ id: 'pulse', label: 'Pulse', description: 'The luminous tracks breathe.', glow: 50, classic: true }),
    Object.freeze({ id: 'scan', label: 'Scan', description: 'A bright wedge sweeps the face.', glow: 60, classic: true }),
    Object.freeze({ id: 'echo', label: 'Echo', description: 'Rings shed outward on a slow cycle.', glow: 45, classic: true }),
    Object.freeze({ id: 'flicker', label: 'Flicker', description: 'An unstable hologram.', glow: 40, classic: true }),
    Object.freeze({ id: 'column', label: 'Column', description: 'A light shaft standing on the disc.', glow: 35, classic: true }),
    Object.freeze({ id: 'satellites', label: 'Satellites', description: 'Motes orbiting outside the rim.', glow: 60, classic: true }),
    Object.freeze({ id: 'motes', label: 'Motes', description: 'Sparks drifting up off the face.', glow: 55, classic: false }),
    Object.freeze({ id: 'underglow', label: 'Underglow', description: 'A pool of light on the ground beneath.', glow: 55, classic: false }),
    Object.freeze({ id: 'crown', label: 'Crown', description: 'Light blades standing on the rim.', glow: 50, classic: false })
]);

const EFFECT_BY_ID = new Map(DISC_DESIGN_EFFECTS.map((entry) => [entry.id, entry]));

export function getDiscDesignEffect(id) {
    return EFFECT_BY_ID.get(id) || null;
}

function normalizeRecord(params, raw) {
    const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const values = {};
    for (const param of params) values[param.key] = readParam(param, source[param.key]);
    return values;
}

function compactRecord(params, values) {
    const out = {};
    for (const param of params) {
        if (param.when && !param.when(values)) continue;
        const value = values[param.key];
        if (value === param.fallback || value === null || value === undefined) continue;
        out[param.key] = value;
    }
    return Object.keys(out).length ? out : null;
}

function reconcileShell(values) {
    // One and two sides are not shapes; treat them as the round body.
    if (values.sides < 3) values.sides = 0;
    // The opening has to leave a face to draw on.
    const widest = roundTo(Math.max(0, 1 - values.rim - 0.06), 3);
    if (values.hole > widest) values.hole = widest;
    if (values.hole < 0.04) values.hole = 0;
    return values;
}

/** The complete shell for a design, with every default filled in. */
export function resolveDiscShell(design) {
    return reconcileShell(normalizeRecord(DISC_SHELL_PARAMS, design?.shell));
}

/** The complete facing marker for a design, with every default filled in. */
export function resolveDiscMarker(design) {
    return normalizeRecord(DISC_MARKER_PARAMS, design?.marker);
}

function normalizeEffects(raw) {
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    const out = [];
    for (const entry of raw) {
        if (out.length >= MAX_DISC_DESIGN_EFFECTS) break;
        const definition = EFFECT_BY_ID.get(entry?.id);
        // Stacking the same effect twice only ever doubles its cost.
        if (!definition || seen.has(definition.id)) continue;
        seen.add(definition.id);
        const glow = Number(entry.glow);
        const effect = {
            id: definition.id,
            glow: Number.isFinite(glow)
                ? Math.round(Math.min(100, Math.max(0, glow))) : definition.glow
        };
        if (ROLE_SET.has(entry.role)) effect.role = entry.role;
        out.push(effect);
    }
    return out;
}

function normalizePalette(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (let i = 0; i < DISC_PALETTE_SLOTS; i++) {
        const value = raw[i];
        out.push(typeof value === 'string' && HEX.test(value) ? value.toLowerCase() : null);
    }
    // An unset slot follows the identity colour; trailing ones need no entry.
    while (out.length && out.at(-1) === null) out.pop();
    return out;
}

/**
 * Normalize an untrusted design. Returns null when `raw` is not a design at
 * all, which is how a classic disc is told apart from a composed one.
 */
export function normalizeAvatarDiscDesign(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const layers = [];
    if (Array.isArray(raw.layers)) {
        for (const entry of raw.layers) {
            if (layers.length >= MAX_DISC_DESIGN_LAYERS) break;
            const layer = normalizeLayer(entry);
            if (layer) layers.push(layer);
        }
    }
    const design = { layers };
    const palette = normalizePalette(raw.palette);
    if (palette.length) design.palette = palette;
    const shell = compactRecord(DISC_SHELL_PARAMS,
        reconcileShell(normalizeRecord(DISC_SHELL_PARAMS, raw.shell)));
    if (shell) design.shell = shell;
    const marker = compactRecord(DISC_MARKER_PARAMS,
        normalizeRecord(DISC_MARKER_PARAMS, raw.marker));
    if (marker) design.marker = marker;
    design.effects = normalizeEffects(raw.effects);
    // The layer cap bounds the count; this bounds the bytes. Topmost layers go
    // first because they were added last.
    while (design.layers.length && JSON.stringify(design).length > MAX_DISC_DESIGN_CHARS) {
        design.layers.pop();
    }
    return design;
}

/**
 * A short content digest. Peers use it to tell "the design I already hold"
 * from "a design I have to ask for"; it is a change detector between honest
 * peers, not an integrity check — presence is unsigned either way.
 */
export function avatarDiscDesignDigest(design) {
    const serialized = JSON.stringify(design ?? null);
    let a = 0x811c9dc5;
    let b = 0x9e3779b9;
    for (let i = 0; i < serialized.length; i++) {
        const code = serialized.charCodeAt(i);
        a = Math.imul(a ^ code, 0x01000193);
        b = Math.imul(b ^ code, 0x85ebca6b);
        b ^= b >>> 13;
    }
    const hex = (value) => (value >>> 0).toString(16).padStart(8, '0');
    return hex(a) + hex(b);
}

// --- Palette -----------------------------------------------------------------

function hexToHsl(hex) {
    const r = parseInt(hex.slice(1, 3), 16) / 255;
    const g = parseInt(hex.slice(3, 5), 16) / 255;
    const b = parseInt(hex.slice(5, 7), 16) / 255;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const l = (max + min) / 2;
    if (max === min) return [0, 0, l];
    const d = max - min;
    const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    let h;
    if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    return [h * 60, s, l];
}

function hslToHex(h, s, l) {
    const hue = ((h % 360) + 360) % 360;
    const c = (1 - Math.abs(2 * l - 1)) * s;
    const x = c * (1 - Math.abs((hue / 60) % 2 - 1));
    const m = l - c / 2;
    const [r, g, b] = hue < 60 ? [c, x, 0] : hue < 120 ? [x, c, 0] : hue < 180 ? [0, c, x]
        : hue < 240 ? [0, x, c] : hue < 300 ? [x, 0, c] : [c, 0, x];
    return `#${[r, g, b].map((channel) =>
        Math.min(255, Math.max(0, Math.round((channel + m) * 255)))
            .toString(16).padStart(2, '0')).join('')}`;
}

// What an unset palette slot resolves to: four companions of the identity
// colour, spread around the wheel and kept bright enough to read as light.
const PALETTE_DERIVATION = Object.freeze([
    [180, 0.85, 0.66],
    [-48, 0.9, 0.7],
    [72, 0.8, 0.72],
    [0, 0.25, 0.92]
]);

/**
 * The four palette colours for a design. Authored slots win; an unset slot is
 * derived from the identity colour, so recolouring an identity carries its
 * whole disc along the same way the classic secondary glow does.
 */
export function resolveDiscPalette(design, primaryRgb = '#6366f1') {
    const base = typeof primaryRgb === 'string' && HEX.test(primaryRgb.slice(0, 7))
        ? primaryRgb.slice(0, 7).toLowerCase() : '#6366f1';
    const [h, s] = hexToHsl(base);
    const authored = Array.isArray(design?.palette) ? design.palette : [];
    const out = {};
    for (let i = 0; i < DISC_PALETTE_SLOTS; i++) {
        const [shift, saturation, lightness] = PALETTE_DERIVATION[i];
        out[`c${i + 1}`] = typeof authored[i] === 'string' && HEX.test(authored[i])
            ? authored[i].toLowerCase()
            // A grey identity has no hue to rotate; keep its companions grey
            // rather than inventing a colour it never had.
            : hslToHex(h + shift, s < 0.08 ? 0 : saturation, lightness);
    }
    return out;
}

// --- Shapes ------------------------------------------------------------------
//
// Disc-plane coordinates: (u, w) with the rim at radius 1, u toward +x and w
// toward the disc's forward edge (-z in the world). Angles run counter-
// clockwise seen from above, the same way a positive spin turns.
//
//   strip  two boundaries sampled in step; `closed` joins the last pair to the
//          first. `alpha` is an optional per-sample fade.
//   fan    a centre and a closed rim.
//   poly   an outline plus the triangles that fill it.
//   glyphs characters to set around a circle (renderers draw text their own way).

const ARC_STEPS = 48;
const DOT_STEPS = 12;
const CORE_STEPS = 36;

// mulberry32, seeded from an authored integer — never from the owner's key.
function seeded(seed) {
    let state = (Math.imul((seed | 0) + 1, 0x9e3779b1)) >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function arcStrip(inner, outer, start, sweep, fade = 0) {
    const full = sweep >= TAU - 1e-4;
    const steps = Math.max(2, Math.ceil(ARC_STEPS * Math.min(sweep, TAU) / TAU));
    // A faded band has two different ends, so even a full turn keeps its seam.
    const closed = full && !(fade > 0);
    const count = closed ? steps : steps + 1;
    const a = new Array(count * 2);
    const b = new Array(count * 2);
    for (let i = 0; i < count; i++) {
        const angle = start + sweep * (i / steps);
        const c = Math.cos(angle);
        const s = Math.sin(angle);
        a[i * 2] = c * outer;
        a[i * 2 + 1] = s * outer;
        b[i * 2] = c * inner;
        b[i * 2 + 1] = s * inner;
    }
    const shape = { t: 'strip', a, b, closed };
    if (fade > 0) {
        // The head is the leading end under a positive spin: the larger angle.
        shape.alpha = Array.from({ length: count },
            (_, i) => 1 - fade * (1 - i / (count - 1)));
    }
    return shape;
}

function circleFan(u, w, size, steps = DOT_STEPS) {
    const p = new Array(steps * 2);
    for (let i = 0; i < steps; i++) {
        const angle = i * (TAU / steps);
        p[i * 2] = u + Math.cos(angle) * size;
        p[i * 2 + 1] = w + Math.sin(angle) * size;
    }
    return { t: 'fan', c: [u, w], p };
}

const paint = (shape, layerRole, opacity) => {
    shape.role = layerRole;
    shape.opacity = opacity;
    return shape;
};

// Which marks take the alternate colour. Shared by every evenly spaced kind.
const alternates = (layer, index) =>
    layer.alt >= 2 && index % layer.alt === layer.altShift % layer.alt;

const LOWER = {
    ring(layer) {
        return [paint(
            arcStrip(layer.inner, layer.outer, layer.start * DEG, layer.sweep * DEG, layer.fade),
            layer.role, layer.opacity)];
    },

    segments(layer) {
        const step = TAU / layer.count;
        const sweep = Math.max(0.012, step * (1 - layer.gap));
        const shapes = [];
        for (let i = 0; i < layer.count; i++) {
            const alternate = alternates(layer, i);
            shapes.push(paint(
                arcStrip(layer.inner, layer.outer,
                    layer.offset * DEG + i * step + (step - sweep) / 2, sweep, layer.fade),
                alternate ? layer.altRole : layer.role,
                alternate ? layer.altOpacity : layer.opacity));
        }
        return shapes;
    },

    arcset(layer) {
        return layer.marks.map((mark) => paint(
            arcStrip(mark.i, mark.o, mark.s * DEG, mark.w * DEG),
            mark.r || layer.role, mark.a ?? layer.opacity));
    },

    dots(layer) {
        const step = TAU / layer.count;
        const random = layer.scatter > 0 ? seeded(layer.seed) : null;
        const shapes = [];
        for (let i = 0; i < layer.count; i++) {
            // Draw all three even when unused so one slider cannot reshuffle
            // what another already settled.
            const drift = random ? [random() - 0.5, random() - 0.5, random() - 0.5] : [0, 0, 0];
            const angle = layer.offset * DEG + i * step + drift[0] * step * 1.6 * layer.scatter;
            const reach = Math.max(0.02, layer.radius + drift[1] * 0.4 * layer.scatter);
            const size = Math.max(0.006, layer.size * (1 + drift[2] * 0.9 * layer.scatter));
            const alternate = alternates(layer, i);
            shapes.push(paint(
                circleFan(Math.cos(angle) * reach, Math.sin(angle) * reach, size),
                alternate ? layer.altRole : layer.role,
                alternate ? layer.altOpacity : layer.opacity));
        }
        return shapes;
    },

    dotset(layer) {
        return layer.marks.map((mark) => paint(
            circleFan(Math.cos(mark.g * DEG) * mark.d, Math.sin(mark.g * DEG) * mark.d, mark.z),
            mark.r || layer.role, mark.a ?? layer.opacity));
    },

    spokes(layer) {
        const step = TAU / layer.count;
        const random = layer.jitter > 0 ? seeded(layer.seed) : null;
        const span = layer.outer - layer.inner;
        const shapes = [];
        for (let i = 0; i < layer.count; i++) {
            let length = 1;
            if (layer.every >= 2 && i % layer.every !== 0) length *= layer.minor;
            if (random) length *= 1 - random() * 0.85 * layer.jitter;
            // Ticks hang from the rim inward; rays grow from the hub outward.
            const from = layer.fromCenter ? layer.inner : layer.outer - span * length;
            const to = layer.fromCenter ? layer.inner + span * length : layer.outer;
            const angle = layer.offset * DEG + i * step;
            const dx = Math.cos(angle);
            const dy = Math.sin(angle);
            const near = layer.width / 2;
            const far = near * (1 - layer.taper);
            shapes.push(paint({
                t: 'strip',
                a: [dx * from - dy * near, dy * from + dx * near,
                    dx * to - dy * far, dy * to + dx * far],
                b: [dx * from + dy * near, dy * from - dx * near,
                    dx * to + dy * far, dy * to - dx * far],
                closed: false
            }, layer.role, layer.opacity));
        }
        return shapes;
    },

    chevrons(layer) {
        const step = TAU / layer.count;
        const shapes = [];
        for (let i = 0; i < layer.count; i++) {
            const angle = layer.offset * DEG + i * step;
            const rx = Math.cos(angle);
            const ry = Math.sin(angle);
            // The direction the tip faces: radial, or along the circle.
            const [dx, dy] = layer.point === 'in' ? [-rx, -ry]
                : layer.point === 'ccw' ? [-ry, rx]
                    : layer.point === 'cw' ? [ry, -rx] : [rx, ry];
            const cu = rx * layer.radius;
            const cw = ry * layer.radius;
            const half = layer.size / 2;
            const wing = layer.size * layer.aspect / 2;
            const back = half - layer.size * layer.notch;
            shapes.push(paint({
                t: 'poly',
                p: [
                    cu + dx * half, cw + dy * half,
                    cu - dx * half - dy * wing, cw - dy * half + dx * wing,
                    cu - dx * back, cw - dy * back,
                    cu - dx * half + dy * wing, cw - dy * half - dx * wing
                ],
                tri: [0, 1, 2, 0, 2, 3]
            }, layer.role, layer.opacity));
        }
        return shapes;
    },

    lattice(layer) {
        const shapes = [];
        const c = Math.cos(layer.rotation * DEG);
        const s = Math.sin(layer.rotation * DEG);
        const rowStep = layer.pattern === 'hex' ? layer.spacing * Math.sqrt(3) / 2 : layer.spacing;
        const reach = Math.ceil(layer.radius / Math.min(rowStep, layer.spacing)) + 1;
        for (let row = -reach; row <= reach; row++) {
            const shift = layer.pattern === 'hex' && row % 2 ? layer.spacing / 2 : 0;
            for (let col = -reach; col <= reach; col++) {
                const gx = col * layer.spacing + shift;
                const gy = row * rowStep;
                const distance = Math.hypot(gx, gy);
                if (distance > layer.radius + 1e-6 || distance < layer.inner - 1e-6) continue;
                shapes.push(paint(circleFan(gx * c - gy * s, gx * s + gy * c, layer.size, 8),
                    layer.role, layer.opacity));
                if (shapes.length >= 160) return shapes;
            }
        }
        return shapes;
    },

    core(layer) {
        return [paint(circleFan(0, 0, layer.outer, CORE_STEPS), layer.role, layer.opacity)];
    },

    polygon(layer) {
        const a = [];
        const b = [];
        for (let i = 0; i < layer.sides; i++) {
            const angle = layer.rotation * DEG + i * (TAU / layer.sides);
            a.push(Math.cos(angle) * layer.outer, Math.sin(angle) * layer.outer);
            b.push(Math.cos(angle) * layer.inner, Math.sin(angle) * layer.inner);
        }
        return [paint({ t: 'strip', a, b, closed: true }, layer.role, layer.opacity)];
    },

    star(layer) {
        const valley = Math.min(layer.inner, layer.outer - 0.01);
        const rim = [];
        for (let i = 0; i < layer.points * 2; i++) {
            const angle = layer.rotation * DEG + i * (Math.PI / layer.points);
            const reach = i % 2 ? valley : layer.outer;
            rim.push(Math.cos(angle) * reach, Math.sin(angle) * reach);
        }
        if (!(layer.width > 0)) {
            // A star is star-shaped about its centre, so a fan fills it exactly.
            return [paint({ t: 'fan', c: [0, 0], p: rim }, layer.role, layer.opacity)];
        }
        const scale = Math.max(0.05, 1 - layer.width / layer.outer);
        return [paint({ t: 'strip', a: rim, b: rim.map((value) => value * scale), closed: true },
            layer.role, layer.opacity)];
    },

    wave(layer) {
        const samples = Math.min(288, Math.max(64, layer.waves * 12));
        const profile = (x) => {
            if (layer.shape === 'square') return Math.max(-1, Math.min(1, Math.sin(x) * 6));
            if (layer.shape === 'saw') {
                const t = ((x / TAU) % 1 + 1) % 1;
                return t < 0.82 ? -1 + (t / 0.82) * 2 : 1 - ((t - 0.82) / 0.18) * 2;
            }
            if (layer.shape === 'scallop') return Math.abs(Math.sin(x / 2)) * 2 - 1;
            return Math.sin(x);
        };
        const a = [];
        const b = [];
        for (let i = 0; i < samples; i++) {
            const angle = i * (TAU / samples);
            const mid = layer.radius
                + layer.amplitude * profile(layer.waves * angle + layer.phase * DEG);
            const outer = layer.fill ? mid : mid + layer.width / 2;
            const inner = Math.max(0.004, mid - layer.width / 2);
            a.push(Math.cos(angle) * outer, Math.sin(angle) * outer);
            b.push(Math.cos(angle) * inner, Math.sin(angle) * inner);
        }
        return [paint(layer.fill
            ? { t: 'fan', c: [0, 0], p: a }
            : { t: 'strip', a, b, closed: true }, layer.role, layer.opacity)];
    },

    spiral(layer) {
        const samples = Math.max(10, Math.ceil(layer.turns * 44));
        const shapes = [];
        const span = Math.max(0.02, layer.outer - layer.inner);
        const point = (arm, t) => {
            const angle = layer.offset * DEG + arm * (TAU / layer.arms) + t * layer.turns * TAU;
            const reach = layer.inner + span * t;
            return [Math.cos(angle) * reach, Math.sin(angle) * reach];
        };
        for (let arm = 0; arm < layer.arms; arm++) {
            const a = [];
            const b = [];
            for (let i = 0; i <= samples; i++) {
                const t = i / samples;
                const [u, w] = point(arm, t);
                // The band stays perpendicular to the arm rather than to the
                // radius, or a tightly wound arm pinches where it turns.
                const [pu, pw] = point(arm, Math.max(0, t - 1 / samples));
                const [nu, nw] = point(arm, Math.min(1, t + 1 / samples));
                const length = Math.hypot(nu - pu, nw - pw) || 1;
                const half = layer.width / 2 * (1 - layer.taper * t);
                const ox = -(nw - pw) / length * half;
                const oy = (nu - pu) / length * half;
                a.push(u - ox, w - oy);
                b.push(u + ox, w + oy);
            }
            shapes.push(paint({ t: 'strip', a, b, closed: false }, layer.role, layer.opacity));
        }
        return shapes;
    },

    glyphs(layer, { seed }) {
        const source = layer.source === 'key'
            ? discKeyFingerprint(seed)
            : layer.text;
        const characters = Array.from(source);
        if (!characters.length) return [];
        // A monospace advance: proportional metrics differ per renderer, and a
        // ring that fits in one and overflows in the other is worse than even
        // spacing in both.
        const advance = layer.size * 0.66 * layer.spacing / layer.radius;
        const capacity = Math.max(1, Math.floor(TAU / advance));
        let run = characters;
        if (layer.repeat) {
            const unit = [...characters, ' ', '·', ' '];
            const copies = Math.max(1, Math.floor(capacity / unit.length));
            run = [];
            for (let i = 0; i < copies; i++) run.push(...unit);
        }
        run = run.slice(0, Math.min(capacity, 96));
        // Repeats are spread over the whole turn so the seam does not show.
        const pitch = layer.repeat ? TAU / run.length : advance;
        // Outward-facing text reads clockwise from above, like a coin's legend.
        const direction = layer.facing === 'in' ? 1 : -1;
        // A single run is centred on the start angle, so the default (the
        // forward edge) arcs a callsign across the front of the disc.
        const lead = layer.repeat ? 0 : (run.length - 1) / 2;
        const items = [];
        run.forEach((character, index) => {
            if (character === ' ') return;
            items.push({
                ch: character,
                angle: layer.start * DEG + direction * (index - lead) * pitch
            });
        });
        if (!items.length) return [];
        return [paint({
            t: 'glyphs',
            items,
            radius: layer.radius,
            size: layer.size,
            facing: layer.facing,
            font: layer.font
        }, layer.role, layer.opacity)];
    }
};

/**
 * The short fingerprint a key-sourced glyph ring prints: sixteen characters
 * of the owner's public key, grouped in fours. Every peer derives the same
 * text from the key already in the presence payload.
 */
export function discKeyFingerprint(seed) {
    const cleaned = String(seed ?? '').replace(/^04/, '').replace(/[^0-9a-z]/gi, '').toUpperCase();
    const body = (cleaned || '0000').slice(0, 16);
    return body.replace(/(.{4})(?=.)/g, '$1 ');
}

export function discShapeTriangles(shape) {
    if (shape.t === 'strip') {
        const samples = shape.a.length / 2;
        return (samples - 1) * 2 + (shape.closed ? 2 : 0);
    }
    if (shape.t === 'fan') return shape.p.length / 2;
    if (shape.t === 'poly') return shape.tri.length / 3;
    return 2;
}

function shapeReach(shape) {
    if (shape.t === 'glyphs') return shape.radius + shape.size / 2;
    const points = shape.t === 'strip' ? shape.a : shape.p;
    let reach = 0;
    for (let i = 0; i < points.length; i += 2) {
        reach = Math.max(reach, Math.hypot(points[i], points[i + 1]));
    }
    return reach;
}

/**
 * The soft aura around one shape: feather strips whose outer edge fades to
 * nothing. The world disc draws them additively; a renderer that cannot fade
 * per vertex is free to approximate the aura some other way.
 */
export function discShapeAura(shape, spread) {
    const feathers = [];
    if (shape.t === 'strip') {
        const samples = shape.a.length / 2;
        const outer = new Array(samples * 2);
        const inner = new Array(samples * 2);
        let hasInner = false;
        for (let i = 0; i < samples; i++) {
            const au = shape.a[i * 2];
            const aw = shape.a[i * 2 + 1];
            const bu = shape.b[i * 2];
            const bw = shape.b[i * 2 + 1];
            const length = Math.hypot(au - bu, aw - bw);
            const nx = length > 1e-6 ? (au - bu) / length : 0;
            const ny = length > 1e-6 ? (aw - bw) / length : 0;
            outer[i * 2] = au + nx * spread;
            outer[i * 2 + 1] = aw + ny * spread;
            inner[i * 2] = bu - nx * spread;
            inner[i * 2 + 1] = bw - ny * spread;
            // A band that reaches the centre has no inner edge to feather.
            if (Math.hypot(bu, bw) > spread) hasInner = true;
        }
        const body = shape.alpha || null;
        feathers.push({
            t: 'strip', a: outer, b: shape.a, closed: shape.closed,
            alphaA: 0, alphaB: body || 1
        });
        if (hasInner) {
            feathers.push({
                t: 'strip', a: shape.b, b: inner, closed: shape.closed,
                alphaA: body || 1, alphaB: 0
            });
        }
        return feathers;
    }
    if (shape.t === 'fan' || shape.t === 'poly') {
        let cu = 0;
        let cw = 0;
        if (shape.t === 'fan') {
            [cu, cw] = shape.c;
        } else {
            for (let i = 0; i < shape.p.length; i += 2) {
                cu += shape.p[i];
                cw += shape.p[i + 1];
            }
            cu /= shape.p.length / 2;
            cw /= shape.p.length / 2;
        }
        const outer = new Array(shape.p.length);
        for (let i = 0; i < shape.p.length; i += 2) {
            const du = shape.p[i] - cu;
            const dw = shape.p[i + 1] - cw;
            const length = Math.hypot(du, dw) || 1;
            outer[i] = shape.p[i] + du / length * spread;
            outer[i + 1] = shape.p[i + 1] + dw / length * spread;
        }
        feathers.push({ t: 'strip', a: outer, b: shape.p, closed: true, alphaA: 0, alphaB: 1 });
    }
    return feathers;
}

// How far an aura reaches, in disc radii, at full glow.
export const DISC_GLOW_SPREAD = 0.06;

/**
 * Lower a normalized design into renderer-agnostic layer descriptors. Each
 * carries the layer's look, motion, and placement plus the `shapes` that make
 * it up. Hidden layers are skipped; layers past the triangle budget are
 * trimmed mark by mark, so the result is the same for every peer.
 */
export function lowerAvatarDiscDesign(design, { seed = '' } = {}) {
    const out = [];
    if (!design || !Array.isArray(design.layers)) return out;
    let budget = MAX_AVATAR_DISC_TRIANGLES;
    let glyphRings = 0;
    design.layers.forEach((stored, index) => {
        if (budget <= 0) return;
        const layer = resolveDiscLayer(stored);
        if (!layer || layer.hidden) return;
        if (layer.kind === 'glyphs' && ++glyphRings > MAX_DISC_GLYPH_LAYERS) return;
        let produced = [];
        try {
            produced = LOWER[layer.kind](layer, { seed }) || [];
        } catch {
            produced = [];
        }
        // An aura roughly triples what a mark costs to draw.
        const factor = layer.glow > 0 ? 3 : 1;
        const shapes = [];
        let reach = 0;
        for (const shape of produced) {
            const cost = discShapeTriangles(shape) * factor;
            if (cost > budget) break;
            budget -= cost;
            shapes.push(shape);
            reach = Math.max(reach, shapeReach(shape));
        }
        if (!shapes.length) return;
        out.push({
            kind: layer.kind,
            index,
            // Some of this layer's marks did not fit the triangle budget.
            trimmed: shapes.length < produced.length,
            role: layer.role,
            opacity: layer.opacity,
            spin: layer.spin,
            cx: layer.cx,
            cz: layer.cz,
            blend: layer.blend,
            glow: layer.glow,
            manner: layer.manner || null,
            pulse: layer.pulse,
            tempo: layer.tempo,
            lift: layer.lift,
            float: layer.float,
            tilt: layer.tilt * DEG,
            heading: layer.heading * DEG,
            orbit: layer.orbit,
            reach,
            shapes
        });
    });
    return out;
}

/**
 * True when a lowered layer leaves the disc face and is drawn in space. Face
 * layers are mirrored onto the underside; a layer floating over the disc is
 * one object in the room and must not be.
 */
export function isSpatialDiscLayer(layer) {
    return !!(layer && (layer.lift || layer.tilt || layer.float));
}

export function countAvatarDiscTriangles(layers) {
    let total = 0;
    for (const layer of layers) {
        if (!Array.isArray(layer.shapes)) continue;
        const factor = layer.glow > 0 ? 3 : 1;
        for (const shape of layer.shapes) total += discShapeTriangles(shape) * factor;
    }
    return total;
}

/**
 * What a design weighs: how many layers it has, how many of them draw, the
 * triangles they cost, and the serialized size that rides the wire.
 */
export function summarizeAvatarDiscDesign(design, options = {}) {
    const lowered = lowerAvatarDiscDesign(design, options);
    const layers = design?.layers || [];
    const shown = layers.filter((layer) => !layer.hidden).length;
    return {
        layers: layers.length,
        drawn: lowered.length,
        // True when something the author asked for is not on screen: a layer
        // dropped whole, or one that lost marks to the budget.
        trimmed: lowered.length < shown || lowered.some((layer) => layer.trimmed),
        triangles: countAvatarDiscTriangles(lowered),
        chars: JSON.stringify(design ?? null).length
    };
}
