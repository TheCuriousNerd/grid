// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
const MODEL_EXTENSIONS = new Set([
    'glb', 'gltf', 'vrm', 'obj', 'stl', 'ply', 'fbx',
    'spz', 'splat', 'ksplat', 'sog', 'rad'
]);

// Built-in legacy surfaces core.legacy knows how to detect — and, where a
// safe unattended conversion exists, migrate. The catalog leans on facts
// established elsewhere in the codebase:
//
//   * Pre-profile installs kept everything in the shared `grid:` (or
//     `grid-<name>:` with ?profile=) localStorage namespace. Securing a
//     profile removes only the two secret keys (identity, userProfile);
//     every other preference is copied forward lazily, per key, on read
//     (StorageManager.get) and the old copies are never deleted.
//   * Direct messages migrated from the `directMessages:v1` localStorage
//     cache to the profile document direct_messages.json; the read fallback
//     copies but never removes the cache.
//   * Install records can carry ids the manager refuses today (core.*), and
//     placed browser anchors can carry the retired ext.web-browser window
//     kind, which core.browser still registers as an alias.
//
// Safety rules the entries below must not violate:
//   * While the profile still has legacyFiles (server documents not yet
//     moved), the lazy copy-forward fallbacks are load-bearing; nothing may
//     be deleted.
//   * A namespace holding an identity that is not this profile's belongs to
//     someone else (another un-secured identity, or another profile's
//     source). It is reported, never touched.
//   * moduleData:v1:* is deliberately preserved across uninstall so a
//     reinstall finds its data; it is never treated as legacy garbage.

const MODERN_NAMESPACE_RE = /^grid-profile-[a-zA-Z0-9]+$/;
const LEGACY_NAMESPACE_RE = /^grid(?:-[a-zA-Z0-9._~-]{1,128})?$/;
const SECRET_KEYS = ['identity', 'userProfile'];
// Marks a secret key that exists but could not be parsed. It can never equal
// a real public key, so a namespace carrying it is never cleanable.
export const UNREADABLE_SECRET = 'unreadable-secret';

function hasLocalStorage() {
    try {
        return typeof localStorage !== 'undefined' && !!localStorage;
    } catch {
        return false;
    }
}

// Group every localStorage key from the old shared namespaces by namespace.
// Modern `grid-profile-<id>:` keys are not legacy and are skipped.
export function scanLegacyNamespaces() {
    const namespaces = new Map(); // ns -> { keys: string[], identityPublicKey, profilePublicKey }
    if (!hasLocalStorage()) return namespaces;
    for (let i = 0; i < localStorage.length; i++) {
        const raw = localStorage.key(i);
        const separator = raw?.indexOf(':') ?? -1;
        if (separator <= 0) continue;
        const ns = raw.slice(0, separator);
        if (MODERN_NAMESPACE_RE.test(ns) || !LEGACY_NAMESPACE_RE.test(ns)) continue;
        let entry = namespaces.get(ns);
        if (!entry) {
            entry = { keys: [], identityPublicKey: null, profilePublicKey: null };
            namespaces.set(ns, entry);
        }
        entry.keys.push(raw.slice(separator + 1));
    }
    for (const [ns, entry] of namespaces) {
        // A secret key that exists but does not parse to a usable public key
        // must read as PRESENT-but-unmatchable, never as absent: null here
        // means "no identity", and that is what lets a namespace be cleaned.
        // A corrupted identity may still be recoverable by hand, so it must
        // block cleanup exactly like a foreign one.
        try {
            const identity = JSON.parse(localStorage.getItem(`${ns}:identity`) || 'null');
            entry.identityPublicKey = typeof identity?.publicKeyHex === 'string'
                ? identity.publicKeyHex
                : (identity === null ? null : UNREADABLE_SECRET);
        } catch {
            entry.identityPublicKey = UNREADABLE_SECRET;
        }
        try {
            const profile = JSON.parse(localStorage.getItem(`${ns}:userProfile`) || 'null');
            entry.profilePublicKey = typeof profile?.publicKey === 'string'
                ? profile.publicKey
                : (profile === null ? null : UNREADABLE_SECRET);
        } catch {
            entry.profilePublicKey = UNREADABLE_SECRET;
        }
    }
    return namespaces;
}

function storageModule(grid) {
    return grid.modules.get('core.storage') || null;
}

