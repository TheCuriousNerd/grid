// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const PROFILE_ADMIN_FILE = 'profile_administration.json';
const safeId = id => typeof id === 'string' && /^[a-zA-Z0-9-]{8,64}$/.test(id) && id.replace(/-/g, '').length >= 8;
const fileId = id => id.replace(/-/g, '');
const keyValid = key => typeof key === 'string' && /^04[0-9a-f]{128}$/.test(key);
const fail = (message, status = 403) => { throw Object.assign(new Error(message), { status }); };

export class ProfileAdministration {
    constructor(dataDir, identity, { guestProfilesAllowed = () => true } = {}) {
        this.dir = dataDir;
        this.identity = identity;
        this.guestProfilesAllowed = guestProfilesAllowed;
        this.file = path.join(dataDir, PROFILE_ADMIN_FILE);
        this.state = { version: 1, admins: {}, profiles: {} };
        if (fs.existsSync(this.file)) {
            const value = this._read(PROFILE_ADMIN_FILE);
            if (value?.version !== 1 || !value.admins || !value.profiles) throw new Error('Invalid profile administration state');
            this.state = value;
        }
    }
    _read(name) {
        const file = path.join(this.dir, name);
        if (!fs.existsSync(file)) return null;
        if (!fs.lstatSync(file).isFile()) fail('Profile storage is unavailable', 503);
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    }
    _write(name, value) {
        const file = path.join(this.dir, name), temp = `${file}.${randomUUID()}.tmp`;
        try { fs.writeFileSync(temp, JSON.stringify(value), { mode: 0o600 }); fs.renameSync(temp, file); }
        finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
    }
    _persist(next) { this._write(PROFILE_ADMIN_FILE, next); this.state = next; }
    _scope() {
        const identity = this.identity();
        return `${identity?.publicKeyHex}:${identity?.activeClaim?.claim?.generation}:${identity?.ownerPublicKey}`;
    }
    role(key) {
        if (key && this.identity()?.ownerPublicKey === key) return 'owner';
        return this.state.admins[key] === this._scope() ? 'admin' : 'user';
    }
    denied(key) {
        return ['disabled', 'deleted'].includes(this.state.profiles[key]?.status)
            || (!!key && !this.guestProfilesAllowed() && this.descriptors().some(p => p.publicKey === key && p.guest === true));
    }
    async authorize(action, body, proof, { ownerOnly = false } = {}) {
        const identity = this.identity();
        if (!identity?.ownerPublicKey) fail('Claim this Grid server with a full profile before administering it');
        const key = proof?.signer;
        const role = this.role(key);
        if ((role !== 'owner' && (ownerOnly || role !== 'admin')) || this.denied(key)) {
            fail(ownerOnly ? 'Only the server owner can change administrator roles' : 'Only the server owner or an administrator can do this');
        }
        await identity.verifyProfileRequest(proof, action, body, key);
        // Ownership can change while signature verification is in flight.
        if (this.role(key) !== role || this.denied(key)) fail('Server administration permission changed; try again');
        return key;
    }
    descriptors() {
        const value = this._read('profiles_index.json');
        if (value === null) return [];
        if (!Array.isArray(value.profiles)) fail('Profile index is unavailable', 503);
        return value.profiles.filter(p => safeId(p?.id) && keyValid(p?.publicKey));
    }
    list() {
        return this.descriptors().map(p => ({ id: p.id, publicKey: p.publicKey,
            name: String(p.name || 'Unnamed profile').slice(0, 128), guest: p.guest === true,
            role: this.role(p.publicKey), status: this.state.profiles[p.publicKey]?.status || 'enabled' }));
    }
    access(id) {
        if (!safeId(id)) fail('Invalid profile id', 400);
        const descriptor = this.descriptors().find(p => p.id === id);
        const entry = descriptor ? this.state.profiles[descriptor.publicKey]
            : Object.values(this.state.profiles).find(p => p.id === id);
        if (descriptor?.guest && !this.guestProfilesAllowed()) return { allowed: false, status: 'guests-disabled',
            error: 'Guest profiles are disabled by the server administrator' };
        return { allowed: !['disabled', 'deleted'].includes(entry?.status), status: entry?.status || 'enabled' };
    }
    blockedFile(name) {
        name = name.toLowerCase();
        if (!this.guestProfilesAllowed()) {
            for (const profile of this.descriptors().filter(p => p.guest === true)) {
                const id = fileId(profile.id).toLowerCase();
                if (name === `profile_vault_${id}.json` || name.startsWith(`profile_${id}_`)
                    || new RegExp(`^(inventory|object_templates|world_saves)_${profile.publicKey.slice(0, 16)}\\.json$`).test(name)) return true;
            }
        }
        for (const [key, entry] of Object.entries(this.state.profiles)) {
            if (!safeId(entry.id) || !['disabled', 'deleted'].includes(entry.status)) continue;
            const id = fileId(entry.id).toLowerCase();
            if (name === `profile_vault_${id}.json` || name.startsWith(`profile_${id}_`)
                || new RegExp(`^(inventory|object_templates|world_saves)_${key.slice(0, 16)}\\.json$`).test(name)) return true;
        }
        return false;
    }
    validateGuestWrite(name, content) {
        name = name.toLowerCase();
        if (this.guestProfilesAllowed() || (name !== 'profiles_index.json' && !/^profile_vault_.*\.json$/.test(name))) return;
        let value = content;
        if (typeof value === 'string') {
            try { value = JSON.parse(value); } catch { fail('Invalid profile document', 400); }
        }
        if (name !== 'profiles_index.json') {
            if (value?.protection === 'guest') fail('Guest profiles are disabled by the server administrator');
            return;
        }
        const existing = this.descriptors();
        if (!Array.isArray(value?.profiles)) fail('Invalid profile index', 400);
        // Full-profile creation still updates this shared index. Retain guest
        // identities and guest markers while disabled, without admitting new guests
        // or letting an old client turn a guest into a full profile on paper.
        for (const p of value.profiles) {
            const old = existing.find(entry => entry.id === p?.id || entry.publicKey === p?.publicKey);
            if ((p?.guest === true && (!old?.guest || old.id !== p.id || old.publicKey !== p.publicKey))
                || (old?.guest && (p.guest !== true || old.id !== p.id || old.publicKey !== p.publicKey))) {
                fail('Guest profiles are disabled by the server administrator');
            }
        }
        if (existing.some(old => old.guest && !value.profiles.some(p => p.id === old.id && p.publicKey === old.publicKey))) {
            fail('Disabled guest profiles must be managed through server administration');
        }
    }
    validateGuestDelete(name) {
        if (!this.guestProfilesAllowed() && name.toLowerCase() === 'profiles_index.json'
            && this.descriptors().some(p => p.guest === true)) {
            fail('Disabled guest profiles must be managed through server administration');
        }
    }
    update(actor, body) {
        const { profileId, publicKey, action, confirmName } = body;
        const descriptor = this.descriptors().find(p => p.id === profileId && p.publicKey === publicKey);
        if (!descriptor) fail('Profile changed or no longer exists; refresh the list', 409);
        const actorRole = this.role(actor), targetRole = this.role(publicKey);
        if (!['owner', 'admin'].includes(actorRole) || this.denied(actor)) fail('Administrator permission required');
        if (targetRole === 'owner' || actor === publicKey) fail('The owner and your active administrator profile are protected');
        if (actorRole !== 'owner' && targetRole === 'admin') fail('Only the owner can manage another administrator');
        const next = structuredClone(this.state);
        if (action === 'grant-admin' || action === 'revoke-admin') {
            if (actorRole !== 'owner') fail('Only the server owner can change administrator roles');
            if (descriptor.guest && action === 'grant-admin') fail('Upgrade the guest to a full profile before granting administration', 409);
            if (this.denied(publicKey) && action === 'grant-admin') fail('Enable the profile before granting administration', 409);
            if (action === 'grant-admin') next.admins[publicKey] = this._scope();
            else delete next.admins[publicKey];
        } else if (action === 'disable' || action === 'enable' || action === 'delete') {
            if (action === 'delete' && confirmName !== descriptor.name) fail('Type the profile name exactly to delete it', 400);
            next.profiles[publicKey] = { id: profileId, status: action === 'enable' ? 'enabled' : action === 'disable' ? 'disabled' : 'deleted' };
        } else fail('Unknown profile administration action', 400);
        this._persist(next);
        if (action !== 'delete') return { updated: true };
        // Tombstone first: stale renderers cannot recreate the removed vault/documents.
        const index = this._read('profiles_index.json');
        index.profiles = index.profiles.filter(p => p.id !== profileId);
        if (index.lastUsedId === profileId) index.lastUsedId = null;
        this._write('profiles_index.json', index);
        const id = fileId(profileId);
        let removed = 0, cleanupFailures = 0;
        for (const name of fs.readdirSync(this.dir)) {
            const owned = name === `profile_vault_${id}.json` || name.startsWith(`profile_${id}_`)
                || (descriptor.legacyFiles && new RegExp(`^(inventory|object_templates|world_saves)_${publicKey.slice(0, 16)}\\.json$`).test(name));
            if (!owned) continue;
            try { if (fs.lstatSync(path.join(this.dir, name)).isFile()) { fs.unlinkSync(path.join(this.dir, name)); removed++; } }
            catch { cleanupFailures++; }
        }
        return { deleted: true, removed, cleanupFailures, sharedBlobsPreserved: true,
            legacySharedDocumentsPreserved: descriptor.legacyFiles === true };
    }
}
