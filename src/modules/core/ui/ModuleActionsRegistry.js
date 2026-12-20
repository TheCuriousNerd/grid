// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { isGridIconToken } from './icons/GridIcon.js';

const CORE_UI_OWNER = 'core.ui';
const ACTION_ID_RE = /^[a-z0-9](?:[a-z0-9._:-]{0,127})$/;

// Hard per-owner bound, enforced at registration rather than trimmed at
// render: a menu that silently dropped the overflow would leave those
// actions with no entry point at all. The row menu is a launcher, not a
// command palette.
export const MAX_ACTIONS_PER_OWNER = 12;

function cleanText(value, fallback = '', maxLength = 240) {
    const text = String(value ?? fallback).trim();
    return text.slice(0, maxLength);
}

function cleanIcon(value, fallback = 'grid:sparkles') {
    const raw = String(value ?? fallback).trim();
    if (isGridIconToken(raw)) return raw;
    if (raw.startsWith('grid:')) return fallback;
    return cleanText(raw, fallback, 12) || fallback;
}

export function isModuleActionId(value) {
    return typeof value === 'string' && ACTION_ID_RE.test(value);
}

function normalizeAction(action, owner) {
    if (!action || typeof action !== 'object') {
        throw new TypeError('Module actions require an action definition object');
    }

    const id = action.id;
    if (!isModuleActionId(id)) {
        throw new TypeError(
            "Module action ids must be lowercase letters, numbers, '.', '_', ':', or '-'"
        );
    }

    const label = cleanText(action.label, '', 120);
    if (!label) throw new TypeError(`Module action '${id}' requires a label`);

    if (typeof action.run !== 'function') {
        throw new TypeError(`Module action '${id}' requires a run() function`);
    }

    const order = Number(action.order);
    return Object.freeze({
        id,
        label,
        description: cleanText(action.description, '', 300),
        icon: cleanIcon(action.icon),
        order: Number.isFinite(order) ? order : 1000,
        primary: action.primary === true,
        run: action.run,
        owner
    });
}

/**
 * Owner-aware registry for module launcher actions.
 *
 * The Cyberdeck's Modules tab is where a module is managed, so it is also
 * where the module's own entry points live: the top action becomes a launch
 * button on the module's row, and every action appears in the row's
 * right-click menu. A module registers "open my main window" here (marked
 * `primary`) plus whatever other commands deserve a menu entry.
 *
 * There are no built-in actions: every entry is foreign, so all of them are
 * carried across a core.ui hot reload and removed when their owning module
 * unloads. Actions attach to their owner's row only — a module cannot put
 * entries on another module's row.
 *
 * Definitions stay runtime-local. Nothing here is serialized into window
 * params or entity data, so a placed deck never persists an action closure.
 */
export class ModuleActionsRegistry {
    constructor(grid) {
        this.grid = grid;
        this.actions = new Map();
        this._onModuleUnloaded = null;
    }

    init(previousActions = null) {
        this.actions.clear();

        // Foreign modules do not re-register when core.ui alone reloads, so
        // their actions have to survive the swap or the row buttons silently
        // vanish until their own module is reloaded. The per-owner bound is
        // re-checked so carried state can never smuggle in more than a fresh
        // registration pass would accept.
        const perOwner = new Map();
        for (const [id, entry] of previousActions || []) {
            if (!entry?.action || !entry.owner || entry.owner === CORE_UI_OWNER) continue;
            if (!isModuleActionId(id) || this.actions.has(id)) continue;
            const count = perOwner.get(entry.owner) || 0;
            if (count >= MAX_ACTIONS_PER_OWNER) continue;
            perOwner.set(entry.owner, count + 1);
            this.actions.set(id, entry);
        }

        this._onModuleUnloaded = ({ id }) => this.purgeByOwner(id);
        this.grid.modules.on?.('module:unloaded', this._onModuleUnloaded);
    }

    destroy() {
        if (this._onModuleUnloaded) {
            this.grid.modules.off?.('module:unloaded', this._onModuleUnloaded);
            this._onModuleUnloaded = null;
        }
        this.actions.clear();
    }

    captureState() {
        return new Map([...this.actions].filter(([, entry]) =>
            entry.owner && entry.owner !== CORE_UI_OWNER
        ));
    }

