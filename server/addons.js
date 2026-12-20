// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const ADDON_WEBSOCKET_PREFIX = '/api/addons/';

const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_PENDING_UPGRADES = 32;
const ACTIVATION_WAIT_MS = 15_000;
const ADDON_SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const ADDON_ID_PATTERN = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/;
const ENTRY_PATH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]*\.(?:js|mjs)$/;
const SERVER_ACTIVATIONS = new Set(['on-demand', 'eager']);

const isPlainObject = (value) => (
    !!value && typeof value === 'object' && !Array.isArray(value)
);

const pathIsInside = (parent, candidate) => {
    const relative = path.relative(parent, candidate);
    return relative === '' || (
        relative !== '..' &&
        !relative.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(relative)
    );
};

const normalizeEntryPath = (value, field) => {
    if (typeof value !== 'string' || value.length === 0 || value.length > 512 ||
        value.includes('\\') || !ENTRY_PATH_PATTERN.test(value)) {
        throw new Error(`${field} must be a relative JavaScript module path`);
    }
    const normalized = path.posix.normalize(value);
    if (normalized !== value || normalized.startsWith('/') ||
        normalized.split('/').some((segment) => segment === '.' || segment === '..' || segment.startsWith('.'))) {
        throw new Error(`${field} must stay inside the add-on package`);
    }
    return normalized;
};

const resolvePackageFile = (addonDir, relativePath, field, { mustExist = true } = {}) => {
    const normalized = normalizeEntryPath(relativePath, field);
    const candidate = path.resolve(addonDir, ...normalized.split('/'));
    if (!pathIsInside(addonDir, candidate)) {
        throw new Error(`${field} must stay inside the add-on package`);
    }
    if (!mustExist) return { relativePath: normalized, filePath: candidate };

    let realPath;
    let stat;
    try {
        realPath = fs.realpathSync(candidate);
        stat = fs.statSync(realPath);
    } catch {
        throw new Error(`${field} does not name a readable file`);
    }
    if (!pathIsInside(addonDir, realPath) || !stat.isFile()) {
        throw new Error(`${field} must name a file inside the add-on package`);
    }
    return { relativePath: normalized, filePath: realPath };
};

const parseManifest = (manifestPath, slug, addonDir) => {
    const manifestLstat = fs.lstatSync(manifestPath);
    const realManifestPath = fs.realpathSync(manifestPath);
    const stat = fs.statSync(realManifestPath);
    if (manifestLstat.isSymbolicLink() || !pathIsInside(addonDir, realManifestPath) ||
        !stat.isFile() || stat.size > MAX_MANIFEST_BYTES) {
        throw new Error('addon.json must be a regular JSON file no larger than 64 KiB');
    }
    const raw = JSON.parse(fs.readFileSync(realManifestPath, 'utf8'));
    if (!isPlainObject(raw)) throw new Error('addon.json must contain an object');
    if (typeof raw.id !== 'string' || raw.id.length > 128 || !ADDON_ID_PATTERN.test(raw.id)) {
        throw new Error('addon id is invalid');
    }

    let client = null;
    if (raw.client !== undefined) {
        if (!isPlainObject(raw.client)) throw new Error('client must be an object');
        const resolved = resolvePackageFile(addonDir, raw.client.entry, 'client.entry');
        client = Object.freeze({ ...raw.client, entry: resolved.relativePath });
    }

    let server = null;
    let serverEntryPath = null;
    if (raw.server !== undefined) {
        if (!isPlainObject(raw.server)) throw new Error('server must be an object');
        const resolved = resolvePackageFile(addonDir, raw.server.entry, 'server.entry');
        if (raw.server.enabledEnv !== undefined) {
            throw new Error('server.enabledEnv is obsolete; server entries activate at runtime');
        }
        const activation = raw.server.activation ?? 'on-demand';
        if (!SERVER_ACTIVATIONS.has(activation)) {
            throw new Error('server.activation must be "on-demand" or "eager"');
        }
        const expectedWebsocketPath = `${ADDON_WEBSOCKET_PREFIX}${slug}`;
        if (raw.server.websocketPath !== expectedWebsocketPath) {
            throw new Error(`server.websocketPath must be exactly ${expectedWebsocketPath}`);
        }
        serverEntryPath = resolved.filePath;
        server = Object.freeze({
            ...raw.server,
            entry: resolved.relativePath,
            activation,
            websocketPath: expectedWebsocketPath
        });
    }

    return {
        slug,
        addonDir,
        manifestPath: realManifestPath,
        manifest: Object.freeze({ ...raw, id: raw.id, client, server }),
        serverEntryPath
    };
};

