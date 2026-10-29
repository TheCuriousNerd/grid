import * as THREE from 'three';
import { BroadcastRenderer } from '../../src/modules/core/scene/BroadcastRenderer.js';
import { RenderFeatureManager } from '../../src/modules/core/scene/RenderFeatureManager.js';
import { ProceduralSkyGenerator } from '../../src/modules/core/components/builtins/proceduralSkyGpu.js';
import { skyConfiguration } from '../../src/modules/core/components/builtins/proceduralSky.js';
import { ReflectionProbeComponentRuntime } from '../../src/modules/core/components/builtins/RenderingFamilyComponents.js';

const SIZE = 256;
const statusElement = document.querySelector('#status');
const checksElement = document.querySelector('#checks');
const detailsElement = document.querySelector('#details');
const rerun = document.querySelector('#rerun');
let cleanup = null;

const assert = (value, message) => { if (!value) throw new Error(message); };
const rounded = value => Math.round(value * 100) / 100;
const nextPaint = () => new Promise(resolve => requestAnimationFrame(() => resolve()));

function rendererFor(canvas) {
    // Both are real source-compatible WebGL2 renderers. The only test-specific
    // option retains the drawing buffer for deterministic bounded readbacks.
    const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: false, preserveDrawingBuffer: true });
    renderer.setPixelRatio(1);
    renderer.setSize(SIZE, SIZE, false);
    renderer.setClearColor('#000000', 1);
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    return renderer;
}

function pixels(renderer) {
    const gl = renderer.getContext();
    assert(gl instanceof WebGL2RenderingContext, 'A real WebGL2 context is required');
    const result = new Uint8Array(SIZE * SIZE * 4);
    gl.readPixels(0, 0, SIZE, SIZE, gl.RGBA, gl.UNSIGNED_BYTE, result);
    assert(gl.getError() === gl.NO_ERROR, 'WebGL reported an error during pixel readback');
    return result;
}

function centerSample(data) {
    const sum = [0, 0, 0, 0];
    let count = 0;
    for (let y = 104; y < 152; y++) for (let x = 104; x < 152; x++) {
        const offset = (y * SIZE + x) * 4;
        for (let channel = 0; channel < 4; channel++) sum[channel] += data[offset + channel];
        count++;
    }
    const rgb = sum.slice(0, 3).map(value => value / count);
    return { rgb: rgb.map(rounded), alpha: rounded(sum[3] / count),
        luminance: rounded(0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) };
}

function difference(a, b, { full = false } = {}) {
    let sum = 0, count = 0, max = 0;
    const start = full ? 0 : 104, end = full ? SIZE : 152;
    for (let y = start; y < end; y++) for (let x = start; x < end; x++) {
        const offset = (y * SIZE + x) * 4;
        for (let channel = 0; channel < 3; channel++) {
            const delta = Math.abs(a[offset + channel] - b[offset + channel]);
            sum += delta; count++; max = Math.max(max, delta);
        }
    }
    return { meanRGB: rounded(sum / count), maxRGB: max };
}

function cornerAlpha(data) { return data[(8 * SIZE + 8) * 4 + 3]; }
function matching(expected, actual, label) {
    const sample = centerSample(expected), observed = centerSample(actual);
    const delta = difference(expected, actual);
    assert(sample.luminance > 8, `${label}: primary reference sphere is dark (${sample.luminance})`);
    assert(observed.luminance > sample.luminance * 0.65,
        `${label}: output lost GPU environment lighting (${observed.luminance} vs ${sample.luminance})`);
    assert(delta.meanRGB <= 14, `${label}: independent context differs by ${delta.meanRGB} RGB levels`);
    return { primary: sample, output: observed, difference: delta };
}

