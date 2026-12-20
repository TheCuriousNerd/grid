// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
/**
 * SVG likeness of an identity disc, seen at the same shallow angle the world
 * uses. It renders the SAME layer descriptors the 3D disc is built from, so a
 * pattern never has to be drawn twice.
 *
 * Classic discs take the path that has always drawn them. Composed discs take
 * a second one that understands shapes, palette roles, and layers lifted or
 * tilted out of the face — and because every one of those is an affine map of
 * the disc plane, a layer is drawn flat and placed with a single matrix.
 *
 * Colours can come from a remote peer's broadcast, so everything interpolated
 * into markup here has already been through `normalizeAvatarDisc`.
 */
import {
    AVATAR_DISC_SWAY_AMPLITUDE,
    AVATAR_DISC_TICK_STEP,
    buildAvatarDiscLayers,
    isComposedAvatarDisc,
    resolveAvatarDiscColors,
    resolveAvatarDiscEffects,
    sampleAvatarDiscMotionCurve
} from './avatarDisc.js';
import {
    DISC_COLOR_ROLES,
    DISC_GLOW_SPREAD,
    isSpatialDiscLayer,
    resolveDiscMarker,
    resolveDiscShell
} from './avatarDiscDesign.js';
import { serializeColor, splitSerializedColor } from './color.js';

// Projection of the horizontal disc: a radius fraction of 1 is the rim.
export const AVATAR_DISC_SVG = Object.freeze({ CX: 60, CY: 66, RX: 49, RY: 20 });

const { CX, CY, RX, RY } = AVATAR_DISC_SVG;
const TAU = Math.PI * 2;

// The camera looks down at asin(RY/RX), so one disc radius of HEIGHT covers
// RX·cos of that angle on screen.
const RISE = Math.sqrt(RX * RX - RY * RY);

const round = (value) => Math.round(value * 100) / 100;
const fine = (value) => Math.round(value * 1000) / 1000;

