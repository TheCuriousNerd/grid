// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { isGridIconToken } from './icons/GridIcon.js';

const CORE_SETTINGS_OWNER = 'core.ui';
const SECTION_ID_RE = /^[a-z0-9](?:[a-z0-9._:-]{0,127})$/;

function cleanText(value, fallback = '', maxLength = 240) {
    const text = String(value ?? fallback).trim();
    return text.slice(0, maxLength);
}

function cleanIcon(value, fallback = 'grid:settings') {
    const raw = String(value ?? fallback).trim();
    if (isGridIconToken(raw)) return raw;
    if (raw.startsWith('grid:')) return fallback;
    return cleanText(raw, fallback, 12) || fallback;
}

export function isSettingsSectionId(value) {
    return typeof value === 'string' && SECTION_ID_RE.test(value);
}

function normalizeSection(section, owner) {
    if (!section || typeof section !== 'object') {
        throw new TypeError('Settings sections require a section definition object');
    }

    const id = section.id;
    if (!isSettingsSectionId(id)) {
        throw new TypeError(
            "Settings section ids must be lowercase letters, numbers, '.', '_', ':', or '-'"
        );
    }

    const label = cleanText(section.label, '', 120);
    if (!label) throw new TypeError(`Settings section '${id}' requires a label`);

    if (typeof section.render !== 'function') {
        throw new TypeError(`Settings section '${id}' requires a render(container, context) function`);
    }

    const order = Number(section.order);
    return Object.freeze({
        id,
        label,
        description: cleanText(section.description, '', 300),
        icon: cleanIcon(section.icon),
        order: Number.isFinite(order) ? order : 1000,
        // Utility sections can opt into a dedicated Cyberdeck page instead of
        // Settings → Module Settings, regardless of which module owns them.
        system: section.system === true,
        data: section.data === true,
        render: section.render,
        owner
    });
}

/**
 * Owner-aware registry for module-contributed settings.
 *
 * The Cyberdeck's Settings → Module Settings sub-tab is the default surface
 * for module-contributed preferences. Utility sections registered with
 * `system: true` or `data: true` render in the matching top-level deck page
 * instead, including sections owned by non-core modules. There are
 * no built-in sections: every entry is foreign, so all of them are carried
 * across a core.ui hot reload and removed when their owning module unloads.
 *
 * Definitions stay runtime-local. Only the sub-tab id is ever written into
 * Cyberdeck window params, so a placed deck never serializes a module's DOM
 * builder.
 */
export class SettingsRegistry {
    constructor(grid) {
        this.grid = grid;
        this.sections = new Map();
        this._onModuleUnloaded = null;
    }

    init(previousSections = null) {
        this.sections.clear();

        // Foreign modules do not re-register when core.ui alone reloads, so
        // their sections have to survive the swap or they silently vanish
        // until their own module is reloaded.
        for (const [id, entry] of previousSections || []) {
            if (!entry?.section || !entry.owner || entry.owner === CORE_SETTINGS_OWNER) continue;
            if (!isSettingsSectionId(id) || this.sections.has(id)) continue;
            this.sections.set(id, entry);
        }

        this._onModuleUnloaded = ({ id }) => this.purgeByOwner(id);
        this.grid.modules.on?.('module:unloaded', this._onModuleUnloaded);
    }

    destroy() {
        if (this._onModuleUnloaded) {
            this.grid.modules.off?.('module:unloaded', this._onModuleUnloaded);
            this._onModuleUnloaded = null;
        }
        this.sections.clear();
    }

    captureState() {
        return new Map([...this.sections].filter(([, entry]) =>
            entry.owner && entry.owner !== CORE_SETTINGS_OWNER
        ));
    }

    registerSection(section, { owner = null, replace = false } = {}) {
        if (
            typeof owner !== 'string'
            || !owner
            || owner.length > 128
            || owner.trim() !== owner
        ) {
            throw new TypeError('Settings section registrations require an exact owner module id of at most 128 characters');
        }
        if (owner === CORE_SETTINGS_OWNER) {
            throw new TypeError(`Settings section owner '${CORE_SETTINGS_OWNER}' is reserved`);
        }

        const normalized = normalizeSection(section, owner);
        if (!normalized.id.startsWith(`${owner}:`)) {
            console.warn(
                `[Settings] Section '${normalized.id}' is not namespaced to its owner; ` +
                `prefer '${owner}:${normalized.id}'`
            );
        }

        const existing = this.sections.get(normalized.id);
        if (existing && existing.owner !== owner && !replace) {
            console.warn(
                `[Settings] Section '${normalized.id}' is already registered by '${existing.owner}'; ` +
                `registration by '${owner}' refused (pass replace:true to override)`
            );
            return null;
        }

        const entry = { section: normalized, owner };
        this.sections.set(normalized.id, entry);
        this._emitChanged(existing ? 'replaced' : 'registered', entry);

        // Token-aware and reload-safe: an old disposer cannot remove a newer
        // replacement, and a core.ui swap redirects cleanup to the live registry.
        return () => {
            const registry = this.grid.modules.get('core.ui')?.settingsRegistry || this;
            if (registry.sections.get(normalized.id) === entry) {
                registry.unregisterSection(normalized.id);
            }
        };
    }

    unregisterSection(id) {
        const entry = this.sections.get(id);
        if (!entry) return false;
        this.sections.delete(id);
        this._emitChanged('unregistered', entry);
        return true;
    }

    purgeByOwner(owner) {
        if (!owner || owner === CORE_SETTINGS_OWNER) return;
        for (const [id, entry] of [...this.sections]) {
            if (entry.owner === owner) this.unregisterSection(id);
        }
    }

    getSection(id) {
        return this.sections.get(id)?.section || null;
    }

    listSections() {
        return [...this.sections.values()]
            .map((entry) => entry.section)
            .sort((a, b) => a.order - b.order || a.label.localeCompare(b.label));
    }

    listSummaries() {
        return this.listSections().map(({ id, label, description, icon, order, system, data, owner }) => ({
            id, label, description, icon, order, system, data, owner
        }));
    }

    // A module's builder runs inside the deck's render pass, so a throw here
    // would take the whole Settings pane down with it. Failures are contained
    // to the offending section and reported in place.
    //
    // The context is deliberately narrow and never carries core.ui's scoped
    // grid — same rule as HelpRegistry's foreign page builders. A section
    // closes over its own module-scoped grid, so anything it registers or
    // stores stays attributed to its own owner.
    //
    // Returns the section's own teardown, if it returned one. The pane is
    // rebuilt on every deck refresh, so a section that subscribes or polls
    // needs somewhere to give the subscription back or it accumulates one
    // copy per render.
    renderSection(id, container, context = {}) {
        const section = this.getSection(id);
        if (!section) return null;
        try {
            const result = section.render(container, { ...context });
            const dispose = typeof result === 'function' ? result
                : typeof result?.dispose === 'function' ? () => result.dispose()
                    : null;
            if (!dispose) return null;
            return () => {
                try {
                    dispose();
                } catch (error) {
                    console.error(`[Settings] Section '${id}' failed to dispose:`, error);
                }
            };
        } catch (error) {
            console.error(`[Settings] Section '${id}' failed to render:`, error);
            container.textContent = `${section.label} could not be displayed: ${error?.message || error}`;
            return null;
        }
    }

    _emitChanged(type, entry) {
        this.grid.modules.emit?.('settings:sections-changed', {
            type,
            id: entry.section.id,
            owner: entry.owner
        });
    }
}
