// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
export const IOS_GAUSSIAN_SPLAT_WORKING_SET_BYTES = 128 * 1024 * 1024;

// A decoded splat exists in several forms while it is loaded: decoder output,
// Spark's source arrays/textures, the shared render accumulator, and sorting
// state. Higher spherical-harmonics degrees retain progressively more data.
// These intentionally conservative estimates bound an individual in-world
// asset on iOS; they are not a claim about Spark's exact allocation layout.
const ESTIMATED_BYTES_PER_SPLAT = Object.freeze([192, 256, 368, 512, 704]);

function finiteNonNegativeInteger(value) {
    const number = Number(value);
    return Number.isSafeInteger(number) && number >= 0 ? number : null;
}

export function isAppleMobileDevice(navigatorRef = globalThis.navigator) {
    const userAgent = String(navigatorRef?.userAgent || '');
    if (/\b(?:iPhone|iPad|iPod)\b/i.test(userAgent)) return true;

    // Modern iPadOS can request desktop sites and then identifies as macOS.
    // Touch-point detection distinguishes it from an actual Mac.
    return String(navigatorRef?.platform || '') === 'MacIntel'
        && Number(navigatorRef?.maxTouchPoints || 0) > 1;
}

export function estimatedGaussianSplatBytesPerPoint(shDegree = 4) {
    const degree = Math.max(0, Math.min(4, Math.floor(Number(shDegree) || 0)));
    return ESTIMATED_BYTES_PER_SPLAT[degree];
}

export function estimateGaussianSplatWorkingSetBytes(splatCount, shDegree = 4) {
    const count = finiteNonNegativeInteger(splatCount) || 0;
    return count * estimatedGaussianSplatBytesPerPoint(shDegree);
}

export function resolveGaussianSplatDevicePolicy(options = {}) {
    const constrained = typeof options.constrained === 'boolean'
        ? options.constrained
        : isAppleMobileDevice(options.navigatorRef);
    const configuredBudget = Number(options.maxWorkingSetBytes);
    const maxWorkingSetBytes = constrained
        ? (Number.isFinite(configuredBudget) && configuredBudget > 0
            ? Math.floor(configuredBudget)
            : IOS_GAUSSIAN_SPLAT_WORKING_SET_BYTES)
        : Number.POSITIVE_INFINITY;

    return {
        constrained,
        maxWorkingSetBytes,
        accumExtSplats: !constrained
    };
}

export function gaussianSplatRenderLimit(shDegree, policy = {}) {
    if (!policy?.constrained) return Number.POSITIVE_INFINITY;
    const budget = Number(policy.maxWorkingSetBytes);
    if (!Number.isFinite(budget) || budget <= 0) return 1;
    return Math.max(1, Math.floor(budget / estimatedGaussianSplatBytesPerPoint(shDegree)));
}

function sampleFloatArray(source, stride, count, targetCount, transform = null) {
    const output = new Float32Array(targetCount * stride);
    for (let targetIndex = 0; targetIndex < targetCount; targetIndex++) {
        const sourceIndex = Math.min(
            count - 1,
            Math.floor(((targetIndex + 0.5) * count) / targetCount)
        );
        const sourceOffset = sourceIndex * stride;
        const targetOffset = targetIndex * stride;
        for (let component = 0; component < stride; component++) {
            const value = source[sourceOffset + component];
            output[targetOffset + component] = transform
                ? transform(value, component)
                : value;
        }
    }
    return output;
}

/**
 * Deterministically reduce a decoded Adobe SPZ cloud before it crosses from
 * the decoder worker to the main thread. Sampling across the complete source
 * preserves ordering coverage; a bounded scale adjustment closes the gaps
 * introduced by fewer Gaussian kernels without turning sparse previews into
 * oversized blobs.
 */
export function reduceGaussianSplatCloud(cloud, requestedLimit) {
    const count = finiteNonNegativeInteger(cloud?.numPoints) || 0;
    const numericLimit = Number(requestedLimit);
    const limit = Number.isFinite(numericLimit)
        ? Math.max(1, Math.floor(numericLimit))
        : Math.max(1, count);
    const sourceCount = finiteNonNegativeInteger(cloud?.sourceNumPoints) || count;
    if (!count || count <= limit) {
        return {
            ...cloud,
            sourceNumPoints: sourceCount
        };
    }

    const shDegree = Math.max(0, Math.min(4, Math.floor(Number(cloud.shDegree) || 0)));
    const shStride = (((shDegree + 1) ** 2) - 1) * 3;
    const targetCount = Math.min(count, limit);
    const scaleMultiplier = Math.min(1.5, Math.cbrt(count / targetCount));
    const scaleOffset = Math.log(scaleMultiplier);

    return {
        ...cloud,
        numPoints: targetCount,
        sourceNumPoints: sourceCount,
        positions: sampleFloatArray(cloud.positions, 3, count, targetCount),
        scales: sampleFloatArray(
            cloud.scales, 3, count, targetCount, (value) => value + scaleOffset),
        rotations: sampleFloatArray(cloud.rotations, 4, count, targetCount),
        alphas: sampleFloatArray(cloud.alphas, 1, count, targetCount),
        colors: sampleFloatArray(cloud.colors, 3, count, targetCount),
        sh: sampleFloatArray(cloud.sh, shStride, count, targetCount),
        gridReduction: {
            sourceCount,
            renderedCount: targetCount
        }
    };
}
