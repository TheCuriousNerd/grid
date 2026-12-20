// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';

import {
    AVATAR_DISC_EFFECTS,
    AVATAR_DISC_MOTION_STYLES,
    AVATAR_DISC_STYLES,
    buildAvatarDiscLayers,
    isComposedAvatarDisc,
    normalizeAvatarDisc,
    resolveAvatarDiscColors,
    resolveAvatarDiscEffects,
    toClassicAvatarDisc
} from '../src/core/avatarDisc.js';
import {
    AVATAR_DISC_DESIGN_VERSION,
    DISC_COLOR_ROLES,
    DISC_DESIGN_EFFECTS,
    DISC_LAYER_COMMON,
    DISC_LAYER_KINDS,
    DISC_LAYER_MANNERS,
    MAX_AVATAR_DISC_TRIANGLES,
    MAX_DISC_DESIGN_CHARS,
    MAX_DISC_DESIGN_EFFECTS,
    MAX_DISC_DESIGN_LAYERS,
    MAX_DISC_GLYPH_CHARS,
    MAX_DISC_GLYPH_LAYERS,
    MAX_DISC_LAYER_MARKS,
    MAX_DISC_RADIUS,
    avatarDiscDesignDigest,
    countAvatarDiscTriangles,
    createDiscLayer,
    describeDiscLayer,
    discKeyFingerprint,
    discShapeAura,
    discShapeTriangles,
    isSpatialDiscLayer,
    lowerAvatarDiscDesign,
    normalizeAvatarDiscDesign,
    resolveDiscLayer,
    resolveDiscMarker,
    resolveDiscPalette,
    resolveDiscShell,
    summarizeAvatarDiscDesign
} from '../src/core/avatarDiscDesign.js';
import { avatarDiscSvgMarkup } from '../src/core/avatarDiscSvg.js';
import {
    DISC_DESIGN_TEMPLATES,
    blankDiscDesign,
    composeAvatarDisc,
    discDesignFromClassic,
    generateSignatureDesign,
    syncClassicFallback
} from '../src/core/avatarDiscTemplates.js';
import { AvatarEntity } from '../src/modules/core/presence/entities/AvatarEntity.js';
import { PresenceManager } from '../src/modules/core/presence/PresenceManager.js';

const KEY = '04' + 'abcd0123'.repeat(16);

// Enough of a document for the avatar's canvases: a name label and, for glyph
// rings, the texture the characters are drawn into.
function installCanvasDocument(t) {
    const drawn = [];
    const previous = globalThis.document;
    globalThis.document = {
        createElement: () => ({
            width: 0,
            height: 0,
            style: {},
            getContext: () => ({
                clearRect() {}, save() {}, restore() {}, translate() {}, rotate() {},
                fillText: (text) => drawn.push(text)
            })
        })
    };
    t.after(() => {
        if (previous === undefined) delete globalThis.document;
        else globalThis.document = previous;
    });
    return drawn;
}

async function spawnAvatar(avatarDisc, extra = {}) {
    const avatar = new AvatarEntity('avatar-test', 'core:avatar', {
        name: 'Test', color: '#336699', publicKey: KEY, avatarDisc, ...extra
    }, { modules: { get: () => null } });
    await avatar.onCreate();
    return avatar;
}

function everyLayerKind(overrides = () => ({})) {
    return DISC_LAYER_KINDS.map((kind, index) => createDiscLayer(kind.id, {
        ...(kind.id === 'arcset'
            ? { marks: [{ s: 0, w: 90, i: 0.4, o: 0.6 }, { s: 180, w: 40, i: 0.5, o: 0.9, r: 'c3', a: 0.5 }] }
            : kind.id === 'dotset'
                ? { marks: [{ g: 10, d: 0.5, z: 0.04 }, { g: 200, d: 0.8, z: 0.02, r: 'c4' }] }
                : {}),
        ...overrides(kind, index)
    }));
}

// --- Classic discs are frozen -------------------------------------------------

test('classic discs are byte-for-byte what they were before composed discs existed', () => {
    // Recorded from the implementation that predates composed discs: every
    // pattern × effect × motion style × three detail levels, hashed across the
    // normalized disc, the layer descriptors, and the animated preview markup.
    // "Keep the classic look" is a promise about exactly these three outputs,
    // so any drift in them is a regression however it was introduced.
    const hash = createHash('sha256');
    let count = 0;
    for (const style of AVATAR_DISC_STYLES) {
        for (const effect of AVATAR_DISC_EFFECTS) {
            for (const motionStyle of AVATAR_DISC_MOTION_STYLES) {
                for (const detail of [0, 50, 100]) {
                    const normalized = normalizeAvatarDisc({
                        style: style.id, effect: effect.id, motionStyle: motionStyle.id,
                        detail, variant: 3, markerAlpha: 70
                    }, '#33669980');
                    hash.update(JSON.stringify(normalized));
                    hash.update(JSON.stringify(
                        buildAvatarDiscLayers(normalized, { seed: '04aabbcc' })));
                    hash.update(avatarDiscSvgMarkup(
                        normalized, '#33669980', { seed: '04aabbcc', animated: true }));
                    count++;
                }
            }
        }
    }
    assert.equal(count, 1920);
    assert.equal(hash.digest('hex'),
        'f622398e1dc635ed39be7a7c9cf870b6ab74b6197b3154146f4b358ac27ec234');
});

test('a classic disc normalizes to its thirteen scalars and nothing else', () => {
    const classic = normalizeAvatarDisc({ style: 'data' }, '#336699');
    assert.deepEqual(Object.keys(classic), [
        'style', 'body', 'accent', 'marker', 'detail', 'motion', 'motionStyle',
        'reverse', 'bob', 'markerAlpha', 'effect', 'glow', 'variant'
    ]);
    assert.equal(isComposedAvatarDisc(classic), false);

    // A version marker with no usable design behind it is still a classic
    // disc: the design decides, not the claim.
    for (const design of [undefined, null, 'layers', 7, [], true]) {
        const claimed = normalizeAvatarDisc({ style: 'data', v: 2, design }, '#336699');
        assert.deepEqual(claimed, classic, `design ${JSON.stringify(design)} is not a design`);
    }
});

test('a composed disc keeps every classic field beside its design', () => {
    const composed = normalizeAvatarDisc({
        style: 'orbit', body: '#112233', motion: 80, effect: 'scan', glow: 40,
        design: { layers: [{ kind: 'ring' }] }
    }, '#336699');
    assert.equal(composed.v, AVATAR_DISC_DESIGN_VERSION);
    assert.equal(isComposedAvatarDisc(composed), true);
    // These are what a build that predates composed discs reads and draws.
    assert.deepEqual(toClassicAvatarDisc(composed),
        normalizeAvatarDisc({ style: 'orbit', body: '#112233', motion: 80, effect: 'scan', glow: 40 },
            '#336699'));
    // ...and normalizing is stable, which presence relies on to compare discs.
    assert.deepEqual(normalizeAvatarDisc(composed, '#336699'), composed);
    // Dropping the design gives the classic disc back, not a half-composed one.
    assert.equal(isComposedAvatarDisc(normalizeAvatarDisc(toClassicAvatarDisc(composed), '#336699')),
        false);
});

// --- The design schema ----------------------------------------------------------

