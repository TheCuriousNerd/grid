import {
    BUNDLED_MODULES, DEFAULT_MODULE_REGISTRY, MODULE_REGISTRIES_KEY,
    catalogURL, discoverGitHubModules, loadModuleCatalog, moduleCatalogIcon
} from './ModuleCatalog.js';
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
        this.pending = new Set();
        this.abort = new AbortController();
        this.discovered = [];
        this.listeners = new Set();
        this.query = '';
        this.message = '';
        this.sourcesExpanded = false;
        this.registryDraft = '';
        this.githubDraft = '';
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
    notify() { for (const paint of this.listeners) paint(); }
    signal() { return AbortSignal.any([this.abort.signal, AbortSignal.timeout(20000)]); }
    async load(url) {
        if (this.pending.has(url) || this.abort.signal.aborted) return;
        this.pending.add(url);
        this.catalogs.set(url, { status: 'Loading…', modules: [] });
        this.notify();
        try {
            const modules = await loadModuleCatalog(url, this.signal());
            this.catalogs.set(url, { status: `${modules.length} modules`, modules });
        } catch (error) {
            this.catalogs.set(url, { status: error.message, modules: [], error: true });
        } finally { this.pending.delete(url); if (!this.abort.signal.aborted) this.notify(); }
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
    rows() {
        return [
            ...BUNDLED_MODULES.map(entry => ({ ...entry, origin: 'Bundled with Grid' })),
            ...this.registries().flatMap(url => this.catalogs.get(url)?.modules || []),
            ...this.discovered
        ];
    }
    render(pane) {
        const root = element('section', 'cyb-hub');
        const intro = element('header', 'cyb-hub-intro');
        intro.append(element('h3', '', 'Module Hub'), element('p', 'cyb-mod-hint',
            'Browse modules from Grid and your registries. Review source before installing.'));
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
                const isInstalled = entry.id && installed.has(entry.id);
                const action = button(isInstalled ? 'Installed' : this.pending.has(entry.url || entry.repository) ? 'Reading…' : 'Review & install', async () => {
                    const key = entry.url || entry.repository;
                    if (this.abort.signal.aborted || this.pending.has(key) || (entry.id && (this.grid.modules.getInstalled?.() || []).some(item => item.id === entry.id))) return;
                    this.pending.add(key); this.message = ''; paint();
                    try { await this.review(entry, this.signal()); }
                    catch (error) { this.message = `Review failed: ${error.message}`; }
                    finally { this.pending.delete(key); if (!this.abort.signal.aborted) this.notify(); }
                });
                action.disabled = !!isInstalled || this.pending.has(entry.url || entry.repository);
                row.append(moduleIcon, info, action); list.append(row);
            }
            if (!rows.length) list.append(element('p', 'cyb-mod-hint', 'No modules match your search. Try another name or registry.'));
        };
        let wasConnected = false;
        const paint = () => {
            if (wasConnected && !root.isConnected) { this.listeners.delete(paint); return; }
            wasConnected ||= root.isConnected;
            discover.disabled = this.pending.has('github');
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
        for (const url of this.registries()) if (!this.catalogs.has(url)) void this.load(url);
    }
}
