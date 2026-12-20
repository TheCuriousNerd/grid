// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Named extension points ("hooks") that modules can plug into without
// patching each other. Unlike bus events (fire-and-forget notifications),
// hooks are interception points: handlers run in priority order and can
// transform a value (filter), claim a result (first), or veto an action.
//
// Every registration is tagged with the owning module id so the manager
// can drop a module's hooks wholesale when it unloads — third-party code
// can never leave stale handlers behind.
export class HookRegistry {
    constructor() {
        this.hooks = new Map(); // name -> Array<{ fn, priority, owner }>
    }

    // Register a handler. Higher priority runs first; equal priorities run
    // in registration order. Returns an unregister function.
    register(name, fn, { priority = 0, owner = null } = {}) {
        if (typeof fn !== 'function') {
            throw new Error(`Hook handler for '${name}' must be a function`);
        }
        if (!this.hooks.has(name)) {
            this.hooks.set(name, []);
        }
        const entry = { fn, priority, owner };
        const list = this.hooks.get(name);

        // Insert after the last entry with priority >= ours.
        let index = list.length;
        while (index > 0 && list[index - 1].priority < priority) index--;
        list.splice(index, 0, entry);

        return () => this._remove(name, entry);
    }

    _remove(name, entry) {
        const list = this.hooks.get(name);
        if (!list) return;
        const i = list.indexOf(entry);
        if (i !== -1) list.splice(i, 1);
        if (list.length === 0) this.hooks.delete(name);
    }

    // Drop every registration owned by a module (called on unload).
    unregisterOwner(owner) {
        for (const [name, list] of this.hooks) {
            const kept = list.filter((entry) => entry.owner !== owner);
            if (kept.length === 0) {
                this.hooks.delete(name);
            } else if (kept.length !== list.length) {
                this.hooks.set(name, kept);
            }
        }
    }

    has(name) {
        return this.hooks.has(name);
    }

    getHandlers(name) {
        return this.hooks.get(name) || [];
    }

    // Notify: run every handler with the same payload. Errors are isolated
    // per handler so one broken module can't block the others.
    async run(name, payload) {
        for (const entry of [...this.getHandlers(name)]) {
            try {
                await entry.fn(payload);
            } catch (e) {
                console.error(`[Hooks] Error in '${name}' handler${entry.owner ? ` (${entry.owner})` : ''}:`, e);
            }
        }
    }

    // Transform: each handler receives the previous handler's return value
    // and may return a replacement. Returning undefined keeps the current
    // value; returning null vetoes (stops the chain and yields null).
    async filter(name, value, ...args) {
        let current = value;
        for (const entry of [...this.getHandlers(name)]) {
            try {
                const result = await entry.fn(current, ...args);
                if (result === null) return null;
                if (result !== undefined) current = result;
            } catch (e) {
                console.error(`[Hooks] Error in '${name}' filter${entry.owner ? ` (${entry.owner})` : ''}:`, e);
            }
        }
        return current;
    }

    // Claim: handlers run in priority order until one returns a value
    // other than undefined; that value wins.
    async first(name, ...args) {
        for (const entry of [...this.getHandlers(name)]) {
            try {
                const result = await entry.fn(...args);
                if (result !== undefined) return result;
            } catch (e) {
                console.error(`[Hooks] Error in '${name}' handler${entry.owner ? ` (${entry.owner})` : ''}:`, e);
            }
        }
        return undefined;
    }
}

// Per-module view of the registry: registrations are automatically tagged
// with the module id, and dropped when its context is disposed.
export class ScopedHooks {
    constructor(registry, owner) {
        this._registry = registry;
        this._owner = owner;
    }

    register(name, fn, options = {}) {
        return this._registry.register(name, fn, { ...options, owner: this._owner });
    }

    // Invocations are not scoped — any module may run a hook point it owns.
    run(name, payload) {
        return this._registry.run(name, payload);
    }

    filter(name, value, ...args) {
        return this._registry.filter(name, value, ...args);
    }

    first(name, ...args) {
        return this._registry.first(name, ...args);
    }

    has(name) {
        return this._registry.has(name);
    }
}
