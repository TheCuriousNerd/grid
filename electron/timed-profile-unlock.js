// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

export const TIMED_UNLOCK_DURATIONS = Object.freeze([
    5 * 60 * 1000,
    15 * 60 * 1000,
    30 * 60 * 1000,
    60 * 60 * 1000,
    4 * 60 * 60 * 1000,
    8 * 60 * 60 * 1000,
    24 * 60 * 60 * 1000
]);

const FILE_VERSION = 1;
const PROFILE_ID = /^[a-zA-Z0-9-]{8,64}$/;

function validProfileId(value) {
    return typeof value === 'string' && PROFILE_ID.test(value);
}

function validDuration(value) {
    return Number.isSafeInteger(value) && TIMED_UNLOCK_DURATIONS.includes(value);
}

function normalizeRecord(value) {
    if (!value || typeof value !== 'object' || !validDuration(value.durationMs)) return null;
    return {
        durationMs: value.durationMs,
        sealedKey: typeof value.sealedKey === 'string' && value.sealedKey.length <= 16_384
            ? value.sealedKey
            : null,
        closedAt: Number.isFinite(value.closedAt) ? value.closedAt : null,
        expiresAt: Number.isFinite(value.expiresAt) ? value.expiresAt : null
    };
}

function readState(filePath, fsModule) {
    try {
        const parsed = JSON.parse(fsModule.readFileSync(filePath, 'utf8'));
        const profiles = {};
        if (parsed?.version === FILE_VERSION && parsed.profiles && typeof parsed.profiles === 'object') {
            for (const [profileId, value] of Object.entries(parsed.profiles)) {
                const record = validProfileId(profileId) ? normalizeRecord(value) : null;
                if (record) profiles[profileId] = record;
            }
        }
        return { version: FILE_VERSION, profiles };
    } catch {
        return { version: FILE_VERSION, profiles: {} };
    }
}

function atomicWrite(filePath, state, fsModule) {
    fsModule.mkdirSync(path.dirname(filePath), { recursive: true });
    const temporary = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
        fsModule.writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
        fsModule.renameSync(temporary, filePath);
        try { fsModule.chmodSync(filePath, 0o600); } catch { /* best effort on Windows */ }
    } finally {
        try { fsModule.unlinkSync(temporary); } catch { /* rename already removed it */ }
    }
}

export class TimedProfileUnlockStore {
    constructor({
        filePath,
        safeStorage,
        platform = process.platform,
        now = () => Date.now(),
        fsModule = fs
    }) {
        this.filePath = filePath;
        this.safeStorage = safeStorage;
        this.platform = platform;
        this.now = now;
        this.fs = fsModule;
        this.state = readState(filePath, fsModule);
        this.armedProfileId = null;
        this.sessionProfileIds = new Set();
        this.switchEligibleProfileIds = new Set();
        // A sealed key with no clean-quit timestamps belongs to a process that
        // crashed or was killed after arming it. Remove that stale credential
        // at process start; only this process may carry an inactive key toward
        // its own future before-quit event.
        let discarded = false;
        for (const record of Object.values(this.state.profiles)) {
            if (record.sealedKey && (!record.closedAt || !record.expiresAt)) {
                record.sealedKey = null;
                record.closedAt = null;
                record.expiresAt = null;
                discarded = true;
            }
        }
        if (discarded) this._persist();
    }

    async availability() {
        if (!this.safeStorage) {
            return { available: false, reason: 'Timed unlock is available only in the desktop app.' };
        }
        if (this.platform === 'linux' &&
            this.safeStorage.getSelectedStorageBackend?.() === 'basic_text') {
            return {
                available: false,
                reason: 'Timed unlock needs a secure Linux keyring; the current backend is not protected.'
            };
        }
        try {
            const available = typeof this.safeStorage.isAsyncEncryptionAvailable === 'function'
                ? await this.safeStorage.isAsyncEncryptionAvailable()
                : this.safeStorage.isEncryptionAvailable?.() === true;
            return available
                ? { available: true, reason: null }
                : { available: false, reason: 'Operating-system secure storage is unavailable.' };
        } catch {
            return { available: false, reason: 'Operating-system secure storage is unavailable.' };
        }
    }

    async status(profileId) {
        if (!validProfileId(profileId)) throw new Error('Invalid profile id');
        const availability = await this.availability();
        const record = this.state.profiles[profileId] || null;
        return {
            ...availability,
            durationMs: record?.durationMs || 0,
            expiresAt: record?.expiresAt || null
        };
    }

    async configure(profileId, durationMs, vaultKey) {
        if (!validProfileId(profileId)) throw new Error('Invalid profile id');
        if (durationMs === 0) {
            delete this.state.profiles[profileId];
            if (this.armedProfileId === profileId) this.armedProfileId = null;
            this.sessionProfileIds.delete(profileId);
            this.switchEligibleProfileIds.delete(profileId);
            this._persist();
            return await this.status(profileId);
        }
        if (!validDuration(durationMs)) throw new Error('Choose a supported timed-unlock duration');
        await this._seal(profileId, durationMs, vaultKey);
        return await this.status(profileId);
    }

