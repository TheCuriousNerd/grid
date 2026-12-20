// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
const ENTRY_ID_RE = /^[a-z0-9](?:[a-z0-9._:-]{0,127})$/;

function cleanText(value, fallback = '', maxLength = 500) {
    const text = String(value ?? fallback).trim();
    return text.slice(0, maxLength);
}

function normalizeEntry(entry, owner) {
    if (!entry || typeof entry !== 'object') {
        throw new TypeError('Legacy migrations require an entry definition object');
    }
    const id = entry.id;
    if (typeof id !== 'string' || !ENTRY_ID_RE.test(id)) {
        throw new TypeError(
            "Legacy migration ids must be lowercase letters, numbers, '.', '_', ':', or '-'"
        );
    }
    const title = cleanText(entry.title, '', 120);
    if (!title) throw new TypeError(`Legacy migration '${id}' requires a title`);
    if (typeof entry.detect !== 'function') {
        throw new TypeError(`Legacy migration '${id}' requires a detect({ grid, signal }) function`);
    }
    if (entry.migrate !== undefined && typeof entry.migrate !== 'function') {
        throw new TypeError(`Legacy migration '${id}' migrate must be a function when present`);
    }
    return Object.freeze({
        id,
        title,
        description: cleanText(entry.description, '', 1000),
        // What deprecated support can be deleted from the codebase once this
        // migration reports clean everywhere. Prose for the maintainer, shown
        // by `legacy list`.
        endOfSupport: cleanText(entry.endOfSupport, '', 1000),
        detect: entry.detect,
        migrate: entry.migrate || null,
        owner
    });
}

/**
 * Owner-aware registry of known legacy formats and their migrations.
 *
 * Each entry names one deprecated thing Grid still supports (an old
 * localStorage layout, a stale record shape, a compatibility id), knows how
 * to detect whether this install still carries it, and — when a safe
 * conversion exists — how to migrate it to the modern form. Entries without
 * a migrate function are report-only: they surface legacy state that needs a
 * user decision (for example securing a plaintext identity needs a password)
 * or a future versioned migration.
 *
 * The point of the registry is retiring compat code: once an entry reports
 * clean across installs, the `endOfSupport` note says which fallback path can
 * be deleted. Other modules may register their own entries; registrations
 * are purged when their owner unloads and carried across a core.legacy hot
 * reload, mirroring the settings/help registries.
 */
export class LegacyManager {
    constructor(grid, ctx) {
        this.grid = grid;
        this.ctx = ctx;
        this.entries = new Map();
        this.lastScan = new Map(); // id -> { present, detail, error, scannedAt }
        this._busy = false;
        this._onModuleUnloaded = null;
    }

    init(previousState = null) {
        for (const [id, entry] of previousState?.entries || []) {
            if (!entry?.owner || entry.owner === this.grid.moduleId) continue;
            if (!ENTRY_ID_RE.test(id) || this.entries.has(id)) continue;
            this.entries.set(id, entry);
        }
        for (const [id, result] of previousState?.lastScan || []) {
            this.lastScan.set(id, result);
        }
        this._onModuleUnloaded = ({ id }) => this.purgeByOwner(id);
        this.grid.modules.on('module:unloaded', this._onModuleUnloaded);
    }

    destroy() {
        // The bus listener is context-tracked (grid.modules.on); nothing to
        // remove by hand. Clearing keeps a dead instance inert.
        this.entries.clear();
        this.lastScan.clear();
    }

    captureState() {
        return {
            entries: new Map([...this.entries].filter(([, entry]) =>
                entry.owner && entry.owner !== this.grid.moduleId
            )),
            lastScan: new Map(this.lastScan)
        };
    }

    register(entry, { owner = null, replace = false } = {}) {
        if (typeof owner !== 'string' || !owner || owner.length > 128 || owner.trim() !== owner) {
            throw new TypeError('Legacy migration registrations require an exact owner module id of at most 128 characters');
        }
        const normalized = normalizeEntry(entry, owner);
        if (!normalized.id.startsWith(`${owner}:`)) {
            console.warn(
                `[Legacy] Migration '${normalized.id}' is not namespaced to its owner; ` +
                `prefer '${owner}:${normalized.id}'`
            );
        }
        const existing = this.entries.get(normalized.id);
        if (existing && existing.owner !== owner && !replace) {
            console.warn(
                `[Legacy] Migration '${normalized.id}' is already registered by '${existing.owner}'; ` +
                `registration by '${owner}' refused (pass replace:true to override)`
            );
            return null;
        }
        this.entries.set(normalized.id, normalized);
        this._emitChanged(existing ? 'replaced' : 'registered', normalized);
        // Token-aware and reload-safe, mirroring the settings registry: an
        // old disposer cannot remove a newer replacement, and a core.legacy
        // swap redirects cleanup to the live registry.
        return () => {
            const manager = this.grid.modules.get('core.legacy')?.manager || this;
            if (manager.entries.get(normalized.id) === normalized) {
                manager.unregister(normalized.id);
            }
        };
    }