function sessionPublicKey(grid) {
    const session = grid.profileManager?.getSession?.();
    const fromSession = session?.profile?.publicKey;
    if (typeof fromSession === 'string' && fromSession) return fromSession;
    const fromUsers = grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey;
    return typeof fromUsers === 'string' && fromUsers ? fromUsers : null;
}

// A namespace this profile may clean: it either carries no identity at all
// (leftover preferences), or the identity it carries is this profile's own
// (an interrupted securing left plaintext secrets behind — the unlocked
// session proves the vault copy works, so the plaintext is redundant).
function namespaceCleanableBy(entry, ownPublicKey) {
    const identityKey = entry.identityPublicKey || entry.profilePublicKey;
    if (!identityKey) return true;
    return !!ownPublicKey && identityKey === ownPublicKey;
}

function preferenceNamespaceEntry() {
    return {
        id: 'core.legacy:preference-namespaces',
        title: 'Pre-profile localStorage preferences',
        description: 'Before encrypted profiles, preferences lived in the shared ' +
            'grid: (or grid-<name>:) localStorage namespaces. Securing a profile ' +
            'copies values forward lazily and never deletes the old copies.',
        endOfSupport: 'Once no install still carries the old namespaces, the legacy ' +
            'fallback in StorageManager.get, the legacyNamespace descriptor field, ' +
            'and the ?profile= selector can be retired.',
        detect: async ({ grid }) => {
            const namespaces = scanLegacyNamespaces();
            if (namespaces.size === 0) return { present: false };
            const manager = storageModule(grid)?.manager;
            const ownKey = sessionPublicKey(grid);
            const parts = [];
            let cleanable = 0;
            for (const [ns, entry] of namespaces) {
                if (namespaceCleanableBy(entry, ownKey)) cleanable++;
                else parts.push(`'${ns}' holds another identity`);
            }
            const detail = [`${namespaces.size} old namespace${namespaces.size === 1 ? '' : 's'} remain`];
            if (manager?.legacyFiles) {
                detail.push('server document migration is still pending, so nothing can be removed yet');
            } else if (cleanable > 0) {
                detail.push(`${cleanable} can be cleaned up`);
            }
            if (parts.length) detail.push(`${parts.join('; ')} (secure it from the profile picker first)`);
            return { present: true, detail: detail.join('; ') };
        },
        migrate: async ({ grid }) => {
            const module = storageModule(grid);
            const manager = module?.manager;
            if (!manager) return { migrated: false, detail: 'core.storage is unavailable' };
            if (!MODERN_NAMESPACE_RE.test(manager.namespace || '')) {
                return {
                    migrated: false,
                    detail: 'No profile session is active; secure or unlock a profile first'
                };
            }
            if (manager.legacyFiles) {
                return {
                    migrated: false,
                    detail: 'Server documents have not finished migrating; this retries at every boot and must complete first'
                };
            }
            const ownKey = sessionPublicKey(grid);
            const namespaces = scanLegacyNamespaces();
            let removedKeys = 0;
            let copiedKeys = 0;
            const skipped = [];
            for (const [ns, entry] of namespaces) {
                if (!namespaceCleanableBy(entry, ownKey)) {
                    skipped.push(ns);
                    continue;
                }
                for (const key of entry.keys) {
                    const legacyKey = `${ns}:${key}`;
                    if (!SECRET_KEYS.includes(key)) {
                        // The lazy fallback copies per key on read; anything not
                        // read yet would be lost by deletion, so copy it forward
                        // first. Raw strings, exactly as StorageManager.get does.
                        const modernKey = `${manager.namespace}:${key}`;
                        if (localStorage.getItem(modernKey) === null) {
                            const raw = localStorage.getItem(legacyKey);
                            if (raw !== null) {
                                localStorage.setItem(modernKey, raw);
                                copiedKeys++;
                            }
                        }
                    }
                    localStorage.removeItem(legacyKey);
                    removedKeys++;
                }
            }
            const detail = [`Removed ${removedKeys} old key${removedKeys === 1 ? '' : 's'}` +
                (copiedKeys ? ` (${copiedKeys} copied forward first)` : '')];
            if (skipped.length) {
                detail.push(`left ${skipped.map((ns) => `'${ns}'`).join(', ')} for their own identities`);
            }
            return { migrated: removedKeys > 0, detail: detail.join('; ') };
        }
    };
}