    async arm(profileId, vaultKey) {
        if (!validProfileId(profileId)) throw new Error('Invalid profile id');
        const record = this.state.profiles[profileId];
        if (!record) return { armed: false };
        await this._seal(profileId, record.durationMs, vaultKey);
        return { armed: true };
    }

    async _seal(profileId, durationMs, vaultKey) {
        const availability = await this.availability();
        if (!availability.available) throw new Error(availability.reason);
        if (typeof vaultKey !== 'string' || vaultKey.length < 40 || vaultKey.length > 128) {
            throw new Error('Invalid profile vault key');
        }
        const plaintext = JSON.stringify({
            version: 1,
            profileId,
            vaultKey
        });
        const sealed = typeof this.safeStorage.encryptStringAsync === 'function'
            ? await this.safeStorage.encryptStringAsync(plaintext)
            : this.safeStorage.encryptString(plaintext);
        this.state.profiles[profileId] = {
            durationMs,
            sealedKey: Buffer.from(sealed).toString('base64'),
            closedAt: null,
            expiresAt: null
        };
        this.armedProfileId = profileId;
        this.sessionProfileIds.add(profileId);
        this._persist();
    }

    async consumeSession(profileId) {
        if (!validProfileId(profileId)) throw new Error('Invalid profile id');
        if (!this.sessionProfileIds.has(profileId) ||
            !this.switchEligibleProfileIds.has(profileId)) return null;
        return await this._consumeCredential(profileId);
    }

    authorizeSwitch(profileId) {
        if (!validProfileId(profileId)) return false;
        const record = this.state.profiles[profileId];
        if (!this.sessionProfileIds.has(profileId) || !record?.sealedKey) return false;
        this.switchEligibleProfileIds.add(profileId);
        return true;
    }

    async consume(profileId) {
        if (!validProfileId(profileId)) throw new Error('Invalid profile id');
        const record = this.state.profiles[profileId];
        if (!record?.sealedKey || !record.closedAt || !record.expiresAt) return null;
        const now = this.now();
        // A backwards clock jump must not stretch a remembered-unlock window.
        if (now < record.closedAt || now > record.expiresAt) {
            this._clearCredential(profileId);
            return null;
        }
        return await this._consumeCredential(profileId);
    }

    async _consumeCredential(profileId) {
        const record = this.state.profiles[profileId];
        if (!record?.sealedKey) return null;
        const availability = await this.availability();
        if (!availability.available) {
            this._clearCredential(profileId);
            return null;
        }

        let decoded;
        try {
            const sealed = Buffer.from(record.sealedKey, 'base64');
            const plaintext = typeof this.safeStorage.decryptStringAsync === 'function'
                ? (await this.safeStorage.decryptStringAsync(sealed))?.result
                : this.safeStorage.decryptString(sealed);
            decoded = JSON.parse(plaintext || '');
        } catch {
            this._clearCredential(profileId);
            return null;
        }

        // Consume before returning the key. A crash after this point requires
        // the password; a successful renderer re-arms the key for the next quit.
        this._clearCredential(profileId);
        if (decoded?.version !== 1 || decoded.profileId !== profileId ||
            typeof decoded.vaultKey !== 'string') return null;
        return { profileId, vaultKey: decoded.vaultKey };
    }

    revoke(profileId, { disable = false } = {}) {
        if (!validProfileId(profileId)) return false;
        if (disable) delete this.state.profiles[profileId];
        else this._clearCredential(profileId, false);
        if (this.armedProfileId === profileId) this.armedProfileId = null;
        this.sessionProfileIds.delete(profileId);
        this.switchEligibleProfileIds.delete(profileId);
        this._persist();
        return true;
    }

    revokeArmed() {
        return this.revokeSessionCredentials();
    }

    revokeSessionCredentials() {
        const profileIds = [...this.sessionProfileIds];
        for (const profileId of profileIds) this._clearCredential(profileId, false);
        if (profileIds.length) this._persist();
        return profileIds.length > 0;
    }

    markCleanQuit() {
        const profileId = this.armedProfileId;
        const record = profileId ? this.state.profiles[profileId] : null;
        if (!record?.sealedKey) return false;
        for (const otherProfileId of [...this.sessionProfileIds]) {
            if (otherProfileId !== profileId) this._clearCredential(otherProfileId, false);
        }
        const closedAt = this.now();
        record.closedAt = closedAt;
        record.expiresAt = closedAt + record.durationMs;
        this.armedProfileId = null;
        this.sessionProfileIds.clear();
        this.switchEligibleProfileIds.clear();
        this._persist();
        return true;
    }

    _clearCredential(profileId, persist = true) {
        const record = this.state.profiles[profileId];
        if (!record) return;
        record.sealedKey = null;
        record.closedAt = null;
        record.expiresAt = null;
        if (this.armedProfileId === profileId) this.armedProfileId = null;
        this.sessionProfileIds.delete(profileId);
        this.switchEligibleProfileIds.delete(profileId);
        if (persist) this._persist();
    }

    _persist() {
        atomicWrite(this.filePath, this.state, this.fs);
    }
}