test('a design is bounded however it arrives', () => {
    const hostile = normalizeAvatarDiscDesign({
        layers: [
            { kind: 'ring', inner: 9, outer: -4, start: 725, sweep: 9999, fade: 'x', opacity: 40, role: 'javascript:' },
            { kind: 'rm -rf' },
            null,
            'ring',
            { kind: 'segments', count: 1e9, gap: -3, alt: 1, altRole: 'nope', spin: 500, lift: 99, tilt: -40 },
            { kind: 'glyphs', text: 'a‮b\u0000c‍d' + 'x'.repeat(200) },
            { kind: 'arcset', marks: Array.from({ length: 500 }, () => ({ s: 1e9, w: -5, i: 3, o: 0 })) },
            { kind: 'dots', count: -5, size: 400, manner: 'wobble', blend: 'multiply' }
        ],
        palette: ['#FF0000', 'red', null, '#00ff00', '#123456', '#abcdef'],
        shell: { sides: 2, thickness: 900, rim: 5, hole: 5, face: 'url(x)', finish: 'chrome', edge: 'neon' },
        marker: { shape: 'skull', size: -1, radius: 80, lift: 80 },
        effects: [{ id: 'bloom', glow: 900 }, { id: 'bloom' }, { id: 'nope' }, { id: 'motes', role: 'c9' },
            { id: 'scan' }, { id: 'echo' }]
    });

    assert.equal(hostile.layers.length, 5, 'unknown kinds and non-objects are dropped');
    const [ring, segments, glyphs, arcset, dots] = [0, 1, 2, 3, 4].map((i) => resolveDiscLayer(hostile.layers[i]));
    assert.ok(ring.inner >= 0 && ring.outer <= MAX_DISC_RADIUS && ring.outer > ring.inner,
        'a band is kept the right way round and inside the limit');
    assert.equal(ring.start, 5, 'an angle wraps instead of clamping');
    assert.equal(ring.sweep, 360);
    assert.equal(ring.opacity, 1);
    assert.equal(ring.role, 'primary', 'an unknown colour role falls back');
    assert.equal(segments.count, 72);
    assert.equal(segments.gap, 0);
    assert.equal(segments.alt, 0, 'alternating every single mark is not alternating');
    assert.equal(segments.spin, 3);
    assert.equal(segments.lift, 2.5);
    assert.equal(segments.tilt, 0);
    assert.equal(Array.from(glyphs.text).length, MAX_DISC_GLYPH_CHARS);
    assert.ok(!/[‮\u0000‍]/u.test(glyphs.text),
        'bidi overrides, controls, and joiners never reach another peer\'s screen');
    assert.equal(arcset.marks.length, MAX_DISC_LAYER_MARKS);
    assert.ok(arcset.marks.every((mark) => mark.o > mark.i && mark.w >= 1 && mark.s < 360));
    assert.equal(dots.count, 1);
    assert.equal(dots.manner, '');
    assert.equal(dots.blend, 'normal');

    assert.deepEqual(hostile.palette, ['#ff0000', null, null, '#00ff00'],
        'palette slots keep their position; a bad entry is simply unset');
    const shell = resolveDiscShell(hostile);
    assert.equal(shell.sides, 0, 'two sides is not a shape');
    assert.equal(shell.thickness, 4);
    assert.ok(shell.hole + shell.rim < 1, 'the opening leaves a face to draw on');
    assert.equal(shell.face, '#090b18');
    assert.equal(shell.finish, 'matte');
    assert.equal(shell.edge, null);
    assert.deepEqual(resolveDiscMarker(hostile), { shape: 'dot', size: 0.4, radius: 1.4, lift: 1.5 });
    assert.deepEqual(hostile.effects, [
        { id: 'bloom', glow: 100 }, { id: 'motes', glow: 55 }, { id: 'scan', glow: 60 }
    ], 'effects are deduplicated, capped, and an unknown role is dropped');
    assert.equal(hostile.effects.length, MAX_DISC_DESIGN_EFFECTS);

    // Normalizing is a fixed point: presence and saved discs both rely on
    // re-normalizing a stored design giving back the same design.
    assert.deepEqual(normalizeAvatarDiscDesign(hostile), hostile);
});

test('a design is capped in layers and in bytes', () => {
    const many = normalizeAvatarDiscDesign({
        layers: Array.from({ length: 60 }, () => ({ kind: 'ring' }))
    });
    assert.equal(many.layers.length, MAX_DISC_DESIGN_LAYERS);

    // Sixteen layers of forty-eight free arcs each is far past what a profile
    // or a mesh roster entry should carry; the topmost layers go first.
    const marks = Array.from({ length: 48 }, (_, i) => ({ s: i * 7.3, w: 5.1, i: 0.401, o: 0.907, r: 'c2', a: 0.37 }));
    const heavy = normalizeAvatarDiscDesign({
        layers: Array.from({ length: 16 }, () => ({ kind: 'arcset', marks }))
    });
    assert.ok(JSON.stringify(heavy).length <= MAX_DISC_DESIGN_CHARS);
    assert.ok(heavy.layers.length < 16 && heavy.layers.length > 0);
    // The server's roster cap is for the whole disc, classic fields included.
    const disc = normalizeAvatarDisc({ design: heavy }, '#336699');
    assert.ok(JSON.stringify(disc).length < 8192);
});

test('a field that does nothing in its configuration is not written', () => {
    const plain = createDiscLayer('segments');
    assert.equal('altRole' in plain, false, 'no alternate colour without alternation');
    assert.equal('lift' in plain, false, 'neutral placement is omitted');
    assert.equal('spin' in plain, false);
    assert.deepEqual(Object.keys(plain).slice(-2), ['role', 'opacity'],
        'colour and opacity are always written');
    const alternating = createDiscLayer('segments', { alt: 3, altRole: 'c2' });
    assert.equal(alternating.altRole, 'c2');
    // Two layers that draw the same thing serialize the same way, so a stale
    // hidden value can never make two identical-looking designs differ.
    assert.deepEqual(createDiscLayer('segments', { alt: 0, altRole: 'c4', altOpacity: 0.2 }), plain);
    assert.equal(createDiscLayer('not-a-kind'), null);
});

test('every layer kind lowers into finite shapes inside the triangle budget', () => {
    const design = normalizeAvatarDiscDesign({ layers: everyLayerKind() });
    assert.equal(design.layers.length, DISC_LAYER_KINDS.length);
    const lowered = lowerAvatarDiscDesign(design, { seed: KEY });
    assert.equal(lowered.length, DISC_LAYER_KINDS.length);
    for (const layer of lowered) {
        assert.ok(DISC_COLOR_ROLES.includes(layer.role));
        assert.ok(layer.shapes.length > 0, `${layer.kind} draws something`);
        assert.ok(layer.reach > 0 && layer.reach <= MAX_DISC_RADIUS + 0.3);
        for (const shape of layer.shapes) {
            assert.ok(['strip', 'fan', 'poly', 'glyphs'].includes(shape.t));
            assert.ok(DISC_COLOR_ROLES.includes(shape.role));
            assert.ok(shape.opacity > 0 && shape.opacity <= 1);
            const numbers = shape.t === 'strip' ? [...shape.a, ...shape.b]
                : shape.t === 'glyphs' ? shape.items.map((item) => item.angle) : shape.p;
            assert.ok(numbers.every(Number.isFinite), `${layer.kind} has only finite coordinates`);
            if (shape.t === 'strip') assert.equal(shape.a.length, shape.b.length);
            assert.ok(discShapeTriangles(shape) >= 1);
        }
    }
    assert.ok(countAvatarDiscTriangles(lowered) <= MAX_AVATAR_DISC_TRIANGLES);
    assert.equal(describeDiscLayer(design.layers[0]), 'Ring');
    assert.match(describeDiscLayer(createDiscLayer('segments', { count: 9 })), /Segments · 9/);
});

