// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import {
    BUNDLED_MODULES, DEFAULT_MODULE_REGISTRY, MODULE_REGISTRIES_KEY,
    catalogURL, discoverGitHubModules, loadCatalogSnapshot, cachedOfficialCatalog, moduleCatalogIcon,
    fetchCatalogSource, moduleSourceURL, moduleUpdateSource
} from './ModuleCatalog.js';
import { computeCodeIntegrity } from '../../../core/ModuleManager.js';
import { compareModuleVersions, inspectModuleMetadata, isNewerModuleVersion } from '../../../core/ModuleVersion.js';
import { createGridIcon, gridIconName } from './icons/GridIcon.js';

const element = (tag, className, text = '') => {
    const node = document.createElement(tag);
    node.className = className;
    node.textContent = text;
    return node;
};
const button = (text, run) => {
    const node = element('button', 'cyb-btn', text);
    node.type = 'button';
    node.onclick = run;
    return node;
};
const input = (placeholder, label) => {
    const node = element('input', 'cyb-input');
    node.placeholder = placeholder;
    node.setAttribute('aria-label', label);
    node.addEventListener('keydown', event => event.stopPropagation());
    return node;
};

export class ModuleHubView {
    constructor(grid, review) {
        this.grid = grid;
        this.review = review;
        this.catalogs = new Map();
        this.catalogLoads = new Map();
        this.pending = new Set();
        this.abort = new AbortController();
        this.discovered = [];
        this.listeners = new Set();
        this.query = '';
        this.message = '';
        this.sourcesExpanded = false;
        this.registryDraft = '';
        this.githubDraft = '';
        this.updates = new Map();
        this.checkingUpdates = false;
        this.updatesChecked = false;
        this.updateMessage = '';
    }
    destroy() { this.abort.abort(); this.listeners.clear(); }
    storage() { return this.grid.modules.get('core.storage')?.api; }
    registries() {
        const saved = this.storage()?.get(MODULE_REGISTRIES_KEY, []);
        const urls = [DEFAULT_MODULE_REGISTRY, ...(Array.isArray(saved) ? saved : [])].filter(Boolean);
        return [...new Set(urls.filter(url => {
            try { return typeof url === 'string' && catalogURL(url) === url; } catch { return false; }
        }))].slice(0, 11);
    }
    notify() {
        if (!this.checkingUpdates) {
            for (const id of this.updates.keys()) if (!this.updateFor(id)) this.updates.delete(id);
            this.updateMessage = this.updateMessage.replace(/^\d+ module updates? available/,
                `${this.updates.size} module update${this.updates.size === 1 ? '' : 's'} available`);
        }
        for (const paint of this.listeners) paint();
    }
    signal() { return AbortSignal.any([this.abort.signal, AbortSignal.timeout(20000)]); }
    load(url) {
        if (this.abort.signal.aborted) return Promise.resolve();
        if (this.catalogLoads.has(url)) return this.catalogLoads.get(url);
        const promise = this._load(url);
        this.catalogLoads.set(url, promise);
        return promise;
    }
    async _load(url) {
        this.pending.add(url);
        this.catalogs.set(url, { status: 'Loading…', modules: [] });
        this.notify();
        try {
            const { modules, revision } = await loadCatalogSnapshot(url, this.signal());
            const trust = revision ? `Verified · revision ${revision}` : 'Independent registry · no signature check';
            this.catalogs.set(url, { status: `${modules.length} modules · ${trust}`, modules });
        } catch (error) {
            if (this.abort.signal.aborted) return;
            const cached = await cachedOfficialCatalog(url).catch(() => null);
            const status = cached
                ? `${error.message}. Showing verified revision ${cached.revision} cached ${new Date(cached.savedAt).toLocaleString()}. Listings may be outdated. Refresh to install.`
                : error.message;
            this.catalogs.set(url, { status, modules: cached?.modules || [], cached: !!cached, error: true });
        } finally {
            this.pending.delete(url); this.catalogLoads.delete(url);
            if (!this.abort.signal.aborted) this.notify();
        }
    }
    async discover(value) {
        if (this.pending.has('github') || this.abort.signal.aborted) return;
        this.pending.add('github');
        this.message = 'Inspecting GitHub manifests…';
        this.notify();
        try {
            this.discovered = await discoverGitHubModules(value, this.signal());
            this.message = 'Choose a discovered module to review. No code has run.';
        } catch (error) {
            this.discovered = [];
            this.message = error.message;
        } finally {
            this.pending.delete('github');
            if (!this.abort.signal.aborted) this.notify();
        }
    }
    add(value) {
        if (this.abort.signal.aborted) throw new Error('Module Hub has been closed');
        const url = catalogURL(value.trim());
        const urls = this.registries();
        if (urls.includes(url)) return url;
        if (urls.length >= 11) throw new Error('Keep at most 10 additional registries');
        const storage = this.storage();
        if (!storage?.set || storage.set(MODULE_REGISTRIES_KEY, [...urls.filter(item => item !== DEFAULT_MODULE_REGISTRY), url]) === false) {
            throw new Error('Could not save this registry in the current profile');
        }
        return url;
    }
    remove(url) {
        if (this.abort.signal.aborted) throw new Error('Module Hub has been closed');
        if (url === DEFAULT_MODULE_REGISTRY) return;
        const storage = this.storage();
        if (!storage?.set || storage.set(MODULE_REGISTRIES_KEY, this.registries().filter(item => item !== url && item !== DEFAULT_MODULE_REGISTRY)) === false) {
            throw new Error('Could not remove this registry');
        }
        this.catalogs.delete(url);
    }
    rows(includeCached = true) {
        return [
            ...BUNDLED_MODULES.map(entry => ({ ...entry, origin: 'Bundled with Grid' })),
            ...this.registries().flatMap(url => {
                const catalog = this.catalogs.get(url);
                return !includeCached && catalog?.cached ? [] : catalog?.modules || [];
            }),
            ...this.discovered
        ];
    }
    installedVersion(entry) {
        const live = this.grid.modules.list?.().find(item => item.id === entry.id)?.manifest;
        // A staged update may be newer than the still-paused runtime.
        const saved = entry.version || (typeof entry.code === 'string' ? inspectModuleMetadata(entry.code).version : null);
        return isNewerModuleVersion(saved, live?.version) ? saved : live?.version || saved;
    }
    updateFor(id, source = null) {
        const update = this.updates.get(id);
        const registry = update?.updateSource?.registry;
        const catalog = this.catalogs.get(registry);
        if (registry && (catalog?.cached || !catalog?.modules.includes(update.entry))) return null;
        if (source && update && JSON.stringify(moduleUpdateSource(source)) !== JSON.stringify(update.updateSource)) return null;
        const installed = this.grid.modules.getInstalled?.().find(entry => entry.id === id);
        return installed && update && JSON.stringify(installed) === update.expectedInstall &&
            isNewerModuleVersion(update.version, this.installedVersion(installed)) ? update : null;
    }
    async reviewUpdate(id) {
        const update = this.updateFor(id);
        if (!update || this.abort.signal.aborted) return;
        await this.review(update.entry, this.signal(), update);
    }
    async checkUpdates({ refresh = false } = {}) {
        if (this.checkingUpdates || this.abort.signal.aborted) return;
        this.checkingUpdates = true;
        this.updatesChecked = true;
        this.updateMessage = 'Checking module updates…';
        this.notify();
        const installed = this.grid.modules.getInstalled?.() || [];
        let failed = 0, unknown = 0;
        const updates = new Map();
        try {
            if (installed.length) await Promise.all(this.registries().map(url =>
                !this.catalogs.has(url) || this.catalogLoads.has(url) || refresh ? this.load(url) : null));
            const rows = this.rows(false);
            // Check one module at a time to keep source reads and memory bounded.
            for (const record of installed) {
                if (this.abort.signal.aborted) return;
                const currentVersion = this.installedVersion(record);
                if (compareModuleVersions(currentVersion, currentVersion) === null) { unknown++; continue; }
                const saved = record.updateSource;
                let candidates = rows.filter(entry => entry.id === record.id);
                if (saved?.registry) {
                    candidates = candidates.filter(entry => entry.origin === saved.registry);
                    if (!candidates.length) { failed++; continue; }
                } else if (saved?.url || saved?.repository) {
                    candidates = [{ ...saved, id: record.id, name: record.id }];
                } else {
                    const url = record.url || record.artifact?.origin;
                    if (url) {
                        try {
                            moduleSourceURL(url);
                            candidates = [{ id: record.id, name: record.id, url }];
                        } catch {
                            // A recorded URL must not silently change channels.
                            // Native file origins, however, may be only a name.
                            if (record.url) candidates = [];
                        }
                    }
                }
                if (!candidates.length) { unknown++; continue; }
                const seen = new Set();
                let readable = false;
                for (const entry of candidates) {
                    if (this.abort.signal.aborted) return;
                    const key = entry.url || `${entry.repository}:${entry.path || ''}`;
                    if (seen.has(key)) continue;
                    seen.add(key);
                    try {
                        const resolved = await fetchCatalogSource(entry, this.signal());
                        const metadata = inspectModuleMetadata(resolved.source);
                        if (metadata.id !== record.id) throw new Error('Update source has a different module id');
                        const integrity = await computeCodeIntegrity(resolved.source);
                        if (entry.integrity && entry.integrity !== integrity) throw new Error('Update integrity pin does not match');
                        if (compareModuleVersions(metadata.version, currentVersion) === null) throw new Error('Update source has no comparable literal version');
                        readable = true;
                        if (!isNewerModuleVersion(metadata.version, currentVersion) ||
                            (updates.has(record.id) && !isNewerModuleVersion(metadata.version, updates.get(record.id).version))) continue;
                        updates.set(record.id, { entry, resolved: { ...resolved, integrity }, version: metadata.version,
                            currentVersion, expectedInstall: JSON.stringify(record), updateSource: moduleUpdateSource(entry) });
                    } catch { /* Other sources for this module can still succeed. */ }
                }
                if (!readable) failed++;
            }
            if (this.abort.signal.aborted) return;
            this.updates = updates;
            const unavailable = this.registries().filter(url => this.catalogs.get(url)?.error).length;
            this.updateMessage = `${updates.size} module update${updates.size === 1 ? '' : 's'} available` +
                (failed ? ` · ${failed} could not be checked` : '') +
                (unknown ? ` · ${unknown} need a version or update source` : '') +
                (unavailable ? ` · ${unavailable} registr${unavailable === 1 ? 'y' : 'ies'} unavailable` : '');
        } finally {
            this.checkingUpdates = false;
            if (!this.abort.signal.aborted) this.notify();
        }
    }
    render(pane) {
        const root = element('section', 'cyb-hub');
        const intro = element('header', 'cyb-hub-intro');
        intro.append(element('h3', '', 'Module Hub'), element('p', 'cyb-mod-hint',
            'Browse modules from Grid and your registries. Review source before installing.'));
        const check = button('Check for updates', () => void this.checkUpdates({ refresh: true }));
        const updateStatus = element('p', 'cyb-mod-hint');
        updateStatus.setAttribute('role', 'status');
        intro.append(check, updateStatus);
        root.append(intro);
        const search = input('Search name, description, id, or registry…', 'Search Module Hub');
        search.type = 'search'; search.value = this.query;
        search.oninput = () => { this.query = search.value; paintRows(); };
        const searchBar = element('div', 'cyb-hub-search');
        searchBar.append(createGridIcon('search', { size: 18 }), search);
        root.append(searchBar);
        const sources = element('details', 'cyb-hub-sources');
        sources.open = this.sourcesExpanded;
        sources.ontoggle = () => { this.sourcesExpanded = sources.open; };
        const summary = element('summary', '');
        const sourcesLabel = element('span', 'cyb-hub-sources-label');
        sourcesLabel.append(createGridIcon('database', { size: 18 }), document.createTextNode('Registries and GitHub'));
        summary.append(sourcesLabel);
        sources.append(summary);
        const registryBar = element('div', 'cyb-mod-toolbar');
        const registryInput = input('Registry index.json or GitHub catalog URL', 'Registry URL');
        registryInput.value = this.registryDraft;
        registryInput.oninput = () => { this.registryDraft = registryInput.value; };
        const add = button('Add registry', () => {
            try { const url = this.add(registryInput.value); registryInput.value = ''; this.registryDraft = ''; this.message = ''; void this.load(url); }
            catch (error) { this.message = error.message; }
            paint();
        });
        registryInput.onkeydown = event => { event.stopPropagation(); if (event.key === 'Enter') add.click(); };
        registryBar.append(registryInput, add);
        const registryList = element('div', 'cyb-hub-registry-list');
        const githubBar = element('div', 'cyb-mod-toolbar');
        const githubInput = input('https://github.com/owner/repository', 'GitHub module URL');
        githubInput.value = this.githubDraft;
        githubInput.oninput = () => { this.githubDraft = githubInput.value; };
        const discover = button('Find modules', () => { void this.discover(githubInput.value.trim()); });
        githubInput.onkeydown = event => { event.stopPropagation(); if (event.key === 'Enter') discover.click(); };
        githubBar.append(githubInput, discover);
        sources.append(registryBar, registryList, githubBar, element('p', 'cyb-mod-hint',
            'GitHub discovery reads addon.json or a conventional root entry at a fixed commit. Server add-ons need their server files already available on this host. Private GitHub authentication is not supported here.'));
        const message = element('div', 'cyb-hub-status'); message.setAttribute('role', 'status');
        const messageText = element('span', '');
        message.append(createGridIcon('warning', { size: 16 }), messageText);
        const list = element('div', 'cyb-hub-list');
        root.append(sources, message, list); pane.append(root);
        const paintRows = () => {
            list.replaceChildren();
            const installed = new Set((this.grid.modules.getInstalled?.() || []).map(entry => entry.id));
            const query = this.query.trim().toLowerCase();
            const rows = this.rows().filter(entry => `${entry.name} ${entry.id || ''} ${entry.description || ''} ${entry.origin}`.toLowerCase().includes(query));
            for (const entry of rows) {
                const row = element('article', 'cyb-hub-row');
                const moduleIcon = element('span', 'cyb-hub-icon');
                moduleIcon.append(createGridIcon(gridIconName(moduleCatalogIcon(entry.icon)), { size: 26 }));
                const info = element('div', 'cyb-hub-info');
                info.append(element('strong', '', entry.name), element('p', '', entry.description || entry.id || ''),
                    element('small', '', `${entry.origin}${entry.server ? ' · Server add-on' : ''}`));
                const cached = this.catalogs.get(entry.origin)?.cached;
                const isInstalled = entry.id && installed.has(entry.id);
                const update = isInstalled && this.updateFor(entry.id, entry);
                const key = entry.url || entry.repository;
                const label = cached ? 'Cached · read only'
                    : update ? `Review & update to v${update.version}`
                    : isInstalled ? 'Installed' : this.pending.has(key) ? 'Reading…' : 'Review & install';
                const action = button(label, async () => {
                    if (cached) return;
                    if (this.abort.signal.aborted || this.pending.has(key) || (isInstalled && !this.updateFor(entry.id, entry))) return;
                    this.pending.add(key); this.message = ''; paint();
                    try { if (isInstalled) await this.reviewUpdate(entry.id); else await this.review(entry, this.signal()); }
                    catch (error) { this.message = `Review failed: ${error.message}`; }
                    finally { this.pending.delete(key); if (!this.abort.signal.aborted) this.notify(); }
                });
                action.disabled = !!cached || (!!isInstalled && !update) || this.pending.has(key);
                row.append(moduleIcon, info, action); list.append(row);
            }
            if (!rows.length) list.append(element('p', 'cyb-mod-hint', 'No modules match your search. Try another name or registry.'));
        };
        let wasConnected = false;
        const paint = () => {
            if (wasConnected && !root.isConnected) { this.listeners.delete(paint); return; }
            wasConnected ||= root.isConnected;
            discover.disabled = this.pending.has('github');
            check.disabled = this.checkingUpdates;
            updateStatus.textContent = this.updateMessage;
            const unavailable = this.registries().filter(url => this.catalogs.get(url)?.error).length;
            messageText.textContent = this.message || (unavailable ? `${unavailable} registry unavailable. Open Registries and GitHub for details or retry.` : '');
            message.hidden = !messageText.textContent;
            registryList.replaceChildren();
            for (const url of this.registries()) {
                const row = element('div', 'cyb-hub-registry');
                const catalog = this.catalogs.get(url);
                row.append(element('small', '', `${url === DEFAULT_MODULE_REGISTRY ? 'Default · ' : ''}${url}`),
                    element('p', catalog?.error ? 'cyb-hub-error' : 'cyb-mod-hint', catalog?.status || 'Not loaded'));
                const refresh = button('Refresh', () => { void this.load(url); }); refresh.disabled = this.pending.has(url);
                row.append(refresh);
                if (url !== DEFAULT_MODULE_REGISTRY) row.append(button('Remove', () => {
                    try { this.remove(url); this.message = ''; } catch (error) { this.message = error.message; }
                    this.notify();
                }));
                registryList.append(row);
            }
            paintRows();
        };
        this.listeners.add(paint);
        paint();
        if (!this.updatesChecked) void this.checkUpdates();
        for (const url of this.registries()) if (!this.catalogs.has(url)) void this.load(url);
    }
}