    registerAction(action, { owner = null, replace = false } = {}) {
        if (
            typeof owner !== 'string'
            || !owner
            || owner.length > 128
            || owner.trim() !== owner
        ) {
            throw new TypeError('Module action registrations require an exact owner module id of at most 128 characters');
        }
        if (owner === CORE_UI_OWNER) {
            throw new TypeError(`Module action owner '${CORE_UI_OWNER}' is reserved`);
        }

        const normalized = normalizeAction(action, owner);
        if (!normalized.id.startsWith(`${owner}:`)) {
            console.warn(
                `[ModuleActions] Action '${normalized.id}' is not namespaced to its owner; ` +
                `prefer '${owner}:${normalized.id}'`
            );
        }

        const existing = this.actions.get(normalized.id);
        if (existing && existing.owner !== owner && !replace) {
            console.warn(
                `[ModuleActions] Action '${normalized.id}' is already registered by '${existing.owner}'; ` +
                `registration by '${owner}' refused (pass replace:true to override)`
            );
            return null;
        }

        // Refused up front rather than trimmed at render, so a module author
        // hears about the bound instead of shipping an unreachable action.
        // Replacing one's own id does not grow the count and stays allowed.
        if (!(existing && existing.owner === owner)) {
            const count = [...this.actions.values()]
                .filter((entry) => entry.owner === owner).length;
            if (count >= MAX_ACTIONS_PER_OWNER) {
                console.warn(
                    `[ModuleActions] '${owner}' already has ${MAX_ACTIONS_PER_OWNER} actions; ` +
                    `registration of '${normalized.id}' refused`
                );
                return null;
            }
        }

        const entry = { action: normalized, owner };
        this.actions.set(normalized.id, entry);
        this._emitChanged(existing ? 'replaced' : 'registered', entry);

        // Token-aware and reload-safe: an old disposer cannot remove a newer
        // replacement, and a core.ui swap redirects cleanup to the live registry.
        return () => {
            const registry = this.grid.modules.get('core.ui')?.moduleActionsRegistry || this;
            if (registry.actions.get(normalized.id) === entry) {
                registry.unregisterAction(normalized.id);
            }
        };
    }

    unregisterAction(id) {
        const entry = this.actions.get(id);
        if (!entry) return false;
        this.actions.delete(id);
        this._emitChanged('unregistered', entry);
        return true;
    }

    purgeByOwner(owner) {
        if (!owner || owner === CORE_UI_OWNER) return;
        for (const [id, entry] of [...this.actions]) {
            if (entry.owner === owner) this.unregisterAction(id);
        }
    }

    getAction(id) {
        return this.actions.get(id)?.action || null;
    }

    listActions() {
        return [...this.actions.values()]
            .map((entry) => entry.action)
            .sort((a, b) =>
                (b.primary === true) - (a.primary === true)
                || a.order - b.order
                || a.label.localeCompare(b.label));
    }

    listSummaries() {
        return this.listActions().map(({ id, label, description, icon, order, primary, owner }) => ({
            id, label, description, icon, order, primary, owner
        }));
    }

    // A handler runs from a Cyberdeck click, so a throw here must not take
    // the deck's own listener down with it. The action closes over its own
    // module-scoped grid; it receives no context and nothing of core.ui's.
    // Returns false when the action is gone or its owner is not ACTIVE right
    // now (a paused module keeps its registrations but must not run).
    runAction(id) {
        const entry = this.actions.get(id);
        if (!entry) return false;
        if (this.grid.modules.getState?.(entry.owner) !== 'active') return false;
        try {
            const result = entry.action.run();
            Promise.resolve(result).catch((error) => this._reportFailure(entry, error));
        } catch (error) {
            this._reportFailure(entry, error);
        }
        return true;
    }

    _reportFailure(entry, error) {
        console.error(`[ModuleActions] Action '${entry.action.id}' failed:`, error);
        this.grid.modules.get('core.ui')?.api?.showNotification?.(
            `${entry.action.label} failed: ${error?.message || error}`, 5000);
    }

    _emitChanged(type, entry) {
        this.grid.modules.emit?.('module-actions:changed', {
            type,
            id: entry.action.id,
            owner: entry.owner
        });
    }
}