test('the triangle budget trims a design the same way for every peer', () => {
    // Sixteen dense, glowing layers ask for several times the budget.
    const greedy = normalizeAvatarDiscDesign({
        layers: Array.from({ length: 16 }, (_, i) => ({
            kind: 'dots', count: 96, radius: 0.2 + i * 0.05, glow: 1
        }))
    });
    const lowered = lowerAvatarDiscDesign(greedy);
    assert.ok(countAvatarDiscTriangles(lowered) <= MAX_AVATAR_DISC_TRIANGLES);
    assert.ok(lowered.length < 16, 'layers past the budget are dropped');
    assert.deepEqual(lowerAvatarDiscDesign(greedy), lowered, 'and the trim is deterministic');
    const summary = summarizeAvatarDiscDesign(greedy);
    assert.equal(summary.layers, 16);
    assert.equal(summary.drawn, lowered.length);
    assert.equal(summary.trimmed, true, 'and the builder is told, so it can say so');
    assert.equal(summarizeAvatarDiscDesign(normalizeAvatarDiscDesign({
        layers: [{ kind: 'ring' }, { kind: 'core', hidden: true }]
    })).trimmed, false, 'a layer the author hid is not a layer the budget dropped');

    // Text costs a texture, not triangles, and every disc in a room pays for
    // its own — so the number of glyph rings a disc draws is bounded too.
    const wordy = normalizeAvatarDiscDesign({
        layers: Array.from({ length: 6 }, (_, i) => ({ kind: 'glyphs', text: `RING ${i}` }))
    });
    assert.equal(wordy.layers.length, 6, 'the design keeps them; a hidden one frees a slot');
    assert.equal(lowerAvatarDiscDesign(wordy).length, MAX_DISC_GLYPH_LAYERS);
    assert.equal(summarizeAvatarDiscDesign(wordy).trimmed, true);
    wordy.layers[0].hidden = true;
    assert.deepEqual(lowerAvatarDiscDesign(wordy).map((layer) => layer.index), [1, 2]);

    // A hidden layer is skipped without disturbing the ones around it.
    const hidden = normalizeAvatarDiscDesign({
        layers: [{ kind: 'ring' }, { kind: 'core', hidden: true }, { kind: 'star' }]
    });
    assert.deepEqual(lowerAvatarDiscDesign(hidden).map((layer) => [layer.kind, layer.index]),
        [['ring', 0], ['star', 2]]);
});

test('authored layers ignore the owner key; only a key glyph ring reads it', () => {
    const design = normalizeAvatarDiscDesign({
        layers: everyLayerKind((kind) => kind.id === 'dots' ? { scatter: 1, seed: 5 }
            : kind.id === 'spokes' ? { jitter: 1, seed: 9 } : {})
    });
    const forKey = (seed) => JSON.stringify(lowerAvatarDiscDesign(design, { seed }));
    assert.equal(forKey('04aaaa'), forKey('04bbbb'),
        'a scattered or uneven layer is seeded by the design, so every peer agrees');

    const keyed = normalizeAvatarDiscDesign({ layers: [{ kind: 'glyphs', source: 'key' }] });
    const text = (seed) => lowerAvatarDiscDesign(keyed, { seed })[0].shapes[0].items
        .map((item) => item.ch).join('');
    assert.equal(text('04a1b2c3d4e5f60718'), 'A1B2C3D4E5F60718');
    assert.notEqual(text('04a1b2c3d4e5f60718'), text('04ffffffffffffffff'));
    assert.equal(discKeyFingerprint('04a1b2c3d4e5f60718293a'), 'A1B2 C3D4 E5F6 0718');
    assert.equal(discKeyFingerprint(''), '0000');
    assert.equal('text' in keyed.layers[0], false, 'a key ring carries no typed text');
});

test('placement decides whether a layer is part of the face', () => {
    const lowered = lowerAvatarDiscDesign(normalizeAvatarDiscDesign({
        layers: [
            { kind: 'ring' },
            { kind: 'ring', lift: 0.4 },
            { kind: 'ring', tilt: 30, heading: 90 },
            { kind: 'ring', float: 0.5 },
            { kind: 'core', cx: 0.3, orbit: 1 }
        ]
    }));
    assert.deepEqual(lowered.map(isSpatialDiscLayer), [false, true, true, true, false],
        'an orbiting but flat layer still lies on the face and is mirrored with it');
    assert.ok(Math.abs(lowered[2].tilt - Math.PI / 6) < 1e-9, 'angles are lowered to radians');
    assert.ok(Math.abs(lowered[2].heading - Math.PI / 2) < 1e-9);
});

test('a fade runs from the tail to the leading end, and an aura feathers outward', () => {
    const [faded] = lowerAvatarDiscDesign(normalizeAvatarDiscDesign({
        layers: [{ kind: 'ring', sweep: 180, fade: 1, glow: 0.5 }]
    }))[0].shapes;
    assert.equal(faded.closed, false);
    assert.equal(faded.alpha[0], 0, 'the trailing end is gone at full fade');
    assert.equal(faded.alpha.at(-1), 1, 'the leading end is whole');
    // A full turn that fades still has two different ends, so it keeps a seam.
    assert.equal(lowerAvatarDiscDesign(normalizeAvatarDiscDesign({
        layers: [{ kind: 'ring', fade: 0.5 }]
    }))[0].shapes[0].closed, false);

    const feathers = discShapeAura(faded, 0.06);
    assert.equal(feathers.length, 2, 'a band feathers on both edges');
    assert.equal(feathers[0].alphaA, 0, 'the outside of the aura is transparent');
    assert.equal(feathers[0].alphaB, faded.alpha, 'and its inside follows the band\'s own fade');
    const dot = lowerAvatarDiscDesign(normalizeAvatarDiscDesign({
        layers: [{ kind: 'core' }]
    }))[0].shapes[0];
    assert.equal(discShapeAura(dot, 0.06).length, 1);
});

test('composed manners and effects stay in step with the classic catalogs', () => {
    assert.deepEqual(DISC_LAYER_MANNERS, AVATAR_DISC_MOTION_STYLES.map((entry) => entry.id),
        'a new motion style has to reach composed layers too');
    const manner = DISC_LAYER_COMMON.find((param) => param.key === 'manner');
    assert.deepEqual(manner.choices, ['', ...DISC_LAYER_MANNERS]);
    for (const classic of AVATAR_DISC_EFFECTS.filter((effect) => effect.id !== 'none')) {
        const composed = DISC_DESIGN_EFFECTS.find((effect) => effect.id === classic.id);
        assert.ok(composed?.classic, `${classic.id} is available to composed discs`);
        assert.equal(composed.label, classic.label);
        assert.equal(composed.glow, classic.glow);
    }
    assert.ok(DISC_DESIGN_EFFECTS.some((effect) => !effect.classic),
        'composed discs have effects of their own');
});

