// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { editorDatabaseName } from '../core/editorDatabase.js';
import { argon2id } from 'hash-wasm';

import { normalizeAvatarModel } from '../../shared/avatar-model.js';
import { normalizeAvatarDisc } from '../core/avatarDisc.js';
import {
    composeAvatarDisc,
    generateSignatureDesign,
    generateSignatureMotion
} from '../core/avatarDiscTemplates.js';
import { normalizeAvatarNameLabel } from '../../shared/avatar-name-label.js';
import { resolveStorageApiBase } from '../core/serverEndpoint.js';
import { parseLaunchOptions, stripLaunchParams } from '../core/launchOptions.js';
import {
    isOwnedLegacyProfileDocument,
    profileFileId,
    profileScopedFile
} from '../modules/core/storage/StorageManager.js';
import { ProfileGate } from './ProfileGate.js';
import { mergeProfileIndex } from './ProfileIndex.js';

const INDEX_FILE = 'profiles_index.json';
// core.storage owns this document once the engine runs. The gate only ever
// touches its `discoverable` key, and only for the profile being opened.
const USER_SETTINGS_FILE = 'user_settings.json';
const BACKUP_FORMAT = 'grid-profile';
const INDEX_VERSION = 1;
const VAULT_VERSION = 1;
// This is deliberately public key material, not a password. Guest vaults are
// authenticated against accidental damage while remaining openable by Grid
// without asking the user for a secret.
const GUEST_VAULT_UNLOCK = 'grid-guest-profile-v1';
const DEFAULT_KDF = Object.freeze({
    algorithm: 'argon2id',
    iterations: 3,
    memorySize: 64 * 1024,
    parallelism: 1,
    hashLength: 32
});

function bytesToBase64(bytes) {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(binary);
}

function base64ToBytes(value) {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
}

function randomBytes(length) {
    const bytes = new Uint8Array(length);
    crypto.getRandomValues(bytes);
    return bytes;
}

function arrayBufferToHex(buffer) {
    return Array.from(new Uint8Array(buffer))
        .map((byte) => byte.toString(16).padStart(2, '0'))
        .join('');
}

function colorFromPublicKey(publicKey) {
    const raw = String(publicKey || '').slice(2, 8).padEnd(6, '0');
    const channel = (offset) => (64 + (parseInt(raw.slice(offset, offset + 2), 16) % 160))
        .toString(16).padStart(2, '0');
    return `#${channel(0)}${channel(2)}${channel(4)}`;
}

function normalizeColor(value, fallback) {
    return typeof value === 'string' && /^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(value)
        ? value.toLowerCase()
        : fallback;
}

function clone(value) {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function isSettingsDocument(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function profileFile(id) {
    return `profile_vault_${profileFileId(id)}.json`;
}

function profileFromDescriptor(descriptor) {
    return {
        id: descriptor.userId,
        publicKey: descriptor.publicKey,
        name: descriptor.name,
        color: descriptor.color,
        ...(descriptor.avatarDisc ? { avatarDisc: clone(descriptor.avatarDisc) } : {}),
        avatarModel: normalizeAvatarModel(descriptor.avatarModel),
        avatarNameLabel: normalizeAvatarNameLabel(descriptor.avatarNameLabel),
        bio: descriptor.bio || '',
        created: descriptor.created
    };
}

// Creation only: loading, importing, and upgrading an existing identity must
// preserve its saved disc (or the classic fallback when none was saved).
function initialAvatarDisc(publicKey, color) {
    return composeAvatarDisc(null, generateSignatureDesign(publicKey),
        normalizeColor(color, colorFromPublicKey(publicKey)),
        { motion: generateSignatureMotion(publicKey) });
}

function normalizeLegacyNamespace(value) {
    if (value === 'grid') return value;
    return typeof value === 'string' && /^grid-[a-zA-Z0-9._~-]{1,128}$/.test(value)
        ? value
        : null;
}

function normalizeDescriptor(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const id = typeof raw.id === 'string' ? raw.id : '';
    const publicKey = typeof raw.publicKey === 'string' ? raw.publicKey.toLowerCase() : '';
    const userId = typeof raw.userId === 'string' ? raw.userId : publicKey.slice(0, 32);
    const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 32) : '';
    // Filenames are built from the id with the dashes removed, so what has to
    // be long enough and distinct is that reduced form, not the id as written.
    // An id an imported backup could carry — `--------`, or `a-------` against
    // an existing `-------a` — would otherwise resolve this profile's documents
    // onto the unprefixed ones, or straight onto another profile's.
    if (!/^[a-zA-Z0-9-]{8,64}$/.test(id) || profileFileId(id).length < 8 ||
        !/^04[0-9a-f]{128}$/.test(publicKey) ||
        !/^[a-zA-Z0-9-]{8,64}$/.test(userId) || !name) return null;
    const color = normalizeColor(raw.color, colorFromPublicKey(publicKey));
    return {
        id,
        userId,
        publicKey,
        name,
        color,
        avatarModel: normalizeAvatarModel(raw.avatarModel),
        avatarNameLabel: normalizeAvatarNameLabel(raw.avatarNameLabel),
        ...(raw.avatarDisc && typeof raw.avatarDisc === 'object'
            ? { avatarDisc: normalizeAvatarDisc(raw.avatarDisc, color) }
            : {}),
        bio: typeof raw.bio === 'string' ? raw.bio.slice(0, 200) : '',
        created: Number.isFinite(raw.created) ? raw.created : Date.now(),
        lastUsed: Number.isFinite(raw.lastUsed) ? raw.lastUsed : null,
        legacyFiles: raw.legacyFiles === true,
        ...(normalizeLegacyNamespace(raw.legacyNamespace)
            ? { legacyNamespace: raw.legacyNamespace }
            : {}),
        guest: raw.guest === true
    };
}

function validateVault(raw) {
    if (!raw || raw.version !== VAULT_VERSION || raw.kdf?.algorithm !== 'argon2id') return false;
    const kdf = raw.kdf;
    return (raw.protection === undefined || raw.protection === 'password' || raw.protection === 'guest') &&
        typeof kdf.salt === 'string' && kdf.salt.length <= 128 &&
        Number.isInteger(kdf.iterations) && kdf.iterations >= 1 && kdf.iterations <= 10 &&
        Number.isInteger(kdf.memorySize) && kdf.memorySize >= 32 && kdf.memorySize <= 256 * 1024 &&
        Number.isInteger(kdf.parallelism) && kdf.parallelism >= 1 && kdf.parallelism <= 8 &&
        kdf.hashLength === 32 && raw.cipher === 'aes-256-gcm' &&
        typeof raw.iv === 'string' && raw.iv.length <= 64 &&
        typeof raw.ciphertext === 'string' && raw.ciphertext.length <= 1024 * 1024;
}

export class HttpProfileTransport {
    constructor(location = window.location) {
        this.apiBase = resolveStorageApiBase(location);
        // The machine-wide settings route lives beside /api/storage on the
        // same server, so it shares the storage base's origin resolution.
        this.appSettingsUrl = this.apiBase.replace(/\/api\/storage$/, '/api/app-settings');
    }

    async loadAppSettings() {
        const response = await fetch(this.appSettingsUrl);
        if (response.status === 404) return null;
        if (!response.ok) throw new Error(`App settings returned ${response.status}`);
        return await response.json();
    }

    async checkProfileAccess(id) {
        const base = this.apiBase.replace(/\/api\/storage$/, '');
        const response = await fetch(`${base}/api/profile-administration/access/${encodeURIComponent(id)}`, { cache: 'no-store' });
        if (response.status === 404) return; // older servers have no administration surface
        const result = await response.json();
        if (!response.ok || result.allowed !== true) throw new Error(result.error || 'This profile is disabled by the server administrator');
    }

    async saveAppSettings(settings) {
        const response = await fetch(this.appSettingsUrl, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(settings)
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok || result.error) {
            throw new Error(result.error || `App settings returned ${response.status}`);
        }
        return result;
    }

    async load(filename) {
        const response = await fetch(`${this.apiBase}/load/${encodeURIComponent(filename)}`);
        if (response.status === 404) return null;
        if (!response.ok) throw new Error(`Profile storage returned ${response.status}`);
        return await response.json();
    }

    async save(filename, content) {
        const response = await fetch(`${this.apiBase}/save`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ filename, content })
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok || result.error) {
            throw new Error(result.error || `Profile storage returned ${response.status}`);
        }
        return result;
    }

    async listFiles() {
        const response = await fetch(`${this.apiBase}/list`);
        if (!response.ok) throw new Error(`Profile storage returned ${response.status}`);
        const files = await response.json();
        if (!Array.isArray(files)) throw new Error('Profile storage returned an invalid file list');
        return files;
    }

    async deleteFile(filename) {
        const response = await fetch(`${this.apiBase}/file/${encodeURIComponent(filename)}`, {
            method: 'DELETE'
        });
        if (response.status === 404) return { success: true, deleted: false };
        const result = await response.json().catch(() => ({}));
        if (!response.ok || result.error) {
            throw new Error(result.error || `Profile storage returned ${response.status}`);
        }
        return result;
    }
}