export function resolveAddonModulesDirectory({ staticDir = null, sourceModulesDir = null } = {}) {
    const sourceDir = path.resolve(sourceModulesDir || path.join(__dirname, '../public/modules'));
    if (!staticDir) return sourceDir;

    const staticModulesDir = path.resolve(staticDir, 'modules');
    try {
        if (fs.statSync(staticModulesDir).isDirectory()) return staticModulesDir;
    } catch {
        // A clean or incomplete build has no usable static modules directory.
    }
    return sourceDir;
}

export function discoverAddons({ staticDir = null, sourceModulesDir = null } = {}) {
    const modulesDir = resolveAddonModulesDirectory({ staticDir, sourceModulesDir });
    const addons = [];
    const diagnostics = [];
    if (!fs.existsSync(modulesDir)) return { modulesDir, addons, diagnostics };

    let entries;
    try {
        entries = fs.readdirSync(modulesDir, { withFileTypes: true });
    } catch (error) {
        diagnostics.push({
            code: 'modules-directory-unreadable',
            slug: null,
            message: `Could not read add-on directory: ${error.message}`
        });
        return { modulesDir, addons, diagnostics };
    }

    const seenIds = new Set();
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
        if (!entry.isDirectory()) continue;
        const slug = entry.name;
        if (!ADDON_SLUG_PATTERN.test(slug)) {
            diagnostics.push({
                code: 'invalid-slug',
                slug,
                message: `Ignoring add-on directory with invalid slug: ${slug}`
            });
            continue;
        }

        const candidateDir = path.join(modulesDir, slug);
        const manifestPath = path.join(candidateDir, 'addon.json');
        if (!fs.existsSync(manifestPath)) continue;
        try {
            const addonDir = fs.realpathSync(candidateDir);
            const modulesRoot = fs.realpathSync(modulesDir);
            if (!pathIsInside(modulesRoot, addonDir)) {
                throw new Error('add-on directory resolves outside the modules directory');
            }
            const addon = parseManifest(manifestPath, slug, addonDir);
            if (seenIds.has(addon.manifest.id)) {
                throw new Error(`duplicate addon id: ${addon.manifest.id}`);
            }
            seenIds.add(addon.manifest.id);
            addons.push(addon);
        } catch (error) {
            diagnostics.push({
                code: 'invalid-manifest',
                slug,
                message: `Ignoring invalid add-on ${slug}: ${error.message}`
            });
        }
    }

    return { modulesDir, addons, diagnostics };
}

const rejectUpgrade = (socket, status = 404, reason = 'Not Found') => {
    try {
        if (socket?.writable !== false) {
            socket.write?.(
                `HTTP/1.1 ${status} ${reason}\r\n` +
                'Connection: close\r\n' +
                'Content-Length: 0\r\n\r\n'
            );
        }
    } catch { /* the peer may already have gone away */ }
    socket?.destroy?.();
};

export const isExpectedGridBrowserRequest = (request, isTrustedBrowserOrigin) => {
    const origin = request?.headers?.origin || '';
    if (!isTrustedBrowserOrigin(origin)) return false;
    try {
        const originUrl = new URL(origin);
        // Vite and the production preview use these renderer ports. Packaged
        // Grid is served by the backend itself, so its Origin must match the
        // request Host port. This prevents an arbitrary localhost web app from
        // triggering a dormant add-on import merely because it is local.
        if (originUrl.port === '5173' || originUrl.port === '4173') return true;
        const requestHost = new URL(`http://${request.headers?.host || ''}`);
        const originPort = originUrl.port || (originUrl.protocol === 'https:' ? '443' : '80');
        // A Host header carries no scheme, and a proxy listening on its
        // scheme's default port forwards a bare name with no ":443" to read.
        // Assuming 80 there compares 443 against 80 and refuses the upgrade,
        // so an HTTPS proxy would serve the app and then never connect it.
        // The Origin is the only scheme signal in the request, and it has
        // already been established as trusted above.
        const requestPort = requestHost.port ||
            (originUrl.protocol === 'https:' ? '443' : '80');
        return originPort === requestPort;
    } catch {
        return false;
    }
};

/**
 * Hosts server halves of self-contained packages under public/modules/<slug>.
 * Server entries activate on the first trusted connection by default and stay
 * active for this Grid server lifetime. Client-only packages need no host.
 */
