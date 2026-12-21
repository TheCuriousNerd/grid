// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.

import { REGISTRY_FILES, verifyRegistry, checkRevision } from './RegistryTrust.js';
import { registrySnapshot } from './RegistryCache.js';
import { gridIconName, iconToken } from './icons/GridIcon.js';

// Catalogs are untrusted data: only existing semantic SVG tokens reach the UI.
// Missing/unknown artwork must not hide an otherwise usable module.
export function moduleCatalogIcon(value) {
    return gridIconName(value) ? value : iconToken('puzzle');
}

export const DEFAULT_MODULE_REGISTRY = import.meta.env?.VITE_GRID_MODULE_REGISTRY_URL ||
    'https://github.com/TheCuriousNerd/grid-module-registry';
export const MODULE_REGISTRIES_KEY = 'core.ui:module-registries:v1';
export const BUNDLED_MODULES = Object.freeze([
    { id: 'ext.ai-dev', name: 'AI Dev', icon: 'grid:sparkles', description: 'Private Codex conversation and embodied Grid development', url: '/modules/ai-dev/index.js', server: true },
    { id: 'ext.player-stats', name: 'Player Stats', icon: 'grid:activity', description: 'Player stats, customizable panels, and party sharing with owner/admin controls', url: '/modules/player-stats/index.js' },
    { id: 'ext.hello-grid', name: 'Hello Grid', icon: 'grid:cube', description: 'Example module with a launcher, settings, Help, and world editing', url: '/modules/hello-grid.js' }
]);

export function catalogURL(value) {
    if (typeof value !== 'string' || !value || value.length > 2048) throw new Error('Use a URL of at most 2048 characters');
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) {
        throw new Error('Use an HTTPS URL without embedded credentials');
    }
    url.hash = '';
    return url.href;
}

function externalId(id) {
    if (typeof id !== 'string' || id.length > 128 ||
        !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(id) || id.startsWith('core.')) {
        throw new Error('Catalog entries need a valid external module id');
    }
    return id;
}

function safePath(path) {
    if (typeof path !== 'string' || !path || path.length > 512 ||
        path.split('/').some(part => !part || part === '.' || part === '..') ||
        /[\\?#%]/.test(path)) throw new Error('Invalid module repository path');
    return path;
}

export function githubLocation(value) {
    const url = new URL(catalogURL(value));
    if (url.hostname !== 'github.com' || url.port) throw new Error('Use a github.com repository or file URL');
    const parts = url.pathname.replace(/\/$/, '').split('/').slice(1);
    if (parts.length < 2 || !parts[0] || !parts[1]) throw new Error('Use a GitHub repository URL');
    const [owner, repo, kind, ref, ...path] = parts;
    if (!/^[\w.-]+$/.test(owner) || !/^[\w.-]+$/.test(repo)) throw new Error('Invalid GitHub repository');
    if (kind && (!['tree', 'blob'].includes(kind) || !ref || (kind === 'blob' && !path.length))) {
        throw new Error('Use a repository URL or a tree/blob URL with an explicit ref and path');
    }
    return { owner, repo: repo.replace(/\.git$/, ''), ref: ref || 'HEAD', path: path.length ? safePath(path.join('/')) : '', kind };
}

async function readBytes(url, maximum, signal, headers) {
    // Discovery is data-only, anonymous, bounded, and never imports JavaScript.
    const response = await fetch(url, { signal, headers, credentials: 'omit', cache: 'no-store', redirect: 'error' });
    if (!response.ok) {
        throw new Error(`Cannot read catalog/module (${response.status}). Private repositories require access Grid does not currently provide; check the URL, visibility, or GitHub rate limit.`);
    }
    const reader = response.body?.getReader?.();
    if (!reader) throw new Error('Bounded response streaming is unavailable');
    const chunks = [];
    let size = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > maximum) throw new Error('Catalog/module response exceeds its size limit');
            chunks.push(value);
        }
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
            bytes.set(chunk, offset);
            offset += chunk.length;
        }
        return bytes;
    } catch (error) {
        await reader.cancel().catch(() => {});
        throw error;
    } finally { reader.releaseLock(); }
}

async function read(url, maximum, signal, headers) {
    return new TextDecoder('utf-8', { fatal: true }).decode(await readBytes(url, maximum, signal, headers));
}

async function json(url, maximum, signal) {
    return JSON.parse(await read(url, maximum, signal));
}

async function pinnedRepository(location, signal) {
    const base = `https://api.github.com/repos/${location.owner}/${location.repo}`;
    // Full commit JSON includes the patch and can exceed the response budget.
    const sha = (await read(`${base}/commits/${encodeURIComponent(location.ref)}`, 64, signal,
        { Accept: 'application/vnd.github.sha' })).trim();
    if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error('GitHub did not return a commit SHA');
    return { ...location, sha, base };
}