test('unset palette slots follow the identity colour', () => {
    const disc = normalizeAvatarDisc({
        accent: '#00ffaa', design: { layers: [], palette: [null, '#123456'] }
    }, '#336699');
    const colors = resolveAvatarDiscColors(disc, '#336699cc');
    assert.equal(colors.primary, '#336699', 'alpha is the tracks\' opacity, not part of the hue');
    assert.equal(colors.accent, '#00ffaa');
    assert.equal(colors.c2, '#123456', 'an authored slot wins');
    assert.match(colors.c1, /^#[0-9a-f]{6}$/);
    assert.notEqual(resolveAvatarDiscColors(disc, '#993333').c1, colors.c1,
        'recolouring the identity carries the derived slots with it');
    assert.equal(resolveAvatarDiscColors(disc, '#993333').c2, '#123456');
    // A grey identity has no hue to rotate.
    for (const value of Object.values(resolveDiscPalette(null, '#808080'))) {
        assert.equal(value.slice(1, 3), value.slice(3, 5));
        assert.equal(value.slice(3, 5), value.slice(5, 7));
    }
    // Classic discs resolve the same two roles they always had.
    const classic = resolveAvatarDiscColors(normalizeAvatarDisc(null, '#336699'), '#336699');
    assert.equal(classic.accent, normalizeAvatarDisc(null, '#336699').accent);
});

test('the design digest is stable for a design and moves when it changes', () => {
    const design = normalizeAvatarDiscDesign({ layers: [{ kind: 'ring' }, { kind: 'core' }] });
    const digest = avatarDiscDesignDigest(design);
    assert.match(digest, /^[0-9a-f]{16}$/);
    assert.equal(avatarDiscDesignDigest(structuredClone(design)), digest);
    assert.notEqual(avatarDiscDesignDigest(normalizeAvatarDiscDesign({
        layers: [{ kind: 'ring' }, { kind: 'core', outer: 0.17 }]
    })), digest);
    const digests = new Set(DISC_DESIGN_TEMPLATES.map((entry) =>
        avatarDiscDesignDigest(normalizeAvatarDiscDesign(entry.design))));
    assert.equal(digests.size, DISC_DESIGN_TEMPLATES.length);
});

// --- Where designs come from ------------------------------------------------------

test('opening a classic disc as layers keeps every mark where it was', () => {
    const TAU = Math.PI * 2;
    const turn = (angle) => ((angle % TAU) + TAU) % TAU;
    const apart = (a, b) => {
        const delta = Math.abs(turn(a) - turn(b));
        return Math.min(delta, TAU - delta);
    };
    // A strip's two ends, measured back out of its sampled boundary.
    const measure = (shape) => {
        if (shape.t === 'fan') {
            const size = Math.hypot(shape.p[0] - shape.c[0], shape.p[1] - shape.c[1]);
            return { angle: Math.atan2(shape.c[1], shape.c[0]), radius: Math.hypot(...shape.c), size };
        }
        const last = shape.a.length - 2;
        const start = Math.atan2(shape.a[1], shape.a[0]);
        const end = Math.atan2(shape.a[last + 1], shape.a[last]);
        return {
            start,
            sweep: shape.closed ? TAU : turn(end - start) || TAU,
            outer: Math.hypot(shape.a[0], shape.a[1]),
            inner: Math.hypot(shape.b[0], shape.b[1])
        };
    };

    const seeds = Array.from({ length: 120 }, (_, i) => `04convert${i}`);
    let compared = 0;
    for (const style of AVATAR_DISC_STYLES) {
        for (const seed of style.identity ? seeds : seeds.slice(0, 1)) {
            for (const detail of style.identity ? [60] : [0, 50, 100]) {
                const classic = normalizeAvatarDisc(
                    { style: style.id, detail, effect: 'scan', glow: 45 }, '#336699');
                const design = discDesignFromClassic(classic, { seed });
                const before = buildAvatarDiscLayers(classic, { seed });
                const after = lowerAvatarDiscDesign(design, { seed });
                const label = `${style.id}@${detail}/${seed}`;
                assert.equal(after.length, before.length, `${label} keeps its layers`);
                assert.deepEqual(design.effects, [{ id: 'scan', glow: 45 }]);
                assert.equal(design.shell, undefined, 'the classic shell is the default shell');
                assert.equal(design.marker, undefined);

                before.forEach((layer, index) => {
                    const converted = after[index];
                    assert.ok(Math.abs(converted.spin - layer.spin) <= 0.0051, `${label} spin`);
                    assert.ok(Math.abs(converted.cx - layer.cx) <= 0.003);
                    assert.ok(Math.abs(converted.cz - layer.cz) <= 0.003);
                    if (layer.kind === 'disc') {
                        const shape = measure(converted.shapes[0]);
                        assert.ok(Math.abs(shape.size - layer.outer) <= 0.003, `${label} core`);
                        return;
                    }
                    if (layer.kind === 'polygon') {
                        const shape = converted.shapes[0];
                        assert.equal(shape.a.length / 2, layer.sides);
                        assert.ok(Math.abs(Math.hypot(shape.a[0], shape.a[1]) - layer.outer) <= 0.003);
                        assert.ok(apart(Math.atan2(shape.a[1], shape.a[0]), layer.rotation) <= 0.01);
                        return;
                    }
                    assert.equal(converted.shapes.length, layer.marks.length, `${label} mark count`);
                    layer.marks.forEach((mark, markIndex) => {
                        const shape = converted.shapes[markIndex];
                        const got = measure(shape);
                        assert.equal(shape.role, mark.role, `${label} role`);
                        assert.ok(Math.abs(shape.opacity - mark.opacity) <= 0.0051, `${label} opacity`);
                        if (layer.kind === 'dots') {
                            assert.ok(apart(got.angle, mark.angle) <= 0.01, `${label} dot angle`);
                            assert.ok(Math.abs(got.radius - mark.radius) <= 0.003);
                            assert.ok(Math.abs(got.size - mark.size) <= 0.002);
                        } else {
                            assert.ok(Math.abs(got.inner - mark.inner) <= 0.003, `${label} inner`);
                            assert.ok(Math.abs(got.outer - mark.outer) <= 0.003, `${label} outer`);
                            // A piece may narrow or widen by a rounded gap,
                            // but its centre must not move.
                            assert.ok(Math.abs(got.sweep - mark.sweep) <= 0.02, `${label} sweep`);
                            assert.ok(apart(got.start + got.sweep / 2, mark.start + mark.sweep / 2) <= 0.012,
                                `${label} arc centre`);
                        }
                        compared++;
                    });
                });
            }
        }
    }
    assert.ok(compared > 2000, `compared ${compared} marks`);
});

test('evenly spaced classic layers convert to parametric ones, not free marks', () => {
    // Free arcs are the fallback for irregular placement. A regular band that
    // came out as forty hand-placed arcs would be technically equal and
    // useless to edit, which is the whole reason to convert.
    const kinds = (style) => discDesignFromClassic(
        normalizeAvatarDisc({ style }, '#336699')).layers.map((layer) => layer.kind);
    assert.deepEqual(kinds('data'), ['ring', 'ring', 'segments']);
    assert.deepEqual(kinds('relay'), ['segments', 'segments', 'ring']);
    assert.deepEqual(kinds('circuit'), ['ring', 'segments', 'segments', 'dots', 'core']);
    assert.deepEqual(kinds('glyph'), ['dots', 'dots', 'dots']);
    const relay = discDesignFromClassic(normalizeAvatarDisc({ style: 'relay' }, '#336699')).layers[0];
    assert.equal(relay.alt, 4);
    assert.equal(relay.altShift, 3);
    assert.equal(relay.altRole, 'accent');
});

test('every template is a valid design that uses what classic discs cannot', () => {
    const ids = new Set();
    const runs = [];
    let spatial = 0;
    for (const entry of DISC_DESIGN_TEMPLATES) {
        assert.ok(!ids.has(entry.id), `${entry.id} is unique`);
        ids.add(entry.id);
        if (runs.at(-1) !== entry.group) runs.push(entry.group);
        const design = normalizeAvatarDiscDesign(entry.design);
        assert.equal(design.layers.length, entry.design.layers.length,
            `${entry.id} loses no layer to normalization`);
        assert.equal(design.palette, undefined, `${entry.id} wears its owner's colours`);
        const summary = summarizeAvatarDiscDesign(design, { seed: KEY });
        assert.equal(summary.drawn, summary.layers, `${entry.id} draws every layer`);
        assert.ok(summary.triangles <= MAX_AVATAR_DISC_TRIANGLES / 2);
        assert.ok(summary.chars < 2000, `${entry.id} is small on the wire`);
        if (lowerAvatarDiscDesign(design, { seed: KEY }).some(isSpatialDiscLayer)) spatial++;
        const disc = composeAvatarDisc(null, entry.design, '#336699', { motion: entry.motion });
        assert.equal(disc.motion, entry.motion);
        assert.match(avatarDiscSvgMarkup(disc, '#336699', { seed: KEY, animated: true }), /^</);
    }
    // The gallery emits a heading whenever the group changes as it walks the
    // list, exactly like the classic catalog.
    assert.equal(new Set(runs).size, runs.length, `each group appears once: ${runs.join(' > ')}`);
    assert.ok(spatial >= 5, 'several templates lift something off the face');
    assert.equal(blankDiscDesign().layers.length, 2);
});

test('a design generated from a key is reproducible, varied, and rich', () => {
    const keys = Array.from({ length: 200 }, (_, i) => `04generated${i}`);
    assert.deepEqual(generateSignatureDesign('04aabb', 2), generateSignatureDesign('04aabb', 2));
    assert.notDeepEqual(generateSignatureDesign('04aabb', 0), generateSignatureDesign('04aabb', 1),
        'a reroll walks to a different design');
    assert.notDeepEqual(generateSignatureDesign('04aabb', 0), generateSignatureDesign('04ccdd', 0));

    const kinds = new Set();
    const shapes = new Set();
    let spatial = 0;
    for (const key of keys) {
        const design = generateSignatureDesign(key, 0);
        assert.deepEqual(normalizeAvatarDiscDesign(design), design, 'it is already normalized');
        const summary = summarizeAvatarDiscDesign(design, { seed: key });
        assert.ok(summary.layers >= 4, `${key} has at least a rim, two bands, and a centre`);
        assert.equal(summary.drawn, summary.layers);
        assert.ok(summary.chars < 2400);
        for (const layer of design.layers) kinds.add(layer.kind);
        shapes.add(design.layers.map((layer) => layer.kind).join('|'));
        if (lowerAvatarDiscDesign(design, { seed: key }).some(isSpatialDiscLayer)) spatial++;
    }
    assert.ok(kinds.size >= 11, `the generator reaches most kinds (got ${[...kinds].join(', ')})`);
    assert.ok(shapes.size > keys.length * 0.8, `structures differ (${shapes.size}/${keys.length})`);
    assert.ok(spatial > keys.length / 2, 'most generated discs leave the face');
});

test('the classic fallback of a composed disc follows its effects', () => {
    const base = normalizeAvatarDisc({ style: 'orbit', effect: 'scan', glow: 70 }, '#336699');
    const withClassic = composeAvatarDisc(base,
        { layers: [], effects: [{ id: 'motes', glow: 60 }, { id: 'echo', glow: 33 }] }, '#336699');
    assert.equal(withClassic.style, 'orbit', 'the fallback pattern is left as authored');
    assert.equal(withClassic.effect, 'echo',
        'older builds get the first effect they know, skipping one they do not');
    assert.equal(withClassic.glow, 33);
    const without = composeAvatarDisc(base, { layers: [], effects: [{ id: 'crown' }] }, '#336699');
    assert.equal(without.effect, 'none');
    assert.equal(without.glow, 0);
    assert.deepEqual(resolveAvatarDiscEffects(without), [{ id: 'crown', glow: 50 }],
        'this build runs the design\'s own effects');
    assert.deepEqual(resolveAvatarDiscEffects(base), [{ id: 'scan', glow: 70 }]);
    assert.equal(syncClassicFallback(base), base, 'a classic disc has nothing to sync');
});

// --- The world disc ---------------------------------------------------------------

test('a composed disc builds layers, shell, marker, and effects without sharing a breath', async (t) => {
    const drawn = installCanvasDocument(t);
    const disc = normalizeAvatarDisc({
        motion: 60,
        design: {
            layers: everyLayerKind((kind, index) => ({
                spin: index % 2 ? 0.4 : -0.3,
                glow: index % 3 === 0 ? 0.5 : 0,
                pulse: index % 4 === 0 ? 0.4 : 0,
                lift: index % 5 === 0 ? 0.6 : 0,
                float: index % 5 === 0 ? 0.5 : 0,
                tilt: index % 6 === 0 ? 50 : 0,
                orbit: index % 6 === 0 ? 0.5 : 0,
                role: DISC_COLOR_ROLES[index % DISC_COLOR_ROLES.length],
                ...(kind.id === 'glyphs' ? { text: 'A<B' } : {})
            })),
            shell: { sides: 6, thickness: 2.5, hole: 0.3, finish: 'metal', edge: 'accent' },
            marker: { shape: 'arrow', size: 2 },
            effects: DISC_DESIGN_EFFECTS.slice(7).map((effect) => ({ id: effect.id }))
        }
    }, '#336699');
    const avatar = await spawnAvatar(disc);
    t.after(() => avatar.onDestroy());

    assert.ok(drawn.includes('A') && drawn.includes('<') && drawn.includes('B'),
        'a glyph ring draws its characters into a texture');
    assert.equal(avatar.discBody.geometry.parameters.radialSegments, 6, 'the shell is hexagonal');
    assert.ok(Math.abs(avatar.discBody.geometry.parameters.height - 0.018 * 2.5) < 1e-9);
    assert.equal(avatar.discBody.material.flatShading, true);
    assert.equal(avatar.discBody.material.metalness, 0.88);
    assert.ok(Math.abs(avatar._discBackFace.position.y + (0.018 * 2.5 - 0.002)) < 1e-9,
        'the mirrored face sits under the thicker body');
    assert.equal(avatar.notch.geometry.type, 'BufferGeometry', 'the marker is an arrow, not a dot');

    for (let frame = 0; frame < 45; frame++) avatar.onUpdate(1 / 60);
    const finite = [];
    avatar._discVisuals.traverse((object) => {
        if (!object.isMesh) return;
        finite.push(Number.isFinite(object.material.opacity)
            && [...object.geometry.attributes.position.array].every(Number.isFinite));
    });
    assert.ok(finite.length > 20 && finite.every(Boolean), 'nothing in the disc is NaN');

    // A lifted or tilted layer is one object in the room; mirroring it under
    // the shell would put a second halo below the floor of the first.
    assert.ok(avatar._discSpatialVisuals.children.length > 0);
    let mirrored = 0;
    avatar._discBackFace.traverse((object) => {
        if (object.position.y > 0.05) mirrored++;
    });
    assert.equal(mirrored, 0, 'the underside carries only face layers');

    // A breathing layer owns its materials, or its neighbours would breathe too.
    const pulsing = new Set(avatar._layerPulses.map((pulse) => pulse.material));
    assert.ok(pulsing.size > 0);
    const before = [...pulsing].map((material) => material.opacity);
    for (let frame = 0; frame < 20; frame++) avatar.onUpdate(1 / 60);
    assert.notDeepEqual([...pulsing].map((material) => material.opacity), before);
    assert.ok(avatar._layerFloats.length > 0);
    assert.equal(avatar._effects.length, 3);
});

test('a composed disc rebuilds only when its geometry actually changed', async (t) => {
    installCanvasDocument(t);
    const disc = normalizeAvatarDisc({
        motion: 50,
        design: { layers: [{ kind: 'ring', spin: 0.5, role: 'c1' }, { kind: 'core', role: 'c2', manner: 'tick', spin: 1 }] }
    }, '#336699');
    const avatar = await spawnAvatar(disc);
    t.after(() => avatar.onDestroy());
    for (let frame = 0; frame < 60; frame++) avatar.onUpdate(1 / 60);

    const face = avatar._discFaceVisuals;
    const colorOf = (role) => {
        let found = null;
        avatar._discVisuals.traverse((object) => {
            if (object.material?.userData?.avatarDiscRole === role) found = object.material.color.getHex();
        });
        return found;
    };

    // The palette is colour: it retints, exactly like the classic colour fields.
    avatar.setAvatarDisc({ ...disc, design: { ...disc.design, palette: ['#ff0000', '#00ff00'] } });
    assert.equal(avatar._discFaceVisuals, face, 'a palette change does not rebuild');
    assert.equal(colorOf('c1'), 0xff0000);
    assert.equal(colorOf('c2'), 0x00ff00);
    avatar.setAvatarDisc({ ...avatar.data.avatarDisc, motion: 10, reverse: true });
    assert.equal(avatar._discFaceVisuals, face, 'motion is still read live');

    // A per-layer manner moves that layer in its own way and nothing else.
    const spinners = [];
    face.traverse((child) => {
        if (child.userData?.avatarDiscRotation) spinners.push(child);
    });
    assert.deepEqual(spinners.map((child) => child.userData.avatarDiscManner), [undefined, 'tick']);
    assert.notEqual(spinners[0].rotation.y, spinners[0].userData.avatarDiscAngle * 0 + 0,
        'the steady layer turned');
    const step = Math.PI * 2 / 12;
    assert.ok(Math.abs(spinners[1].rotation.y / step - Math.round(spinners[1].rotation.y / step)) < 1e-9,
        'the ticking layer rests on a step');

    // Geometry changes rebuild, and so does leaving the design behind — a
    // disc that DROPS a key has fewer keys than the one it replaces.
    avatar.setAvatarDisc({
        ...avatar.data.avatarDisc,
        design: { ...avatar.data.avatarDisc.design, layers: [{ kind: 'star' }] }
    });
    assert.notEqual(avatar._discFaceVisuals, face);
    const composedFace = avatar._discFaceVisuals;
    avatar.setAvatarDisc(toClassicAvatarDisc(avatar.data.avatarDisc));
    assert.notEqual(avatar._discFaceVisuals, composedFace, 'returning to a classic disc rebuilds');
    assert.equal(isComposedAvatarDisc(avatar.data.avatarDisc), false);
    assert.equal(avatar.discBody.geometry.parameters.radialSegments, 48);
    assert.equal(avatar._discSpatialVisuals.children.length, 0);
});

test('a classic disc opened as layers is the same body with the same face', async (t) => {
    installCanvasDocument(t);
    const classic = normalizeAvatarDisc({ style: 'relay', effect: 'bloom', glow: 55 }, '#336699');
    const composed = composeAvatarDisc(classic, discDesignFromClassic(classic), '#336699');
    const before = await spawnAvatar(classic);
    const after = await spawnAvatar(composed);
    t.after(() => { before.onDestroy(); after.onDestroy(); });

    for (const part of ['discBody', 'discRim', 'disc', 'notch']) {
        const a = before[part];
        const b = after[part];
        a.geometry.computeBoundingBox();
        b.geometry.computeBoundingBox();
        assert.ok(a.geometry.boundingBox.max.distanceTo(b.geometry.boundingBox.max) < 1e-6,
            `${part} is the same size`);
        assert.ok(a.position.distanceTo(b.position) < 1e-9, `${part} is in the same place`);
        assert.equal(a.material.opacity, b.material.opacity, `${part} has the same opacity`);
        assert.equal(a.material.color.getHex(), b.material.color.getHex());
    }
    assert.equal(before._discBackFace.position.y, after._discBackFace.position.y);
    // Same luminous area: the converted face covers what the classic one did.
    const area = (avatar) => {
        let total = 0;
        avatar._discFaceVisuals.traverse((object) => {
            const role = object.material?.userData?.avatarDiscRole;
            if (!object.isMesh || !['primary', 'accent'].includes(role)) return;
            const position = object.geometry.attributes.position;
            const index = object.geometry.index;
            const at = (i) => {
                const v = index ? index.getX(i) : i;
                return [position.getX(v), position.getY(v)];
            };
            const count = index ? index.count : position.count;
            for (let i = 0; i < count; i += 3) {
                const [ax, ay] = at(i);
                const [bx, by] = at(i + 1);
                const [cx, cy] = at(i + 2);
                total += Math.abs((bx - ax) * (cy - ay) - (cx - ax) * (by - ay)) / 2;
            }
        });
        return total;
    };
    const classicArea = area(before);
    assert.ok(Math.abs(area(after) - classicArea) / classicArea < 0.02,
        'the two faces light the same area');
    assert.equal(after._effects.length, 1);
});

// --- The preview --------------------------------------------------------------------

test('composed previews apply identity alpha to every luminous layer and effect role', () => {
    for (const role of DISC_COLOR_ROLES) {
        const disc = normalizeAvatarDisc({
            body: '#252936', marker: '#ffffff', markerAlpha: 37,
            accent: '#abcdef',
            design: {
                palette: ['#123456', '#234567', '#345678', '#456789'],
                layers: [
                    { kind: 'ring', role, glow: 0.5, opacity: 0.6 },
                    { kind: 'glyphs', role, text: 'ALPHA' }
                ],
                shell: { edge: role },
                effects: [{ id: 'echo', role }, { id: 'motes', role }]
            }
        }, '#336699');
        const colors = resolveAvatarDiscColors(disc, '#336699');
        for (const animated of [false, true]) {
            const opaque = avatarDiscSvgMarkup(disc, '#336699', { animated });
            // Check all paint attributes, including glow, shell edges, glyphs,
            // and effect tones, while preserving their authored opacity.
            assert.ok(opaque.includes(`fill="${colors[role]}"`), `${role} is drawn`);
            for (const suffix of ['00', '80', 'ff']) {
                const expected = opaque.replace(/(fill|stroke)="(#[0-9a-f]{6})"/g,
                    (attribute, paint, rgb) => Object.values(colors).includes(rgb)
                        ? `${paint}="${rgb}${suffix === 'ff' ? '' : suffix}"`
                        : attribute);
                const actual = avatarDiscSvgMarkup(disc, `#336699${suffix}`, { animated });
                assert.equal(actual, expected, `${role}, alpha ${suffix}, animated ${animated}`);
                assert.ok(actual.includes('fill="#252936"'), 'body keeps its opacity');
                assert.ok(actual.includes('fill="#ffffff" opacity="0.37"'),
                    'marker keeps its separate alpha');
            }
        }
    }
});

test('the preview draws a composed disc safely and fits it in the frame', () => {
    const disc = normalizeAvatarDisc({
        motion: 60, motionStyle: 'drift',
        design: {
            layers: [
                { kind: 'ring', glow: 0.5, spin: 0.4, pulse: 0.3 },
                { kind: 'ring', sweep: 200, fade: 0.9, role: 'c1', spin: -0.5, manner: 'tick' },
                { kind: 'glyphs', text: '<img src=x onerror=1>&"\'' },
                { kind: 'chevrons', blend: 'add' },
                { kind: 'ring', inner: 1.3, outer: 1.4, lift: 1.8, tilt: 60, heading: 30 }
            ],
            shell: { sides: 5, hole: 0.2, edge: 'c2', finish: 'ghost' },
            marker: { shape: 'diamond', lift: 0.4 },
            effects: [{ id: 'underglow' }, { id: 'motes', role: 'c3' }, { id: 'crown' }]
        }
    }, '#336699');
    const markup = avatarDiscSvgMarkup(disc, '#33669980', { seed: KEY, animated: true });
    assert.ok(!/NaN|undefined|Infinity/.test(markup));
    assert.ok(!/<img/.test(markup), 'glyph text is escaped, never markup');
    assert.match(markup, /&lt;/);
    assert.match(markup, /&amp;/);
    assert.match(markup, /mix-blend-mode:screen/, 'additive layers read as light');
    assert.match(markup, /calcMode="discrete"/, 'a ticking layer ticks in the preview too');
    assert.match(markup, /#33669980/, 'the identity colour is drawn as given');
    assert.match(markup, /^<g transform="translate\(60 60\) scale\(0\.\d+\)/,
        'a design taller than the frame is shrunk to fit rather than cropped');

    // A static thumbnail schedules no animation at all.
    const still = avatarDiscSvgMarkup(disc, '#336699', { seed: KEY });
    assert.ok(!/<animate/.test(still));
    // A design that stays on its face needs no fitting.
    const flat = normalizeAvatarDisc({ design: { layers: [{ kind: 'ring' }] } }, '#336699');
    assert.ok(!avatarDiscSvgMarkup(flat, '#336699', {}).startsWith('<g transform="translate(60 60)'));
});

test('the animated preview precesses orbiting layers the way the world does', () => {
    const disc = (layer, extra = {}) => normalizeAvatarDisc(
        { motion: 50, ...extra, design: { layers: [layer] } }, '#336699');
    const frames = (markup) => [...markup.matchAll(
        /(\d+(?:\.\d+)?)%\{transform:matrix\(([^)]+)\)\}/g)]
        .map((match) => [Number(match[1]), match[2].split(',').map(Number)]);
    const at = (list, percent) => list.find(([p]) => p === percent)[1];

    // A flat, off-centre layer swings round the disc centre: half a cycle
    // later it sits diametrically opposite, and it ends where it began.
    const moon = disc({ kind: 'core', outer: 0.1, cx: 0.5, orbit: 1 });
    const animated = avatarDiscSvgMarkup(moon, '#336699', { animated: true });
    assert.match(animated, /@keyframes dsk-orbit-/);
    assert.match(animated, /style="animation:dsk-orbit-\w+ [\d.]+s linear infinite"/);
    const steps = frames(animated);
    const [, , , , startX, startY] = at(steps, 0);
    const [, , , , halfX, halfY] = at(steps, 50);
    assert.ok(Math.abs((startX + halfX) / 2 - 60) < 0.05 && Math.abs((startY + halfY) / 2 - 66) < 0.05,
        'half a turn puts it opposite, through the disc centre');
    assert.deepEqual(at(steps, 100), at(steps, 0));
    // The resting transform is the first keyframe, so a paused or
    // unsupported animation still shows the layer where it starts.
    assert.ok(animated.includes(`transform="matrix(${at(steps, 0).slice(0, 4).join(' ')} `));
    assert.ok(!/@keyframes|animation:/.test(avatarDiscSvgMarkup(moon, '#336699', {})),
        'a static thumbnail schedules nothing');
    assert.ok(!/@keyframes/.test(avatarDiscSvgMarkup(
        disc({ kind: 'core', cx: 0.5, orbit: 1 }, { motion: 0 }), '#336699', { animated: true })),
        'and a frozen disc does not precess');

    // A tilted ring is the case no SVG rotate can draw: its projection
    // changes shape as it swings, not just orientation.
    const ring = frames(avatarDiscSvgMarkup(
        disc({ kind: 'ring', tilt: 60, orbit: 1 }), '#336699', { animated: true }));
    assert.notDeepEqual(at(ring, 25).slice(0, 4).map(Math.abs), at(ring, 0).slice(0, 4).map(Math.abs));

    // Direction and manner follow the same rules as spin.
    const quarterX = (extra, layer = {}) => at(frames(avatarDiscSvgMarkup(
        disc({ kind: 'core', cx: 0.5, orbit: 1, ...layer }, extra), '#336699', { animated: true })), 25)[5];
    assert.ok(quarterX({}) < 66, 'a positive orbit turns counter-clockwise seen from above');
    assert.ok(quarterX({ reverse: true }) > 66);
    assert.ok(quarterX({}, { orbit: -1 }) > 66);
    assert.match(avatarDiscSvgMarkup(disc({ kind: 'core', cx: 0.5, orbit: 1, manner: 'tick' }),
        '#336699', { animated: true }), /step-end infinite/);
    // Identical keyframes share one rule name; different ones never collide.
    const name = (markup) => markup.match(/@keyframes (dsk-orbit-\w+)/)[1];
    assert.equal(name(animated), name(avatarDiscSvgMarkup(moon, '#336699', { animated: true })));
    assert.notEqual(name(animated), name(avatarDiscSvgMarkup(
        disc({ kind: 'core', outer: 0.1, cx: 0.4, orbit: 1 }), '#336699', { animated: true })));
});

test('a converted classic disc previews with the classic body and marker', () => {
    const classic = normalizeAvatarDisc({ style: 'halo' }, '#336699');
    const composed = composeAvatarDisc(classic, discDesignFromClassic(classic), '#336699');
    const before = avatarDiscSvgMarkup(classic, '#336699', {});
    const after = avatarDiscSvgMarkup(composed, '#336699', {});
    const body = (markup) => markup.match(/<ellipse cx="60" cy="66" rx="49" ry="20"[^>]*>/)?.[0];
    const marker = (markup) => markup.match(/<circle cx="60" cy="48" r="4\.5"[^>]*>/)?.[0];
    assert.ok(body(before) && marker(before));
    assert.equal(body(after), body(before), 'the untouched shell is drawn as it always was');
    assert.equal(marker(after), marker(before), 'and so is the default marker');
});

// --- The wire -----------------------------------------------------------------------

function makeSender(sent, disc) {
    const manager = new PresenceManager({
        modules: {
            get: (id) => id === 'core.network' ? {
                api: {
                    getConnectionStatus: () => 'connected',
                    broadcast: (message) => sent.push(structuredClone(message))
                }
            } : null
        }
    });
    manager.localPresence = {
        publicKey: KEY, userId: 'sender', name: 'Sender', color: '#aa2244',
        avatarDisc: disc, bio: '', availability: 'online', status: 'online',
        activity: { context: 'plaza' }, position: { x: 0, y: 0.3, z: 0 }, rotation: { y: 0 },
        gaze: { pitch: 0, target: null, entityId: null }, speaking: false, audioLevel: 0
    };
    manager._updateLocalPositionFromCamera = () => {};
    return manager;
}

function makeReceiver(sent = []) {
    const updates = [];
    const manager = new PresenceManager({
        modules: {
            get: (id) => id === 'core.network' ? {
                manager: { blockedPeers: new Set() },
                api: {
                    getConnectionStatus: () => 'connected',
                    broadcast: (message) => sent.push(structuredClone(message))
                }
            } : id === 'core.users' ? {
                api: {
                    getCurrentUser: () => ({ publicKey: '04receiver' }),
                    getRemoteUser: () => null,
                    getRemoteUsers: () => []
                }
            } : null
        }
    });
    manager._spawnAvatar = () => {};
    manager._updateAvatar = (key, presence) => updates.push(presence);
    return { manager, updates };
}

test('a composed disc sends its design on change and only a digest on the heartbeat', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
    const sent = [];
    const disc = composeAvatarDisc(null, DISC_DESIGN_TEMPLATES[0].design, '#aa2244');
    const sender = makeSender(sent, disc);

    sender._broadcastPresence();
    const full = sent[0].payload.avatarDisc;
    assert.deepEqual(full.design, disc.design, 'the introduction carries the design itself');
    assert.equal(full.dh, avatarDiscDesignDigest(disc.design));
    assert.deepEqual(toClassicAvatarDisc({ ...full, dh: undefined }),
        { ...toClassicAvatarDisc(disc), dh: undefined });

    t.mock.timers.tick(PresenceManager.APPEARANCE_HEARTBEAT_MS + 1);
    sender._broadcastPresence();
    const heartbeat = sent.at(-1).payload.avatarDisc;
    assert.equal(heartbeat.design, undefined, 'a heartbeat does not repeat the design');
    assert.equal(heartbeat.dh, full.dh);
    assert.equal(heartbeat.v, AVATAR_DISC_DESIGN_VERSION);
    assert.equal(heartbeat.style, disc.style,
        'the classic fields ride every form, so an older build always has a fallback');
    assert.ok(JSON.stringify(heartbeat).length < JSON.stringify(full).length / 2);

    // What a build that predates composed discs makes of either form: it
    // reads the fields it knows and ignores the rest.
    const older = ({ v, design, dh, ...known }) => known;
    assert.deepEqual(older(full), older(heartbeat));
    assert.deepEqual(older(full), toClassicAvatarDisc(disc));

    // A peer joining, or an edit, sends the design again.
    sender._networkHandlers = null;
    sender._appearanceDirty = true;
    sender._broadcastPresence();
    assert.ok(sent.at(-1).payload.avatarDisc.design);

    // A classic disc is never wrapped: no digest, no version, nothing new.
    const classicSent = [];
    const classic = normalizeAvatarDisc({ style: 'orbit' }, '#aa2244');
    makeSender(classicSent, classic)._broadcastPresence();
    assert.deepEqual(classicSent[0].payload.avatarDisc, classic);
});