export class ProfileManager {
    #vaultKey = null;
    #vaultPayload = null;
    #runtimeIdentity = null;
    #vaultWriteQueue = Promise.resolve();

    constructor({
        transport = null,
        kdf = DEFAULT_KDF,
        documentRef = globalThis.document,
        storage = globalThis.localStorage,
        locationRef = globalThis.location,
        historyRef = globalThis.history
    } = {}) {
        this.transport = transport || new HttpProfileTransport(locationRef);
        this.kdf = { ...DEFAULT_KDF, ...kdf };
        this.document = documentRef;
        this.storage = storage;
        this.location = locationRef;
        this.history = historyRef;
        this.index = { version: INDEX_VERSION, lastUsedId: null, profiles: [] };
        this._savedIndex = clone(this.index);
        this.session = null;
        this._legacy = null;
        // Set only when a launch flag or the gate's switch asked for a specific
        // startup discoverability. While it is null every profile keeps the
        // preference it saved for itself, so one profile's choice at the picker
        // can never change another one's.
        this._pendingDiscoverable = null;
        this._discoverableAppliedTo = null;
        this.guestProfilesAllowed = true;
        this.gate = new ProfileGate(this, documentRef);
    }

    async start() {
        await this._loadIndex();
        await this.readGuestProfilesAllowed().catch(() => {});
        this._legacy = this._readLegacyProfile();
        const params = new URLSearchParams(this.location?.search || '');
        const action = params.get('profileAction');
        const launch = parseLaunchOptions(this.location?.search || '');
        if (launch.discoverable !== null) this.setPendingDiscoverable(launch.discoverable);

        // Timed unlock is desktop-only and never overrides an explicit picker
        // action or request to enter the guest. Main consumes the OS-sealed
        // key before returning it, so any failure below falls back to the
        // ordinary password gate on the next launch too.
        if (!launch.guest && !action) {
            const timedSession = await this._tryReloadSession() || await this._tryTimedUnlock();
            if (timedSession) {
                this._clearActionFromUrl();
                return timedSession;
            }
        }

        // An explicit "make a new profile" exit still wins over a stale guest
        // parameter, so Switch Profile → Make New Profile cannot loop back into
        // the guest the window was launched with.
        if (launch.guest && action !== 'create') {
            try {
                const session = await this.enterGuestProfile();
                this._clearActionFromUrl();
                return session;
            } catch (error) {
                console.warn('[Profiles] Guest launch could not open a guest profile:', error);
                this.gate.setNotice(error?.message || 'Could not open a guest profile');
            }
        }

        const session = await this.gate.open({ action });
        this._clearActionFromUrl();
        return session;
    }

    getProfiles() {
        return this.index.profiles.map(clone);
    }

    getLegacyProfile() {
        return this._legacy ? clone(this._legacy.profile) : null;
    }

    getSession() {
        return this.session ? clone(this.session) : null;
    }

    getLastUsedProfileId() {
        return this.index.lastUsedId || null;
    }

    async getTimedUnlockStatus() {
        const profileId = this.session?.profileId;
        const bridge = globalThis.window?.gridDesktop?.timedProfileUnlock;
        if (!profileId || !bridge?.status) {
            return {
                available: false,
                reason: 'Timed unlock is available only in the desktop app.',
                durationMs: 0,
                expiresAt: null
            };
        }
        return await bridge.status(profileId);
    }

    async setTimedUnlockDuration(durationMs, currentPassword = '') {
        if (!this.session || !this.#vaultPayload || this.session.isGuest) {
            throw new Error('Unlock a full profile before changing timed unlock');
        }
        const bridge = globalThis.window?.gridDesktop?.timedProfileUnlock;
        if (!bridge?.configure || !bridge?.disable) {
            throw new Error('Timed unlock is available only in the desktop app');
        }
        if (durationMs === 0) {
            await bridge.disable(this.session.profileId);
            return await this.getTimedUnlockStatus();
        }

        await this.#vaultWriteQueue;
        const vault = await this.transport.load(profileFile(this.session.profileId));
        let verified;
        try {
            verified = await this._decryptVault(vault, currentPassword);
        } catch {
            throw new Error('Current password is incorrect');
        }
        if (verified.payload?.identity?.publicKeyHex !== this.session.profile.publicKey) {
            throw new Error('Profile vault does not match this identity');
        }
        return await bridge.configure(
            this.session.profileId,
            durationMs,
            bytesToBase64(verified.keyBytes)
        );
    }

    // --- Machine-wide app settings ---

    async readGuestProfilesAllowed() {
        if (typeof this.transport?.loadAppSettings !== 'function') return this.guestProfilesAllowed;
        const settings = await this.transport.loadAppSettings();
        this.guestProfilesAllowed = settings?.guestProfilesAllowed !== false;
        return this.guestProfilesAllowed;
    }

    async _requireGuestAccess() {
        if (!await this.readGuestProfilesAllowed()) throw new Error('Guest profiles are disabled by the server administrator');
    }
    //
    // Mobile access configures the running server itself — whether phones on
    // the user's own network or tailnet may connect while Grid runs — so it is
    // one document for the whole install, shared by every profile, and
    // deliberately not part of any profile's settings.

