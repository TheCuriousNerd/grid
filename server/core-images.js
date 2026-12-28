// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { signBoth, verifyBoth, ML_BYTES } from '../shared/dual-signature.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
    canonicalJson,
    CORE_IMAGE_API_VERSION,
    CORE_IMAGE_DATA_SCHEMA,
    CORE_IMAGE_FORMAT,
    CORE_IMAGE_FORMAT_VERSION,
    CORE_IMAGE_MODULE_IDS,
    coreImageIdentityPayload,
    coreImageSignaturePayload
} from '../shared/core-image-contract.js';
import { satisfies } from '../shared/semver.js';

const STATE_VERSION = 1;
const MAX_FILES = 256;
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_IMAGE_BYTES = 48 * 1024 * 1024;
const MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024;
const BOOT_ATTEMPT_TIMEOUT_MS = 2 * 60_000;
const GITHUB_DOWNLOAD_TIMEOUT_MS = 2 * 60_000;
const MAX_REDIRECTS = 5;
const HASH_PATTERN = /^sha256-[a-f0-9]{64}$/;
const IMAGE_ID_PATTERN = /^sha256-[a-f0-9]{64}$/;

export class CoreImageError extends Error {
    constructor(message, { code = 'core-image-error', status = 400 } = {}) {
        super(message);
        this.name = 'CoreImageError';
        this.code = code;
        this.status = status;
    }
}

function sha256(value) {
    return `sha256-${crypto.createHash('sha256').update(value).digest('hex')}`;
}

export function computeCoreImageId(manifest) {
    return sha256(Buffer.from(canonicalJson(coreImageIdentityPayload(manifest)), 'utf8'));
}

export function signCoreImageManifest(manifest, privateKey, keyId) {
    if (typeof keyId !== 'string' || !/^[A-Za-z0-9._-]{1,80}$/.test(keyId)) {
        throw new CoreImageError('A signing key id is required', { code: 'invalid-signing-key' });
    }
    const payload = Buffer.from(canonicalJson(coreImageSignaturePayload(manifest)), 'utf8');
    const signatures = signBoth(payload, privateKey);
    return {
        algorithm: 'ed25519+ml-dsa-65',
        keyId,
        ed25519: signatures.ed25519.toString('base64'),
        mlDsa65: signatures.mlDsa65.toString('base64')
    };
}

function decodeSignature(value) {
    if (typeof value !== 'string' || value.length > 4 * Math.ceil(ML_BYTES / 3)) return null;
    const bytes = Buffer.from(value, 'base64');
    return bytes.toString('base64') === value ? bytes : null;
}

