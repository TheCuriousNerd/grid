// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { HELP_PAGES } from './HelpContent.js';
import { isGridIconToken } from './icons/GridIcon.js';

const CORE_HELP_OWNER = 'core.ui';
const HELP_PAGE_ID_RE = /^[a-z0-9](?:[a-z0-9._:-]{0,127})$/;

function cleanText(value, fallback = '', maxLength = 240) {
    const text = String(value ?? fallback).trim();
    return text.slice(0, maxLength);
}

function cleanIcon(value, fallback = 'grid:book') {
    const raw = String(value ?? fallback).trim();
    if (isGridIconToken(raw)) return raw;
    if (raw.startsWith('grid:')) return fallback;
    return cleanText(raw, fallback, 12) || fallback;
}

function normalizeKeywords(value) {
    if (!Array.isArray(value)) return [];
    return [...new Set(value
        .map((keyword) => cleanText(keyword, '', 80).toLowerCase())
        .filter(Boolean))]
        .slice(0, 64);
}

function normalizeRelated(value, pageId) {
    if (!Array.isArray(value)) return [];
    const related = [];
    for (const id of value.slice(0, 24)) {
        if (!isHelpPageId(id) || id === 'home') {
            throw new TypeError(`Help page '${pageId}' has an invalid related page id`);
        }
        if (id !== pageId && !related.includes(id)) related.push(id);
    }
    return related;
}

export function isHelpPageId(value) {
    return typeof value === 'string' && HELP_PAGE_ID_RE.test(value);
}

function normalizePage(page, owner) {
    if (!page || typeof page !== 'object') {
        throw new TypeError('Help pages require a page definition object');
    }

    const id = page.id;
    if (!isHelpPageId(id) || id === 'home') {
        throw new TypeError(
            "Help page ids must be lowercase letters, numbers, '.', '_', ':', or '-' (and 'home' is reserved)"
        );
    }

    const title = cleanText(page.title, '', 120);
    if (!title) throw new TypeError(`Help page '${id}' requires a title`);

    const hasHtml = typeof page.html === 'string';
    const hasBuilder = typeof page.build === 'function';
    if (hasHtml === hasBuilder) {
        throw new TypeError(`Help page '${id}' must define exactly one of html or build`);
    }

    const order = Number(page.order);
    return Object.freeze({
        id,
        title,
        icon: cleanIcon(page.icon),
        blurb: cleanText(page.blurb, '', 300),
        section: cleanText(page.section, owner === CORE_HELP_OWNER ? 'More' : 'Extensions', 80)
            || (owner === CORE_HELP_OWNER ? 'More' : 'Extensions'),
        order: Number.isFinite(order) ? order : 1000,
        listed: page.listed !== false,
        keywords: Object.freeze(normalizeKeywords(page.keywords)),
        related: Object.freeze(normalizeRelated(page.related, id)),
        searchText: cleanText(page.searchText, '', 12000),
        html: hasHtml ? page.html : null,
        build: hasBuilder ? page.build : null,
        // Topic association is presentation metadata, separate from lifecycle ownership.
        moduleIds: Object.freeze(owner === CORE_HELP_OWNER ? [...(page.moduleIds || [])] : [owner]),
        owner
    });
}

/**
 * Owner-aware registry for the Help manual.
 *
 * Built-in pages are recreated with core.ui. Foreign entries are carried across
 * a core.ui hot reload and removed when their owner unloads. Definitions stay
 * runtime-local; only stable page ids are ever written into Help window params.
 */
export class HelpRegistry {
    constructor(grid) {
        this.grid = grid;
        this.pages = new Map();
        this._onModuleUnloaded = null;
    }