    // True/false when the backend answered; null when it could not (an older
    // server, or no reachable transport), which hides the gate's switch.
    async readMobileAccess() {
        const settings = await this.readMobileAccessInfo();
        return settings === null ? null : settings.mobileAccess === true;
    }

    // The insecure-context screen uses the same read-only document to show
    // the exact companion HTTPS port and the per-install CA download. Keep
    // this optional so an older backend still gets the proxy guidance.
    async readMobileAccessInfo() {
        if (typeof this.transport?.loadAppSettings !== 'function') return null;
        try {
            const settings = await this.transport.loadAppSettings();
            const localHttps = settings?.localHttps;
            return {
                mobileAccess: settings?.mobileAccess === true,
                localHttps: Number.isInteger(localHttps?.port)
                    && localHttps.port > 0
                    && localHttps.port <= 65535
                    && typeof localHttps.caPath === 'string'
                    ? {
                        port: localHttps.port,
                        caPath: localHttps.caPath,
                        caFingerprint: typeof localHttps.caFingerprint === 'string'
                            ? localHttps.caFingerprint
                            : '',
                        certificateHosts: {
                            dns: Array.isArray(localHttps.certificateHosts?.dns)
                                ? localHttps.certificateHosts.dns
                                    .filter((value) => typeof value === 'string')
                                    .slice(0, 64)
                                : [],
                            ips: Array.isArray(localHttps.certificateHosts?.ips)
                                ? localHttps.certificateHosts.ips
                                    .filter((value) => typeof value === 'string')
                                    .slice(0, 64)
                                : []
                        }
                    }
                    : null
            };
        } catch {
            return null;
        }
    }

    // Compatibility entry point: host-local administrator signing happens in core.network.
    async setMobileAccess(enabled) {
        const network = globalThis.window?.grid?.modules?.get?.('core.network')?.api;
        if (!network?.setServerMobileAccess) throw new Error('Open System → This Grid server with an administrator profile');
        const result = await network.setServerMobileAccess(enabled);
        return result?.mobileAccess === true;
    }

    // --- Startup discoverability ---
    //
    // The saved value belongs to the profile, and core.network reads it from
    // the same settings document once the engine boots. The gate can only read
    // and write it directly because it runs before core.storage exists.

    getPendingDiscoverable() {
        return this._pendingDiscoverable;
    }

    setPendingDiscoverable(value) {
        this._pendingDiscoverable = value === null ? null : value === true;
        return this._pendingDiscoverable;
    }

    // Returns null when nothing is stored for the target, so callers can show
    // Grid's own default instead of inventing one. A profile that does not
    // exist yet has no preference to show: `legacy` is the one exception,
    // because securing the older plaintext install adopts the settings document
    // that install already wrote.
    async readStartupDiscoverable({ profileId = null, legacy = false } = {}) {
        if (!profileId && !legacy) return null;
        const descriptor = profileId
            ? this.index.profiles.find((profile) => profile.id === profileId)
            : null;
        if (profileId && !descriptor) return null;
        const { settings } = await this._readProfileSettings(descriptor);
        return typeof settings?.discoverable === 'boolean' ? settings.discoverable : null;
    }

    // Reports whether storage answered separately from what it held, the same
    // distinction core.storage makes. A caller that merges what it read and
    // writes the whole document back must not treat an unanswered read as an
    // empty one — that writes over settings it simply could not see.
    async _readProfileSettings(descriptor) {
        const scoped = descriptor
            ? await this._loadSettingsFile(profileScopedFile(descriptor.id, USER_SETTINGS_FILE))
            : { ok: true, settings: null };
        if (!scoped.ok || scoped.settings) return scoped;
        // A profile secured from the older plaintext install, and an install
        // that predates profiles entirely, both still keep their settings in
        // the unprefixed document until core.storage migrates it.
        if (descriptor && !descriptor.legacyFiles) return scoped;
        return await this._loadSettingsFile(USER_SETTINGS_FILE);
    }

    async _loadSettingsFile(filename) {
        try {
            const settings = await this.transport.load(filename);
            return { ok: true, settings: isSettingsDocument(settings) ? settings : null };
        } catch (error) {
            console.warn('[Profiles] Could not read stored settings:', error);
            return { ok: false, settings: null };
        }
    }

    async _applyPendingDiscoverable(descriptor) {
        const value = this._pendingDiscoverable;
        // The creation paths run this before they commit anything, and every
        // path runs it again from _activate. Only the first one may be
        // fallible: a second read that fails after the vault and index are
        // durable would refuse the session over an identity that now exists.
        if (value === null || this._discoverableAppliedTo === descriptor.id) return;
        try {
            const { ok, settings } = await this._readProfileSettings(descriptor);
            if (!ok) throw new Error('the stored settings could not be read');
            // Writing the whole document keeps a legacy profile's other
            // settings intact: core.storage's later migration skips a scoped
            // file that already exists and then removes the unprefixed copy.
            if (settings?.discoverable !== value) {
                await this.transport.save(
                    profileScopedFile(descriptor.id, USER_SETTINGS_FILE),
                    { ...(settings || {}), discoverable: value }
                );
            }
            this._discoverableAppliedTo = descriptor.id;
        } catch (error) {
            // Entering more visible than the user asked for is the one failure
            // worth refusing the session over. The opposite direction only
            // costs discoverability, which the Network panel can restore.
            if (value === false) {
                throw new Error(
                    `Grid did not enter this profile: ${error.message || 'the hidden startup setting could not be saved'}`
                );
            }
            console.warn('[Profiles] Could not save the discoverable startup setting:', error);
        }
        // The staged value is deliberately not cleared here. A creation that
        // applies it and then fails on its vault is retried against a brand new
        // identity, which has to be hidden too; _activate clears it once a
        // session exists.
    }