function raw(repo, path) {
    return `https://raw.githubusercontent.com/${repo.owner}/${repo.repo}/${repo.sha}/${safePath(path).split('/').map(encodeURIComponent).join('/')}`;
}

export function parseModuleCatalog(value, origin) {
    if (value?.format !== 'grid-module-registry' || value.version !== 1 ||
        !Array.isArray(value.modules) || value.modules.length > 200) {
        throw new Error('Expected a grid-module-registry v1 index with at most 200 modules');
    }
    const ids = new Set();
    return value.modules.map(entry => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('Catalog entries must be objects');
        const id = externalId(entry.id);
        if (ids.has(id)) throw new Error(`Duplicate catalog module id: ${id}`);
        ids.add(id);
        if (typeof entry.name !== 'string' || !entry.name.trim() || entry.name.length > 128 ||
            (entry.description !== undefined && (typeof entry.description !== 'string' || entry.description.length > 1000))) {
            throw new Error(`Invalid catalog metadata for ${id}`);
        }
        if ((entry.url !== undefined) === (entry.repository !== undefined)) throw new Error(`${id} needs either url or repository`);
        if (entry.repository !== undefined) githubLocation(entry.repository);
        if (entry.url !== undefined) catalogURL(entry.url);
        if (entry.path !== undefined && (typeof entry.path !== 'string' || (entry.path && !entry.repository))) throw new Error('Paths require a repository');
        if (entry.path) safePath(entry.path);
        if (entry.integrity !== undefined && (typeof entry.integrity !== 'string' || !/^sha256-[a-f0-9]{64}$/.test(entry.integrity))) throw new Error('Invalid integrity pin');
        if (entry.version !== undefined && (typeof entry.version !== 'string' || entry.version.length > 128)) throw new Error('Invalid module version');
        return { id, name: entry.name.trim(), description: entry.description || '', icon: moduleCatalogIcon(entry.icon),
            ...(entry.url ? { url: catalogURL(entry.url) } : { repository: catalogURL(entry.repository), path: entry.path || '' }),
            integrity: entry.integrity || null, version: entry.version || null, origin,
            updateSource: { registry: origin } };
    });
}

// Trust follows the canonical publisher, independently of build-time defaults.
// Raw and blob URLs for the same repository cannot downgrade verification.
function officialRef(url) {
    const { hostname, pathname, port } = new URL(url);
    if (port || !['github.com', 'raw.githubusercontent.com'].includes(hostname)) return null;
    const [, owner, repo, ...parts] = decodeURIComponent(pathname).split('/');
    if (owner?.toLowerCase() !== 'thecuriousnerd' ||
        repo?.toLowerCase().replace(/\.git$/, '') !== 'grid-module-registry') return null;
    const path = parts.join('/').replace(/\/$/, '');
    if (!path) return 'HEAD';
    const match = hostname === 'github.com'
        ? /^(?:tree|blob|raw)\/([^/]+)(?:\/index\.json)?$/.exec(path)
        : /^(?:refs\/heads\/)?([^/]+)\/index\.json$/.exec(path);
    if (!match) throw new Error('Use the official registry root or its index.json');
    return match[1];
}

function verifiedCatalog(files, origin) {
    const { revision, digest, index } = verifyRegistry(files);
    const modules = parseModuleCatalog(index, origin);
    if (modules.some(entry => !entry.integrity)) throw new Error('Missing official module integrity pin');
    return { revision, digest, modules };
}

export async function loadCatalogSnapshot(value, signal) {
    let url = catalogURL(value);
    const ref = officialRef(url);
    if (ref) {
        const repo = await pinnedRepository({ owner: 'TheCuriousNerd', repo: 'grid-module-registry', ref }, signal);
        const files = Object.fromEntries(await Promise.all(Object.entries(REGISTRY_FILES).map(async ([name, limit]) =>
            [name, await readBytes(raw(repo, name), limit, signal)])));
        signal?.throwIfAborted();
        const result = verifiedCatalog(files, value);
        const { revision, digest } = result;
        await registrySnapshot({ revision, digest, files, savedAt: Date.now() });
        return result;
    }
    if (new URL(url).hostname === 'github.com') {
        const repo = await pinnedRepository(githubLocation(url), signal);
        url = raw(repo, repo.kind === 'tree' && repo.path ? repo.path + '/index.json' : repo.path || 'index.json');
    }
    return { modules: parseModuleCatalog(await json(url, 512 * 1024, signal), value) };
}

export async function cachedOfficialCatalog(value) {
    if (!officialRef(catalogURL(value))) return null;
    const saved = await registrySnapshot();
    if (!saved) return null;
    const result = verifiedCatalog(saved.files, value);
    checkRevision(saved, result);
    if (saved.revision !== result.revision) throw new Error('Invalid cached registry revision');
    return { ...result, savedAt: saved.savedAt };
}

export async function loadModuleCatalog(value, signal) {
    return (await loadCatalogSnapshot(value, signal)).modules;
}

