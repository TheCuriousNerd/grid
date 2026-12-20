// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { XRPanelManager, readXRWindowText } from '../src/modules/core/webxr/XRPanelManager.js';

const textNode = textContent => ({ nodeType: 3, textContent });
const node = (tagName, childNodes = [], extra = {}) => ({ tagName, childNodes, ...extra });
const pose = (position = [0, 1.6, 0], yaw = 0) => ({ transform: { matrix:
    new THREE.Matrix4().compose(new THREE.Vector3(...position),
        new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw),
        new THREE.Vector3(1, 1, 1)).toArray() } });

function harness() {
    const scene = new THREE.Scene();
    const windows = new Set();
    const session = { inputSources: [], visibilityState: 'visible' };
    let mode = 'walk';
    let exits = 0;
    const calls = [];
    const context = { fillRect() {}, fillText(...args) { calls.push(args[0]); } };
    const canvas = { getContext() { return context; } };
    const panel = new XRPanelManager({
        grid: { modules: { get(id) { return id === 'core.scene'
            ? { scene } : { windowManager: { windows } }; } } },
        session, referenceSpace: {}, canvas,
        getMovementMode: () => mode,
        toggleMovementMode: () => { mode = mode === 'walk' ? 'fly' : 'walk'; },
        exit: () => { exits++; }
    });
    const frame = { getViewerPose: () => pose(), getPose: () => pose() };
    const source = { targetRaySpace: {} };
    // Aim a ray at the center of a button on the placed panel.
    const pointAt = row => {
        const local = new THREE.Vector3(
            ((row.x + row.width / 2) / 1024 - 0.5) * 1.12,
            (0.5 - (row.y + row.height / 2) / 1024) * 1.12,
            0);
        const target = panel.group.localToWorld(local);
        const origin = new THREE.Vector3(0, 1.6, 0);
        const matrix = new THREE.Matrix4().lookAt(origin, target, new THREE.Vector3(0, 1, 0));
        matrix.setPosition(origin);
        return { inputSource: source, frame: { getPose: () => ({ transform: { matrix: matrix.toArray() } }) } };
    };
    return { panel, scene, windows, session, source, frame, calls, pointAt,
        mode: () => mode, exits: () => exits };
}

test('window previews skip form values, guest content, and hidden text', () => {
    const tree = node('DIV', [
        textNode('Hello'), node('P', [textNode('world')]),
        node('INPUT', [textNode('password')]), node('TEXTAREA', [textNode('unsent')]),
        node('IFRAME', [textNode('guest')]), node('WEBVIEW', [textNode('private guest')]),
        node('DIV', [textNode('hidden')], { hidden: true }),
        node('DIV', [textNode('editing')], { isContentEditable: true })
    ]);
    assert.equal(readXRWindowText(tree), 'Hello world');
    assert.equal(readXRWindowText(node('DIV', [textNode('a'.repeat(5000))])).length, 4096);
});

test('panel waits for tracking, places in front of head with upright yaw, and releases GPU resources', () => {
    const { panel, scene, frame } = harness();
    assert.equal(panel.show(null), false);
    assert.equal(panel.pendingShow, true);
    panel.update(frame);
    assert.equal(panel.visible, true);
    assert.equal(scene.children.includes(panel.group), true);
    assert.deepEqual(panel.group.position.toArray(), [0, 1.52, -1.5]);
    assert.equal(panel.show({ getViewerPose: () => pose([3, 2, 4], Math.PI / 2) }), true);
    assert.ok(panel.group.position.distanceTo(new THREE.Vector3(1.5, 1.92, 4)) < 0.00001);
    const disposed = [];
    panel.texture.addEventListener('dispose', () => disposed.push('texture'));
    panel.mesh.geometry.addEventListener('dispose', () => disposed.push('geometry'));
    panel.destroy();
    assert.equal(scene.children.length, 0);
    assert.deepEqual(disposed, ['geometry', 'texture']);
    assert.equal(panel.show(frame), false);
});

test('only successful selects activate panel controls; capture survives hide until end', () => {
    const { panel, frame, pointAt, mode } = harness();
    panel.show(frame);
    const event = pointAt(panel.rows[0]);
    assert.equal(panel.handleSelectStart(event), true);
    assert.equal(panel.handleSelectEnd(event), true);
    assert.equal(mode(), 'walk');
    panel.handleSelectStart(event);
    assert.equal(panel.handleSelect(event), true);
    assert.equal(mode(), 'fly');
    panel.handleSelect(event);
    assert.equal(mode(), 'fly', 'duplicate completion must not repeat action');
    panel.hide();
    assert.equal(panel.handleSelectEnd(event), true);
    assert.equal(panel.hitTest(event.inputSource, event.frame), null);
    panel.destroy();
});

test('window choices show a local snapshot and can activate existing window on XR exit', () => {
    const { panel, windows, frame, pointAt, calls, exits } = harness();
    let activated = 0;
    const win = { title: 'Files', body: node('DIV', [textNode('Example document')]),
        activate() { activated++; } };
    windows.add(win);
    panel.show(frame);
    panel.handleSelect(pointAt(panel.rows[1]));
    assert.equal(panel.selectedWindow, win);
    assert.equal(panel.previewText, 'Example document');
    assert.ok(calls.includes('Text preview · snapshot · controls stay on desktop'));
    panel.handleSelect(pointAt(panel.rows[3]));
    assert.equal(activated, 1);
    assert.equal(exits(), 1);
    windows.delete(win);
    panel.update(frame);
    assert.equal(panel.selectedWindow, null);
    panel.destroy();
});

test('panel blocks background clicks on non-button areas and ignores blurred session input', () => {
    const { panel, frame, session, pointAt } = harness();
    panel.show(frame);
    const event = pointAt({ x: 48, y: 850, width: 928, height: 30 });
    assert.equal(panel.handleSelectStart(event), true);
    assert.equal(panel.handleSelect(event), true);
    panel.handleSelectEnd(event);
    session.visibilityState = 'visible-blurred';
    assert.equal(panel.handleSelectStart(event), false);
    panel.destroy();
});

test('a long initial URL renders on the first preview line without a blank page', () => {
    const { panel, calls } = harness();
    panel.selectedWindow = { title: 'Long URL' };
    panel.previewText = 'https://example.test/' + 'a'.repeat(90);
    panel._drawPreview();
    assert.ok(calls.includes(panel.previewText));
    assert.equal(calls.includes(''), false);
    panel.destroy();
});