test('a receiver reattaches a design it holds and asks for one it does not', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 2_000_000 });
    const requests = [];
    const { manager: receiver } = makeReceiver(requests);
    const disc = composeAvatarDisc(null, DISC_DESIGN_TEMPLATES[1].design, '#aa2244');
    const dh = avatarDiscDesignDigest(disc.design);
    const base = {
        publicKey: KEY, userId: 'sender', name: 'Sender', color: '#aa2244',
        activity: { context: 'plaza' }, position: { x: 0, y: 0.3, z: 0 }, rotation: { y: 0 }
    };
    const reference = { ...toClassicAvatarDisc(disc), v: 2, dh };

    // Met for the first time by a heartbeat: nothing to reattach, so the
    // classic fallback is shown and the body is requested — once.
    receiver._handlePresenceUpdate({ ...base, avatarDisc: reference }, 'peer-1');
    const pending = receiver.remotePresences.get(KEY).avatarDisc;
    assert.equal(isComposedAvatarDisc(pending), false, 'the fallback is a plain classic disc');
    assert.equal(pending.dh, undefined, 'the digest is a wire detail, never part of a stored disc');
    assert.deepEqual(requests.map((message) => [message.type, message.payload]), [
        ['presence-design-request', { k: KEY.slice(0, 18), dh }]
    ]);
    receiver._handlePresenceUpdate({ ...base, avatarDisc: reference }, 'peer-1');
    assert.equal(requests.length, 1, 'it does not ask again while the answer is in flight');
    t.mock.timers.tick(PresenceManager.DESIGN_REQUEST_MIN_MS + 1);
    receiver._handlePresenceUpdate({ ...base, avatarDisc: reference }, 'peer-1');
    assert.equal(requests.length, 2, 'but does if it is still waiting later');

    // The complete broadcast arrives.
    receiver._handlePresenceUpdate({ ...base, avatarDisc: { ...disc, dh } }, 'peer-1');
    assert.deepEqual(receiver.remotePresences.get(KEY).avatarDisc, disc);
    // Every later heartbeat reattaches it — including a colour-only change
    // that rode the classic fields.
    receiver._handlePresenceUpdate(
        { ...base, avatarDisc: { ...reference, body: '#123456' } }, 'peer-1');
    const reattached = receiver.remotePresences.get(KEY).avatarDisc;
    assert.deepEqual(reattached.design, disc.design);
    assert.equal(reattached.body, '#123456');
    assert.equal(requests.length, 2);

    // A new design this receiver missed: keep showing the old composed disc
    // rather than flashing the fallback, and ask.
    t.mock.timers.tick(PresenceManager.DESIGN_REQUEST_MIN_MS + 1);
    receiver._handlePresenceUpdate(
        { ...base, avatarDisc: { ...reference, dh: 'f'.repeat(16) } }, 'peer-1');
    assert.deepEqual(receiver.remotePresences.get(KEY).avatarDisc.design, disc.design);
    assert.equal(requests.at(-1).payload.dh, 'f'.repeat(16));

    // Going back to a classic disc forgets the design, and so does leaving.
    receiver._handlePresenceUpdate({ ...base, avatarDisc: toClassicAvatarDisc(disc) }, 'peer-1');
    assert.equal(isComposedAvatarDisc(receiver.remotePresences.get(KEY).avatarDisc), false);
    assert.equal(receiver._discDesigns.has(KEY), false);
    receiver._handlePresenceUpdate({ ...base, avatarDisc: { ...disc, dh } }, 'peer-1');
    receiver._removeRemotePresence(KEY);
    assert.equal(receiver._discDesigns.size, 0);
    assert.equal(receiver._designRequests.size, 0);
});