    unregister(id) {
        const entry = this.entries.get(id);
        if (!entry) return false;
        this.entries.delete(id);
        this.lastScan.delete(id);
        this._emitChanged('unregistered', entry);
        return true;
    }

    purgeByOwner(owner) {
        if (!owner || owner === this.grid.moduleId) return;
        for (const [id, entry] of [...this.entries]) {
            if (entry.owner === owner) this.unregister(id);
        }
    }

    list() {
        return [...this.entries.values()].map((entry) => ({
            id: entry.id,
            title: entry.title,
            description: entry.description,
            endOfSupport: entry.endOfSupport,
            owner: entry.owner,
            actionable: !!entry.migrate,
            lastResult: this.lastScan.get(entry.id) || null
        }));
    }

    _tools() {
        return { grid: this.grid, signal: this.ctx.signal };
    }

    async _detect(entry) {
        try {
            const raw = await entry.detect(this._tools());
            const result = {
                present: raw?.present === true,
                detail: cleanText(raw?.detail, '', 1000) || null,
                error: null,
                scannedAt: new Date().toISOString()
            };
            this.lastScan.set(entry.id, result);
            return result;
        } catch (error) {
            const result = {
                present: null,
                detail: null,
                error: cleanText(error?.message || error, 'detect failed', 500),
                scannedAt: new Date().toISOString()
            };
            this.lastScan.set(entry.id, result);
            return result;
        }
    }

    // Detect every registered entry. A throwing detect is contained to that
    // entry; the scan itself always completes.
    async scan() {
        const results = [];
        for (const entry of [...this.entries.values()]) {
            if (this.ctx.signal.aborted) break;
            const result = await this._detect(entry);
            results.push({
                id: entry.id,
                title: entry.title,
                actionable: !!entry.migrate,
                ...result
            });
        }
        this._emitChanged('scanned', null);
        return results;
    }

    // Run one migration: re-detect first (stale scan results must not drive a
    // write), migrate, then detect again so the report shows whether the
    // legacy form is really gone.
    async migrate(id) {
        const entry = this.entries.get(id);
        if (!entry) return { id, ok: false, skipped: 'unknown' };
        if (this._busy) return { id: entry.id, ok: false, skipped: 'busy' };
        this._busy = true;
        try {
            const before = await this._detect(entry);
            if (before.error) return { id: entry.id, ok: false, skipped: 'detect-failed', detail: before.error };
            if (!before.present) return { id: entry.id, ok: true, skipped: 'not-present' };
            if (!entry.migrate) {
                return { id: entry.id, ok: false, skipped: 'report-only', detail: before.detail };
            }
            let outcome;
            try {
                outcome = await entry.migrate(this._tools());
            } catch (error) {
                return {
                    id: entry.id,
                    ok: false,
                    detail: cleanText(error?.message || error, 'migration failed', 500)
                };
            }
            const after = await this._detect(entry);
            this._emitChanged('migrated', entry);
            return {
                id: entry.id,
                ok: outcome?.migrated !== false,
                detail: cleanText(outcome?.detail, '', 1000) || null,
                stillPresent: after.present === true
            };
        } finally {
            this._busy = false;
        }
    }

    // Run every actionable migration, one at a time. Report-only entries are
    // listed as skipped so the caller sees the full picture.
    async migrateAll() {
        const reports = [];
        for (const entry of [...this.entries.values()]) {
            if (this.ctx.signal.aborted) break;
            if (!entry.migrate) {
                const result = await this._detect(entry);
                reports.push({
                    id: entry.id,
                    ok: result.present !== true,
                    skipped: 'report-only',
                    detail: result.detail || result.error
                });
                continue;
            }
            reports.push(await this.migrate(entry.id));
        }
        return reports;
    }

    _emitChanged(type, entry) {
        this.grid.modules.emit?.('legacy:changed', {
            type,
            id: entry?.id || null,
            owner: entry?.owner || null
        });
    }
}