    init(previousPages = null) {
        this.pages.clear();

        for (const page of HELP_PAGES) {
            // Core builders may use core.ui's scoped grid. External builders do
            // not receive it: they close over their own scoped grid instead.
            const definition = page.build
                ? { ...page, build: (context) => page.build(this.grid, context) }
                : page;
            const normalized = normalizePage(definition, CORE_HELP_OWNER);
            this.pages.set(normalized.id, { page: normalized, owner: CORE_HELP_OWNER });
        }

        for (const [id, entry] of previousPages || []) {
            if (!entry?.page || !entry.owner || entry.owner === CORE_HELP_OWNER) continue;
            if (!isHelpPageId(id) || id === 'home' || this.pages.has(id)) continue;
            this.pages.set(id, entry);
        }

        this._onModuleUnloaded = ({ id }) => this.purgeByOwner(id);
        this.grid.modules.on?.('module:unloaded', this._onModuleUnloaded);
    }

    destroy() {
        if (this._onModuleUnloaded) {
            this.grid.modules.off?.('module:unloaded', this._onModuleUnloaded);
            this._onModuleUnloaded = null;
        }
        this.pages.clear();
    }

    captureState() {
        return new Map([...this.pages].filter(([, entry]) =>
            entry.owner && entry.owner !== CORE_HELP_OWNER
        ));
    }

    registerPage(page, { owner = null, replace = false } = {}) {
        if (
            typeof owner !== 'string'
            || !owner
            || owner.length > 128
            || owner.trim() !== owner
        ) {
            throw new TypeError('Help page registrations require an exact owner module id of at most 128 characters');
        }
        if (owner === CORE_HELP_OWNER) {
            throw new TypeError(`Help page owner '${CORE_HELP_OWNER}' is reserved for built-in pages`);
        }

        const normalized = normalizePage(page, owner);
        if (owner !== CORE_HELP_OWNER && !normalized.id.startsWith(`${owner}:`)) {
            console.warn(
                `[Help] Page '${normalized.id}' is not namespaced to its owner; ` +
                `prefer '${owner}:${normalized.id}'`
            );
        }

        const existing = this.pages.get(normalized.id);
        if (existing?.owner === CORE_HELP_OWNER) {
            console.warn(`[Help] Built-in page '${normalized.id}' cannot be replaced by '${owner}'`);
            return null;
        }
        if (existing && existing.owner !== owner && !replace) {
            console.warn(
                `[Help] Page '${normalized.id}' is already registered by '${existing.owner}'; ` +
                `registration by '${owner}' refused (pass replace:true to override)`
            );
            return null;
        }

        const entry = { page: normalized, owner };
        this.pages.set(normalized.id, entry);
        this._emitChanged(existing ? 'replaced' : 'registered', entry);

        // Token-aware and reload-safe: an old disposer cannot remove a newer
        // replacement, and a core.ui swap redirects cleanup to the live registry.
        return () => {
            const registry = this.grid.modules.get('core.ui')?.helpRegistry || this;
            if (registry.pages.get(normalized.id) === entry) {
                registry.unregisterPage(normalized.id);
            }
        };
    }

    unregisterPage(id) {
        const entry = this.pages.get(id);
        if (!entry || entry.owner === CORE_HELP_OWNER) return false;
        this.pages.delete(id);
        this._emitChanged('unregistered', entry);
        return true;
    }

    purgeByOwner(owner) {
        if (!owner || owner === CORE_HELP_OWNER) return;
        for (const [id, entry] of [...this.pages]) {
            if (entry.owner === owner) this.unregisterPage(id);
        }
    }

    getPage(id) {
        return this.pages.get(id)?.page || null;
    }

    listPages() {
        return [...this.pages.values()]
            .map((entry) => entry.page)
            .sort((a, b) => a.order - b.order || a.title.localeCompare(b.title));
    }

    listSummaries() {
        return this.listPages().map(({ id, title, icon, blurb, section, order, listed, keywords, related, moduleIds, owner }) => ({
            id, title, icon, blurb, section, order, listed,
            keywords: [...keywords],
            related: [...related],
            moduleIds: [...moduleIds],
            owner
        }));
    }

    _emitChanged(type, entry) {
        this.grid.modules.emit?.('help:pages-changed', {
            type,
            id: entry.page.id,
            owner: entry.owner
        });
    }
}
