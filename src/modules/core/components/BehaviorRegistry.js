// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
/**
 * Registry for trusted, installed behavior implementations.
 *
 * Script assets are deliberately not loaded here. GRID does not currently
 * provide a capability sandbox for arbitrary object code, so only behavior
 * types registered by already-trusted core/plugin modules can execute.
 */
export class BehaviorRegistry {
    constructor(previousDefinitions = null) {
        this.definitions = previousDefinitions instanceof Map
            ? previousDefinitions
            : new Map();
    }

    register(definition, { owner = null, replace = false } = {}) {
        if (!definition || typeof definition !== 'object' || Array.isArray(definition)) {
            throw new Error('Behavior definition must be an object');
        }
        const type = typeof definition.type === 'string' ? definition.type.trim() : '';
        if (!type) throw new Error('Behavior definition requires a type identifier');

        const existing = this.definitions.get(type);
        if (existing && !replace && existing.owner !== owner) {
            console.warn(
                `[Components] Behavior '${type}' is already registered by ` +
                `'${existing.owner || 'unknown'}'; registration refused`
            );
            return null;
        }

        const entry = {
            owner,
            definition: {
                displayName: type,
                description: '',
                targets: ['object', 'space'],
                defaultProperties: {},
                propertySchema: {},
                needsUpdate: false,
                ...definition,
                type
            }
        };
        this.definitions.set(type, entry);
        return () => {
            if (this.definitions.get(type) !== entry) return false;
            this.definitions.delete(type);
            return true;
        };
    }

    unregister(type, owner = undefined) {
        const existing = this.definitions.get(type);
        if (!existing) return false;
        if (owner !== undefined && existing.owner !== owner) return false;
        this.definitions.delete(type);
        return true;
    }

    purgeByOwner(owner) {
        const removed = [];
        if (!owner) return removed;
        for (const [type, entry] of [...this.definitions]) {
            if (entry.owner !== owner) continue;
            this.definitions.delete(type);
            removed.push(type);
        }
        return removed;
    }

    get(type) {
        return this.definitions.get(type)?.definition || null;
    }

    getEntry(type) {
        return this.definitions.get(type) || null;
    }

    list() {
        return [...this.definitions.values()]
            .map((entry) => entry.definition)
            .sort((a, b) => String(a.displayName).localeCompare(String(b.displayName)));
    }
}
