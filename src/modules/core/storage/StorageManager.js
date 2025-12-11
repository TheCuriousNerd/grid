export class StorageManager {
    constructor(namespace = 'grid') {
        this.namespace = namespace;
    }

    _getKey(key) {
        return `${this.namespace}:${key}`;
    }

    set(key, value) {
        try {
            const serialized = JSON.stringify(value);
            localStorage.setItem(this._getKey(key), serialized);
            return true;
        } catch (e) {
            console.error('Storage set error:', e);
            return false;
        }
    }

    get(key, defaultValue = null) {
        try {
            const raw = localStorage.getItem(this._getKey(key));
            if (raw === null) return defaultValue;
            return JSON.parse(raw);
        } catch (e) {
            console.error('Storage get error:', e);
            return defaultValue;
        }
    }

    remove(key) {
        localStorage.removeItem(this._getKey(key));
    }

    clear() {
        // Only clear keys with our namespace
        const keysToRemove = [];
        for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i);
            if (key.startsWith(this.namespace + ':')) {
                keysToRemove.push(key);
            }
        }

        keysToRemove.forEach(key => localStorage.removeItem(key));
    }
}