const XML = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeXml = (value) => String(value).replace(/[&<>"']/g, (character) => XML[character]);

/**
 * Keyframes for one full turn in a motion manner. Drift and surge take their
 * pacing AND their duration scaling from `sampleAvatarDiscMotionCurve`, which
 * integrates the same rate function the entity uses — hand-authored keyframes
 * drifted out of step, most visibly for drift, whose mean rate is 0.55 rather
 * than 1.
 */
function motionFrames(manner, curve, turn) {
    if (manner === 'sway') {
        const swing = round(turn * AVATAR_DISC_SWAY_AMPLITUDE / TAU * 360);
        return { values: [0, swing, 0, -swing, 0], keyTimes: null, calcMode: null };
    }
    if (manner === 'tick') {
        const steps = Math.max(2, Math.round(Math.abs(turn) / AVATAR_DISC_TICK_STEP));
        const values = Array.from({ length: steps + 1 },
            (_, i) => round(turn * 360 / TAU * i / steps));
        return { values, keyTimes: null, calcMode: 'discrete' };
    }
    const full = turn * 360 / TAU;
    if (curve) {
        return {
            values: curve.values.map((value) => round(value * full)),
            keyTimes: curve.keyTimes.map((t) => round(t)).join(';'),
            calcMode: null
        };
    }
    return { values: [0, round(full)], keyTimes: null, calcMode: null };
}

// Effects are approximations here: the preview cannot show a volume, but a
// halo, beam, sweep, or orbiting mote all read at thumbnail size.
function effectMarkup(id, intensity, colors, pass, animated) {
    if (id === 'none' || intensity <= 0) return '';

    if (id === 'bloom' && pass === 'under') {
        return `<ellipse cx="${CX}" cy="${CY}" rx="${round(RX * 1.34)}" ` +
            `ry="${round(RY * 1.34)}" fill="none" stroke="${colors.accent}" ` +
            `stroke-width="${round(6 + 12 * intensity)}" ` +
            `opacity="${round(0.08 + 0.16 * intensity)}"/>`;
    }
    if (id === 'echo' && pass === 'under') {
        return `<ellipse cx="${CX}" cy="${CY}" rx="${RX}" ry="${RY}" fill="none" ` +
            `stroke="${colors.primary}" stroke-width="2.5" ` +
            `opacity="${round(0.2 + 0.5 * intensity)}">` +
            (animated
                ? '<animate attributeName="rx" values="' + RX + ';' + round(RX * 1.5) + '" dur="2.2s" repeatCount="indefinite"/>' +
                    '<animate attributeName="ry" values="' + RY + ';' + round(RY * 1.5) + '" dur="2.2s" repeatCount="indefinite"/>' +
                    `<animate attributeName="opacity" values="${round(0.2 + 0.5 * intensity)};0" dur="2.2s" repeatCount="indefinite"/>`
                : '') +
            '</ellipse>';
    }
    if (id === 'column' && pass === 'over') {
        return `<path d="M${round(CX - RX * 0.16)} ${CY} L${round(CX - RX * 0.3)} ` +
            `${round(CY - 52)} L${round(CX + RX * 0.3)} ${round(CY - 52)} ` +
            `L${round(CX + RX * 0.16)} ${CY} Z" fill="${colors.primary}" ` +
            `opacity="${round(0.08 + 0.2 * intensity)}"/>`;
    }
    if (id === 'scan' && pass === 'over') {
        const reach = 0.94;
        const angle = 0.55;
        const point = (a) => `${round(CX + Math.cos(a) * RX * reach)} ` +
            `${round(CY - Math.sin(a) * RY * reach)}`;
        return `<path d="M${CX} ${CY} L${point(0.7)} L${point(0.7 + angle)} Z" ` +
            `fill="${colors.accent}" opacity="${round(0.15 + 0.4 * intensity)}"/>`;
    }
    if (id === 'satellites' && pass === 'over') {
        return [0, 2.1, 4.2].map((angle) =>
            `<circle cx="${round(CX + Math.cos(angle) * RX * 1.28)}" ` +
            `cy="${round(CY - Math.sin(angle) * RY * 1.28)}" r="3" ` +
            `fill="${colors.accent}" opacity="${round(0.35 + 0.55 * intensity)}"/>`
        ).join('');
    }
    if (id === 'underglow' && pass === 'under') {
        return `<ellipse cx="${CX}" cy="${round(CY + RISE * 0.9)}" rx="${round(RX * 1.5)}" ` +
            `ry="${round(RY * 1.5)}" fill="${colors.primary}" ` +
            `opacity="${round(0.06 + 0.2 * intensity)}"/>`;
    }
    if (id === 'motes' && pass === 'over') {
        return [0.4, 1.7, 2.9, 4.1, 5.3].map((angle, index) => {
            const rise = 0.25 + ((index * 0.37) % 1) * 1.3;
            return `<circle cx="${round(CX + Math.cos(angle) * RX * 0.55)}" ` +
                `cy="${round(CY - Math.sin(angle) * RY * 0.55 - rise * RISE * 0.5)}" ` +
                `r="${round(1.1 + (index % 2) * 0.5)}" fill="${colors.accent}" ` +
                `opacity="${round(0.35 + 0.55 * intensity)}"/>`;
        }).join('');
    }
    if (id === 'crown' && pass === 'over') {
        return Array.from({ length: 10 }, (_, index) => {
            const angle = index * (TAU / 10);
            const x = round(CX + Math.cos(angle) * RX * 0.97);
            const y = CY - Math.sin(angle) * RY * 0.97;
            const height = 9 + ((index * 0.618) % 1) * 12;
            return `<path d="M${x} ${round(y)} L${x} ${round(y - height)}" ` +
                `stroke="${colors.accent}" stroke-width="2" stroke-linecap="round" ` +
                `opacity="${round(0.2 + 0.45 * intensity)}"/>`;
        }).join('');
    }
    return '';
}

// --- Classic discs -----------------------------------------------------------

function classicMarkup(appearance, safe, options) {
    const layers = buildAvatarDiscLayers(appearance, { seed: options.seed || '' });
    const animated = options.animated === true;
    const colors = { primary: safe, accent: appearance.accent };

    // The projection of a horizontal circle of radius r is an ellipse with
    // semi-axes (r·RX, r·RY), and the projection of a circular arc is an
    // elliptical arc on it. That makes every mark exactly drawable, which
    // matters now that patterns place marks individually — a dash pattern
    // could only ever approximate evenly spaced ones.
    const point = (r, angle, ox, oy) =>
        `${round(CX + ox + Math.cos(angle) * r * RX)} ` +
        `${round(CY + oy - Math.sin(angle) * r * RY)}`;

    // An annulus band between two radii over an angular span. SVG sweeps
    // clockwise on screen, and increasing disc-angle runs counter-clockwise
    // there, so the outward leg takes sweep-flag 0 and the return leg 1.
    const band = (inner, outer, start, sweep, ox, oy) => {
        const rxi = round(inner * RX), ryi = round(inner * RY);
        const rxo = round(outer * RX), ryo = round(outer * RY);
        if (sweep >= Math.PI * 2 - 0.01) {
            // A full annulus cannot be one arc; two half-turns plus the
            // even-odd rule punches the hole.
            const half = (r, rx, ry) =>
                `M ${point(r, 0, ox, oy)} A ${rx} ${ry} 0 1 0 ${point(r, Math.PI, ox, oy)} ` +
                `A ${rx} ${ry} 0 1 0 ${point(r, 0, ox, oy)} Z`;
            return `${half(outer, rxo, ryo)} ${half(inner, rxi, ryi)}`;
        }
        const large = sweep > Math.PI ? 1 : 0;
        const end = start + sweep;
        return `M ${point(outer, start, ox, oy)} ` +
            `A ${rxo} ${ryo} 0 ${large} 0 ${point(outer, end, ox, oy)} ` +
            `L ${point(inner, end, ox, oy)} ` +
            `A ${rxi} ${ryi} 0 ${large} 1 ${point(inner, start, ox, oy)} Z`;
    };

    // Seconds per revolution, matching the world disc's `motion * spin`
    // rate. Capped because a 1% motion setting is meant to read as almost
    // still, not to schedule a two-hour SMIL animation. The preview turns
    // the layer in the projected plane, which is a likeness of the world
    // rotation rather than a reprojection of it.
    const spinFor = (layer) => animated && appearance.motion > 0 && layer.spin
        ? Math.min(90, Math.abs(28 / (layer.spin * appearance.motion / 100)))
        : 0;

    // The preview animates the same five motion styles the world disc does.
    const motionCurve = sampleAvatarDiscMotionCurve(appearance.motionStyle);

    const spinWrap = (layer, body, ox, oy) => {
        // A cycle that averages a 0.55 multiplier takes 1/0.55 as long to
        // come round, so the preview has to stretch to match.
        const duration = spinFor(layer) / (motionCurve?.meanRate || 1);
        if (!duration) return body;
        const direction = (layer.spin > 0 ? 1 : -1) * (appearance.reverse ? -1 : 1);
        const frames = motionFrames(appearance.motionStyle, motionCurve, direction * Math.PI * 2);
        const pivot = `${round(CX + ox)} ${round(CY + oy)}`;
        return `<g><animateTransform attributeName="transform" type="rotate" ` +
            `values="${frames.values.map((v) => `${v} ${pivot}`).join(';')}" ` +
            (frames.keyTimes ? `keyTimes="${frames.keyTimes}" ` : '') +
            (frames.calcMode ? `calcMode="${frames.calcMode}" ` : '') +
            `dur="${round(duration)}s" repeatCount="indefinite"/>${body}</g>`;
    };

    const layerMarkup = (layer) => {
        const ox = (layer.cx || 0) * RX;
        const oy = -(layer.cz || 0) * RY;
        let body = '';
        if (layer.kind === 'disc') {
            body = `<ellipse cx="${round(CX + ox)}" cy="${round(CY + oy)}" ` +
                `rx="${round(layer.outer * RX)}" ry="${round(layer.outer * RY)}" ` +
                `fill="${colors[layer.role]}" opacity="${layer.opacity}"/>`;
        } else if (layer.kind === 'polygon') {
            const ring = (r) => Array.from({ length: layer.sides }, (_, i) =>
                point(r, layer.rotation + i * (Math.PI * 2 / layer.sides), ox, oy)
            ).join(' L ');
            body = `<path d="M ${ring(layer.outer)} Z M ${ring(layer.inner)} Z" ` +
                `fill="${colors[layer.role]}" fill-rule="evenodd" ` +
                `opacity="${layer.opacity}"/>`;
        } else if (layer.kind === 'dots') {
            body = layer.marks.map((mark) =>
                `<ellipse cx="${round(CX + ox + Math.cos(mark.angle) * mark.radius * RX)}" ` +
                `cy="${round(CY + oy - Math.sin(mark.angle) * mark.radius * RY)}" ` +
                `rx="${round(Math.max(0.7, mark.size * RX))}" ` +
                `ry="${round(Math.max(0.5, mark.size * RY))}" ` +
                `fill="${colors[mark.role]}" opacity="${mark.opacity}"/>`).join('');
        } else if (layer.kind === 'arcs') {
            body = layer.marks.map((mark) =>
                `<path d="${band(mark.inner, mark.outer, mark.start, mark.sweep, ox, oy)}" ` +
                `fill="${colors[mark.role]}" fill-rule="evenodd" ` +
                `opacity="${mark.opacity}"/>`).join('');
        }
        return spinWrap(layer, body, ox, oy);
    };

    const pattern = layers.map(layerMarkup).join('');
    const intensity = appearance.glow / 100;

    return effectMarkup(appearance.effect, intensity, colors, 'under', animated) +
        `<ellipse cx="${CX}" cy="${CY}" rx="${RX}" ry="${RY}" ` +
        `fill="${appearance.body}" opacity="0.96"/>` +
        `<ellipse cx="${CX}" cy="${CY}" rx="${round(RX * 0.88)}" ` +
        `ry="${round(RY * 0.83)}" fill="#090b18" opacity="0.88"/>` +
        (appearance.effect === 'pulse' && animated
            ? `<g opacity="1"><animate attributeName="opacity" values="1;${round(1 - 0.45 * appearance.glow / 100)};1" dur="2.6s" repeatCount="indefinite"/>${pattern}</g>`
            : appearance.effect === 'flicker' && animated
                ? `<g opacity="1"><animate attributeName="opacity" values="1;0.55;0.95;0.4;1;0.8;1" dur="1.1s" repeatCount="indefinite"/>${pattern}</g>`
                : pattern) +
        `<circle cx="${CX}" cy="${CY - 18}" r="4.5" fill="${appearance.marker}" ` +
        `opacity="${round(appearance.markerAlpha / 100)}"/>` +
        effectMarkup(appearance.effect, intensity, colors, 'over', animated);
}

// --- Composed discs ----------------------------------------------------------
//
// A layer is drawn flat in its own plane — x toward +u, y toward -w, the rim
// at radius 1 — and one matrix carries that plane onto the screen: the tilt
// leans it, the lift raises it, and the camera's foreshortening squashes it.
// Spin is animated INSIDE that matrix, so a turning layer is reprojected
// rather than rotated on the screen, which is what a tilted view of a turning
// disc actually looks like.

function layerMatrix(layer, turn = 0) {
    const lift = layer.lift || 0;
    const tilt = layer.tilt || 0;
    const heading = layer.heading || 0;
    // Rodrigues rotation of the plane's two axes about the tilt axis, which
    // lies in the disc plane at `heading`.
    const ax = Math.cos(heading);
    const az = -Math.sin(heading);
    const c = Math.cos(tilt);
    const s = Math.sin(tilt);
    // Precession turns the leaning, offset plane about the disc axis, so it
    // is applied after the tilt — the same nesting the world disc uses.
    const oc = Math.cos(turn);
    const os = Math.sin(turn);
    const rotate = ([x, y, z]) => {
        const dot = ax * x + az * z;
        const tx = x * c + (-az * y) * s + ax * dot * (1 - c);
        const ty = y * c + (az * x - ax * z) * s;
        const tz = z * c + (ax * y) * s + az * dot * (1 - c);
        return [tx * oc + tz * os, ty, -tx * os + tz * oc];
    };
    const project = ([x, y, z]) => [x * RX, z * RY - y * RISE];
    const u = project(rotate([1, 0, 0]));
    const w = project(rotate([0, 0, -1]));
    const origin = project(rotate([layer.cx || 0, 0, -(layer.cz || 0)]));
    return {
        // Local y is -w, hence the negated second column.
        a: u[0], b: u[1], c: -w[0], d: -w[1],
        e: CX + origin[0], f: CY + origin[1] - lift * RISE
    };
}

/**
 * Precession as CSS keyframes. A tilted plane swinging about the disc axis is
 * not a rotation of its projection — the part of it that stands up moves
 * differently from the part that lies flat — so no nested SVG rotate can draw
 * it. Instead the layer's whole projection matrix is sampled round one cycle
 * and the browser interpolates between samples. The angle at each sample
 * comes from the same manner functions the world disc turns by.
 */
function orbitAnimation(layer, appearance) {
    if (!(appearance.motion > 0) || !layer.orbit) return null;
    const manner = layer.manner || appearance.motionStyle;
    const curve = sampleAvatarDiscMotionCurve(manner);
    const duration = Math.min(90, Math.abs(28 / (layer.orbit * appearance.motion / 100)))
        / (curve?.meanRate || 1);
    const direction = (layer.orbit > 0 ? 1 : -1) * (appearance.reverse ? -1 : 1);
    const ticking = manner === 'tick';
    const samples = ticking ? Math.round(TAU / AVATAR_DISC_TICK_STEP) : 36;
    const angleAt = (u) => {
        if (manner === 'sway') return Math.sin(u * TAU) * AVATAR_DISC_SWAY_AMPLITUDE;
        if (curve) {
            const at = u * (curve.values.length - 1);
            const index = Math.min(curve.values.length - 2, Math.floor(at));
            const blend = at - index;
            return TAU * (curve.values[index] * (1 - blend) + curve.values[index + 1] * blend);
        }
        return TAU * u;
    };
    const matrices = [];
    let frames = '';
    for (let i = 0; i <= samples; i++) {
        const matrix = layerMatrix(layer, direction * angleAt(i / samples));
        matrices.push(matrix);
        frames += `${round(i / samples * 100)}%{transform:matrix(${fine(matrix.a)},` +
            `${fine(matrix.b)},${fine(matrix.c)},${fine(matrix.d)},` +
            `${round(matrix.e)},${round(matrix.f)})}`;
    }
    // Named by content: identical keyframes share a rule, and two previews on
    // one page can never overwrite each other's.
    let hash = 0x811c9dc5;
    for (let i = 0; i < frames.length; i++) {
        hash = Math.imul(hash ^ frames.charCodeAt(i), 0x01000193);
    }
    const name = `dsk-orbit-${(hash >>> 0).toString(36)}`;
    return {
        matrices,
        rule: `<style>@keyframes ${name}{${frames}}</style>`,
        style: `animation:${name} ${round(duration)}s ` +
            `${ticking ? 'step-end' : 'linear'} infinite`
    };
}

const matrixAttribute = (m) =>
    `matrix(${fine(m.a)} ${fine(m.b)} ${fine(m.c)} ${fine(m.d)} ${round(m.e)} ${round(m.f)})`;

function ringPath(points, reverse = false) {
    const count = points.length / 2;
    let d = '';
    for (let i = 0; i < count; i++) {
        const index = reverse ? count - 1 - i : i;
        d += `${i ? 'L' : 'M'}${fine(points[index * 2])} ${fine(-points[index * 2 + 1])}`;
    }
    return `${d}Z`;
}

function stripPath(shape, from = 0, to = shape.a.length / 2 - 1) {
    if (shape.closed) {
        // Opposite winding punches the hole under the non-zero rule, so a ring
        // can share a path with marks that are not rings.
        return ringPath(shape.a) + ringPath(shape.b, true);
    }
    let d = '';
    for (let i = from; i <= to; i++) {
        d += `${i === from ? 'M' : 'L'}${fine(shape.a[i * 2])} ${fine(-shape.a[i * 2 + 1])}`;
    }
    for (let i = to; i >= from; i--) {
        d += `L${fine(shape.b[i * 2])} ${fine(-shape.b[i * 2 + 1])}`;
    }
    return `${d}Z`;
}

function shapeGroupMarkup(layer, shapes, color, opacity) {
    const glow = layer.glow > 0
        ? ` stroke="${color}" stroke-opacity="${round(0.18 + 0.3 * layer.glow)}" ` +
            `stroke-width="${fine(DISC_GLOW_SPREAD * (0.45 + layer.glow) * 1.6)}" ` +
            'stroke-linejoin="round" paint-order="stroke"'
        : '';
    let solid = '';
    let extra = '';
    for (const shape of shapes) {
        if (shape.t === 'strip' && shape.alpha) {
            // A fade has no SVG equivalent along an arc, so the band is cut
            // into a few steps of falling opacity.
            const count = shape.a.length / 2;
            const steps = Math.min(6, count - 1);
            for (let step = 0; step < steps; step++) {
                const from = Math.floor(step * (count - 1) / steps);
                const to = Math.floor((step + 1) * (count - 1) / steps);
                const alpha = (shape.alpha[from] + shape.alpha[to]) / 2;
                extra += `<path d="${stripPath(shape, from, to)}" fill="${color}" ` +
                    `opacity="${round(opacity * alpha)}"/>`;
            }
        } else if (shape.t === 'strip') {
            solid += stripPath(shape);
        } else {
            solid += ringPath(shape.p);
        }
    }
    return (solid ? `<path d="${solid}" fill="${color}" opacity="${opacity}"${glow}/>` : '') + extra;
}

function glyphMarkup(shape, color) {
    const family = shape.font === 'sans' ? 'Inter, system-ui, sans-serif'
        : shape.font === 'serif' ? 'Georgia, serif' : 'ui-monospace, Menlo, monospace';
    const turn = shape.facing === 'in' ? 180 : 0;
    return `<g fill="${color}" opacity="${shape.opacity}" font-family="${escapeXml(family)}" ` +
        `font-weight="700" font-size="${fine(shape.size)}" text-anchor="middle" ` +
        'dominant-baseline="central">' +
        shape.items.map((item) =>
            `<text transform="translate(${fine(Math.cos(item.angle) * shape.radius)} ` +
            `${fine(-Math.sin(item.angle) * shape.radius)}) ` +
            `rotate(${round(90 - item.angle * 360 / TAU + turn)})">${escapeXml(item.ch)}</text>`
        ).join('') + '</g>';
}

function composedLayerMarkup(layer, appearance, colors, animated) {
    const groups = new Map();
    let body = '';
    for (const shape of layer.shapes) {
        if (shape.t === 'glyphs') {
            body += glyphMarkup(shape, colors[shape.role] || colors.primary);
            continue;
        }
        const key = `${shape.role}:${shape.opacity}`;
        let group = groups.get(key);
        if (!group) {
            group = { role: shape.role, opacity: shape.opacity, shapes: [] };
            groups.set(key, group);
        }
        group.shapes.push(shape);
    }
    for (const group of groups.values()) {
        body = shapeGroupMarkup(layer, group.shapes,
            colors[group.role] || colors.primary, group.opacity) + body;
    }

    if (animated && layer.pulse > 0) {
        body = `<g><animate attributeName="opacity" ` +
            `values="1;${round(1 - layer.pulse)};1" ` +
            `dur="${round(2.6 / layer.tempo)}s" repeatCount="indefinite"/>${body}</g>`;
    }
    if (animated && appearance.motion > 0 && layer.spin) {
        const manner = layer.manner || appearance.motionStyle;
        const curve = sampleAvatarDiscMotionCurve(manner);
        const duration = Math.min(90, Math.abs(28 / (layer.spin * appearance.motion / 100)))
            / (curve?.meanRate || 1);
        // Local y points down, so a counter-clockwise turn of the disc is a
        // negative SVG rotation.
        const direction = (layer.spin > 0 ? -1 : 1) * (appearance.reverse ? -1 : 1);
        const frames = motionFrames(manner, curve, direction * TAU);
        body = '<g><animateTransform attributeName="transform" type="rotate" ' +
            `values="${frames.values.join(';')}" ` +
            (frames.keyTimes ? `keyTimes="${frames.keyTimes}" ` : '') +
            (frames.calcMode ? `calcMode="${frames.calcMode}" ` : '') +
            `dur="${round(duration)}s" repeatCount="indefinite"/>${body}</g>`;
    }
    const matrix = layerMatrix(layer);
    const orbit = animated ? orbitAnimation(layer, appearance) : null;
    const styles = [
        ...(layer.blend === 'add' ? ['mix-blend-mode:screen'] : []),
        ...(orbit ? [orbit.style] : [])
    ];
    return {
        // Every place the layer passes through, so the frame can hold them all.
        matrices: orbit ? orbit.matrices : [matrix],
        markup: (orbit ? orbit.rule : '') +
            `<g transform="${matrixAttribute(matrix)}"` +
            (styles.length ? ` style="${styles.join(';')}"` : '') +
            `>${body}</g>`
    };
}

function shellOutline(shell, reach) {
    if (shell.sides >= 3) {
        const points = [];
        for (let i = 0; i < shell.sides; i++) {
            const angle = shell.rotation * Math.PI / 180 + i * (TAU / shell.sides);
            points.push(Math.cos(angle) * reach, Math.sin(angle) * reach);
        }
        return points;
    }
    const points = [];
    for (let i = 0; i < 48; i++) {
        const angle = i * (TAU / 48);
        points.push(Math.cos(angle) * reach, Math.sin(angle) * reach);
    }
    return points;
}

function composedMarkup(appearance, safe, options) {
    const design = appearance.design;
    const animated = options.animated === true;
    const colors = resolveAvatarDiscColors(appearance, safe);
    // Every luminous role takes the identity alpha, just like the world
    // renderer. Keep it in the colour so layer/effect opacity still multiplies it.
    const { alpha } = splitSerializedColor(safe, '#6366f1');
    for (const role of DISC_COLOR_ROLES) {
        colors[role] = serializeColor(colors[role], alpha);
    }
    const shell = resolveDiscShell(design);
    const marker = resolveDiscMarker(design);
    const layers = buildAvatarDiscLayers(appearance, { seed: options.seed || '' });
    const effects = resolveAvatarDiscEffects(appearance);

    const flat = `matrix(${RX} 0 0 ${RY} ${CX} ${CY})`;
    const bounds = { left: CX - RX, right: CX + RX, top: CY - RY, bottom: CY + RY };
    const grow = (matrix, reach) => {
        const halfX = Math.hypot(matrix.a, matrix.c) * reach;
        const halfY = Math.hypot(matrix.b, matrix.d) * reach;
        bounds.left = Math.min(bounds.left, matrix.e - halfX);
        bounds.right = Math.max(bounds.right, matrix.e + halfX);
        bounds.top = Math.min(bounds.top, matrix.f - halfY);
        bounds.bottom = Math.max(bounds.bottom, matrix.f + halfY);
    };

    let below = '';
    let face = '';
    const above = [];
    for (const layer of layers) {
        const drawn = composedLayerMarkup(layer, appearance, colors, animated);
        for (const matrix of drawn.matrices) {
            grow(matrix, layer.reach + (layer.glow > 0 ? DISC_GLOW_SPREAD * 2 : 0));
        }
        if (!isSpatialDiscLayer(layer)) face += drawn.markup;
        else if (layer.lift < 0) below += drawn.markup;
        else above.push({ lift: layer.lift, markup: drawn.markup });
    }
    // Painter's order for what floats: lowest first.
    above.sort((a, b) => a.lift - b.lift);

    // The body: a slab whose thickness shows as a second outline dropped
    // beneath the first, then the rim, the opening, and the face.
    const depth = round(Math.min(9, 1.6 * shell.thickness));
    const outer = ringPath(shellOutline(shell, 1));
    const inner = shellOutline(shell, 1 - shell.rim);
    const hole = shell.hole > 0 ? shellOutline(shell, shell.hole) : null;
    const ghost = shell.finish === 'ghost';
    const bodyOpacity = ghost ? 0.3 : 0.96;
    // A design that never touched its shell — a converted classic pattern, for
    // one — draws the body exactly as the classic preview does, so the two
    // read as the same disc side by side.
    const body = !design.shell
        ? `<ellipse cx="${CX}" cy="${CY}" rx="${RX}" ry="${RY}" ` +
            `fill="${appearance.body}" opacity="0.96"/>` +
            `<ellipse cx="${CX}" cy="${CY}" rx="${round(RX * 0.88)}" ` +
            `ry="${round(RY * 0.83)}" fill="#090b18" opacity="0.88"/>`
        : `<g transform="matrix(${RX} 0 0 ${RY} ${CX} ${round(CY + depth)})">` +
            `<path d="${outer}${hole ? ringPath(hole, true) : ''}" fill="${appearance.body}" ` +
            `opacity="${round(bodyOpacity * 0.55)}"/></g>` +
            `<g transform="${flat}">` +
            `<path d="${outer}${hole ? ringPath(hole, true) : ''}" fill="${appearance.body}" ` +
            `opacity="${bodyOpacity}"/>` +
            (shell.faceOpacity > 0
                ? `<path d="${ringPath(inner)}${hole
                    ? ringPath(shellOutline(shell, Math.min(1 - shell.rim - 0.03,
                        shell.hole + shell.rim * 0.6)), true) : ''}" ` +
                    `fill="${shell.face}" opacity="${round(shell.faceOpacity * 0.98)}"/>`
                : '') +
            (shell.edge
                ? `<path d="${outer}" fill="none" stroke="${colors[shell.edge] || colors.primary}" ` +
                    'stroke-width="0.035" opacity="0.95"/>'
                : '') +
            '</g>';

    // Pulse and flicker dim every luminous track together, as they do in the
    // world; with both running the preview shows the stronger of the two.
    const modulating = animated ? effects.find((entry) => entry.id === 'flicker')
        || effects.find((entry) => entry.id === 'pulse') : null;
    const dimmed = (markup) => !modulating || !markup ? markup
        : modulating.id === 'pulse'
            ? `<g opacity="1"><animate attributeName="opacity" values="1;${round(1 - 0.45 * modulating.glow / 100)};1" dur="2.6s" repeatCount="indefinite"/>${markup}</g>`
            : `<g opacity="1"><animate attributeName="opacity" values="1;0.55;0.95;0.4;1;0.8;1" dur="1.1s" repeatCount="indefinite"/>${markup}</g>`;

    // The marker. A plain dot is drawn the way the classic preview draws it —
    // round, not foreshortened — so it stays the readable facing cue it is in
    // the world; every other shape lies in the disc plane.
    const markerTop = CY - marker.radius * RY * 1.125 - marker.lift * RISE;
    let markerMarkup;
    if (marker.shape === 'dot') {
        markerMarkup = `<circle cx="${CX}" cy="${round(markerTop)}" ` +
            `r="${round(4.5 * marker.size)}" fill="${appearance.marker}" ` +
            `opacity="${round(appearance.markerAlpha / 100)}"/>`;
        bounds.top = Math.min(bounds.top, markerTop - 4.5 * marker.size);
    } else {
        const unit = 0.105 * marker.size;
        const outline = marker.shape === 'arrow'
            ? `<path d="M0 ${fine(-1.6 * unit)}L${fine(1.1 * unit)} ${fine(0.95 * unit)}L0 ${fine(0.35 * unit)}L${fine(-1.1 * unit)} ${fine(0.95 * unit)}Z" fill="${appearance.marker}"`
            : marker.shape === 'bar'
                ? `<path d="M${fine(-1.7 * unit)} ${fine(-0.42 * unit)}h${fine(3.4 * unit)}v${fine(0.84 * unit)}h${fine(-3.4 * unit)}Z" fill="${appearance.marker}"`
                : marker.shape === 'diamond'
                    ? `<path d="M0 ${fine(-1.5 * unit)}L${fine(0.95 * unit)} 0L0 ${fine(1.5 * unit)}L${fine(-0.95 * unit)} 0Z" fill="${appearance.marker}"`
                    : `<circle r="${fine(unit)}" fill="none" stroke="${appearance.marker}" stroke-width="${fine(unit * 0.5)}"`;
        const centre = CY - marker.radius * RY - marker.lift * RISE;
        markerMarkup = `<g transform="matrix(${RX} 0 0 ${RY} ${CX} ${round(centre)})">` +
            `${outline} opacity="${round(appearance.markerAlpha / 100)}"/></g>`;
        bounds.top = Math.min(bounds.top, centre - unit * RY * 2);
    }

    const passes = (pass) => effects.map((entry) => {
        // An effect that names a colour takes it in both of its tones.
        const tint = entry.role
            ? { primary: colors[entry.role], accent: colors[entry.role] } : colors;
        return effectMarkup(entry.id, entry.glow / 100, tint, pass, animated);
    }).join('');

    const content = passes('under') + below + body + dimmed(face) + markerMarkup +
        dimmed(above.map((entry) => entry.markup).join('')) + passes('over');

    // A design that floats a halo over the disc or swings a ring past the rim
    // is larger than the frame a classic disc fits; shrink it to fit rather
    // than letting the thumbnail crop what makes it distinctive.
    const width = bounds.right - bounds.left;
    const height = bounds.bottom - bounds.top;
    const scale = Math.min(1, 114 / Math.max(width, 1), 114 / Math.max(height, 1));
    const overflows = bounds.left < 3 || bounds.right > 117 || bounds.top < 3 || bounds.bottom > 117;
    if (!overflows) return content;
    return `<g transform="translate(60 60) scale(${fine(scale)}) ` +
        `translate(${round(-(bounds.left + bounds.right) / 2)} ` +
        `${round(-(bounds.top + bounds.bottom) / 2)})">${content}</g>`;
}

/**
 * Inner markup for a 120×120 SVG. `appearance` must already be normalized,
 * and `safe` is the serialized identity colour.
 */
export function avatarDiscSvgMarkup(appearance, safe, options = {}) {
    return isComposedAvatarDisc(appearance)
        ? composedMarkup(appearance, safe, options)
        : classicMarkup(appearance, safe, options);
}

/**
 * One layer seen from straight above, as markup for a small square SVG whose
 * viewBox spans the disc plane. The builder uses it for its layer list and
 * its "add a layer" menu: placement is ignored on purpose, because the icon
 * says what a layer IS, and the stage already shows where it sits.
 */
export function avatarDiscLayerIconMarkup(layer, colors) {
    if (!layer?.shapes) return '';
    const groups = new Map();
    let markup = '';
    for (const shape of layer.shapes) {
        if (shape.t === 'glyphs') {
            markup += glyphMarkup(shape, colors[shape.role] || colors.primary);
            continue;
        }
        const key = `${shape.role}:${shape.opacity}`;
        let group = groups.get(key);
        if (!group) {
            group = { role: shape.role, opacity: shape.opacity, shapes: [] };
            groups.set(key, group);
        }
        group.shapes.push(shape);
    }
    for (const group of groups.values()) {
        markup = shapeGroupMarkup({ glow: 0 }, group.shapes,
            colors[group.role] || colors.primary, Math.max(0.55, group.opacity)) + markup;
    }
    return markup;
}

/** The viewBox that frames a layer icon: the rim plus whatever reaches past it. */
export function avatarDiscLayerIconViewBox(layer) {
    const reach = fine(Math.max(1, layer?.reach || 1) * 1.06);
    return `${-reach} ${-reach} ${reach * 2} ${reach * 2}`;
}
