// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import createSpzModule from '../../../../packages/spz/decoder.js';
import {
    gaussianSplatRenderLimit,
    reduceGaussianSplatCloud
} from './GaussianSplatPolicy.js';

let modulePromise = null;

function spzModule() {
    if (!modulePromise) modulePromise = createSpzModule();
    return modulePromise;
}

function transferableCloud(cloud) {
    return {
        numPoints: Number(cloud?.numPoints) || 0,
        shDegree: Number(cloud?.shDegree) || 0,
        antialiased: cloud?.antialiased === true,
        positions: cloud?.positions || new Float32Array(),
        scales: cloud?.scales || new Float32Array(),
        rotations: cloud?.rotations || new Float32Array(),
        alphas: cloud?.alphas || new Float32Array(),
        colors: cloud?.colors || new Float32Array(),
        sh: cloud?.sh || new Float32Array()
    };
}

self.addEventListener('message', async (event) => {
    try {
        const bytes = new Uint8Array(event.data?.bytes || new ArrayBuffer(0));
        const spz = await spzModule();
        if (Number(spz.LATEST_SPZ_HEADER_VERSION) < 4) {
            throw new Error('The installed SPZ decoder does not support current SPZ files');
        }
        let cloud = transferableCloud(spz.loadSpzFromBuffer(bytes, {
            // Grid and Three.js use Right / Up / Back. The official decoder
            // also honors the v4 coordinate-system extension before returning.
            to: spz.CoordinateSystem.RUB
        }));
        const renderLimit = gaussianSplatRenderLimit(
            cloud.shDegree,
            event.data?.devicePolicy
        );
        if (Number.isFinite(renderLimit) && cloud.numPoints > renderLimit) {
            cloud = reduceGaussianSplatCloud(cloud, renderLimit);
        }
        const transfer = [
            cloud.positions.buffer,
            cloud.scales.buffer,
            cloud.rotations.buffer,
            cloud.alphas.buffer,
            cloud.colors.buffer,
            cloud.sh.buffer
        ];
        self.postMessage({ cloud }, transfer);
    } catch (error) {
        self.postMessage({
            error: {
                name: error?.name || 'Error',
                message: error?.message || String(error),
                stack: error?.stack || ''
            }
        });
    }
});
