export class StorageManager {
    constructor(namespace = 'grid') {
        const params = new URLSearchParams(window.location.search);
        this.instanceId = params.get('instanceId') || 'default';
        this.profileId = params.get('profileId') || 'default';
        this.namespace = `${namespace}:${this.instanceId}:${this.profileId}`;

        const port = params.get('serverPort') || 312;

        // Default to localhost:312 for dev, or relative /api if strictly served
        this.apiBase = `http://localhost:${port}/api/storage`;
    }

    _getApiUrl(endpoint) {
        const urlString = this.apiBase + endpoint;
        const url = new URL(urlString);
        url.searchParams.set('instanceId', this.instanceId || 'default');
        url.searchParams.set('profileId', this.profileId || 'default');
        return url.toString();
    }

    _getKey(key) {
        return `${this.namespace}:${key}`;
    }

    // --- Preference Storage (localStorage) ---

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

    // --- File Storage (Server API) ---

    async saveFile(filename, content) {
        try {
            const response = await fetch(this._getApiUrl('/save'), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ filename, content })
            });
            return await response.json();
        } catch (e) {
            console.error('File save error:', e);
            return { error: e.message };
        }
    }

    async readFile(filename) {
        try {
            const response = await fetch(this._getApiUrl(`/load/${filename}`));
            if (!response.ok) throw new Error('File not found');
            return await response.json();
        } catch (e) {
            console.error('File read error:', e);
            return null;
        }
    }

    async listFiles() {
        try {
            const response = await fetch(this._getApiUrl('/list'));
            return await response.json();
        } catch (e) {
            console.error('File list error:', e);
            return [];
        }
    }

    // --- User Settings with Defaults ---

    // Default user settings - used when file is missing or incomplete
    static get USER_SETTINGS_DEFAULTS() {
        return {
            discoverable: true,
            allowIncomingConnections: true,
            startupLocation: 'layer0',
            friends: [],
            friendRequests: {
                incoming: {},
                outgoing: {}
            },
            blockedUsers: []
        };
    }

    // Get user settings, merging with defaults for any missing keys
    async getUserSettings() {
        try {
            const settings = await this.readFile('user_settings.json') || {};
            const defaults = StorageManager.USER_SETTINGS_DEFAULTS;

            // Merge defaults with saved settings (saved values take precedence)
            const merged = { ...defaults, ...settings };

            // If any keys were missing, save the complete settings
            const needsSave = Object.keys(defaults).some(key => !(key in settings));
            if (needsSave) {
                await this.saveFile('user_settings.json', merged);
                console.log('[Storage] User settings initialized with defaults:', merged);
            }

            return merged;
        } catch (e) {
            console.error('getUserSettings error:', e);
            return StorageManager.USER_SETTINGS_DEFAULTS;
        }
    }

    // Set a single user setting, preserving others
    async setUserSetting(key, value) {
        try {
            const settings = await this.getUserSettings();
            settings[key] = value;
            await this.saveFile('user_settings.json', settings);
            console.log(`[Storage] User setting saved: ${key} = ${value}`);
            return true;
        } catch (e) {
            console.error('setUserSetting error:', e);
            return false;
        }
    }
}