async function addonEntry(repo, path, signal) {
    const addon = await json(raw(repo, path), 64 * 1024, signal);
    if (!addon || typeof addon !== 'object' || Array.isArray(addon)) throw new Error('addon.json must be an object');
    const id = externalId(addon.id);
    const entry = safePath(addon.client?.entry);
    if (!/\.m?js$/.test(entry)) throw new Error('addon.json client.entry must be a JavaScript file');
    const directory = path.slice(0, path.lastIndexOf('/') + 1);
    return { id, name: typeof addon.name === 'string' ? addon.name.slice(0, 128) : id,
        description: typeof addon.description === 'string' ? addon.description.slice(0, 1000) : '', icon: moduleCatalogIcon(addon.icon),
        url: raw(repo, directory + entry), server: !!addon.server,
        origin: `https://github.com/${repo.owner}/${repo.repo}/tree/${repo.sha}/${directory}` };
}

export async function discoverGitHubModules(value, signal) {
    const repo = await pinnedRepository(githubLocation(value), signal);
    if (repo.kind === 'blob' && /\.m?js$/.test(repo.path)) {
        return [{ name: repo.path.split('/').pop(), url: raw(repo, repo.path), origin: value,
            updateSource: { repository: value, path: repo.path } }];
    }
    const discoverAddon = async path => ({ ...await addonEntry(repo, path, signal),
        updateSource: { repository: value, path: path.slice(0, -'addon.json'.length).replace(/\/$/, '') } });
    if (repo.kind === 'blob' && repo.path.endsWith('addon.json')) return [await discoverAddon(repo.path)];
    const tree = await json(`${repo.base}/git/trees/${repo.sha}?recursive=1`, 2 * 1024 * 1024, signal);
    if (!tree || tree.truncated || !Array.isArray(tree.tree)) throw new Error('Repository tree is incomplete; paste a specific addon.json or module file URL');
    if (tree.tree.some(item => !item || typeof item !== 'object' || typeof item.path !== 'string')) throw new Error('GitHub returned malformed tree entries');
    const prefix = repo.path ? repo.path + '/' : '';
    const paths = tree.tree.filter(item => item.type === 'blob' && item.path.startsWith(prefix) &&
        (item.path === prefix + 'addon.json' || item.path.endsWith('/addon.json'))).map(item => item.path);
    if (paths.length > 20) throw new Error('Too many module manifests; paste a specific folder URL');
    const entries = [];
    for (const path of paths) entries.push(await discoverAddon(path));
    // Without an addon manifest, accept only unambiguous conventional root entries.
    if (!entries.length) {
        const roots = tree.tree.filter(item => item.type === 'blob' &&
            ['module.js', 'module.mjs', 'index.js', 'index.mjs'].some(name => item.path === prefix + name));
        if (roots.length === 1) entries.push({ name: roots[0].path, url: raw(repo, roots[0].path), origin: value,
            updateSource: { repository: value, path: roots[0].path } });
    }
    if (!entries.length) throw new Error('No addon.json or unambiguous module.js/index.js entry found. Paste a specific JavaScript file URL.');
    return entries;
}

export async function resolveCatalogEntry(entry, signal) {
    if (entry.url) return entry;
    const repo = await pinnedRepository(githubLocation(entry.repository), signal);
    const path = entry.path || '';
    if (path.endsWith('.js') || path.endsWith('.mjs')) return { ...entry, url: raw(repo, path) };
    const found = await addonEntry(repo, path ? path + '/addon.json' : 'addon.json', signal);
    if (found.id !== entry.id) throw new Error('Catalog id does not match addon.json id');
    return { ...found, ...entry, url: found.url, server: found.server };
}

export function moduleSourceURL(value) {
    if (typeof value !== 'string' || !value || value.length > 2048) throw new Error('Use a URL of at most 2048 characters');
    const origin = globalThis.location?.origin || 'http://localhost';
    const relative = /^\/(?!\/)/.test(value);
    const url = relative ? new URL(value, origin) : new URL(value);
    if (relative && url.origin !== origin) throw new Error('Local module URLs must stay on this Grid origin');
    if (url.origin !== origin) return catalogURL(value);
    // Both root-relative bundled sources and absolute local URL installs can
    // use this Grid origin's HTTP transport. Other origins still require HTTPS.
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
        throw new Error('Use an HTTP(S) module URL without embedded credentials');
    }
    url.hash = '';
    return url.href;
}

export async function fetchCatalogSource(entry, signal) {
    const resolved = await resolveCatalogEntry(entry, signal);
    const source = await read(moduleSourceURL(resolved.url), 1024 * 1024, signal);
    return { ...resolved, source };
}

export function moduleUpdateSource(entry) {
    if (entry.updateSource) return entry.updateSource;
    return entry.repository ? { repository: entry.repository, path: entry.path || '' } : { url: entry.url };
}