test('an owner answers a request for its current design, at a bounded rate', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 3_000_000 });
    const sent = [];
    const disc = composeAvatarDisc(null, DISC_DESIGN_TEMPLATES[2].design, '#aa2244');
    const sender = makeSender(sent, disc);
    const dh = avatarDiscDesignDigest(disc.design);
    const mine = KEY.slice(0, 18);
    sender._broadcastPresence();
    sent.length = 0;

    // Not addressed to us, or asking for a design we no longer wear: ignored.
    sender._handleDesignRequest({ k: '04' + 'f'.repeat(16), dh });
    sender._handleDesignRequest({ k: mine, dh: '0'.repeat(16) });
    sender._handleDesignRequest(null);
    t.mock.timers.tick(PresenceManager.DESIGN_RESEND_MIN_MS + 1);
    sender._broadcastPresence();
    assert.equal(sent.some((message) => message.payload.avatarDisc?.design), false);

    // A room joining at once asks many times and gets one answer.
    for (let i = 0; i < 20; i++) sender._handleDesignRequest({ k: mine, dh });
    sender._broadcastPresence();
    assert.equal(sent.filter((message) => message.payload.avatarDisc?.design).length, 1);
    sent.length = 0;
    sender._handleDesignRequest({ k: mine, dh });
    sender._broadcastPresence();
    assert.equal(sent.some((message) => message.payload.avatarDisc?.design), false,
        'a second answer waits for the resend floor');
    t.mock.timers.tick(PresenceManager.DESIGN_RESEND_MIN_MS + 1);
    sender._broadcastPresence();
    assert.equal(sent.filter((message) => message.payload.avatarDisc?.design).length, 1);

    // A classic owner has nothing to answer with.
    const classicSent = [];
    const classic = makeSender(classicSent, normalizeAvatarDisc({ style: 'orbit' }, '#aa2244'));
    classic._broadcastPresence();
    classic._handleDesignRequest({ k: mine, dh });
    assert.equal(classic._designRequested, false);
});