function dmCacheEntry() {
    return {
        id: 'core.legacy:dm-cache',
        title: 'Direct-message localStorage cache',
        description: 'Old builds cached direct-message history under the ' +
            'directMessages:v1 localStorage key. Modern builds store it in the ' +
            'profile document direct_messages.json and only read the cache as a fallback.',
        endOfSupport: 'Once no profile still carries the cache, the legacy fallback in ' +
            'DirectMessageManager._loadThreads and its localStorage write path can be removed.',
        detect: async ({ grid }) => {
            const manager = storageModule(grid)?.manager;
            if (!manager || !hasLocalStorage()) return { present: false };
            // Raw read on purpose: storage.api.get would copy a legacy-namespace
            // value forward as a side effect, and a detect must not write.
            const cached = localStorage.getItem(`${manager.namespace}:directMessages:v1`);
            if (cached === null) return { present: false };
            const file = await storageModule(grid)?.api?.readFile?.('direct_messages.json');
            return {
                present: true,
                detail: file
                    ? 'History already lives in direct_messages.json; the leftover cache can be removed'
                    : 'History has not been copied to direct_messages.json yet; migrating will copy it first'
            };
        },
        migrate: async ({ grid }) => {
            const module = storageModule(grid);
            const manager = module?.manager;
            const api = module?.api;
            if (!manager || !api) return { migrated: false, detail: 'core.storage is unavailable' };
            const cacheKey = `${manager.namespace}:directMessages:v1`;
            const raw = localStorage.getItem(cacheKey);
            if (raw === null) return { migrated: false, detail: 'Nothing to migrate' };
            let file = await api.readFile?.('direct_messages.json');
            if (!file) {
                let cached;
                try {
                    cached = JSON.parse(raw);
                } catch {
                    return { migrated: false, detail: 'The cached history is unreadable; leaving it in place' };
                }
                await api.saveFile?.('direct_messages.json', cached);
                file = await api.readFile?.('direct_messages.json');
                if (!file) {
                    return { migrated: false, detail: 'Could not persist direct_messages.json; the cache stays as the fallback' };
                }
            }
            localStorage.removeItem(cacheKey);
            return { migrated: true, detail: 'Direct-message history lives in direct_messages.json; the cache was removed' };
        }
    };
}

function installedRecordsEntry() {
    return {
        id: 'core.legacy:installed-records',
        title: 'Module install records',
        description: 'Old install records can carry core.* ids, which the module ' +
            'manager refuses today and defends against at every safe-mode persist.',
        endOfSupport: 'Once no install record carries a core.* id, the defensive ' +
            'filter in ModuleManager.enterSafeMode can drop its legacy justification.',
        detect: async ({ grid }) => {
            const api = storageModule(grid)?.api;
            if (!api) return { present: false };
            const installed = api.get('installedModules', []) || [];
            const stale = installed.filter((entry) => {
                const id = typeof entry === 'string' ? entry : entry?.id;
                return typeof id === 'string' && id.startsWith('core.');
            });
            if (!stale.length) return { present: false };
            const ids = stale.map((entry) => typeof entry === 'string' ? entry : entry.id);
            return { present: true, detail: `Install record carries ${ids.join(', ')}` };
        },
        migrate: async ({ grid }) => {
            const api = storageModule(grid)?.api;
            if (!api) return { migrated: false, detail: 'core.storage is unavailable' };
            const installed = api.get('installedModules', []) || [];
            const kept = installed.filter((entry) => {
                const id = typeof entry === 'string' ? entry : entry?.id;
                return !(typeof id === 'string' && id.startsWith('core.'));
            });
            if (kept.length === installed.length) return { migrated: false, detail: 'Nothing to prune' };
            if (api.set('installedModules', kept) === false) {
                return { migrated: false, detail: 'Could not persist the pruned install record' };
            }
            return {
                migrated: true,
                detail: `Pruned ${installed.length - kept.length} core.* entr${installed.length - kept.length === 1 ? 'y' : 'ies'} from the install record`
            };
        }
    };
}