    _getRuntimeIdentity() {
        if (!this.session || !this.#runtimeIdentity) return null;
        return {
            keyPair: this.#runtimeIdentity.keyPair,
            publicKeyHex: this.#runtimeIdentity.publicKeyHex,
            publicKeyJwk: clone(this.#runtimeIdentity.publicKeyJwk)
        };
    }

    async trySessionTimedUnlock(profileId) {
        return await this._tryTimedUnlock(profileId, { sessionOnly: true });
    }

    async _tryTimedUnlock(
        profileId = this.getLastUsedProfileId(),
        { sessionOnly = false } = {}
    ) {
        const descriptor = this.index.profiles.find((profile) => profile.id === profileId);
        const bridge = globalThis.window?.gridDesktop?.timedProfileUnlock;
        const consume = sessionOnly ? bridge?.consumeSession : bridge?.consume;
        if (!descriptor || descriptor.guest || typeof consume !== 'function') return null;

        let remembered;
        try {
            remembered = await consume.call(bridge, profileId);
        } catch (error) {
            console.warn('[Profiles] Timed unlock is unavailable:', error?.message || error);
            return null;
        }
        if (!remembered?.vaultKey) return null;

        try {
            const vault = await this.transport.load(profileFile(profileId));
            const decrypted = await this._decryptVaultWithKeyBytes(
                vault,
                base64ToBytes(remembered.vaultKey)
            );
            if (decrypted.payload?.identity?.publicKeyHex !== descriptor.publicKey) {
                throw new Error('Profile vault does not match this identity');
            }
            descriptor.lastUsed = Date.now();
            this.index.lastUsedId = descriptor.id;
            await this._saveIndex();
            const session = await this._activate(
                descriptor,
                decrypted.payload,
                decrypted.key,
                decrypted.runtimeIdentity
            );
            await this._armTimedUnlock(decrypted.keyBytes);
            return session;
        } catch (error) {
            try { await bridge.revoke?.(profileId); } catch { /* already consumed */ }
            console.warn('[Profiles] Timed unlock failed; password required:', error?.message || error);
            this.gate.setNotice('Timed unlock could not open this profile. Enter its password.');
            return null;
        }
    }

    async _tryReloadSession() {
        const bridge = globalThis.window?.gridDesktop?.profileReloadSession;
        if (!bridge?.consume) return null;
        try {
            const remembered = await bridge.consume();
            if (!remembered) return null;
            const descriptor = this.index.profiles.find(profile => profile.id === remembered.profileId);
            if (!descriptor || descriptor.guest) return null;
            const vault = await this.transport.load(profileFile(descriptor.id));
            const decrypted = await this._decryptVaultWithKeyBytes(vault, base64ToBytes(remembered.vaultKey));
            if (decrypted.payload?.identity?.publicKeyHex !== descriptor.publicKey) throw new Error('Profile identity mismatch');
            const session = await this._activate(descriptor, decrypted.payload, decrypted.key, decrypted.runtimeIdentity);
            await this._armTimedUnlock(decrypted.keyBytes);
            return session;
        } catch {
            await bridge.revoke?.().catch(() => {});
            this.gate.setNotice('This session could not resume. Enter your profile password.');
            return null;
        }
    }

    async _armReloadSession(vaultKeyBytes) {
        if (!this.session || this.session.isGuest || !vaultKeyBytes) return;
        const bridge = globalThis.window?.gridDesktop?.profileReloadSession;
        if (!bridge?.arm) return;
        this._clearActionFromUrl();
        try { await bridge.arm(this.session.profileId, bytesToBase64(vaultKeyBytes)); }
        catch { /* Unsupported shell or unavailable bridge: ordinary password gate. */ }
    }

    async _armTimedUnlock(vaultKeyBytes) {
        await this._armReloadSession(vaultKeyBytes);
        const bridge = globalThis.window?.gridDesktop?.timedProfileUnlock;
        if (!this.session || this.session.isGuest || !vaultKeyBytes || !bridge?.arm) return false;
        try {
            const result = await bridge.arm(
                this.session.profileId,
                bytesToBase64(vaultKeyBytes)
            );
            return result?.armed === true;
        } catch (error) {
            console.warn('[Profiles] Could not prepare timed unlock:', error?.message || error);
            return false;
        }
    }

    async createProfile({ name, password, color = null }) {
        const cleanName = String(name || '').trim().slice(0, 32);
        this._validatePassword(password);
        if (!cleanName) throw new Error('Enter a display name');

        const identity = await this._generateIdentity();
        const now = Date.now();
        const descriptor = normalizeDescriptor({
            id: crypto.randomUUID(),
            userId: identity.publicKeyHex.slice(0, 32),
            publicKey: identity.publicKeyHex,
            name: cleanName,
            color: color || colorFromPublicKey(identity.publicKeyHex),
            created: now,
            lastUsed: now,
            legacyFiles: false,
            guest: false,
            avatarDisc: initialAvatarDisc(identity.publicKeyHex, color)
        });
        // Before anything is committed. A refusal here must not leave an
        // identity in the index that the first-run form has no way back to.
        await this._applyPendingDiscoverable(descriptor);
        const payload = { profile: profileFromDescriptor(descriptor), identity };
        const encrypted = await this._encryptPayload(payload, password);

        await this.transport.save(profileFile(descriptor.id), encrypted.vault);
        this.index.profiles.push(descriptor);
        this.index.lastUsedId = descriptor.id;
        await this._saveIndex();
        const session = await this._activate(descriptor, payload, encrypted.key);
        await this._armReloadSession(encrypted.keyBytes);
        return session;
    }

    async enterGuestProfile() {
        const guest = [...this.index.profiles]
            .filter((profile) => profile.guest)
            .sort((a, b) => (b.lastUsed || 0) - (a.lastUsed || 0))[0];
        return guest ? await this.unlockGuestProfile(guest.id) : await this.createGuestProfile();
    }

    async createGuestProfile({ name = 'Guest', color = null } = {}) {
        await this._requireGuestAccess();
        const existing = this.index.profiles.find((profile) => profile.guest);
        if (existing) return await this.unlockGuestProfile(existing.id);

        const cleanName = String(name || '').trim().slice(0, 32) || 'Guest';
        const identity = await this._generateIdentity();
        const now = Date.now();
        const descriptor = normalizeDescriptor({
            id: crypto.randomUUID(),
            userId: identity.publicKeyHex.slice(0, 32),
            publicKey: identity.publicKeyHex,
            name: cleanName,
            color: color || colorFromPublicKey(identity.publicKeyHex),
            created: now,
            lastUsed: now,
            legacyFiles: false,
            guest: true,
            avatarDisc: initialAvatarDisc(identity.publicKeyHex, color)
        });
        await this._applyPendingDiscoverable(descriptor);
        const payload = { profile: profileFromDescriptor(descriptor), identity };
        // Guest vaults use the normal authenticated vault format, but no secret.
        // The explicit protection marker prevents this convenience path from
        // ever being used to unlock a password-protected identity.
        const encrypted = await this._encryptPayload(payload, GUEST_VAULT_UNLOCK, { protection: 'guest' });

        await this.transport.save(profileFile(descriptor.id), encrypted.vault);
        this.index.profiles.push(descriptor);
        this.index.lastUsedId = descriptor.id;
        await this._saveIndex();
        return await this._activate(descriptor, payload, encrypted.key);
    }

    async secureLegacyProfile(password) {
        this._validatePassword(password);
        if (!this._legacy) throw new Error('No legacy profile is available');

        const identity = clone(this._legacy.identity);
        const legacyProfile = this._legacy.profile;
        const publicKey = identity.publicKeyHex;
        const now = Date.now();
        const descriptor = normalizeDescriptor({
            id: crypto.randomUUID(),
            userId: legacyProfile.id || publicKey.slice(0, 32),
            publicKey,
            name: legacyProfile.name || `User ${publicKey.slice(0, 8)}`,
            color: legacyProfile.color || colorFromPublicKey(publicKey),
            bio: legacyProfile.bio || '',
            created: legacyProfile.created || now,
            lastUsed: now,
            legacyFiles: true,
            legacyNamespace: this._legacy.namespace,
            guest: false
        });
        // Before the vault is written and the plaintext secrets are removed:
        // this copies the legacy settings document into the profile's own
        // namespace, and a refusal must leave the legacy install untouched.
        await this._applyPendingDiscoverable(descriptor);
        const payload = { profile: profileFromDescriptor(descriptor), identity };
        const encrypted = await this._encryptPayload(payload, password);

        await this.transport.save(profileFile(descriptor.id), encrypted.vault);
        this.index.profiles.push(descriptor);
        this.index.lastUsedId = descriptor.id;
        await this._saveIndex();

        // Prove the on-disk vault can be opened before removing plaintext keys.
        const verified = await this._decryptVault(encrypted.vault, password);
        this._removeLegacySecrets();
        this._legacy = null;
        return await this._activate(
            descriptor,
            payload,
            encrypted.key,
            verified.runtimeIdentity
        );
    }

    async unlockProfile(id, password) {
        const descriptor = this.index.profiles.find((profile) => profile.id === id);
        if (!descriptor) throw new Error('Profile not found');
        if (descriptor.guest) return await this.unlockGuestProfile(id);
        await this.transport.checkProfileAccess?.(id);
        const vault = await this.transport.load(profileFile(id));
        if (!validateVault(vault)) throw new Error('Profile vault is missing or damaged');
        if (vault.protection === 'guest') throw new Error('This guest profile does not require a password');

        let decrypted;
        try {
            decrypted = await this._decryptVault(vault, password);
        } catch {
            throw new Error('Incorrect password or damaged profile vault');
        }
        if (decrypted.payload?.identity?.publicKeyHex !== descriptor.publicKey) {
            throw new Error('Profile vault does not match this identity');
        }

        descriptor.lastUsed = Date.now();
        this.index.lastUsedId = descriptor.id;
        await this._saveIndex();
        const session = await this._activate(
            descriptor,
            decrypted.payload,
            decrypted.key,
            decrypted.runtimeIdentity
        );
        await this._armTimedUnlock(decrypted.keyBytes);
        return session;
    }

    async unlockGuestProfile(id) {
        await this._requireGuestAccess();
        const descriptor = this.index.profiles.find((profile) => profile.id === id);
        if (!descriptor?.guest) throw new Error('Guest profile not found');
        await this.transport.checkProfileAccess?.(id);
        const vault = await this.transport.load(profileFile(id));
        if (!validateVault(vault)) throw new Error('Guest profile vault is missing or damaged');
        if (vault.protection !== 'guest') {
            // The vault is authoritative. This can happen when an upgrade
            // secured the vault but its following index write was interrupted.
            descriptor.guest = false;
            try {
                await this._saveIndex();
            } catch (error) {
                console.warn('[Profiles] Could not repair secured profile metadata:', error);
            }
            const error = new Error('This profile has been secured and now requires its password');
            error.code = 'PROFILE_PASSWORD_REQUIRED';
            throw error;
        }

        let decrypted;
        try {
            decrypted = await this._decryptVault(vault, GUEST_VAULT_UNLOCK);
        } catch {
            throw new Error('Guest profile vault is damaged');
        }
        if (decrypted.payload?.identity?.publicKeyHex !== descriptor.publicKey) {
            throw new Error('Guest profile vault does not match this identity');
        }

        descriptor.lastUsed = Date.now();
        this.index.lastUsedId = descriptor.id;
        await this._saveIndex();
        return await this._activate(
            descriptor,
            decrypted.payload,
            decrypted.key,
            decrypted.runtimeIdentity
        );
    }

    async updateProfile(fields) {
        if (!this.session || !this.#vaultKey || !this.#vaultPayload) return null;
        const allowed = {};
        if (typeof fields.name === 'string' && fields.name.trim()) {
            allowed.name = fields.name.trim().slice(0, 32);
        }
        if (typeof fields.bio === 'string') allowed.bio = fields.bio.trim().slice(0, 200);
        if (typeof fields.color === 'string') {
            const color = normalizeColor(fields.color, null);
            if (color) allowed.color = color;
        }
        if (fields.avatarDisc && typeof fields.avatarDisc === 'object') {
            allowed.avatarDisc = normalizeAvatarDisc(
                fields.avatarDisc,
                allowed.color || this.session.profile.color
            );
        }
        if (Object.hasOwn(fields, 'avatarModel')) allowed.avatarModel = normalizeAvatarModel(fields.avatarModel);
        if (Object.hasOwn(fields, 'avatarNameLabel')) {
            allowed.avatarNameLabel = normalizeAvatarNameLabel(fields.avatarNameLabel);
        }
        const descriptor = this.index.profiles.find((profile) => profile.id === this.session.profileId);
        if (!descriptor) return null;

        Object.assign(descriptor, allowed);
        this.#vaultPayload.profile = { ...this.#vaultPayload.profile, ...allowed };
        this.session.profile = { ...this.session.profile, ...allowed };
        await this._queueVaultWrite(async () => {
            await this._writeUnlockedVault();
            await this._saveIndex();
        });
        return clone(this.session.profile);
    }

    async changePassword(currentPassword, newPassword) {
        if (!this.session || !this.#vaultPayload) throw new Error('No profile is unlocked');
        if (this.session.isGuest) throw new Error('Turn the guest into a full profile before changing its password');
        this._validatePassword(newPassword);
        let nextVaultKeyBytes = null;
        await this._queueVaultWrite(async () => {
            const currentVault = await this.transport.load(profileFile(this.session.profileId));
            try {
                await this._decryptVault(currentVault, currentPassword);
            } catch {
                throw new Error('Current password is incorrect');
            }
            const encrypted = await this._encryptPayload(this.#vaultPayload, newPassword);
            await this.transport.save(profileFile(this.session.profileId), encrypted.vault);
            this.#vaultKey = encrypted.key;
            nextVaultKeyBytes = encrypted.keyBytes;
        });
        await this._armTimedUnlock(nextVaultKeyBytes);
        return true;
    }

    async upgradeGuestProfile(newPassword) {
        if (!this.session || !this.#vaultPayload) throw new Error('No profile is unlocked');
        const profileId = this.session.profileId;
        if (!this.index.profiles.some((profile) => profile.id === profileId && profile.guest)
            || !this.session.isGuest) throw new Error('The active profile is not a guest');
        this._validatePassword(newPassword);

        await this._queueVaultWrite(async () => {
            const currentVault = await this.transport.load(profileFile(profileId));
            if (!validateVault(currentVault) || currentVault.protection !== 'guest') {
                throw new Error('Guest profile vault is unavailable');
            }
            try {
                await this._decryptVault(currentVault, GUEST_VAULT_UNLOCK);
            } catch {
                throw new Error('Guest profile vault is damaged');
            }

            const encrypted = await this._encryptPayload(this.#vaultPayload, newPassword);
            await this.transport.save(profileFile(profileId), encrypted.vault);
            this.#vaultKey = encrypted.key;
            this.session.isGuest = false;
            if (globalThis.window) globalThis.window.gridProfileSession = clone(this.session);
            // The protected vault is the durable source of truth. If this
            // secondary metadata write fails, startup reconciliation restores
            // the password prompt instead of treating the identity as a guest.
            try {
                // Earlier commits can replace the index while this upgrade is
                // queued or awaiting storage. Resolve its live descriptor only
                // when applying the metadata change, after the vault is secured.
                const descriptor = this.index.profiles.find((profile) => profile.id === profileId);
                if (!descriptor) throw new Error('The active profile is not in the local profile index');
                descriptor.guest = false;
                await this._saveIndex();
            } catch (error) {
                console.warn('[Profiles] Secured the guest vault; index repair deferred:', error);
            }
        });
        return clone(this.session);
    }

    async exportCurrentProfile() {
        if (!this.session) throw new Error('No profile is unlocked');
        if (this.session.isGuest) throw new Error('Turn the guest into a full profile before exporting a backup');
        await this.#vaultWriteQueue;
        const descriptor = this.index.profiles.find((profile) => profile.id === this.session.profileId);
        const vault = await this.transport.load(profileFile(this.session.profileId));
        if (!descriptor || !validateVault(vault)) throw new Error('Profile vault is unavailable');
        const portableDescriptor = clone(descriptor);
        delete portableDescriptor.legacyNamespace;
        return {
            format: BACKUP_FORMAT,
            version: 1,
            exportedAt: Date.now(),
            profile: portableDescriptor,
            vault
        };
    }

    async importProfile(backup) {
        if (!backup || backup.format !== BACKUP_FORMAT || backup.version !== 1) {
            throw new Error('This is not a Grid profile backup');
        }
        const descriptor = normalizeDescriptor(backup.profile);
        if (!descriptor || !validateVault(backup.vault)) throw new Error('Profile backup is damaged');
        if (descriptor.guest || backup.vault.protection === 'guest') {
            throw new Error('Guest profiles must be upgraded before they can be imported');
        }
        // Ids come from the backup file, so two of them may differ while their
        // filenames do not. A profile that shared another one's vault and
        // documents would overwrite it.
        if (this.index.profiles.some((profile) => profileFileId(profile.id) === profileFileId(descriptor.id)
            || profile.publicKey === descriptor.publicKey)) {
            throw new Error('That identity is already on this machine');
        }
        descriptor.lastUsed = null;
        descriptor.legacyFiles = false;
        delete descriptor.legacyNamespace;
        descriptor.guest = false;
        await this.transport.save(profileFile(descriptor.id), backup.vault);
        this.index.profiles.push(descriptor);
        await this._saveIndex();
        return clone(descriptor);
    }

    async completeLegacyFileMigration(profileId = this.session?.profileId) {
        const descriptor = this.index.profiles.find((profile) => profile.id === profileId);
        if (!descriptor) return false;
        if (!descriptor.legacyFiles) return true;

        descriptor.legacyFiles = false;
        try {
            await this._saveIndex();
        } catch (error) {
            descriptor.legacyFiles = true;
            throw error;
        }
        if (this.session?.profileId === descriptor.id) {
            this.session.legacyFiles = false;
            if (globalThis.window) globalThis.window.gridProfileSession = clone(this.session);
        }
        return true;
    }

    async deleteCurrentProfile(confirmationName) {
        if (!this.session) throw new Error('No profile is unlocked');
        const expectedName = String(this.session.profile?.name || '');
        if (String(confirmationName ?? '') !== expectedName) {
            throw new Error(`Type "${expectedName}" exactly to delete this profile`);
        }

        const profileId = this.session.profileId;
        const descriptor = this.index.profiles.find((profile) => profile.id === profileId);
        if (!descriptor) throw new Error('The active profile is not in the local profile index');
        if (!this.transport?.listFiles || !this.transport?.deleteFile) {
            throw new Error('Profile storage does not support profile deletion');
        }

        await this.#vaultWriteQueue;
        await globalThis.window?.gridDesktop?.profileReloadSession?.revoke?.();
        await this._revokeTimedUnlock({ disable: true });
        // Verify the storage enumeration path before shutting down a healthy
        // session. Shutdown then flushes every module-owned document; the
        // second listing below is the authoritative deletion set.
        await this.transport.listFiles();
        let shutdownStarted = false;
        try {
            if (globalThis.window?.grid?.shutdown) {
                shutdownStarted = true;
                await globalThis.window.grid.shutdown();
            }
            const files = await this.transport.listFiles();
            const id = profileFileId(profileId);
            const documentPrefix = `profile_${id}_`;
            const vaultFile = profileFile(profileId);
            const targets = new Set(files.filter((filename) =>
                filename === vaultFile || filename.startsWith(documentPrefix)));
            if (descriptor.legacyFiles) {
                for (const filename of files) {
                    if (isOwnedLegacyProfileDocument(filename, descriptor.publicKey)) {
                        targets.add(filename);
                    }
                }
            }
            // A concurrently removed vault is harmless, and an incomplete list
            // must never be allowed to leave the identity behind.
            targets.add(vaultFile);

            const nextProfiles = this.index.profiles.filter((profile) => profile.id !== profileId);
            const nextIndex = {
                version: INDEX_VERSION,
                lastUsedId: nextProfiles
                    .slice()
                    .sort((a, b) => (b.lastUsed || 0) - (a.lastUsed || 0))[0]?.id || null,
                profiles: nextProfiles
            };
            // Remove the picker entry first. From this commit onward the deleted
            // identity cannot be selected again even if a best-effort cleanup of
            // an already-orphaned document is interrupted.
            await this._saveIndex(nextIndex);

            const cleanupFailures = [];
            for (const filename of targets) {
                try {
                    await this.transport.deleteFile(filename);
                } catch (error) {
                    cleanupFailures.push({ filename, error });
                }
            }
            this._clearProfilePreferences(descriptor);
            this._clearSession();
            this._navigateToPicker();

            if (cleanupFailures.length) {
                console.warn(
                    `[Profiles] Deleted the profile but could not remove ${cleanupFailures.length} orphaned document(s):`,
                    cleanupFailures
                );
            }
            return {
                profileId,
                deletedFiles: targets.size - cleanupFailures.length,
                cleanupFailures: cleanupFailures.length
            };
        } catch (error) {
            // shutdown() tears down the engine in place. If any subsequent
            // storage operation fails, abandon this dead page and return to the
            // picker; a failed index commit leaves the profile available there
            // for a clean retry.
            if (shutdownStarted) {
                this._clearSession();
                this._navigateToPicker();
            }
            throw error;
        }
    }

    async exitSession(action = 'switch') {
        await this.#vaultWriteQueue;
        await globalThis.window?.gridDesktop?.profileReloadSession?.revoke?.();
        if (action === 'lock') await this._revokeTimedUnlock({ allSession: true });
        if (globalThis.window?.grid?.shutdown) {
            await globalThis.window.grid.shutdown();
        }
        if (action !== 'lock') await this._authorizeTimedUnlockSwitch();
        this._clearSession();
        this._navigateToPicker(action);
    }

    _clearProfilePreferences(descriptor) {
        if (!this.storage) return;
        const prefixes = new Set([`grid-profile-${profileFileId(descriptor.id)}:`]);
        if (this._legacyPreferenceNamespaceBelongsTo(descriptor)) {
            prefixes.add(`${descriptor.legacyNamespace}:`);
        }
        const keys = [];
        for (let i = 0; i < this.storage.length; i++) {
            const key = this.storage.key(i);
            if (typeof key === 'string'
                && [...prefixes].some((prefix) => key.startsWith(prefix))) {
                keys.push(key);
            }
        }
        for (const key of keys) this.storage.removeItem(key);
        for (const prefix of prefixes) {
            globalThis.indexedDB?.deleteDatabase(editorDatabaseName(prefix.slice(0, -1)));
        }
    }

    _legacyPreferenceNamespaceBelongsTo(descriptor) {
        const namespace = normalizeLegacyNamespace(descriptor?.legacyNamespace);
        if (!namespace || !this.storage) return false;
        for (const key of ['identity', 'userProfile']) {
            const raw = this.storage.getItem(`${namespace}:${key}`);
            if (raw === null) continue;
            let marker;
            try {
                marker = JSON.parse(raw);
            } catch {
                return false;
            }
            const publicKey = key === 'identity' ? marker?.publicKeyHex : marker?.publicKey;
            if (typeof publicKey !== 'string'
                || publicKey.toLowerCase() !== descriptor.publicKey) {
                return false;
            }
        }
        return true;
    }

    _clearSession() {
        this.session = null;
        this.#vaultKey = null;
        this.#vaultPayload = null;
        this.#runtimeIdentity = null;
        if (globalThis.window) {
            globalThis.window.gridProfileSession = null;
            globalThis.window.grid = null;
        }
    }

    async _authorizeTimedUnlockSwitch() {
        const profileId = this.session?.profileId;
        const bridge = globalThis.window?.gridDesktop?.timedProfileUnlock;
        if (!profileId || typeof bridge?.authorizeSwitch !== 'function') return false;
        const result = await bridge.authorizeSwitch(profileId);
        return result?.authorized === true;
    }

    async _revokeTimedUnlock({ disable = false, allSession = false } = {}) {
        const profileId = this.session?.profileId;
        const bridge = globalThis.window?.gridDesktop?.timedProfileUnlock;
        if (!profileId || !bridge) return false;
        const operation = disable
            ? bridge.disable
            : allSession ? bridge.revokeSession : bridge.revoke;
        if (typeof operation !== 'function') return false;
        await operation.call(bridge, profileId);
        return true;
    }

    _navigateToPicker(action = 'switch') {
        const url = new URL(this.location.href);
        url.searchParams.delete('profileAction');
        // Leaving a profile must always land on the picker, even in a window
        // that was launched straight into a guest.
        stripLaunchParams(url);
        if (action === 'create') url.searchParams.set('profileAction', 'create');
        this.location.assign(url.toString());
    }

    async _loadIndex() {
        const saved = await this.transport.load(INDEX_FILE);
        const profiles = Array.isArray(saved?.profiles)
            ? saved.profiles.map(normalizeDescriptor).filter(Boolean)
            : [];
        this.index = {
            version: INDEX_VERSION,
            lastUsedId: profiles.some((profile) => profile.id === saved?.lastUsedId)
                ? saved.lastUsedId
                : null,
            profiles
        };
        this._savedIndex = clone(this.index);
        await this._reconcileProfileProtection();
    }

    async _saveIndex(proposed = this.index) {
        const liveSnapshot = clone(this.index);
        const desired = clone(proposed);
        const baseline = clone(this._savedIndex);
        const save = async () => {
            const saved = await this.transport.load(INDEX_FILE);
            const latest = {
                version: INDEX_VERSION,
                lastUsedId: saved?.lastUsedId || null,
                profiles: Array.isArray(saved?.profiles)
                    ? saved.profiles.map(normalizeDescriptor).filter(Boolean) : []
            };
            const merged = mergeProfileIndex(baseline, desired, latest);
            await this.transport.save(INDEX_FILE, merged);
            // updateProfile can mutate the live descriptors while storage is
            // pending. Reapply those newer edits without treating them as saved;
            // the queued commit must still see and persist them. The live
            // snapshot also keeps an explicit deletion out of this edit delta.
            this.index = mergeProfileIndex(liveSnapshot, this.index, merged);
            this._savedIndex = clone(merged);
        };
        // Grid's native windows use the same origin and browser session. The
        // lock covers read/merge/write so simultaneous account creation cannot
        // race. Serverless tabs receive the same protection for their local store.
        const locks = globalThis.navigator?.locks;
        if (locks?.request) {
            return await locks.request(`grid:profile-index:${this.transport.apiBase || 'local'}`, save);
        }
        return await save();
    }

    async _reconcileProfileProtection() {
        const repairs = await Promise.all(this.index.profiles.map(async (descriptor) => {
            try {
                const vault = await this.transport.load(profileFile(descriptor.id));
                if (!validateVault(vault)) return false;
                const isGuest = vault.protection === 'guest';
                if (descriptor.guest === isGuest) return false;
                descriptor.guest = isGuest;
                return true;
            } catch (error) {
                // A temporarily unavailable vault should not block the picker.
                // unlockGuestProfile has the same mismatch recovery as a
                // fallback when the user selects the card later.
                console.warn('[Profiles] Could not verify profile protection metadata:', error);
                return false;
            }
        }));
        if (!repairs.some(Boolean)) return;
        try {
            await this._saveIndex();
        } catch (error) {
            // In-memory descriptors already match their vaults, so the current
            // picker remains usable and a later launch can retry this repair.
            console.warn('[Profiles] Could not persist repaired profile metadata:', error);
        }
    }

    _readLegacyProfile() {
        if (!this.storage) return null;
        const params = new URLSearchParams(this.location?.search || '');
        const namedProfile = params.get('profile');
        const namespace = namedProfile ? `grid-${namedProfile}` : 'grid';
        let identity = null;
        let profile = null;
        try {
            identity = JSON.parse(this.storage.getItem(`${namespace}:identity`));
            profile = JSON.parse(this.storage.getItem(`${namespace}:userProfile`));
        } catch {
            return null;
        }
        if (!identity?.privateKeyJwk || !identity?.publicKeyHex || !identity?.publicKeyJwk) return null;
        if (this.index.profiles.some((entry) => entry.publicKey === identity.publicKeyHex)) return null;
        return { namespace, identity, profile: profile || {} };
    }

    _removeLegacySecrets() {
        if (!this._legacy?.namespace || !this.storage) return;
        this.storage.removeItem(`${this._legacy.namespace}:identity`);
        this.storage.removeItem(`${this._legacy.namespace}:userProfile`);
    }

    async _generateIdentity() {
        const keyPair = await crypto.subtle.generateKey(
            { name: 'ECDSA', namedCurve: 'P-256' },
            true,
            ['sign', 'verify']
        );
        const publicKeyRaw = await crypto.subtle.exportKey('raw', keyPair.publicKey);
        return {
            publicKeyHex: arrayBufferToHex(publicKeyRaw),
            publicKeyJwk: await crypto.subtle.exportKey('jwk', keyPair.publicKey),
            privateKeyJwk: await crypto.subtle.exportKey('jwk', keyPair.privateKey)
        };
    }

    async _deriveVaultKeyBytes(password, kdf) {
        return await argon2id({
            password,
            salt: base64ToBytes(kdf.salt),
            iterations: kdf.iterations,
            memorySize: kdf.memorySize,
            parallelism: kdf.parallelism,
            hashLength: kdf.hashLength,
            outputType: 'binary'
        });
    }

    async _importVaultKey(raw) {
        return await crypto.subtle.importKey(
            'raw',
            raw,
            { name: 'AES-GCM' },
            false,
            ['encrypt', 'decrypt']
        );
    }

    async _encryptPayload(payload, password, { protection = 'password' } = {}) {
        const salt = randomBytes(16);
        const iv = randomBytes(12);
        const kdf = { ...this.kdf, salt: bytesToBase64(salt) };
        const keyBytes = await this._deriveVaultKeyBytes(password, kdf);
        const key = await this._importVaultKey(keyBytes);
        const plaintext = new TextEncoder().encode(JSON.stringify(payload));
        const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext);
        return {
            key,
            keyBytes,
            vault: {
                version: VAULT_VERSION,
                protection,
                kdf,
                cipher: 'aes-256-gcm',
                iv: bytesToBase64(iv),
                ciphertext: bytesToBase64(new Uint8Array(ciphertext))
            }
        };
    }

    async _decryptVault(vault, password) {
        if (!validateVault(vault)) throw new Error('Invalid profile vault');
        const keyBytes = await this._deriveVaultKeyBytes(password, vault.kdf);
        return await this._decryptVaultWithKeyBytes(vault, keyBytes);
    }

    async _decryptVaultWithKeyBytes(vault, keyBytes) {
        if (!validateVault(vault)) throw new Error('Invalid profile vault');
        if (!(keyBytes instanceof Uint8Array) || keyBytes.byteLength !== vault.kdf.hashLength) {
            throw new Error('Invalid profile vault key');
        }
        const key = await this._importVaultKey(keyBytes);
        const plaintext = await crypto.subtle.decrypt(
            { name: 'AES-GCM', iv: base64ToBytes(vault.iv) },
            key,
            base64ToBytes(vault.ciphertext)
        );
        const payload = JSON.parse(new TextDecoder().decode(plaintext));
        if (!payload?.identity?.privateKeyJwk || !payload?.profile?.publicKey) {
            throw new Error('Invalid profile payload');
        }
        if (payload.profile.publicKey !== payload.identity.publicKeyHex ||
            payload.profile.id !== payload.identity.publicKeyHex.slice(0, 32)) {
            throw new Error('Profile does not match its identity');
        }
        const runtimeIdentity = await this._validateIdentityPair(payload.identity);
        return { key, keyBytes: new Uint8Array(keyBytes), payload, runtimeIdentity };
    }

    async _validateIdentityPair(identity) {
        const publicKey = await crypto.subtle.importKey(
            'jwk',
            identity.publicKeyJwk,
            { name: 'ECDSA', namedCurve: 'P-256' },
            true,
            ['verify']
        );
        const privateKey = await crypto.subtle.importKey(
            'jwk',
            identity.privateKeyJwk,
            { name: 'ECDSA', namedCurve: 'P-256' },
            false,
            ['sign']
        );
        const rawPublicKey = await crypto.subtle.exportKey('raw', publicKey);
        if (arrayBufferToHex(rawPublicKey) !== identity.publicKeyHex) {
            throw new Error('Identity public key does not match its fingerprint');
        }
        const challenge = new TextEncoder().encode('grid-profile-vault-check-v1');
        const signature = await crypto.subtle.sign(
            { name: 'ECDSA', hash: 'SHA-256' },
            privateKey,
            challenge
        );
        const verified = await crypto.subtle.verify(
            { name: 'ECDSA', hash: 'SHA-256' },
            publicKey,
            signature,
            challenge
        );
        if (!verified) throw new Error('Identity keypair does not match');
        return {
            keyPair: { publicKey, privateKey },
            publicKeyHex: identity.publicKeyHex,
            publicKeyJwk: clone(identity.publicKeyJwk)
        };
    }

    async _activate(descriptor, payload, key, runtimeIdentity = null) {
        await this.transport.checkProfileAccess?.(descriptor.id);
        // Before the session exists, so core.network's first identify frame
        // already carries the discoverability the user asked for.
        await this._applyPendingDiscoverable(descriptor);
        const validatedIdentity = runtimeIdentity || await this._validateIdentityPair(payload.identity);
        const bindBrowserProfile = globalThis.window?.gridDesktop?.browserPanel?.bindProfile;
        if (typeof bindBrowserProfile === 'function') {
            await bindBrowserProfile(descriptor.id);
        }
        this.#vaultKey = key;
        this.#vaultPayload = clone(payload);
        this.#runtimeIdentity = validatedIdentity;
        this.session = {
            profileId: descriptor.id,
            profile: clone(payload.profile),
            legacyFiles: descriptor.legacyFiles === true,
            isGuest: descriptor.guest === true,
            unlockedAt: Date.now()
        };
        // The staged choice has reached a real session, so it stops following
        // later ones. Anything that failed before this point keeps it.
        this._pendingDiscoverable = null;
        this._discoverableAppliedTo = null;
        if (globalThis.window) globalThis.window.gridProfileSession = clone(this.session);
        return clone(this.session);
    }

    async _writeUnlockedVault() {
        const iv = randomBytes(12);
        const plaintext = new TextEncoder().encode(JSON.stringify(this.#vaultPayload));
        const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, this.#vaultKey, plaintext);
        const current = await this.transport.load(profileFile(this.session.profileId));
        if (!validateVault(current)) throw new Error('Profile vault is unavailable');
        await this.transport.save(profileFile(this.session.profileId), {
            ...current,
            iv: bytesToBase64(iv),
            ciphertext: bytesToBase64(new Uint8Array(ciphertext))
        });
    }

    _queueVaultWrite(work) {
        const operation = this.#vaultWriteQueue.then(work);
        this.#vaultWriteQueue = operation.catch(() => {});
        return operation;
    }

    _validatePassword(password) {
        if (typeof password !== 'string' || password.length < 10) {
            throw new Error('Use a password with at least 10 characters');
        }
    }

    _clearActionFromUrl() {
        if (!this.location?.href || !this.history?.replaceState) return;
        const url = new URL(this.location.href);
        // `discoverable` is a one-shot instruction: it has been staged for the
        // session being opened, and entering stores it on that profile. Left in
        // the URL it would be re-applied by any in-session reload — the console
        // `reload` command, or Retry on the storage error — over a choice the
        // user had since made in the Network panel. `guest` stays, because it
        // names the profile this window opens and a reload should honor it.
        const spent = ['profileAction', 'discoverable'].filter((param) => url.searchParams.has(param));
        if (!spent.length) return;
        for (const param of spent) url.searchParams.delete(param);
        this.history.replaceState(null, '', url.toString());
    }
}

export const ProfileFiles = Object.freeze({ INDEX_FILE, profileFile });