export async function createAddonHost({
    staticDir = null,
    sourceModulesDir = null,
    dataDir,
    repoDir,
    isLoopbackAddress,
    isTrustedBrowserOrigin,
    logger = console,
    activationWaitMs = ACTIVATION_WAIT_MS,
    maxPendingUpgrades = MAX_PENDING_UPGRADES
} = {}) {
    if (typeof isLoopbackAddress !== 'function' || typeof isTrustedBrowserOrigin !== 'function') {
        throw new TypeError('Add-on host requires Grid loopback and browser-origin guards');
    }
    if (!Number.isInteger(maxPendingUpgrades) || maxPendingUpgrades < 1 ||
        !Number.isFinite(activationWaitMs) || activationWaitMs < 1) {
        throw new TypeError('Add-on host activation bounds are invalid');
    }

    const discovery = discoverAddons({ staticDir, sourceModulesDir });
    for (const diagnostic of discovery.diagnostics) {
        logger.warn?.(`[Addons] ${diagnostic.message}`);
    }

    const recordsByPath = new Map();
    const activeAddons = [];
    const activeSummary = [];
    const inFlightUpgrades = new Set();
    const diagnostics = [...discovery.diagnostics];
    let closed = false;
    let closePromise = null;
    const abortController = new AbortController();
    const diagnosticKeys = new Set(
        diagnostics.map((item) => `${item.code}:${item.slug || ''}`)
    );

    const addDiagnostic = (code, addon, message, level = 'error') => {
        const key = `${code}:${addon?.slug || ''}`;
        if (diagnosticKeys.has(key)) return;
        diagnosticKeys.add(key);
        const diagnostic = { code, slug: addon?.slug || null, message };
        diagnostics.push(diagnostic);
        logger[level]?.(`[Addons] ${message}`);
    };

    for (const addon of discovery.addons) {
        const server = addon.manifest.server;
        if (!server) continue;
        recordsByPath.set(server.websocketPath, {
            addon,
            websocketPath: server.websocketPath,
            state: 'dormant',
            instance: null,
            activationPromise: null,
            error: null,
            pending: new Set()
        });
    }

    const closeInstance = async (instance, addon, { preserveError = false } = {}) => {
        if (!instance) return;
        try {
            await instance.close?.();
        } catch (error) {
            if (!preserveError) {
                addDiagnostic(
                    'shutdown-failed',
                    addon,
                    `Shutdown failed for ${addon.slug}: ${error.message}`,
                    'warn'
                );
            }
        }
    };

    const activate = (record) => {
        if (record.state === 'active') return Promise.resolve(record);
        if (record.state === 'activating') return record.activationPromise;
        if (record.state === 'failed') return Promise.reject(record.error);
        if (closed || record.state === 'closed') {
            return Promise.reject(new Error('Add-on host is closed'));
        }

        record.state = 'activating';
        let instance = null;
        const activationPromise = (async () => {
            try {
                const moduleUrl = pathToFileURL(record.addon.serverEntryPath);
                const loaded = await import(moduleUrl.href);
                const createServerAddon = loaded.createServerAddon || loaded.default;
                if (typeof createServerAddon !== 'function') {
                    throw new Error('server entry must export createServerAddon()');
                }
                instance = await createServerAddon(Object.freeze({
                    manifest: record.addon.manifest,
                    slug: record.addon.slug,
                    addonDir: record.addon.addonDir,
                    dataDir,
                    repoDir,
                    isLoopbackAddress,
                    isTrustedBrowserOrigin,
                    signal: abortController.signal
                }));
                if (!instance || typeof instance.handleUpgrade !== 'function') {
                    throw new Error('createServerAddon() must return handleUpgrade()');
                }
                if (closed) {
                    await closeInstance(instance, record.addon);
                    instance = null;
                    record.state = 'closed';
                    return record;
                }

                record.instance = instance;
                record.state = 'active';
                activeAddons.push(record);
                activeSummary.push({
                    id: record.addon.manifest.id,
                    slug: record.addon.slug,
                    websocketPath: record.websocketPath
                });
                logger.log?.(
                    `[Addons] Activated ${record.addon.manifest.id} at ${record.websocketPath}`
                );
                return record;
            } catch (error) {
                await closeInstance(instance, record.addon, { preserveError: true });
                record.instance = null;
                record.error = error;
                record.state = closed ? 'closed' : 'failed';
                if (!closed) {
                    addDiagnostic(
                        'activation-failed',
                        record.addon,
                        `Could not activate add-on ${record.addon.slug}: ${error.message}`
                    );
                }
                throw error;
            }
        })();
        record.activationPromise = activationPromise;
        return activationPromise.finally(() => {
            if (record.activationPromise === activationPromise) {
                record.activationPromise = null;
            }
        });
    };

    const removePending = (record, pending) => {
        if (!record.pending.delete(pending)) return false;
        clearTimeout(pending.timer);
        pending.socket?.off?.('close', pending.onSocketClose);
        return true;
    };

    const dispatchUpgrade = (record, request, socket, head) => {
        if (closed || record.state !== 'active' || !record.instance) {
            rejectUpgrade(socket, 503, 'Service Unavailable');
            return;
        }
        if (socket?.destroyed === true || socket?.writable === false) return;
        try {
            const handled = record.instance.handleUpgrade(request, socket, head);
            if (!handled || typeof handled.then !== 'function') return;
            const operation = Promise.resolve(handled).catch((error) => {
                addDiagnostic(
                    'upgrade-failed',
                    record.addon,
                    `Upgrade failed for ${record.addon.slug}: ${error.message}`
                );
                socket?.destroy?.();
            }).finally(() => {
                inFlightUpgrades.delete(operation);
            });
            inFlightUpgrades.add(operation);
        } catch (error) {
            addDiagnostic(
                'upgrade-failed',
                record.addon,
                `Upgrade failed for ${record.addon.slug}: ${error.message}`
            );
            socket?.destroy?.();
        }
    };

    const drainPending = (record) => {
        for (const pending of [...record.pending]) {
            if (!removePending(record, pending)) continue;
            if (closed || record.state !== 'active') {
                rejectUpgrade(pending.socket, 503, 'Service Unavailable');
            } else {
                dispatchUpgrade(record, pending.request, pending.socket, pending.head);
            }
        }
    };

    const queueUpgrade = (record, request, socket, head) => {
        if (record.pending.size >= maxPendingUpgrades) {
            rejectUpgrade(socket, 503, 'Service Unavailable');
            return;
        }
        const pending = {
            request,
            socket,
            head,
            timer: null,
            onSocketClose: null
        };
        pending.onSocketClose = () => removePending(record, pending);
        pending.timer = setTimeout(() => {
            if (!removePending(record, pending)) return;
            rejectUpgrade(socket, 503, 'Service Unavailable');
        }, activationWaitMs);
        pending.timer.unref?.();
        socket?.once?.('close', pending.onSocketClose);
        record.pending.add(pending);
        void activate(record).then(
            () => drainPending(record),
            () => drainPending(record)
        );
    };

    for (const record of recordsByPath.values()) {
        if (record.addon.manifest.server.activation !== 'eager') continue;
        try {
            await activate(record);
        } catch {
            // Activation diagnostics are recorded by activate(); one broken
            // add-on must not prevent the Grid server from starting.
        }
    }

    return {
        modulesDir: discovery.modulesDir,
        addons: discovery.addons.map((addon) => addon.manifest),
        diagnostics,
        active: activeSummary,

        get status() {
            return [...recordsByPath.values()].map((record) => ({
                id: record.addon.manifest.id,
                slug: record.addon.slug,
                websocketPath: record.websocketPath,
                state: record.state
            }));
        },

        handleUpgrade(request, socket, head) {
            let pathname = '';
            try {
                pathname = new URL(request?.url || '/', 'http://localhost').pathname;
            } catch {
                return false;
            }
            if (pathname !== '/api/addons' && !pathname.startsWith(ADDON_WEBSOCKET_PREFIX)) {
                return false;
            }

            const record = recordsByPath.get(pathname);
            if (closed || !record) {
                rejectUpgrade(socket, closed ? 503 : 404, closed ? 'Service Unavailable' : 'Not Found');
                return true;
            }
            const address = request?.socket?.remoteAddress || socket?.remoteAddress || '';
            if (!isLoopbackAddress(address) ||
                !isExpectedGridBrowserRequest(request, isTrustedBrowserOrigin)) {
                rejectUpgrade(socket, 403, 'Forbidden');
                return true;
            }
            if (record.state === 'active') {
                dispatchUpgrade(record, request, socket, head);
                return true;
            }
            if (record.state === 'failed' || record.state === 'closed') {
                rejectUpgrade(socket, 503, 'Service Unavailable');
                return true;
            }
            queueUpgrade(record, request, socket, head);
            return true;
        },

        close() {
            if (closePromise) return closePromise;
            closed = true;
            abortController.abort();
            for (const record of recordsByPath.values()) {
                drainPending(record);
                if (record.state === 'dormant' || record.state === 'failed') {
                    record.state = 'closed';
                }
            }
            closePromise = (async () => {
                const activating = [...recordsByPath.values()]
                    .map((record) => record.activationPromise)
                    .filter(Boolean);
                await Promise.allSettled(activating);
                await Promise.allSettled([...inFlightUpgrades]);
                for (const record of [...activeAddons].reverse()) {
                    await closeInstance(record.instance, record.addon);
                    record.instance = null;
                    record.state = 'closed';
                }
                activeAddons.length = 0;
                activeSummary.length = 0;
            })();
            return closePromise;
        }
    };
}