function plainObject(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function safeText(value, maxLength, fallback = null) {
    return typeof value === 'string' && value.trim() && value.length <= maxLength
        ? value.trim()
        : fallback;
}

export function normalizeCoreImageFilePath(value) {
    if (typeof value !== 'string' || !value || value.length > 240 ||
        value.includes('\\') || value.includes('\0') || value.startsWith('/')) {
        return null;
    }
    const parts = value.split('/');
    if (parts.some((part) => !part || part === '.' || part === '..' ||
        !/^[A-Za-z0-9._-]+$/.test(part))) {
        return null;
    }
    return parts.join('/');
}

function validBase64(value) {
    if (typeof value !== 'string' || value.length % 4 !== 0) return false;
    let contentLength = value.length;
    if (value.endsWith('==')) contentLength -= 2;
    else if (value.endsWith('=')) contentLength -= 1;
    for (let index = 0; index < contentLength; index++) {
        const code = value.charCodeAt(index);
        const valid = (code >= 65 && code <= 90) || (code >= 97 && code <= 122) ||
            (code >= 48 && code <= 57) || code === 43 || code === 47;
        if (!valid) return false;
    }
    for (let index = contentLength; index < value.length; index++) {
        if (value.charCodeAt(index) !== 61) return false;
    }
    // A one-character final quantum is impossible in base64. Empty strings
    // are valid and represent a zero-byte file.
    return contentLength === 0 || contentLength % 4 !== 1;
}

function manifestSummary(manifest, { pending = false, active = false, deletionReason = null } = {}) {
    if (!manifest) return null;
    return {
        imageId: manifest.imageId,
        version: manifest.version,
        commit: manifest.commit || null,
        channel: manifest.channel || 'custom',
        createdAt: manifest.createdAt,
        requiresShell: manifest.requiresShell,
        coreApi: manifest.coreApi,
        dataSchema: manifest.dataSchema,
        signed: !!manifest.signature,
        signer: manifest.signature?.keyId || null,
        invalid: false,
        pending,
        deletionReason,
        active
    };
}

function defaultState() {
    return {
        version: STATE_VERSION,
        developerMode: false,
        activeImageId: null,
        pendingImageId: null,
        lastKnownGoodImageId: null,
        bootAttempt: null,
        failures: {}
    };
}

function normalizeState(value) {
    const state = defaultState();
    if (!plainObject(value) || value.version !== STATE_VERSION) return state;
    state.developerMode = value.developerMode === true;
    for (const key of ['activeImageId', 'pendingImageId', 'lastKnownGoodImageId']) {
        state[key] = IMAGE_ID_PATTERN.test(value[key] || '') ? value[key] : null;
    }
    if (plainObject(value.bootAttempt) &&
        IMAGE_ID_PATTERN.test(value.bootAttempt.imageId || '') &&
        typeof value.bootAttempt.token === 'string' &&
        typeof value.bootAttempt.sessionId === 'string' &&
        Number.isFinite(value.bootAttempt.startedAt)) {
        state.bootAttempt = {
            imageId: value.bootAttempt.imageId,
            token: value.bootAttempt.token,
            sessionId: value.bootAttempt.sessionId,
            startedAt: value.bootAttempt.startedAt
        };
    }
    if (plainObject(value.failures)) {
        for (const [imageId, failure] of Object.entries(value.failures)) {
            if (!IMAGE_ID_PATTERN.test(imageId) || !plainObject(failure)) continue;
            state.failures[imageId] = {
                count: Number.isSafeInteger(failure.count) && failure.count > 0 ? failure.count : 1,
                reason: safeText(failure.reason, 500, 'unknown'),
                failedAt: safeText(failure.failedAt, 100, new Date(0).toISOString())
            };
        }
    }
    return state;
}

function trustedKeysFromFile(filePath) {
    try {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (!plainObject(parsed)) return {};
        return Object.fromEntries(Object.entries(parsed).filter(([key, value]) =>
            /^[A-Za-z0-9._-]{1,80}$/.test(key) && plainObject(value) &&
            [value.ed25519, value.mlDsa65].every(pem => typeof pem === 'string' && pem.length <= 16_384)));
    } catch {
        return {};
    }
}

function allowedGithubArtifactUrl(value) {
    try {
        if (String(value).length > 2048) return null;
        const url = new URL(value);
        if (url.protocol !== 'https:' || url.username || url.password) return null;
        const host = url.hostname.toLowerCase();
        const allowed = host === 'github.com' || host === 'api.github.com' ||
            host.endsWith('.githubusercontent.com');
        return allowed ? url : null;
    } catch {
        return null;
    }
}

export function createCoreImageService({
    dataDir,
    shellVersion,
    trustedKeys = null,
    logger = console,
    fetchImpl = globalThis.fetch,
    now = () => Date.now(),
    sessionId = crypto.randomUUID()
} = {}) {
    if (!dataDir) throw new TypeError('Core image storage needs a data directory');
    if (typeof shellVersion !== 'string' || !shellVersion) {
        throw new TypeError('Core image storage needs the shell version');
    }

    const root = path.join(path.resolve(dataDir), '.core-images');
    const imagesDir = path.join(root, 'images');
    const statePath = path.join(root, 'state.json');
    const bundledTrustPath = new URL('./core-image-trusted-keys.json', import.meta.url);
    const externalTrustPath = process.env.GRID_CORE_IMAGE_TRUSTED_KEYS;
    const trust = trustedKeys || {
        ...trustedKeysFromFile(bundledTrustPath),
        ...(externalTrustPath ? trustedKeysFromFile(path.resolve(externalTrustPath)) : {})
    };

    fs.mkdirSync(imagesDir, { recursive: true, mode: 0o700 });

    let state = defaultState();
    try {
        state = normalizeState(JSON.parse(fs.readFileSync(statePath, 'utf8')));
    } catch (error) {
        if (error?.code !== 'ENOENT') {
            logger?.warn?.(`[CoreImages] Ignoring unreadable state: ${error.message}`);
        }
    }

    const writeState = () => {
        const temporary = path.join(root, `.state-${crypto.randomUUID()}.tmp`);
        fs.writeFileSync(temporary, JSON.stringify(state, null, 2), { mode: 0o600 });
        fs.renameSync(temporary, statePath);
        try { fs.chmodSync(statePath, 0o600); } catch { /* Windows ACLs */ }
    };

    const recordFailure = (imageId, reason) => {
        const previous = state.failures[imageId];
        state.failures[imageId] = {
            count: (previous?.count || 0) + 1,
            reason: String(reason || 'unknown').slice(0, 500),
            failedAt: new Date(now()).toISOString()
        };
    };

    // A pending image is not promoted until a renderer reports a completely
    // successful Engine boot. If the host process died with an attempt still
    // recorded, this new host session is the recovery signal.
    if (state.pendingImageId && state.bootAttempt &&
        state.bootAttempt.sessionId !== sessionId) {
        recordFailure(state.pendingImageId, 'The previous Grid session ended before core startup completed');
        state.pendingImageId = null;
        state.bootAttempt = null;
        writeState();
    }

    const imageDir = (imageId) => path.join(imagesDir, imageId);
    const manifestPath = (imageId) => path.join(imageDir(imageId), 'manifest.json');
    let servingManifest = null;

    const readManifest = (imageId) => {
        if (!IMAGE_ID_PATTERN.test(imageId || '')) {
            throw new CoreImageError('Invalid core image id', { code: 'invalid-image-id' });
        }
        try {
            return JSON.parse(fs.readFileSync(manifestPath(imageId), 'utf8'));
        } catch (error) {
            throw new CoreImageError(`Core image ${imageId} is not installed`, {
                code: 'image-not-found', status: 404
            });
        }
    };

    const verifySignature = (manifest, { allowUnsigned = state.developerMode } = {}) => {
        const signature = manifest.signature;
        if (!Object.hasOwn(manifest, 'signature')) {
            if (allowUnsigned) return { signed: false, signer: null };
            throw new CoreImageError(
                'Unsigned core images require Developer Mode',
                { code: 'unsigned-image', status: 403 }
            );
        }
        if (!plainObject(signature) || signature.algorithm !== 'ed25519+ml-dsa-65' ||
            typeof signature.keyId !== 'string' || !Object.hasOwn(signature, 'ed25519') ||
            !Object.hasOwn(signature, 'mlDsa65') || Object.keys(signature).length !== 4) {
            throw new CoreImageError('Core image signature is malformed', {
                code: 'invalid-signature', status: 403
            });
        }
        const publicKey = trust[signature.keyId];
        if (!Object.hasOwn(trust, signature.keyId)) {
            throw new CoreImageError(`Core image signer '${signature.keyId}' is not trusted`, {
                code: 'untrusted-signer', status: 403
            });
        }
        const payload = Buffer.from(canonicalJson(coreImageSignaturePayload(manifest)), 'utf8');
        const valid = verifyBoth(payload, {
            ed25519: decodeSignature(signature.ed25519),
            mlDsa65: decodeSignature(signature.mlDsa65)
        }, publicKey);
        if (!valid) {
            throw new CoreImageError('Core image signature verification failed', {
                code: 'invalid-signature', status: 403
            });
        }
        return { signed: true, signer: signature.keyId };
    };

    const validateManifest = (manifest, options = {}) => {
        if (!plainObject(manifest) || manifest.format !== CORE_IMAGE_FORMAT ||
            manifest.formatVersion !== CORE_IMAGE_FORMAT_VERSION) {
            throw new CoreImageError('Unsupported core image format', { code: 'unsupported-format' });
        }
        if (manifest.coreApi !== CORE_IMAGE_API_VERSION) {
            throw new CoreImageError(
                `Core image API ${manifest.coreApi} is incompatible with runtime API ${CORE_IMAGE_API_VERSION}`,
                { code: 'incompatible-core-api' }
            );
        }
        if (manifest.dataSchema !== CORE_IMAGE_DATA_SCHEMA) {
            throw new CoreImageError(
                `Core image data schema ${manifest.dataSchema} is not rollback-safe with schema ${CORE_IMAGE_DATA_SCHEMA}`,
                { code: 'incompatible-data-schema' }
            );
        }
        if (!safeText(manifest.version, 100) || !safeText(manifest.createdAt, 100) ||
            !safeText(manifest.requiresShell, 200)) {
            throw new CoreImageError('Core image version, creation time, or shell range is invalid', {
                code: 'invalid-manifest'
            });
        }
        if (!satisfies(shellVersion, manifest.requiresShell)) {
            throw new CoreImageError(
                `Core image requires shell ${manifest.requiresShell}; this shell is ${shellVersion}`,
                { code: 'incompatible-shell' }
            );
        }
        if (!Array.isArray(manifest.modules) ||
            manifest.modules.length !== CORE_IMAGE_MODULE_IDS.length ||
            manifest.modules.some((id, index) => id !== CORE_IMAGE_MODULE_IDS[index])) {
            throw new CoreImageError('Core image does not contain the complete ordered core module set', {
                code: 'incomplete-core-set'
            });
        }
        const entry = normalizeCoreImageFilePath(manifest.entry);
        if (!entry || !entry.endsWith('.js')) {
            throw new CoreImageError('Core image entry must be a safe JavaScript path', {
                code: 'invalid-entry'
            });
        }
        if (!plainObject(manifest.files)) {
            throw new CoreImageError('Core image file catalog is missing', { code: 'invalid-files' });
        }
        const paths = Object.keys(manifest.files);
        if (paths.length === 0 || paths.length > MAX_FILES || !paths.includes(entry)) {
            throw new CoreImageError('Core image file catalog is incomplete or too large', {
                code: 'invalid-files'
            });
        }
        let totalSize = 0;
        for (const relative of paths) {
            const normalized = normalizeCoreImageFilePath(relative);
            const descriptor = manifest.files[relative];
            if (normalized !== relative || !plainObject(descriptor) ||
                !HASH_PATTERN.test(descriptor.sha256 || '') ||
                !Number.isSafeInteger(descriptor.size) || descriptor.size < 0 ||
                descriptor.size > MAX_FILE_BYTES) {
                throw new CoreImageError(`Invalid core image file descriptor: ${relative}`, {
                    code: 'invalid-files'
                });
            }
            totalSize += descriptor.size;
            if (totalSize > MAX_IMAGE_BYTES) {
                throw new CoreImageError('Core image exceeds the size limit', {
                    code: 'image-too-large', status: 413
                });
            }
        }
        const expectedId = computeCoreImageId(manifest);
        if (manifest.imageId !== expectedId) {
            throw new CoreImageError('Core image identity does not match its manifest', {
                code: 'invalid-image-id'
            });
        }
        verifySignature(manifest, options);
        return { manifest, entry, paths, totalSize };
    };

    const verifyInstalled = (imageId, options = {}) => {
        const manifest = readManifest(imageId);
        const validated = validateManifest(manifest, options);
        const rootPath = imageDir(imageId);
        for (const relative of validated.paths) {
            const absolute = path.join(rootPath, ...relative.split('/'));
            let stat;
            try { stat = fs.lstatSync(absolute); } catch { stat = null; }
            if (!stat?.isFile() || stat.size !== manifest.files[relative].size) {
                throw new CoreImageError(`Core image file is missing or changed: ${relative}`, {
                    code: 'image-corrupt'
                });
            }
            const digest = sha256(fs.readFileSync(absolute));
            if (digest !== manifest.files[relative].sha256) {
                throw new CoreImageError(`Core image file hash failed: ${relative}`, {
                    code: 'image-corrupt'
                });
            }
        }
        return manifest;
    };

    const installArtifact = (artifact) => {
        if (!plainObject(artifact) || artifact.format !== CORE_IMAGE_FORMAT ||
            !plainObject(artifact.manifest) || !plainObject(artifact.files)) {
            throw new CoreImageError('The selected file is not a Grid core image', {
                code: 'invalid-artifact'
            });
        }
        const validated = validateManifest(artifact.manifest);
        const artifactPaths = Object.keys(artifact.files).sort();
        const manifestPaths = [...validated.paths].sort();
        if (canonicalJson(artifactPaths) !== canonicalJson(manifestPaths)) {
            throw new CoreImageError('Core image payload does not match its file catalog', {
                code: 'invalid-artifact'
            });
        }

        const decoded = new Map();
        for (const relative of manifestPaths) {
            const encoded = artifact.files[relative];
            if (!validBase64(encoded)) {
                throw new CoreImageError(`Core image file is not valid base64: ${relative}`, {
                    code: 'invalid-artifact'
                });
            }
            const bytes = Buffer.from(encoded, 'base64');
            const descriptor = artifact.manifest.files[relative];
            if (bytes.length !== descriptor.size || sha256(bytes) !== descriptor.sha256) {
                throw new CoreImageError(`Core image file does not match its hash: ${relative}`, {
                    code: 'image-corrupt'
                });
            }
            decoded.set(relative, bytes);
        }

        const destination = imageDir(artifact.manifest.imageId);
        if (fs.existsSync(destination)) {
            const existing = verifyInstalled(artifact.manifest.imageId);
            return { installed: false, image: manifestSummary(existing) };
        }

        const stage = path.join(root, `.install-${crypto.randomUUID()}`);
        try {
            fs.mkdirSync(stage, { recursive: false, mode: 0o700 });
            for (const [relative, bytes] of decoded) {
                const absolute = path.join(stage, ...relative.split('/'));
                fs.mkdirSync(path.dirname(absolute), { recursive: true, mode: 0o700 });
                fs.writeFileSync(absolute, bytes, { mode: 0o600 });
            }
            fs.writeFileSync(
                path.join(stage, 'manifest.json'),
                JSON.stringify(artifact.manifest, null, 2),
                { mode: 0o600 }
            );
            fs.renameSync(stage, destination);
        } catch (error) {
            try { fs.rmSync(stage, { recursive: true, force: true }); } catch { /* exact staging dir */ }
            if (error instanceof CoreImageError) throw error;
            throw new CoreImageError(`Could not install the core image: ${error.message}`, {
                code: 'install-failed', status: 500
            });
        }
        const installed = verifyInstalled(artifact.manifest.imageId);
        logger?.log?.(`[CoreImages] Installed ${installed.imageId} (${installed.version})`);
        return { installed: true, image: manifestSummary(installed) };
    };

    const readDownload = async (response) => {
        const declared = Number(response.headers?.get?.('content-length'));
        if (Number.isFinite(declared) && declared > MAX_DOWNLOAD_BYTES) {
            throw new CoreImageError('Core image download exceeds the size limit', {
                code: 'download-too-large', status: 413
            });
        }
        if (!response.body?.getReader) {
            const bytes = Buffer.from(await response.arrayBuffer());
            if (bytes.length > MAX_DOWNLOAD_BYTES) {
                throw new CoreImageError('Core image download exceeds the size limit', {
                    code: 'download-too-large', status: 413
                });
            }
            return bytes;
        }
        const reader = response.body.getReader();
        const chunks = [];
        let total = 0;
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > MAX_DOWNLOAD_BYTES) {
                await reader.cancel();
                throw new CoreImageError('Core image download exceeds the size limit', {
                    code: 'download-too-large', status: 413
                });
            }
            chunks.push(Buffer.from(value));
        }
        return Buffer.concat(chunks, total);
    };

    const installFromUrl = async (value, { githubToken = null } = {}) => {
        let url = allowedGithubArtifactUrl(value);
        if (!url) {
            throw new CoreImageError('Core image URLs must use GitHub HTTPS', {
                code: 'untrusted-download-url'
            });
        }
        let response = null;
        for (let redirect = 0; redirect <= MAX_REDIRECTS; redirect++) {
            const directGithub = url.hostname === 'github.com' || url.hostname === 'api.github.com';
            const headers = {
                Accept: 'application/octet-stream',
                'User-Agent': 'Grid-Zero-Core-Image-Loader'
            };
            if (directGithub && githubToken) headers.Authorization = `Bearer ${githubToken}`;
            response = await fetchImpl(url, {
                headers,
                redirect: 'manual',
                signal: AbortSignal.timeout(GITHUB_DOWNLOAD_TIMEOUT_MS)
            });
            if (![301, 302, 303, 307, 308].includes(response.status)) break;
            const next = allowedGithubArtifactUrl(new URL(response.headers.get('location') || '', url));
            if (!next) {
                throw new CoreImageError('GitHub redirected the core image to an untrusted host', {
                    code: 'untrusted-download-url'
                });
            }
            await response.body?.cancel?.();
            url = next;
            response = null;
        }
        if (!response) {
            throw new CoreImageError('Core image download followed too many redirects', {
                code: 'download-failed'
            });
        }
        if (!response.ok) {
            throw new CoreImageError(`GitHub returned ${response.status} for the core image`, {
                code: 'download-failed', status: 502
            });
        }
        let artifact;
        try {
            artifact = JSON.parse((await readDownload(response)).toString('utf8'));
        } catch (error) {
            if (error instanceof CoreImageError) throw error;
            throw new CoreImageError('Downloaded core image is not valid JSON', {
                code: 'invalid-artifact'
            });
        }
        return installArtifact(artifact);
    };

    const selectionManifest = () => {
        const imageId = state.pendingImageId || state.activeImageId;
        return imageId ? readManifest(imageId) : null;
    };

    const fallbackSelection = () => {
        if (!state.activeImageId) return { source: 'bundled', image: null };
        try {
            const manifest = verifyInstalled(state.activeImageId);
            return { source: 'overlay', image: manifestSummary(manifest, { active: true }) };
        } catch (error) {
            const failedImageId = state.activeImageId;
            recordFailure(failedImageId, error.message);
            state.activeImageId = null;
            if (state.lastKnownGoodImageId === failedImageId) {
                state.lastKnownGoodImageId = null;
            }
            writeState();
            return { source: 'bundled', image: null };
        }
    };

    const failPending = (reason) => {
        const imageId = state.pendingImageId;
        if (imageId) recordFailure(imageId, reason);
        state.pendingImageId = null;
        state.bootAttempt = null;
        writeState();
        return fallbackSelection();
    };

    const bootSelection = () => {
        servingManifest = null;
        if (state.pendingImageId && state.bootAttempt &&
            now() - state.bootAttempt.startedAt > BOOT_ATTEMPT_TIMEOUT_MS) {
            failPending('Core startup did not finish before the recovery timeout');
        }

        let manifest = null;
        let pending = false;
        let imageId = state.pendingImageId || state.activeImageId;
        if (imageId) {
            try {
                manifest = verifyInstalled(imageId);
                pending = state.pendingImageId === imageId;
            } catch (error) {
                recordFailure(imageId, error.message);
                if (state.pendingImageId === imageId) state.pendingImageId = null;
                if (state.activeImageId === imageId) {
                    state.activeImageId = null;
                    if (state.lastKnownGoodImageId === imageId) {
                        state.lastKnownGoodImageId = null;
                    }
                }
                state.bootAttempt = null;
                writeState();
                imageId = state.activeImageId;
                if (imageId) {
                    try {
                        manifest = verifyInstalled(imageId);
                        pending = false;
                    } catch (fallbackError) {
                        recordFailure(imageId, fallbackError.message);
                        if (state.lastKnownGoodImageId === imageId) {
                            state.lastKnownGoodImageId = null;
                        }
                        state.activeImageId = null;
                        writeState();
                        manifest = null;
                    }
                }
            }
        }

        if (!manifest) {
            return {
                shellVersion,
                coreApi: CORE_IMAGE_API_VERSION,
                dataSchema: CORE_IMAGE_DATA_SCHEMA,
                source: 'bundled',
                image: null,
                bootToken: null,
                entry: null
            };
        }

        // bootSelection() has verified the complete image. Keep that trusted
        // catalog for this boot so each entry/chunk request only needs to hash
        // the file it is about to serve.
        servingManifest = manifest;

        let bootToken = null;
        if (pending) {
            if (!state.bootAttempt) {
                state.bootAttempt = {
                    imageId: manifest.imageId,
                    token: crypto.randomUUID(),
                    sessionId,
                    startedAt: now()
                };
                writeState();
            }
            bootToken = state.bootAttempt.token;
        }
        return {
            shellVersion,
            coreApi: CORE_IMAGE_API_VERSION,
            dataSchema: CORE_IMAGE_DATA_SCHEMA,
            source: 'overlay',
            image: manifestSummary(manifest, {
                pending,
                active: state.activeImageId === manifest.imageId
            }),
            bootToken,
            entry: manifest.entry
        };
    };

    const confirmBoot = ({ imageId, bootToken } = {}) => {
        if (!state.pendingImageId || !state.bootAttempt ||
            state.pendingImageId !== imageId || state.bootAttempt.imageId !== imageId ||
            state.bootAttempt.token !== bootToken) {
            if (state.activeImageId === imageId && !state.pendingImageId) {
                return { confirmed: true, alreadyConfirmed: true };
            }
            throw new CoreImageError('Core image boot confirmation is stale', {
                code: 'stale-boot-token', status: 409
            });
        }
        const manifest = verifyInstalled(imageId);
        state.activeImageId = imageId;
        state.pendingImageId = null;
        state.lastKnownGoodImageId = imageId;
        state.bootAttempt = null;
        writeState();
        logger?.log?.(`[CoreImages] Confirmed ${imageId} (${manifest.version}) as last known good`);
        return { confirmed: true, image: manifestSummary(manifest, { active: true }) };
    };

    const reportBootFailure = ({ imageId, bootToken, reason } = {}) => {
        if (!state.pendingImageId || !state.bootAttempt ||
            state.pendingImageId !== imageId || state.bootAttempt.imageId !== imageId ||
            state.bootAttempt.token !== bootToken) {
            return { rolledBack: false, stale: true, fallback: fallbackSelection() };
        }
        const fallback = failPending(safeText(reason, 500, 'Core initialization failed'));
        logger?.warn?.(`[CoreImages] Rolled back ${imageId}: ${safeText(reason, 500, 'startup failed')}`);
        return { rolledBack: true, fallback };
    };

    const activate = (imageId) => {
        const manifest = verifyInstalled(imageId);
        if (state.activeImageId === imageId) {
            state.pendingImageId = null;
            state.bootAttempt = null;
            writeState();
            return { activated: true, alreadyActive: true, reloadRequired: false, image: manifestSummary(manifest, { active: true }) };
        }
        state.pendingImageId = imageId;
        state.bootAttempt = null;
        writeState();
        return { activated: true, reloadRequired: true, image: manifestSummary(manifest, { pending: true }) };
    };

    const useBundled = () => {
        const changed = !!(state.activeImageId || state.pendingImageId);
        state.activeImageId = null;
        state.pendingImageId = null;
        state.bootAttempt = null;
        writeState();
        return { activated: true, source: 'bundled', reloadRequired: changed };
    };

    const setDeveloperMode = (enabled) => {
        state.developerMode = enabled === true;
        let deactivated = false;
        if (!state.developerMode) {
            for (const imageId of [state.pendingImageId, state.activeImageId]) {
                if (!imageId) continue;
                try {
                    validateManifest(readManifest(imageId), { allowUnsigned: false });
                } catch {
                    if (state.pendingImageId === imageId) state.pendingImageId = null;
                    if (state.activeImageId === imageId) {
                        state.activeImageId = null;
                        if (state.lastKnownGoodImageId === imageId) {
                            state.lastKnownGoodImageId = null;
                        }
                    }
                    deactivated = true;
                }
            }
            state.bootAttempt = null;
        }
        writeState();
        return { developerMode: state.developerMode, deactivated, reloadRequired: deactivated };
    };

    const deletionReason = (imageId) => {
        if (imageId === state.activeImageId) return 'Select bundled core and reload before deleting the active image.';
        if (imageId === state.pendingImageId) return 'Select another core before deleting the pending image.';
        if (imageId === servingManifest?.imageId) return 'Restart Grid before deleting an image served during this session.';
        if (state.pendingImageId && imageId === state.lastKnownGoodImageId) return 'This image is needed for rollback until the pending core finishes starting.';
        return null;
    };

    const remove = (imageId) => {
        if (typeof imageId !== 'string' || !IMAGE_ID_PATTERN.test(imageId)) {
            throw new CoreImageError('Invalid core image ID', { status: 400 });
        }
        const reason = deletionReason(imageId);
        if (reason) throw new CoreImageError(reason, { code: 'image-in-use', status: 409 });
        if (!fs.existsSync(imageDir(imageId))) {
            throw new CoreImageError('Core image is not installed', { status: 404 });
        }
        fs.rmSync(imageDir(imageId), { recursive: true, force: true });
        if (state.lastKnownGoodImageId === imageId) state.lastKnownGoodImageId = null;
        delete state.failures[imageId];
        writeState();
        return { deleted: true, imageId };
    };

    const listInstalled = () => {
        let entries = [];
        try { entries = fs.readdirSync(imagesDir, { withFileTypes: true }); } catch { return []; }
        return entries.filter((entry) => entry.isDirectory() && IMAGE_ID_PATTERN.test(entry.name))
            .map((entry) => {
                try {
                    return manifestSummary(readManifest(entry.name), {
                        deletionReason: deletionReason(entry.name),
                        pending: state.pendingImageId === entry.name,
                        active: state.activeImageId === entry.name
                    });
                } catch {
                    return {
                        imageId: entry.name,
                        version: 'Unreadable image',
                        commit: null,
                        channel: 'invalid',
                        createdAt: null,
                        requiresShell: null,
                        coreApi: null,
                        dataSchema: null,
                        signed: false,
                        signer: null,
                        invalid: true,
                        pending: state.pendingImageId === entry.name,
                        deletionReason: deletionReason(entry.name),
                        active: state.activeImageId === entry.name
                    };
                }
            })
            .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    };

    const getStatus = () => {
        let configured = null;
        try {
            const manifest = selectionManifest();
            configured = manifest ? manifestSummary(manifest, {
                pending: !!state.pendingImageId,
                active: !state.pendingImageId && !!state.activeImageId
            }) : null;
        } catch { /* bootSelection performs the authoritative recovery */ }
        return {
            shellVersion,
            coreApi: CORE_IMAGE_API_VERSION,
            dataSchema: CORE_IMAGE_DATA_SCHEMA,
            developerMode: state.developerMode,
            capabilities: { deleteInstalledImage: true },
            configured,
            activeImageId: state.activeImageId,
            pendingImageId: state.pendingImageId,
            lastKnownGoodImageId: state.lastKnownGoodImageId,
            installed: listInstalled(),
            failures: { ...state.failures }
        };
    };

    const resolveImageFile = (imageId, value) => {
        if (!IMAGE_ID_PATTERN.test(imageId || '')) return null;
        const relative = normalizeCoreImageFilePath(value);
        if (!relative) return null;
        const manifest = servingManifest;
        if (!manifest || manifest.imageId !== imageId) return null;
        if (!Object.hasOwn(manifest.files || {}, relative)) return null;
        const rootPath = imageDir(manifest.imageId);
        const absolute = path.join(rootPath, ...relative.split('/'));
        let stat;
        try { stat = fs.lstatSync(absolute); } catch { return null; }
        const descriptor = manifest.files[relative];
        if (!stat.isFile() || stat.size !== descriptor.size) return null;
        let bytes;
        try {
            bytes = fs.readFileSync(absolute);
            if (sha256(bytes) !== descriptor.sha256) return null;
        } catch {
            return null;
        }
        // `bytes` are the ones the signed hash was just checked against.
        return { absolute, relative, manifest, bytes };
    };

    return {
        getStatus,
        bootSelection,
        confirmBoot,
        reportBootFailure,
        installArtifact,
        installFromUrl,
        activate,
        remove,
        useBundled,
        setDeveloperMode,
        resolveImageFile,
        verifyInstalled,
        get root() { return root; }
    };
}