test('a design survives the round trip between two presence managers', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 4_000_000 });
    // Sender and receiver wired back to back, with the receiver joining late
    // enough to miss the introduction — the case the request exists for.
    const toReceiver = [];
    const toSender = [];
    const disc = composeAvatarDisc(null, generateSignatureDesign(KEY, 4), '#aa2244', { motion: 44 });
    const sender = makeSender(toReceiver, disc);
    const { manager: receiver } = makeReceiver(toSender);
    const deliver = () => {
        for (const message of toReceiver.splice(0)) {
            if (message.type === 'presence') receiver._handlePresenceUpdate(message.payload, 'peer-1');
        }
        for (const message of toSender.splice(0)) {
            if (message.type === 'presence-design-request') sender._handleDesignRequest(message.payload);
        }
    };

    sender._broadcastPresence();
    toReceiver.length = 0; // the introduction is lost
    t.mock.timers.tick(PresenceManager.APPEARANCE_HEARTBEAT_MS + 1);
    sender._broadcastPresence();
    deliver();
    assert.equal(isComposedAvatarDisc(receiver.remotePresences.get(KEY).avatarDisc), false);

    sender._broadcastPresence();
    deliver();
    assert.deepEqual(receiver.remotePresences.get(KEY).avatarDisc, disc,
        'one request later the receiver holds exactly the disc the owner wears');
});