function plaintextIdentityEntry() {
    return {
        id: 'core.legacy:plaintext-identity',
        title: 'Plaintext legacy identity',
        description: 'A pre-profile identity still sits in plaintext localStorage. ' +
            'Securing it moves the keys into a password-encrypted profile vault.',
        endOfSupport: 'The profile gate\'s "Secure existing legacy profile" flow and ' +
            'ProfileManager\'s legacy readers can be retired once no install still holds one.',
        // Report-only: creating the vault needs a password only the user can
        // supply, and the profile gate owns that flow.
        detect: async ({ grid }) => {
            const ownKey = sessionPublicKey(grid);
            const foreign = [];
            for (const [ns, entry] of scanLegacyNamespaces()) {
                const identityKey = entry.identityPublicKey || entry.profilePublicKey;
                if (!identityKey) continue;
                if (ownKey && identityKey === ownKey) continue; // redundant plaintext; the preference cleanup removes it
                foreign.push(ns);
            }
            if (!foreign.length) return { present: false };
            return {
                present: true,
                detail: `Namespace${foreign.length === 1 ? '' : 's'} ${foreign.map((ns) => `'${ns}'`).join(', ')} ` +
                    'still hold a plaintext identity. Open the profile picker (Escape) and use ' +
                    '"Secure existing legacy profile"' +
                    (foreign.some((ns) => ns !== 'grid') ? ' (with ?profile=<name> for named namespaces)' : '') + '.'
            };
        }
    };
}

function browserAnchorKindsEntry() {
    return {
        id: 'core.legacy:browser-anchor-kinds',
        title: 'Browser panels placed by ext.web-browser',
        description: 'Panels placed before the browser became core.browser recorded ' +
            'the ext.web-browser:browser window kind on their anchors, and nothing rewrites those records.',
        endOfSupport: 'Once no reachable anchor carries the old kind, core.browser can stop ' +
            'registering the alias kind — though anchors inside other users\' saved spaces can outlive that.',
        // Report-only: anchors live in saved spaces and replicated worlds;
        // rewriting them safely needs the owner-authoritative space commit
        // path, which their owning module should drive.
        detect: async ({ grid }) => {
            const entities = grid.modules.get('core.entities')?.api;
            if (!entities?.getAll) return { present: false };
            let count = 0;
            for (const entity of entities.getAll() || []) {
                if (entity?.data?.kind === 'ext.web-browser:browser') count++;
            }
            if (!count) return { present: false };
            return {
                present: true,
                detail: `${count} placed panel${count === 1 ? '' : 's'} in the loaded world still ` +
                    'record the old kind. Re-placing them writes the modern kind.'
            };
        }
    };
}

function modelUpAxisEntry() {
    return {
        id: 'core.legacy:model-up-axis',
        title: 'Models without an up-axis',
        description: 'Model files placed before up-axis normalization have no ' +
            'modelUpAxis; their saved rotation may already contain a manual -90° fix, ' +
            'so intent cannot be inferred automatically.',
        endOfSupport: 'The missing-field branches in FileTypeSupport and the "Current (legacy)" ' +
            'Properties option can go once no world still contains an axis-less model.',
        // Report-only: the conversion is per-entity and user-driven
        // (Properties → Model up), because only the user knows whether a
        // rotation was an orientation fix or authored placement.
        detect: async ({ grid }) => {
            const count = getLegacyModels(grid).length;
            if (!count) return { present: false };
            return {
                present: true,
                detail: `${count} model${count === 1 ? '' : 's'} in the loaded world have no up-axis. ` +
                    'Use Review Models to open each model’s Properties → Model up.'
            };
        }
    };
}

// Shared by detection and the review list so both identify the same live objects.
export function getLegacyModels(grid) {
    return (grid.modules.get('core.entities')?.api?.getAll?.() || []).filter((entity) => {
        if (entity?.type !== 'core:file' || entity.data?.modelUpAxis !== undefined) return false;
        const name = String(entity.data?.fileName || entity.data?.name || '');
        const extension = name.includes('.') ? name.split('.').pop().toLowerCase() : '';
        return MODEL_EXTENSIONS.has(extension);
    }).map((entity) => ({
        id: entity.id,
        name: String(entity.data?.displayLabel || entity.data?.name || entity.data?.fileName || 'Unnamed model')
    }));
}

export function builtinMigrations() {
    return [
        preferenceNamespaceEntry(),
        dmCacheEntry(),
        installedRecordsEntry(),
        plaintextIdentityEntry(),
        browserAnchorKindsEntry(),
        modelUpAxisEntry()
    ];
}