async function run() {
    if (cleanup) cleanup();
    cleanup = null;
    // forceContextLoss is intentionally terminal for each old canvas. A real
    // output reopen owns a new canvas in a new window, so reruns do as well.
    for (const id of ['editor', 'broadcast']) {
        const fresh = document.createElement('canvas');
        fresh.id = id; fresh.width = SIZE; fresh.height = SIZE;
        document.getElementById(id).replaceWith(fresh);
    }
    rerun.disabled = true;
    checksElement.replaceChildren(); detailsElement.textContent = '';
    statusElement.className = ''; statusElement.textContent = 'Running real GPU checks…';
    const results = [], metrics = {};
    window.broadcastGPUQA = { status: 'running', contextCount: 0, results, metrics };
    let primary = null, output = null, sky = null, features = null, probe = null, geometry = null, material = null;

    async function check(name, work) {
        const row = document.createElement('li'); row.textContent = `RUNNING · ${name}`; checksElement.appendChild(row);
        await nextPaint();
        try {
            const detail = await work();
            results.push({ name, pass: true });
            if (detail) metrics[name] = detail;
            row.className = 'pass'; row.textContent = `PASS · ${name}`;
        } catch (error) {
            const message = String(error?.message || error).slice(0, 350);
            results.push({ name, pass: false, error: message });
            row.className = 'fail'; row.textContent = `FAIL · ${name}: ${message}`;
        }
        detailsElement.textContent = JSON.stringify(metrics, null, 2).slice(0, 9000);
    }

    try {
        primary = rendererFor(document.querySelector('#editor'));
        const scene = new THREE.Scene();
        const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 100);
        camera.position.set(0, 0, 5); camera.lookAt(0, 0, 0);
        geometry = new THREE.SphereGeometry(1, 48, 32);
        material = new THREE.MeshStandardMaterial({ color: '#cccccc', metalness: 0, roughness: 0.45 });
        const sphere = new THREE.Mesh(geometry, material); scene.add(sphere);
        features = new RenderFeatureManager();
        const module = { scene, renderer: primary, camera, navigationCamera: camera,
            api: { getRenderFeatureManager: () => features } };
        module.grid = { modules: { get: id => id === 'core.scene' ? module : null } };
        output = new BroadcastRenderer({ resolveScene: () => module, createRenderer: rendererFor });
        output.start(document.querySelector('#broadcast'), { width: SIZE, height: SIZE, fps: 60 });
        const independent = output.renderer.getContext() !== primary.getContext();
        window.broadcastGPUQA.contextCount = independent ? 2 : 1;
        assert(independent, 'The test requires distinct editor and broadcast GL contexts');
        let frame = 0;
        const drawPrimary = () => { primary.render(scene, camera); return pixels(primary); };
        const drawOutput = () => {
            assert(output.renderFrame(++frame * 1000), output.getState().error || 'Broadcast frame failed');
            return pixels(output.renderer);
        };
        const originalCamera = { fov: camera.fov, aspect: camera.aspect,
            matrix: camera.matrixWorld.clone(), projection: camera.projectionMatrix.clone() };
        sky = new ProceduralSkyGenerator();
        const config = (brightness, overrides = {}) => skyConfiguration({ skyMode: 'procedural', skyBrightness: brightness,
            skyClouds: 0, skyCloudAnimate: false, sunEnabled: false, ...overrides }, { x: -0.4, y: -0.8, z: -0.3 });
        sky.render(primary, config(2), 0);
        scene.background = sky.target.texture;
        scene.environment = sky.environmentTarget.texture;
        const skyBackground = scene.background, skyEnvironment = scene.environment;
        let brightEditor, brightOutput, updatedEditor, probeEditor, probeOutput;

        await check('Procedural sky lights the sphere in both GL contexts', () => {
            brightEditor = drawPrimary(); brightOutput = drawOutput();
            return matching(brightEditor, brightOutput, 'procedural environment');
        });
        await check('Sky texture references and editor pixels restore after output', () => {
            assert(scene.background === skyBackground, 'Broadcast retained its local background texture in the editor scene');
            assert(scene.environment === skyEnvironment, 'Broadcast retained its local environment texture in the editor scene');
            const restored = drawPrimary(), delta = difference(brightEditor, restored, { full: true });
            assert(delta.meanRGB <= 0.5, `Editor framebuffer changed after broadcast (${delta.meanRGB})`);
            assert(camera.fov === originalCamera.fov && camera.aspect === originalCamera.aspect
                && camera.matrixWorld.equals(originalCamera.matrix) && camera.projectionMatrix.equals(originalCamera.projection),
            'Broadcast changed the editor camera');
            return { fullFrameDifference: delta };
        });
        await check('Transparent sky output keeps environment lighting', () => {
            output.configure({ transparent: true });
            const transparent = drawOutput();
            assert(cornerAlpha(transparent) === 0, `Transparent corner alpha is ${cornerAlpha(transparent)}`);
            assert(centerSample(transparent).alpha === 255, 'Opaque PBR geometry lost its alpha');
            assert(scene.background === skyBackground && scene.environment === skyEnvironment, 'Transparent output changed editor texture references');
            return { ...matching(brightEditor, transparent, 'transparent environment'), cornerAlpha: cornerAlpha(transparent) };
        });
        await check('A new sky revision updates the second context lighting', () => {
            output.configure({ transparent: false });
            // Keep both references positively illuminated. A dark reference
            // near the minimum luminance cannot prove valid GPU pixels. A
            // saturated full-sphere palette also detects stale lighting hue.
            sky.render(primary, config(1, { skyColorMode: 'gradient', skyFullSphere: true,
                skyGradient: [{ t: 0, color: '#35e07d' }, { t: 1, color: '#35e07d' }] }), 2);
            updatedEditor = drawPrimary(); const updatedOutput = drawOutput();
            const change = difference(brightEditor, updatedEditor);
            assert(change.meanRGB > 15, `Dynamic sky reference did not change enough (${change.meanRGB})`);
            for (const [label, data] of [['primary', updatedEditor], ['output', updatedOutput]]) {
                const rgb = centerSample(data).rgb;
                assert(rgb[1] > rgb[0] * 1.25 && rgb[1] > rgb[2] * 1.1,
                    `Updated ${label} environment did not acquire the green reference hue (${rgb.join(',')})`);
            }
            return { ...matching(updatedEditor, updatedOutput, 'updated environment'), primaryChange: change };
        });

        // Exercise the real component/runtime and presentation manager rather
        // than assigning a hand-made cubemap or replacing renderer methods.
        scene.background = new THREE.Color('#e75c23'); scene.environment = null;
        material.metalness = 1; material.roughness = 0.25; material.color.set('#ffffff'); material.needsUpdate = true;
        const component = { id: 'gpu-qa-probe', properties: { resolution: 64, near: 0.1, far: 50,
            mode: 'manual', intensity: 1, materialSlots: [], priority: 0, showGizmo: false } };
        probe = new ReflectionProbeComponentRuntime({ grid: module.grid, component,
            target: { kind: 'object', id: 'gpu-qa-sphere' }, object: { id: 'gpu-qa-sphere', mesh: sphere },
            getComponent: () => component, setStatus() {}, isEditorFocused: () => false });
        probe.start(); assert(probe.capture(), 'Primary reflection probe capture failed');
        const sourceProbeTexture = probe.target.texture;

        await check('Reflection probe lights the metal sphere in both contexts', () => {
            assert(material.envMap === sourceProbeTexture, 'Real probe did not apply its map to the real material');
            probeEditor = drawPrimary(); probeOutput = drawOutput();
            const observed = centerSample(probeOutput).rgb;
            assert(observed[0] > observed[2] * 1.5, 'Warm source-probe reflection was lost');
            return matching(probeEditor, probeOutput, 'reflection probe');
        });
        await check('Probe material references and editor pixels restore', () => {
            assert(material.envMap === sourceProbeTexture, 'Broadcast retained its local cubemap on the editor material');
            const restored = drawPrimary(), delta = difference(probeEditor, restored, { full: true });
            assert(delta.meanRGB <= 0.5, `Editor probe image changed after output (${delta.meanRGB})`);
            assert(sphere.visible === true, 'Probe capture left its host hidden');
            return { fullFrameDifference: delta };
        });
        await check('Recapturing a probe invalidates its broadcast cubemap', () => {
            scene.background.set('#276be6'); assert(probe.capture(), 'Primary recapture failed');
            const blueEditor = drawPrimary(), blueOutput = drawOutput();
            const change = difference(probeEditor, blueEditor), observed = centerSample(blueOutput).rgb;
            assert(change.meanRGB > 20, `Probe reference did not change enough (${change.meanRGB})`);
            assert(observed[2] > observed[0] * 1.5, 'Broadcast retained a stale warm probe map');
            assert(material.envMap === sourceProbeTexture, 'Recapture changed the editor material reference');
            return { ...matching(blueEditor, blueOutput, 'updated probe'), primaryChange: change };
        });
        await check('Transparent probe output keeps reflection and clears only background', () => {
            const before = drawPrimary(), background = scene.background;
            output.configure({ transparent: true }); const transparent = drawOutput();
            assert(cornerAlpha(transparent) === 0, `Transparent probe corner alpha is ${cornerAlpha(transparent)}`);
            assert(centerSample(transparent).alpha === 255, 'Reflective geometry became transparent');
            assert(scene.background === background && material.envMap === sourceProbeTexture, 'Transparent probe output leaked temporary state');
            return { ...matching(before, transparent, 'transparent probe'), cornerAlpha: cornerAlpha(transparent) };
        });
        await check('Stopping and reopening output rebuilds valid renderer-owned textures', () => {
            const before = drawPrimary(); output.stop();
            assert(scene.background?.isColor && material.envMap === sourceProbeTexture, 'Stopping output changed editor resources');
            const fresh = document.createElement('canvas');
            fresh.id = 'broadcast'; fresh.width = SIZE; fresh.height = SIZE;
            document.querySelector('#broadcast').replaceWith(fresh);
            output.start(fresh, { width: SIZE, height: SIZE, fps: 60, transparent: true });
            const restarted = drawOutput();
            assert(cornerAlpha(restarted) === 0, 'Reopened output lost transparent presentation');
            return matching(before, restarted, 'reopened probe');
        });
        cleanup = () => {
            output?.destroy(); probe?.destroy(); features?.destroy(); sky?.dispose();
            geometry?.dispose(); material?.dispose(); primary?.dispose(); primary?.forceContextLoss();
        };
    } catch (error) {
        const message = String(error?.message || error).slice(0, 350);
        results.push({ name: 'Fixture setup', pass: false, error: message });
        const row = document.createElement('li'); row.className = 'fail'; row.textContent = `FAIL · Fixture setup: ${message}`; checksElement.appendChild(row);
        cleanup = () => {
            output?.destroy(); probe?.destroy(); features?.destroy(); sky?.dispose();
            geometry?.dispose(); material?.dispose(); primary?.dispose(); primary?.forceContextLoss();
        };
    }
    const failed = results.filter(result => !result.pass).length;
    const state = failed ? 'FAIL' : 'PASS';
    statusElement.className = failed ? 'fail' : 'pass';
    statusElement.textContent = `${state} — ${results.length - failed}/${results.length} real GPU checks passed`;
    window.broadcastGPUQA.status = state.toLowerCase();
    window.broadcastGPUQA.failed = failed;
    detailsElement.textContent = JSON.stringify(metrics, null, 2).slice(0, 9000);
    rerun.disabled = false;
}

rerun.onclick = () => { void run(); };
void run();
